import { BadRequestException, ConflictException } from '@nestjs/common';
import { ActivitiesService } from './activities.service';
import { PrismaService } from '../prisma/prisma.service';
import { UsersService } from '../users/users.service';
import { FatigueQueueService } from '../fatigue/fatigue-queue.service';
import {
  ActivitySource,
  LapIntensity,
  LapIntensitySource,
  Role,
} from '../../generated/prisma/enums';
import { Prisma } from '../../generated/prisma/client';

type InsertedRow = Record<string, unknown>;

// Les mocks Jest ne sont pas typés : on décrit ici la forme réellement attendue
// des arguments de `createMany` / `update` pour pouvoir les inspecter sans `any`.
function insertedRows(mock: jest.Mock): InsertedRow[] {
  const calls = mock.mock.calls as Array<[{ data: InsertedRow[] }]>;
  return calls[0][0].data;
}

function updatedFields(mock: jest.Mock): InsertedRow {
  const calls = mock.mock.calls as Array<[{ data: InsertedRow }]>;
  return calls[0][0].data;
}

const STARTED_AT = new Date('2026-08-28T16:22:26.000Z');

const FIT_FILE = {
  buffer: Buffer.from('contenu-fit'),
  originalname: 'seance.fit',
} as Express.Multer.File;

// Séance piste vue par la montre : le .fit porte l'intensité des laps et les
// métriques de foulée, que l'API Strava ne renvoie pas.
function buildParsedFit(overrides: Record<string, unknown> = {}) {
  return {
    sessions: [
      {
        start_time: STARTED_AT.toISOString(),
        sub_sport: 'track',
        total_ascent: 12,
        total_descent: 14,
        avg_power: 333,
        total_calories: 999,
      },
    ],
    laps: [
      {
        start_time: STARTED_AT.toISOString(),
        intensity: 'active',
        total_distance: 400,
        total_elapsed_time: 78,
        avg_speed: 5.13,
        avg_heart_rate: 164,
        avg_stance_time: 210,
        avg_step_length: 1420,
      },
      {
        start_time: new Date(STARTED_AT.getTime() + 78_000).toISOString(),
        intensity: 'recovery',
        total_distance: 32.5,
        total_elapsed_time: 120,
        avg_speed: 0.27,
        avg_heart_rate: 143,
      },
    ],
    records: [],
    ...overrides,
  };
}

function buildStravaActivity(overrides: Record<string, unknown> = {}) {
  return {
    id: 'act-1',
    athleteId: 'ath-1',
    source: ActivitySource.STRAVA,
    startedAt: STARTED_AT,
    fitFileData: null,
    subSport: null,
    elevationGainM: 0,
    elevationLossM: null,
    avgPower: null,
    totalCalories: 507,
    ...overrides,
  };
}

function buildHarness(
  activityOverrides: Record<string, unknown> = {},
  parsedOverrides: Record<string, unknown> = {},
) {
  const prisma = {
    activity: {
      findUnique: jest
        .fn()
        .mockResolvedValue(buildStravaActivity(activityOverrides)),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockReturnValue('update-op'),
      create: jest.fn(),
    },
    workout: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    lap: {
      deleteMany: jest.fn().mockReturnValue('lap-delete-op'),
      createMany: jest.fn().mockReturnValue('lap-create-op'),
    },
    athleteProfile: { findUnique: jest.fn() },
    $transaction: jest.fn().mockResolvedValue([]),
  };
  const usersService = {
    getAthleteProfile: jest.fn().mockResolvedValue({ id: 'ath-1' }),
    getCoachProfile: jest.fn(),
  };

  const service = new ActivitiesService(
    prisma as unknown as PrismaService,
    usersService as unknown as UsersService,
    { enqueue: jest.fn() } as unknown as FatigueQueueService,
  );
  Object.defineProperty(service, 'fitParser', {
    value: {
      parseAsync: jest.fn().mockResolvedValue(buildParsedFit(parsedOverrides)),
    },
  });

  return { service, prisma, usersService };
}

describe('ActivitiesService.attachFitFile', () => {
  it('remplace les laps par ceux du .fit, intensité native comprise', async () => {
    const { service, prisma } = buildHarness();

    const result = await service.attachFitFile('user-1', 'act-1', FIT_FILE);

    expect(prisma.lap.deleteMany).toHaveBeenCalledWith({
      where: { activityId: 'act-1' },
    });
    const laps = insertedRows(prisma.lap.createMany);
    expect(laps).toHaveLength(2);
    expect(laps[0]).toMatchObject({
      activityId: 'act-1',
      index: 0,
      intensity: LapIntensity.ACTIVE,
      // Ce .fit de test déclare l'intensité : elle vient de la montre.
      intensitySource: LapIntensitySource.DEVICE,
      distanceM: 400,
      avgStanceTimeMs: 210,
      avgStepLengthMm: 1420,
    });
    expect(laps[1]).toMatchObject({
      index: 1,
      intensity: LapIntensity.RECOVERY,
      intensitySource: LapIntensitySource.DEVICE,
    });
    expect(result.lapsCount).toBe(2);
  });

  it('situe chaque lap sur la trace, depuis le départ de la session du .fit', async () => {
    // Strava date l'activité 8 s après la montre : le premier lap doit tout de
    // même tomber à zéro, comme les points de mesure de Strava.
    const { service, prisma } = buildHarness({
      startedAt: new Date(STARTED_AT.getTime() + 8_000),
    });

    await service.attachFitFile('user-1', 'act-1', FIT_FILE);

    expect(insertedRows(prisma.lap.createMany)).toMatchObject([
      { startElapsedSec: 0 },
      { startElapsedSec: 78 },
    ]);
  });

  it("estime l'intensité quand le .fit ne la déclare pas", async () => {
    // Cas des montres Coros : aucun lap ne porte le champ `intensity`.
    const { service, prisma } = buildHarness(
      {},
      {
        laps: [
          { total_distance: 400, total_elapsed_time: 78, avg_speed: 5.13 },
          { total_distance: 33, total_elapsed_time: 120, avg_speed: 0.27 },
          { total_distance: 400, total_elapsed_time: 79, avg_speed: 5.07 },
          { total_distance: 34, total_elapsed_time: 101, avg_speed: 0.38 },
        ],
      },
    );

    await service.attachFitFile('user-1', 'act-1', FIT_FILE);

    expect(insertedRows(prisma.lap.createMany)).toMatchObject([
      {
        intensity: LapIntensity.INTERVAL,
        intensitySource: LapIntensitySource.DERIVED,
      },
      {
        intensity: LapIntensity.RECOVERY,
        intensitySource: LapIntensitySource.DERIVED,
      },
      {
        intensity: LapIntensity.INTERVAL,
        intensitySource: LapIntensitySource.DERIVED,
      },
      {
        intensity: LapIntensity.RECOVERY,
        intensitySource: LapIntensitySource.DERIVED,
      },
    ]);
  });

  it("ne touche à aucune autre donnée de l'activité", async () => {
    const { service, prisma } = buildHarness();

    await service.attachFitFile('user-1', 'act-1', FIT_FILE);

    // Strava reste la source de tout le reste : le .fit ne doit écrire que
    // lui-même, jamais le dénivelé, les calories ou le sous-sport qu'il porte
    // pourtant aussi.
    expect(Object.keys(updatedFields(prisma.activity.update)).sort()).toEqual([
      'fitFileData',
      'fitFileHash',
    ]);
  });

  it('refuse un .fit qui correspond à une autre séance', async () => {
    const { service } = buildHarness(
      {},
      {
        sessions: [
          { start_time: new Date('2026-08-28T18:00:00.000Z').toISOString() },
        ],
      },
    );

    await expect(
      service.attachFitFile('user-1', 'act-1', FIT_FILE),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('tolère le décalage de quelques secondes introduit par Strava', async () => {
    const { service, prisma } = buildHarness(
      {},
      {
        sessions: [
          { start_time: new Date(STARTED_AT.getTime() - 8_000).toISOString() },
        ],
      },
    );

    await service.attachFitFile('user-1', 'act-1', FIT_FILE);

    expect(prisma.lap.createMany).toHaveBeenCalled();
  });

  it('refuse un .fit qui ne contient aucun tour', async () => {
    const { service, prisma } = buildHarness({}, { laps: [] });

    await expect(
      service.attachFitFile('user-1', 'act-1', FIT_FILE),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuse une activité qui a déjà un .fit', async () => {
    const { service } = buildHarness({ fitFileData: new Uint8Array([1, 2]) });

    await expect(
      service.attachFitFile('user-1', 'act-1', FIT_FILE),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('refuse un .fit déjà importé comme activité à part entière', async () => {
    const { service, prisma } = buildHarness();
    prisma.activity.findFirst.mockResolvedValue({ id: 'act-doublon' });

    await expect(
      service.attachFitFile('user-1', 'act-1', FIT_FILE),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuse une requête sans fichier', async () => {
    const { service } = buildHarness();

    await expect(
      service.attachFitFile('user-1', 'act-1', undefined),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ActivitiesService.getFatigue', () => {
  const fatigueAssessment = {
    activityId: 'act-1',
    status: 'WARNING',
    reasons: ['LOAD_SPIKE'],
  };

  it('renvoie l’analyse écrite par le worker', async () => {
    const { service } = buildHarness({ fatigueAssessment });

    await expect(
      service.getFatigue('user-1', Role.ATHLETE, 'act-1'),
    ).resolves.toEqual({ analyzed: true, ...fatigueAssessment });
  });

  it('signale une séance pas encore analysée sans lever d’erreur', async () => {
    const { service } = buildHarness({ fatigueAssessment: null });

    await expect(
      service.getFatigue('user-1', Role.ATHLETE, 'act-1'),
    ).resolves.toEqual({ analyzed: false, activityId: 'act-1' });
  });

  it('refuse l’activité d’un autre athlète', async () => {
    const { service } = buildHarness({
      athleteId: 'ath-2',
      fatigueAssessment,
    });

    await expect(
      service.getFatigue('user-1', Role.ATHLETE, 'act-1'),
    ).rejects.toThrow('Cette activité ne vous appartient pas');
  });

  it('réserve l’accès coach au coach de l’athlète', async () => {
    const { service, prisma, usersService } = buildHarness({
      fatigueAssessment,
    });
    usersService.getCoachProfile.mockResolvedValue({ id: 'coach-1' });

    prisma.athleteProfile.findUnique.mockResolvedValue({ coachId: 'coach-1' });
    await expect(
      service.getFatigue('user-coach', Role.COACH, 'act-1'),
    ).resolves.toMatchObject({ analyzed: true });

    prisma.athleteProfile.findUnique.mockResolvedValue({ coachId: 'coach-2' });
    await expect(
      service.getFatigue('user-coach', Role.COACH, 'act-1'),
    ).rejects.toThrow('Cette activité ne vous appartient pas');
  });

  it('renvoie une 404 pour une activité inconnue', async () => {
    const { service, prisma } = buildHarness();
    prisma.activity.findUnique.mockResolvedValue(null);

    await expect(
      service.getFatigue('user-1', Role.ATHLETE, 'inconnue'),
    ).rejects.toThrow('Activité introuvable');
  });
});

describe('ActivitiesService.upload', () => {
  const uniqueViolation = () =>
    new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed on the fields: (`athleteId`,`fileHash`)',
      { code: 'P2002', clientVersion: 'test' },
    );

  it('écrit activité, laps et points en une seule écriture imbriquée', async () => {
    const { service, prisma } = buildHarness();
    prisma.activity.findUnique.mockResolvedValue(null);
    prisma.activity.create.mockResolvedValue({
      ...buildStravaActivity({ source: ActivitySource.FIT }),
      laps: [],
    });

    await service.upload('user-1', FIT_FILE, {});

    const calls = prisma.activity.create.mock.calls as Array<
      [{ data: { trackPoints?: unknown; laps?: unknown } }]
    >;
    expect(calls).toHaveLength(1);
    expect(calls[0][0].data.trackPoints).toEqual({ createMany: { data: [] } });
    expect(calls[0][0].data.laps).toBeDefined();
  });

  it('situe chaque lap sur la trace, dans le repère des points de mesure', async () => {
    const { service, prisma } = buildHarness();
    prisma.activity.findUnique.mockResolvedValue(null);
    prisma.activity.create.mockResolvedValue({
      ...buildStravaActivity({ source: ActivitySource.FIT }),
      laps: [],
    });

    await service.upload('user-1', FIT_FILE, {});

    const calls = prisma.activity.create.mock.calls as Array<
      [{ data: { laps: { create: InsertedRow[] } } }]
    >;
    expect(calls[0][0].data.laps.create).toMatchObject([
      { startElapsedSec: 0 },
      { startElapsedSec: 78 },
    ]);
  });

  it('doublon simultané : la contrainte unique donne un 409, pas un 500', async () => {
    const { service, prisma } = buildHarness();
    // Les deux requêtes ont passé la vérification : aucune activité trouvée…
    prisma.activity.findUnique.mockResolvedValue(null);
    // …et c'est la base qui refuse la seconde.
    prisma.activity.create.mockRejectedValue(uniqueViolation());

    const attempt = service.upload('user-1', FIT_FILE, {});
    await expect(attempt).rejects.toBeInstanceOf(ConflictException);
    await expect(attempt).rejects.toThrow('Cette activité a déjà été importée');
  });

  it('une autre erreur de base reste une erreur', async () => {
    const { service, prisma } = buildHarness();
    prisma.activity.findUnique.mockResolvedValue(null);
    prisma.activity.create.mockRejectedValue(new Error('connexion perdue'));

    await expect(service.upload('user-1', FIT_FILE, {})).rejects.toThrow(
      'connexion perdue',
    );
  });
});

describe('ActivitiesService — flag training', () => {
  // Workout prescrit à l'athlète du harnais ('ath-1'), libre de toute activité.
  const workout = (training: boolean) => ({
    id: 'w-1',
    training,
    plan: { athleteId: 'ath-1' },
  });

  function createdFields(mock: jest.Mock): InsertedRow {
    const calls = mock.mock.calls as Array<[{ data: InsertedRow }]>;
    return calls[0][0].data;
  }

  describe('upload', () => {
    function uploadHarness() {
      const harness = buildHarness();
      // Ni doublon de fichier, ni activité déjà liée au workout.
      harness.prisma.activity.findUnique.mockResolvedValue(null);
      harness.prisma.activity.create.mockResolvedValue({
        ...buildStravaActivity({ source: ActivitySource.FIT }),
        laps: [],
      });
      return harness;
    }

    it('sans workout ni choix explicite : pas une séance de qualité', async () => {
      const { service, prisma } = uploadHarness();

      await service.upload('user-1', FIT_FILE, {});

      expect(createdFields(prisma.activity.create).training).toBe(false);
    });

    it('hérite du flag du workout prescrit', async () => {
      const { service, prisma } = uploadHarness();
      prisma.workout.findUnique.mockResolvedValue(workout(true));

      await service.upload('user-1', FIT_FILE, { workoutId: 'w-1' });

      expect(createdFields(prisma.activity.create).training).toBe(true);
    });

    it("le choix explicite de l'athlète l'emporte sur le workout", async () => {
      const { service, prisma } = uploadHarness();
      prisma.workout.findUnique.mockResolvedValue(workout(true));

      await service.upload('user-1', FIT_FILE, {
        workoutId: 'w-1',
        training: false,
      });

      expect(createdFields(prisma.activity.create).training).toBe(false);
    });
  });

  describe('update', () => {
    function updateHarness(activityOverrides: Record<string, unknown> = {}) {
      const harness = buildHarness();
      harness.prisma.activity.findUnique
        // getOwnedActivity
        .mockResolvedValueOnce(buildStravaActivity(activityOverrides))
        // assertWorkoutIsAssignable : le workout n'est lié à aucune activité
        .mockResolvedValueOnce(null);
      harness.prisma.activity.update.mockResolvedValue({
        ...buildStravaActivity(activityOverrides),
        laps: [],
      });
      return harness;
    }

    it('lier un workout training marque l’activité', async () => {
      const { service, prisma } = updateHarness();
      prisma.workout.findUnique.mockResolvedValue(workout(true));

      await service.update('user-1', 'act-1', { workoutId: 'w-1' });

      expect(updatedFields(prisma.activity.update).training).toBe(true);
    });

    it('lier un workout ordinaire ne retire pas le flag', async () => {
      const { service, prisma } = updateHarness({ training: true });
      prisma.workout.findUnique.mockResolvedValue(workout(false));

      await service.update('user-1', 'act-1', { workoutId: 'w-1' });

      expect(updatedFields(prisma.activity.update).training).toBeUndefined();
    });

    it('le choix explicite l’emporte sur le workout lié dans la même requête', async () => {
      const { service, prisma } = updateHarness();
      prisma.workout.findUnique.mockResolvedValue(workout(true));

      await service.update('user-1', 'act-1', {
        workoutId: 'w-1',
        training: false,
      });

      expect(updatedFields(prisma.activity.update).training).toBe(false);
    });

    it('sans workout, seul le flag change', async () => {
      const { service, prisma } = updateHarness();

      await service.update('user-1', 'act-1', { training: true });

      expect(prisma.workout.findUnique).not.toHaveBeenCalled();
      expect(updatedFields(prisma.activity.update)).toMatchObject({
        training: true,
        workoutId: undefined,
      });
    });
  });

  describe('findAll', () => {
    function listedWhere(mock: jest.Mock): InsertedRow {
      const calls = mock.mock.calls as Array<[{ where: InsertedRow }]>;
      return calls[0][0].where;
    }

    it('filtre sur les séances de qualité', async () => {
      const { service, prisma } = buildHarness();

      await service.findAll('user-1', Role.ATHLETE, { training: true });

      expect(listedWhere(prisma.activity.findMany)).toEqual({
        athleteId: 'ath-1',
        training: true,
      });
    });

    it('sans paramètre, ne filtre pas', async () => {
      const { service, prisma } = buildHarness();

      await service.findAll('user-1', Role.ATHLETE, {});

      expect(listedWhere(prisma.activity.findMany).training).toBeUndefined();
    });
  });
});
