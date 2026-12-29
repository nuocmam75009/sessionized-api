import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createHash } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { isUniqueViolation } from '../prisma/prisma-errors';
import type { Prisma } from '../../generated/prisma/client';
import { UsersService } from '../users/users.service';
import { ActivitiesService } from '../activities/activities.service';
import { FatigueQueueService } from '../fatigue/fatigue-queue.service';
import { ActivityLabel, ActivitySource } from '../../generated/prisma/enums';
import type { ImportStravaActivityDto } from './dto/import-strava-activity.dto';
import {
  StravaTokenCipher,
  StravaTokenDecryptionError,
} from './strava-token-cipher';
import { StravaReconnectRequiredException } from './strava-reconnect-required.exception';
import {
  StravaRateLimitedException,
  nextRateLimitReset,
} from './strava-rate-limit';
import { deriveLapIntensities } from '../activities/lap-intensity';
import { stravaLapStartSec } from '../activities/lap-start';

const STRAVA_AUTHORIZE_URL = 'https://www.strava.com/oauth/authorize';
const STRAVA_TOKEN_URL = 'https://www.strava.com/oauth/token';
const STRAVA_API_BASE = 'https://www.strava.com/api/v3';
// profile:read_all est nécessaire pour /athlete/zones (zones FC + allure) — les
// athlètes déjà connectés avant cet ajout devront se reconnecter pour l'obtenir,
// Strava n'élargit pas le scope d'un token existant.
const STRAVA_SCOPE = 'activity:read_all,profile:read_all';
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
// Distingue le `state` OAuth des tokens d'accès, signés avec le même secret.
const OAUTH_STATE_AUDIENCE = 'strava-oauth-state';

interface StravaTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_at: number;
}

interface StravaSummaryActivity {
  id: number;
  name: string;
  sport_type: string;
  // Type de séance déclaré sur Strava. `workout_type` est le champ documenté de
  // l'API v3 ; `activity_tags` correspond aux libellés multiples plus récents de
  // l'application (dont « Recovery », absent de workout_type) et n'est pas garanti
  // sur toutes les réponses — d'où les deux champs optionnels.
  workout_type?: number | null;
  activity_tags?: string[] | null;
  start_date: string;
  distance: number;
  moving_time: number;
  elapsed_time: number;
  total_elevation_gain: number;
}

interface StravaDetailedActivity extends StravaSummaryActivity {
  average_heartrate?: number;
  max_heartrate?: number;
  average_cadence?: number;
  average_watts?: number;
  calories?: number;
}

interface StravaLap {
  lap_index: number;
  distance: number;
  moving_time: number;
  // Premier échantillon du lap dans les streams, et son heure de départ :
  // situent le lap sur la trace (cf. stravaLapStartSec).
  start_index?: number;
  start_date?: string;
  average_speed?: number;
  average_heartrate?: number;
  max_heartrate?: number;
  average_cadence?: number;
  average_watts?: number;
}

interface StravaZoneRange {
  min: number;
  max?: number;
}

// Forme documentée publiquement par l'API Strava v3 ; `run` n'est pas documenté
// à ce jour mais est inclus par précaution (ignoré si absent de la réponse réelle).
interface StravaAthleteZones {
  heart_rate?: { custom_zones: boolean; zones: StravaZoneRange[] };
  run?: { zones: StravaZoneRange[] };
}

interface StravaStreamSet {
  time?: { data: number[] };
  latlng?: { data: [number, number][] };
  altitude?: { data: number[] };
  heartrate?: { data: number[] };
  cadence?: { data: number[] };
  watts?: { data: number[] };
  velocity_smooth?: { data: number[] };
  distance?: { data: number[] };
}

@Injectable()
export class StravaService {
  private readonly logger = new Logger(StravaService.name);
  // Le quota Strava est celui de l'application, partagé par tous les athlètes :
  // une fois dépassé, chaque appel serait refusé jusqu'à la réinitialisation
  // de la fenêtre. Les appels sont donc suspendus jusque-là au lieu de laisser
  // chaque sync se faire refuser à son tour. En mémoire du process, ce qui
  // suffit tant que l'API tourne en une seule instance (cf. README).
  private rateLimitedUntil = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly usersService: UsersService,
    private readonly activitiesService: ActivitiesService,
    private readonly fatigueQueue: FatigueQueueService,
    private readonly configService: ConfigService,
    private readonly jwtService: JwtService,
    private readonly tokenCipher: StravaTokenCipher,
  ) {}

  async getAuthorizeUrl(athleteUserId: string): Promise<string> {
    const athlete = await this.usersService.getAthleteProfile(athleteUserId);
    if (!athlete) {
      throw new ForbiddenException('Profil athlète introuvable');
    }

    const state = this.jwtService.sign(
      { athleteId: athlete.id },
      { expiresIn: '10m', audience: OAUTH_STATE_AUDIENCE },
    );

    const params = new URLSearchParams({
      client_id: this.configService.getOrThrow<string>('STRAVA_CLIENT_ID'),
      redirect_uri: this.configService.getOrThrow<string>(
        'STRAVA_REDIRECT_URI',
      ),
      response_type: 'code',
      approval_prompt: 'auto',
      scope: STRAVA_SCOPE,
      state,
    });

    return `${STRAVA_AUTHORIZE_URL}?${params.toString()}`;
  }

  async getStatus(athleteUserId: string): Promise<{ connected: boolean }> {
    const athlete = await this.usersService.getAthleteProfile(athleteUserId);
    if (!athlete) {
      throw new ForbiddenException('Profil athlète introuvable');
    }

    const token = await this.prisma.stravaToken.findUnique({
      where: { athleteId: athlete.id },
    });
    return { connected: !!token };
  }

  async disconnect(athleteUserId: string): Promise<void> {
    const athlete = await this.usersService.getAthleteProfile(athleteUserId);
    if (!athlete) {
      throw new ForbiddenException('Profil athlète introuvable');
    }

    await this.prisma.stravaToken.deleteMany({
      where: { athleteId: athlete.id },
    });
    this.logger.log(`Compte Strava déconnecté pour l'athlète ${athlete.id}`);
  }

  async handleCallback(code: string, state: string) {
    let athleteId: string;
    try {
      ({ athleteId } = this.jwtService.verify<{ athleteId: string }>(state, {
        audience: OAUTH_STATE_AUDIENCE,
      }));
    } catch {
      throw new BadRequestException(
        'État OAuth invalide ou expiré, relancez la connexion Strava',
      );
    }

    const token = await this.exchangeToken({
      grant_type: 'authorization_code',
      code,
    });

    const storedToken = this.toStoredToken(token);
    await this.prisma.stravaToken.upsert({
      where: { athleteId },
      create: { athleteId, ...storedToken },
      update: storedToken,
    });
    this.logger.log(`Compte Strava connecté pour l'athlète ${athleteId}`);

    await this.syncZones(athleteId, token.access_token);

    return { connected: true };
  }

  async listActivities(athleteUserId: string, perPage = 30) {
    const athlete = await this.usersService.getAthleteProfile(athleteUserId);
    if (!athlete) {
      throw new ForbiddenException('Profil athlète introuvable');
    }

    const accessToken = await this.getValidAccessToken(athlete.id);
    const activities = await this.stravaGet<StravaSummaryActivity[]>(
      `/athlete/activities?per_page=${perPage}`,
      accessToken,
    );

    const alreadyImported = await this.prisma.activity.findMany({
      where: {
        athleteId: athlete.id,
        source: ActivitySource.STRAVA,
        stravaActivityId: { in: activities.map((a) => String(a.id)) },
      },
      select: { stravaActivityId: true },
    });
    const importedIds = new Set(alreadyImported.map((a) => a.stravaActivityId));

    return activities.map((activity) => ({
      stravaActivityId: String(activity.id),
      name: activity.name,
      sportType: activity.sport_type,
      labels: mapStravaLabels(activity),
      startedAt: activity.start_date,
      distanceM: activity.distance,
      durationSec: activity.elapsed_time,
      elevationGainM: activity.total_elevation_gain,
      alreadyImported: importedIds.has(String(activity.id)),
    }));
  }

  async importActivity(
    athleteUserId: string,
    stravaActivityId: string,
    dto: ImportStravaActivityDto,
  ) {
    const athlete = await this.usersService.getAthleteProfile(athleteUserId);
    if (!athlete) {
      throw new ForbiddenException('Profil athlète introuvable');
    }

    const imported = await this.persistStravaActivity(
      athlete.id,
      stravaActivityId,
      dto,
    );
    await this.fatigueQueue.enqueue(athlete.id, [imported.activityId]);
    return imported;
  }

  // Synchronisation automatique : importe toute nouvelle activité Strava
  // récente (déclenchée à chaque chargement du dashboard côté frontend), et
  // la lie au workout du jour si un seul existe et n'est pas déjà pris —
  // plus besoin de choisir manuellement laquelle importer ni à quel workout
  // l'associer.
  async syncActivities(
    athleteUserId: string,
  ): Promise<{ importedCount: number }> {
    const athlete = await this.usersService.getAthleteProfile(athleteUserId);
    if (!athlete) {
      throw new ForbiddenException('Profil athlète introuvable');
    }

    const accessToken = await this.getValidAccessToken(athlete.id);
    const [activities] = await Promise.all([
      this.stravaGet<StravaSummaryActivity[]>(
        '/athlete/activities?per_page=30',
        accessToken,
      ),
      this.syncZones(athlete.id, accessToken),
    ]);

    const alreadyImported = await this.prisma.activity.findMany({
      where: {
        athleteId: athlete.id,
        source: ActivitySource.STRAVA,
        stravaActivityId: { in: activities.map((a) => String(a.id)) },
      },
      select: { stravaActivityId: true },
    });
    const importedIds = new Set(alreadyImported.map((a) => a.stravaActivityId));
    const newActivities = activities.filter(
      (a) => !importedIds.has(String(a.id)),
    );

    const importedActivityIds: string[] = [];
    for (const activity of newActivities) {
      try {
        const workoutId =
          await this.activitiesService.findUnlinkedWorkoutIdForDate(
            athlete.id,
            new Date(activity.start_date),
          );
        const { activityId } = await this.persistStravaActivity(
          athlete.id,
          String(activity.id),
          { workoutId },
        );
        importedActivityIds.push(activityId);
      } catch (err) {
        // Quota épuisé : les imports restants échoueraient tous. Le sync
        // s'arrête en erreur plutôt que d'annoncer un succès incomplet ; le
        // prochain reprendra les activités manquantes.
        if (err instanceof StravaRateLimitedException) {
          this.logger.warn(
            `Sync Strava interrompu par la limite de débit : ${importedActivityIds.length}/${newActivities.length} nouvelle(s) activité(s) importée(s) (athlète=${athlete.id})`,
          );
          // Celles déjà importées ne repasseront pas par ici : on les fait
          // analyser avant de s'arrêter.
          await this.fatigueQueue.enqueue(athlete.id, importedActivityIds);
          throw err;
        }
        this.logger.warn(
          `Sync Strava : échec import activité ${activity.id} (athlète=${athlete.id}) : ${String(err)}`,
        );
      }
    }

    // Une fois tout importé, et non au fil de la boucle : Strava renvoie les
    // activités de la plus récente à la plus ancienne, la première serait donc
    // évaluée sans les séances qui la précèdent.
    await this.fatigueQueue.enqueue(athlete.id, importedActivityIds);

    const importedCount = importedActivityIds.length;
    this.logger.log(
      `Sync Strava terminé : ${importedCount} nouvelle(s) activité(s) importée(s) (athlète=${athlete.id})`,
    );
    return { importedCount };
  }

  private async persistStravaActivity(
    athleteId: string,
    stravaActivityId: string,
    options: {
      workoutId?: string;
      athleteNote?: string;
      difficultyNote?: number;
      training?: boolean;
    },
  ): Promise<{
    activityId: string;
    lapsCount: number;
    trackPointsCount: number;
  }> {
    const fileHash = createHash('sha256')
      .update(`strava:${stravaActivityId}`)
      .digest('hex');
    const existing = await this.prisma.activity.findUnique({
      where: { athleteId_fileHash: { athleteId, fileHash } },
    });
    if (existing) {
      throw new ConflictException('Cette activité Strava a déjà été importée');
    }

    const workout = options.workoutId
      ? await this.activitiesService.assertWorkoutIsAssignable(
          athleteId,
          options.workoutId,
        )
      : undefined;

    const accessToken = await this.getValidAccessToken(athleteId);

    const [detail, laps, streams] = await Promise.all([
      this.stravaGet<StravaDetailedActivity>(
        `/activities/${stravaActivityId}`,
        accessToken,
      ),
      this.stravaGet<StravaLap[]>(
        `/activities/${stravaActivityId}/laps`,
        accessToken,
      ),
      this.stravaGet<StravaStreamSet>(
        `/activities/${stravaActivityId}/streams?keys=time,latlng,altitude,heartrate,cadence,watts,velocity_smooth,distance&key_by_type=true`,
        accessToken,
      ),
    ]);

    // Vérification du format réellement renvoyé par l'API : `activity_tags`
    // n'est pas documenté dans l'API v3 et peut disparaître d'une réponse à
    // l'autre, contrairement à `workout_type`. À supprimer une fois le format
    // confirmé sur plusieurs comptes.
    this.logger.debug(
      `Strava ${stravaActivityId} : workout_type=${detail.workout_type ?? 'absent'}, ` +
        `activity_tags=${detail.activity_tags ? JSON.stringify(detail.activity_tags) : 'absent'}`,
    );

    const startedAt = new Date(detail.start_date);
    const labels = mapStravaLabels(detail);
    // Séance de qualité : le choix explicite de l'athlète, sinon le workout
    // prescrit, sinon le libellé « Workout » que l'athlète a mis sur Strava.
    const training =
      options.training ??
      (workout?.training === true || labels.includes(ActivityLabel.WORKOUT));
    const lapIntensities = deriveLapIntensities(
      laps.map((lap) => ({
        distanceM: lap.distance,
        durationSec: lap.moving_time,
        avgSpeedMPerSec: lap.average_speed,
      })),
    );

    const sampleCount = streams.time?.data.length ?? 0;
    const startedAtMs = startedAt.getTime();
    const trackPoints = Array.from({ length: sampleCount }, (_, i) => ({
      timestamp: new Date(startedAtMs + (streams.time?.data[i] ?? 0) * 1000),
      elapsedSec: streams.time?.data[i] ?? 0,
      distanceM: streams.distance?.data[i],
      latitude: streams.latlng?.data[i]?.[0],
      longitude: streams.latlng?.data[i]?.[1],
      altitudeM: streams.altitude?.data[i],
      heartRate: roundOrUndefined(streams.heartrate?.data[i]),
      cadence: roundOrUndefined(streams.cadence?.data[i]),
      power: roundOrUndefined(streams.watts?.data[i]),
      speedMPerSec: streams.velocity_smooth?.data[i],
    }));

    // Activité, laps et points en une seule écriture imbriquée, donc dans une
    // transaction : pas d'activité à moitié importée (cf. ActivitiesService).
    let activity: Prisma.ActivityGetPayload<{ include: { laps: true } }>;
    try {
      activity = await this.prisma.activity.create({
        data: {
          athleteId,
          source: ActivitySource.STRAVA,
          fileHash,
          stravaActivityId,
          sport: detail.sport_type,
          labels,
          training,
          startedAt,
          totalDistanceM: detail.distance,
          totalDurationSec: Math.round(detail.elapsed_time),
          avgHeartRate: roundOrUndefined(detail.average_heartrate),
          maxHeartRate: roundOrUndefined(detail.max_heartrate),
          avgCadence: roundOrUndefined(detail.average_cadence),
          avgPower: roundOrUndefined(detail.average_watts),
          totalCalories: roundOrUndefined(detail.calories),
          elevationGainM: detail.total_elevation_gain,
          athleteNote: options.athleteNote,
          difficultyNote: options.difficultyNote,
          workoutId: options.workoutId ?? undefined,
          laps: {
            create: laps.map((lap, position) => ({
              index: lap.lap_index,
              ...lapIntensities[position],
              distanceM: lap.distance,
              durationSec: lap.moving_time,
              startElapsedSec: stravaLapStartSec(
                lap,
                streams.time?.data,
                startedAt,
              ),
              avgPaceSecPerKm: lap.average_speed
                ? 1000 / lap.average_speed
                : undefined,
              avgHeartRate: roundOrUndefined(lap.average_heartrate),
              maxHeartRate: roundOrUndefined(lap.max_heartrate),
              avgCadence: roundOrUndefined(lap.average_cadence),
              avgPower: roundOrUndefined(lap.average_watts),
            })),
          },
          trackPoints: { createMany: { data: trackPoints } },
        },
        include: { laps: true },
      });
    } catch (error) {
      // Synchronisation et import manuel simultanés de la même activité : la
      // contrainte unique départage, le perdant reçoit le 409 habituel.
      if (isUniqueViolation(error)) {
        throw new ConflictException(
          'Cette activité Strava a déjà été importée',
        );
      }
      throw error;
    }

    this.logger.log(
      `Activité Strava importée : id=${activity.id} (strava=${stravaActivityId}), ${activity.laps.length} lap(s), ${sampleCount} point(s) (athlète=${athleteId})`,
    );

    return {
      activityId: activity.id,
      lapsCount: activity.laps.length,
      trackPointsCount: sampleCount,
    };
  }

  // Récupère les zones FC/allure Strava et les recopie sur le profil athlète.
  // En échec silencieux : un token pré-existant peut ne pas avoir le scope
  // profile:read_all (ajouté après coup), ça ne doit pas casser le reste du sync.
  private async syncZones(
    athleteId: string,
    accessToken: string,
  ): Promise<void> {
    try {
      const zones = await this.stravaGet<StravaAthleteZones>(
        '/athlete/zones',
        accessToken,
      );

      await this.usersService.updateAthleteZones(athleteId, {
        // Strava renvoie `max: -1` pour sa zone ouverte (pas `null`/`undefined`,
        // donc `??` ne le rattrape pas) : on retombe sur `z.min` dans ce cas,
        // comme pour la dernière zone. Le endpoint GET /activities/hr-zones
        // reste défensif indépendamment de ce correctif (il ignore toujours la
        // dernière borne du tableau, cf. ActivitiesService.getHeartRateZones).
        heartRateZonesBpm: zones.heart_rate?.zones.map((z) =>
          z.max && z.max > 0 ? z.max : z.min,
        ),
        paceZonesSecPerKm: zones.run?.zones.map((z) =>
          z.max ? 1000 / z.max : 1000 / z.min,
        ),
      });
      this.logger.log(`Zones Strava synchronisées pour l'athlète ${athleteId}`);
    } catch (err) {
      // Un quota épuisé n'a rien à voir avec le scope du token : ne pas
      // aiguiller vers une reconnexion qui n'y changerait rien.
      const hint =
        err instanceof StravaRateLimitedException
          ? 'limite de débit Strava atteinte, nouvel essai au prochain sync'
          : 'reconnexion avec le scope profile:read_all peut être nécessaire';
      this.logger.warn(
        `Sync des zones Strava échouée pour l'athlète ${athleteId} (${hint}) : ${String(err)}`,
      );
    }
  }

  private async getValidAccessToken(athleteId: string): Promise<string> {
    const token = await this.prisma.stravaToken.findUnique({
      where: { athleteId },
    });
    if (!token) {
      throw new NotFoundException(
        'Aucun compte Strava connecté pour cet athlète',
      );
    }

    if (token.expiresAt.getTime() > Date.now() + TOKEN_REFRESH_MARGIN_MS) {
      return this.decryptStoredToken(token.accessToken, athleteId);
    }

    const refreshed = await this.exchangeToken({
      grant_type: 'refresh_token',
      refresh_token: this.decryptStoredToken(token.refreshToken, athleteId),
    });
    await this.prisma.stravaToken.update({
      where: { athleteId },
      data: this.toStoredToken(refreshed),
    });
    this.logger.log(`Token Strava rafraîchi pour l'athlète ${athleteId}`);

    return refreshed.access_token;
  }

  // Un token illisible ne se réparera pas seul : l'athlète doit se reconnecter
  // pour en obtenir un nouveau, chiffré avec la clé actuelle.
  private decryptStoredToken(stored: string, athleteId: string): string {
    try {
      return this.tokenCipher.decrypt(stored);
    } catch (err) {
      if (!(err instanceof StravaTokenDecryptionError)) throw err;
      this.logger.warn(`${err.message} (athlète=${athleteId})`);
      throw new StravaReconnectRequiredException('token illisible');
    }
  }

  private toStoredToken(token: StravaTokenResponse) {
    return {
      accessToken: this.tokenCipher.encrypt(token.access_token),
      refreshToken: this.tokenCipher.encrypt(token.refresh_token),
      expiresAt: new Date(token.expires_at * 1000),
    };
  }

  private async exchangeToken(
    params: Record<string, string>,
  ): Promise<StravaTokenResponse> {
    const response = await fetch(STRAVA_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: this.configService.getOrThrow<string>('STRAVA_CLIENT_ID'),
        client_secret: this.configService.getOrThrow<string>(
          'STRAVA_CLIENT_SECRET',
        ),
        ...params,
      }),
    });

    if (response.status === 429) {
      throw this.rateLimited(response, 'échange de token');
    }
    if (!response.ok) {
      this.logger.error(
        `Échec de l'échange de token Strava : ${response.status} ${await response.text()}`,
      );
      // Strava répond 400 à un refresh token invalide (accès révoqué par
      // l'athlète depuis Strava). Un 401 viserait nos identifiants client :
      // erreur de configuration, qu'une reconnexion ne réparerait pas.
      if (params.grant_type === 'refresh_token' && response.status === 400) {
        throw new StravaReconnectRequiredException('refresh token refusé');
      }
      throw new BadGatewayException(
        "Échec de la communication avec l'API Strava",
      );
    }

    return (await response.json()) as StravaTokenResponse;
  }

  private async stravaGet<T>(path: string, accessToken: string): Promise<T> {
    if (Date.now() < this.rateLimitedUntil) {
      throw new StravaRateLimitedException(new Date(this.rateLimitedUntil));
    }

    const response = await fetch(`${STRAVA_API_BASE}${path}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (response.status === 429) {
      throw this.rateLimited(response, path);
    }
    if (!response.ok) {
      this.logger.error(
        `Échec de l'appel Strava ${path} : ${response.status} ${await response.text()}`,
      );
      // Access token refusé alors qu'il n'est pas expiré : l'athlète a retiré
      // l'accès à Sessionized depuis Strava.
      if (response.status === 401) {
        throw new StravaReconnectRequiredException('accès refusé par Strava');
      }
      throw new BadGatewayException(
        "Échec de la communication avec l'API Strava",
      );
    }

    return (await response.json()) as T;
  }

  // Suspend les appels à l'API Strava jusqu'à la réinitialisation du quota.
  // L'échange de token n'est jamais suspendu : un code OAuth non échangé
  // obligerait l'athlète à refaire toute la connexion.
  private rateLimited(
    response: Response,
    context: string,
  ): StravaRateLimitedException {
    const resetAt = nextRateLimitReset(response.headers, new Date());
    this.rateLimitedUntil = resetAt.getTime();
    this.logger.error(
      `Limite de débit Strava atteinte (${context}) — usage « 15 min,jour » : ` +
        `global ${response.headers.get('x-ratelimit-usage') ?? '?'}/${response.headers.get('x-ratelimit-limit') ?? '?'}, ` +
        `lecture ${response.headers.get('x-readratelimit-usage') ?? '?'}/${response.headers.get('x-readratelimit-limit') ?? '?'} ; ` +
        `appels suspendus jusqu'à ${resetAt.toISOString()}`,
    );
    return new StravaRateLimitedException(resetAt);
  }
}

function roundOrUndefined(value: number | undefined): number | undefined {
  return value != null ? Math.round(value) : undefined;
}

// Libellés multiples de l'application Strava, tels qu'observés dans les réponses
// exposant `activity_tags`.
const STRAVA_TAG_LABELS: Record<string, ActivityLabel> = {
  race: ActivityLabel.RACE,
  longrun: ActivityLabel.LONG_RUN,
  long_run: ActivityLabel.LONG_RUN,
  workout: ActivityLabel.WORKOUT,
  recovery: ActivityLabel.RECOVERY,
};

// `workout_type` de l'API v3 : un entier par sport, sans équivalent de
// « récupération ». 0 et 10 signifient « aucun libellé ».
const STRAVA_WORKOUT_TYPE_LABELS: Record<number, ActivityLabel> = {
  1: ActivityLabel.RACE,
  2: ActivityLabel.LONG_RUN,
  3: ActivityLabel.WORKOUT,
  11: ActivityLabel.RACE,
  12: ActivityLabel.WORKOUT,
};

/**
 * Traduit le type de séance déclaré sur Strava.
 *
 * `activity_tags` est privilégié quand il est présent : c'est le seul des deux
 * champs à porter « Recovery » et à en accepter plusieurs. À défaut, on retombe
 * sur `workout_type`, seul champ documenté de l'API v3.
 */
function mapStravaLabels(activity: StravaSummaryActivity): ActivityLabel[] {
  if (activity.activity_tags?.length) {
    const labels = activity.activity_tags
      .map((tag) => STRAVA_TAG_LABELS[tag.toLowerCase()])
      .filter((label): label is ActivityLabel => label != null);
    return [...new Set(labels)];
  }

  const label =
    activity.workout_type != null
      ? STRAVA_WORKOUT_TYPE_LABELS[activity.workout_type]
      : undefined;
  return label ? [label] : [];
}
