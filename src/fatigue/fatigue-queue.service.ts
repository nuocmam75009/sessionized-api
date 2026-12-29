import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { TrainingLoadService } from '../training-load/training-load.service';
import type { TrainingLoadPoint } from '../training-load/training-load';

// Contrat partagé avec fatigue-worker/app/worker.py : nom de file et forme du
// job doivent changer des deux côtés en même temps.
const FATIGUE_QUEUE = 'fatigue';
const HISTORY_DAYS = 7;

export interface FatigueJob {
  activityId: string;
  // Sept derniers jours au plus, le dernier étant celui de la séance.
  points: Array<
    Pick<TrainingLoadPoint, 'date' | 'load' | 'ctl' | 'atl' | 'settled'>
  >;
}

// BullMQ attend indéfiniment un Redis injoignable : au-delà, on rend la main
// plutôt que de bloquer l'import de l'athlète ou l'arrêt de l'API.
const REDIS_TIMEOUT_MS = 2000;

/**
 * Dépose les analyses de fatigue dans Redis ; le worker Python les exécute et
 * écrit FatigueAssessment.
 *
 * Le job transporte les charges déjà calculées : le barème reste dans
 * training-load.ts seulement, et une nouvelle tentative rejoue exactement les
 * mêmes données.
 */
@Injectable()
export class FatigueQueueService implements OnModuleDestroy {
  private readonly logger = new Logger(FatigueQueueService.name);
  private readonly queue: Queue<FatigueJob> | null;

  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly trainingLoad: TrainingLoadService,
  ) {
    const url = config.get<string>('REDIS_URL')?.trim();
    if (!url) {
      this.logger.warn('REDIS_URL absent : analyses de fatigue désactivées');
      this.queue = null;
      return;
    }

    this.queue = new Queue<FatigueJob>(FATIGUE_QUEUE, {
      connection: { url },
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: true,
        removeOnFail: { count: 500 },
      },
    });
    // Sans écouteur, une erreur de connexion ferait tomber le process.
    this.queue.on('error', (error) =>
      this.logger.warn(`Redis : ${error.message || error.name}`),
    );
  }

  /**
   * Ne lève jamais : l'import est déjà en base, l'échec de l'analyse ne doit
   * pas le faire passer pour raté.
   */
  async enqueue(
    athleteId: string,
    activityIds: readonly string[],
  ): Promise<void> {
    if (!this.queue || activityIds.length === 0) return;

    try {
      const jobs = await this.buildJobs(athleteId, activityIds);
      await withTimeout(
        this.queue.addBulk(jobs.map((data) => ({ name: 'analyze', data }))),
        REDIS_TIMEOUT_MS,
      );
    } catch (error) {
      this.logger.error(
        `Analyse de fatigue non déposée (athlète=${athleteId}, activités=${activityIds.join(', ')}) : ${String(error)}`,
      );
    }
  }

  async onModuleDestroy() {
    if (!this.queue) return;
    try {
      await withTimeout(this.queue.close(), REDIS_TIMEOUT_MS);
    } catch (error) {
      this.logger.warn(`Fermeture de la file forcée : ${String(error)}`);
    }
  }

  private async buildJobs(
    athleteId: string,
    activityIds: readonly string[],
  ): Promise<FatigueJob[]> {
    const [athlete, activities] = await Promise.all([
      this.prisma.athleteProfile.findUniqueOrThrow({
        where: { id: athleteId },
        select: { id: true, heartRateZonesBpm: true },
      }),
      this.prisma.activity.findMany({
        where: { id: { in: [...activityIds] }, athleteId },
        select: { id: true, startedAt: true },
        orderBy: { startedAt: 'asc' },
      }),
    ]);
    if (activities.length === 0) return [];

    const lastStartedAt = activities[activities.length - 1].startedAt;
    const endOfLastDay = new Date(lastStartedAt);
    endOfLastDay.setUTCHours(23, 59, 59, 999);
    const computed = await this.trainingLoad.computeSeries(
      athlete,
      endOfLastDay,
    );
    const series = computed?.series ?? [];

    return activities.map(({ id, startedAt }) => {
      const day = startedAt.toISOString().slice(0, 10);
      const end = series.findIndex((point) => point.date === day) + 1;
      return {
        activityId: id,
        points: series
          .slice(Math.max(0, end - HISTORY_DAYS), end)
          .map(({ date, load, ctl, atl, settled }) => ({
            date,
            load,
            ctl,
            atl,
            settled,
          })),
      };
    });
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Redis ne répond pas après ${ms} ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
