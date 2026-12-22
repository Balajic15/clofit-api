/**
 * Where 3D jobs wait for the dispatcher: BullMQ on Redis. Two queues, so cheap fits never wait behind
 * GPU work: "gpu" (avatars, garment models) and "fit". The job's state for the browser lives in Mongo;
 * Redis only holds "this job id is waiting", its attempts and its backoff.
 */
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import type { ThreeConfig } from '../config.js';
import { PRIORITY, QUEUE_OF, type Job3dKind } from './types.js';

export interface Queue3d {
  /** The BullMQ job id is the Mongo job id, so adding the same job twice is a no-op. */
  add(kind: Job3dKind, jobId: string): Promise<void>;
  close(): Promise<void>;
}

export interface QueuedJob {
  jobId: string;
  kind: Job3dKind;
}

export const ATTEMPTS = 3;
/** Waits before the 2nd and 3rd attempts. */
export const BACKOFF_MS = [10_000, 60_000];

export function backoff(attemptsMade: number): number {
  return BACKOFF_MS[attemptsMade - 1] ?? BACKOFF_MS[BACKOFF_MS.length - 1]!;
}

/** One Redis connection as BullMQ wants it: commands wait for a reconnect instead of failing. */
export function redisConnection(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null, enableReadyCheck: false });
}

export function bullQueue(cfg: Pick<ThreeConfig, 'redisUrl' | 'queuePrefix'>): Queue3d {
  const connection = redisConnection(cfg.redisUrl);
  const queues = {
    gpu: new Queue<QueuedJob>('gpu', { connection, prefix: cfg.queuePrefix }),
    fit: new Queue<QueuedJob>('fit', { connection, prefix: cfg.queuePrefix }),
  };
  return {
    async add(kind, jobId) {
      await queues[QUEUE_OF[kind]].add(
        kind,
        { jobId, kind },
        {
          jobId,
          priority: PRIORITY[kind],
          attempts: ATTEMPTS,
          backoff: { type: 'custom' },
          removeOnComplete: { age: 3600 },
          removeOnFail: { age: 86_400 },
        },
      );
    },
    async close() {
      await Promise.all([queues.gpu.close(), queues.fit.close()]);
      await connection.quit().catch(() => undefined);
    },
  };
}

/** For tests and the offline demo: remembers what was added, runs nothing. */
export function memoryQueue(): Queue3d & { added: QueuedJob[] } {
  const added: QueuedJob[] = [];
  return {
    added,
    async add(kind, jobId) {
      if (!added.some((a) => a.jobId === jobId)) added.push({ kind, jobId });
    },
    async close() {},
  };
}
