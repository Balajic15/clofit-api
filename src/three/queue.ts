/**
 * Where 3D jobs wait for the dispatcher: BullMQ on Redis. One queue per job type, each on its own Redis
 * database when REDIS_URLS lists enough (avatar, garment3d, fit, standby), so no free database runs past
 * its monthly command limit. If a job's own Redis doesn't answer, the job goes on the standby queue,
 * which the dispatcher also reads. The job's state for the browser lives in Mongo; Redis only holds
 * "this job id is waiting", its attempts and its backoff.
 */
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import type { ThreeConfig } from '../config.js';
import { PRIORITY, QUEUES, type Job3dKind, type QueueName } from './types.js';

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
/** How long the API waits for a job's own Redis before using the standby. */
export const ADD_TIMEOUT_MS = 5_000;

export function backoff(attemptsMade: number): number {
  return BACKOFF_MS[attemptsMade - 1] ?? BACKOFF_MS[BACKOFF_MS.length - 1]!;
}

/** Which Redis a queue lives on: queue n uses address n, wrapping round when there are fewer than four. */
export function redisFor(urls: string[], queue: QueueName): string {
  return urls[QUEUES.indexOf(queue) % urls.length]!;
}

/** One Redis connection as BullMQ wants it: commands wait for a reconnect instead of failing. */
export function redisConnection(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null, enableReadyCheck: false });
}

function withTimeout(p: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Redis did not answer in time')), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** Tries the job's own queue; if it fails or hangs, the standby (when there is a separate one). */
export async function addWithStandby(primary: () => Promise<void>, standby: (() => Promise<void>) | null, timeoutMs = ADD_TIMEOUT_MS): Promise<void> {
  try {
    await withTimeout(primary(), timeoutMs);
  } catch (e) {
    if (!standby) throw e;
    await withTimeout(standby(), timeoutMs);
  }
}

export function bullQueue(cfg: Pick<ThreeConfig, 'redisUrls' | 'queuePrefix'>): Queue3d {
  const connections = new Map<string, Redis>();
  const conn = (url: string) => connections.get(url) ?? connections.set(url, redisConnection(url)).get(url)!;
  const queues = Object.fromEntries(QUEUES.map((q) => [q, new Queue<QueuedJob>(q, { connection: conn(redisFor(cfg.redisUrls, q)), prefix: cfg.queuePrefix })])) as Record<
    QueueName,
    Queue<QueuedJob>
  >;
  const put = (q: QueueName, kind: Job3dKind, jobId: string) => async () => {
    await queues[q].add(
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
  };
  return {
    async add(kind, jobId) {
      const separate = redisFor(cfg.redisUrls, 'standby') !== redisFor(cfg.redisUrls, kind);
      await addWithStandby(put(kind, kind, jobId), separate ? put('standby', kind, jobId) : null);
    },
    async close() {
      await Promise.all(Object.values(queues).map((q) => q.close()));
      await Promise.all([...connections.values()].map((c) => c.quit().catch(() => undefined)));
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
