import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { FatigueQueueService, type FatigueJob } from './fatigue-queue.service';
import { PrismaService } from '../prisma/prisma.service';
import { TrainingLoadService } from '../training-load/training-load.service';
import { buildTrainingLoadSeries } from '../training-load/training-load';

jest.mock('bullmq', () => ({
  Queue: jest.fn(() => ({
    on: jest.fn(),
    addBulk: jest.fn(),
    close: jest.fn(),
  })),
}));

const FIRST_DAY = new Date('2026-01-01T08:00:00Z');
const SERIES = buildTrainingLoadSeries(
  new Map([['2026-01-03', 80]]),
  FIRST_DAY,
  new Date('2026-01-20T23:59:59.999Z'),
);

function buildHarness(
  activities: Array<{ id: string; startedAt: Date }>,
  redisUrl: string | undefined = 'redis://localhost:6379',
) {
  const prisma = {
    athleteProfile: {
      findUniqueOrThrow: jest
        .fn()
        .mockResolvedValue({ id: 'ath-1', heartRateZonesBpm: [] }),
    },
    activity: { findMany: jest.fn().mockResolvedValue(activities) },
  };
  const trainingLoad = {
    computeSeries: jest.fn().mockResolvedValue({ series: SERIES }),
  };
  const service = new FatigueQueueService(
    { get: () => redisUrl } as unknown as ConfigService,
    prisma as unknown as PrismaService,
    trainingLoad as unknown as TrainingLoadService,
  );
  const results = (Queue as unknown as jest.Mock).mock.results;
  const queue = results[results.length - 1]?.value as
    { addBulk: jest.Mock; close: jest.Mock } | undefined;
  return { service, prisma, trainingLoad, queue };
}

function sentJobs(addBulk: jest.Mock): FatigueJob[] {
  const calls = addBulk.mock.calls as Array<[Array<{ data: FatigueJob }>]>;
  return calls[0][0].map((job) => job.data);
}

describe('FatigueQueueService', () => {
  beforeEach(() => (Queue as unknown as jest.Mock).mockClear());

  it('envoie pour chaque séance les sept jours qui se terminent à sa date', async () => {
    const { service, trainingLoad, queue } = buildHarness([
      { id: 'act-1', startedAt: new Date('2026-01-03T08:00:00Z') },
      { id: 'act-2', startedAt: new Date('2026-01-15T18:00:00Z') },
    ]);

    await service.enqueue('ath-1', ['act-2', 'act-1']);

    const [first, second] = sentJobs(queue!.addBulk);
    expect(first.activityId).toBe('act-1');
    expect(first.points.map((point) => point.date)).toEqual([
      '2026-01-01',
      '2026-01-02',
      '2026-01-03',
    ]);
    expect(first.points[2].load).toBe(80);
    expect(second.points).toHaveLength(7);
    expect(second.points[0].date).toBe('2026-01-09');
    expect(second.points[6].date).toBe('2026-01-15');
    // Une seule agrégation pour tout le lot.
    expect(trainingLoad.computeSeries).toHaveBeenCalledTimes(1);
  });

  it('ne fait rien sans REDIS_URL', async () => {
    const { service, prisma } = buildHarness([], '');

    await service.enqueue('ath-1', ['act-1']);

    expect(Queue).not.toHaveBeenCalled();
    expect(prisma.activity.findMany).not.toHaveBeenCalled();
  });

  it('ne fait pas échouer l’import quand Redis refuse le job', async () => {
    const { service, queue } = buildHarness([
      { id: 'act-1', startedAt: FIRST_DAY },
    ]);
    queue!.addBulk.mockRejectedValue(new Error('READONLY'));

    await expect(service.enqueue('ath-1', ['act-1'])).resolves.toBeUndefined();
  });

  it('rend la main quand Redis ne répond pas', async () => {
    jest.useFakeTimers();
    try {
      const { service, queue } = buildHarness([
        { id: 'act-1', startedAt: FIRST_DAY },
      ]);
      queue!.addBulk.mockReturnValue(new Promise(() => {}));

      const pending = service.enqueue('ath-1', ['act-1']);
      await jest.advanceTimersByTimeAsync(2000);

      await expect(pending).resolves.toBeUndefined();

      // Même garantie à l'arrêt de l'API.
      queue!.close.mockReturnValue(new Promise(() => {}));
      const closing = service.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(2000);
      await expect(closing).resolves.toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });
});
