/**
 * The dispatcher: a process of its own (src/dispatch.ts), apart from the API. It takes 3D jobs from the
 * BullMQ queues, hands each to the GPU worker, and waits until the worker's callbacks (which reach the
 * API) mark the job done, failed or cancelled in Mongo. A worker that can't be reached, or goes silent
 * for STALL_MS, makes BullMQ retry the job (3 attempts, 10 s then 60 s apart); after the last attempt
 * the job fails with words for the shopper. The GPU never waits on this process: it only dispatches.
 */
import { ObjectId } from 'mongodb';
import { Worker } from 'bullmq';
import type { ThreeConfig } from '../config.js';
import type { Db } from '../db.js';
import { safeError } from '../http.js';
import { nextDay, overBudget, overDaily } from './budget.js';
import { ATTEMPTS, backoff, redisConnection, redisFor, type Queue3d, type QueuedJob } from './queue.js';
import { dispatched, fail, holdDispatch, sweep } from './store.js';
import { CONCURRENCY, QUEUES, type Job3dStatus } from './types.js';
import type { WorkerClient } from './worker-client.js';

export const STALL_MS = 180_000;
/** A job that has been dispatched but heard nothing for this long has lost its dispatcher (restarts, crashes). */
export const REAP_MS = 20 * 60_000;
const ENDED: Job3dStatus[] = ['done', 'failed', 'cancelled'];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Dispatcher {
  private readonly pollMs: number;
  private readonly stallMs: number;
  private readonly now: () => Date;

  constructor(
    private readonly db: Db,
    private readonly worker: WorkerClient,
    private readonly cfg: Pick<ThreeConfig, 'capUsd' | 'usdPerSecond'> & Partial<Pick<ThreeConfig, 'dailyGpuSeconds'>>,
    opts: { pollMs?: number; stallMs?: number; now?: () => Date } = {},
  ) {
    this.pollMs = opts.pollMs ?? 2_000;
    this.stallMs = opts.stallMs ?? STALL_MS;
    this.now = opts.now ?? (() => new Date());
  }

  /** One attempt. Resolves when the job has ended; throws to make BullMQ try again later. */
  async handle(jobId: string, attempt: number, maxAttempts: number): Promise<void> {
    if (!ObjectId.isValid(jobId)) return;
    const id = new ObjectId(jobId);
    const job = await this.db.jobs3d.findOne({ _id: id });
    if (!job || ENDED.includes(job.status)) return;
    if (job.kind !== 'fit' && (await overBudget(this.db, this.cfg.capUsd, this.now()))) {
      await fail(this.db, id, { code: 'budget', message: 'This month’s 3D allowance is used up. You can still try it on as a picture.' }, 0, this.now(), this.cfg);
      return;
    }
    if (job.kind !== 'fit' && (await overDaily(this.db, this.cfg.dailyGpuSeconds ?? 0, this.now()))) {
      if (job.kind === 'avatar') {
        await fail(this.db, id, { code: 'daily_limit', message: 'Today’s free 3D allowance is used up. Please try again tomorrow, or try it on as a picture.' }, 0, this.now(), this.cfg);
      } else {
        // A shop's garment model isn't urgent: it waits for tomorrow's allowance (requeue picks it up).
        await this.db.jobs3d.updateOne({ _id: id, status: 'queued' }, { $set: { notBefore: nextDay(this.now()), stage: 'Waiting for tomorrow', updatedAt: this.now() } });
      }
      return;
    }
    const leaseMs = this.stallMs + 2 * this.pollMs;
    if (!(await dispatched(this.db, id, this.now(), leaseMs))) return; // another copy of this job is running it
    try {
      await this.worker.run({ jobId, kind: job.kind });
    } catch (e) {
      return this.retryOrGiveUp(id, attempt, maxAttempts, e);
    }
    for (;;) {
      await sleep(this.pollMs);
      const now = await this.db.jobs3d.findOne({ _id: id }, { projection: { status: 1, lastProgressAt: 1 } });
      if (!now || ENDED.includes(now.status)) return;
      await holdDispatch(this.db, id, this.now(), leaseMs);
      if (this.now().getTime() - now.lastProgressAt.getTime() > this.stallMs) {
        return this.retryOrGiveUp(id, attempt, maxAttempts, new Error('stalled: no progress from the worker'));
      }
    }
  }

  private async retryOrGiveUp(id: ObjectId, attempt: number, maxAttempts: number, e: unknown): Promise<void> {
    if (attempt < maxAttempts) {
      await holdDispatch(this.db, id, this.now(), 0);
      throw e instanceof Error ? e : new Error(String(e));
    }
    console.warn(`dispatch: job ${id.toHexString()} gave up after ${attempt} attempts: ${safeError(e)}`);
    await fail(this.db, id, { code: 'worker_unavailable', message: 'The 3D service did not answer. Please try again later.' }, 0, this.now(), this.cfg);
  }
}

/**
 * Queued jobs that never reached Redis (both their Redis and the standby were down), or garment models
 * that waited for a new day's GPU allowance: add them again.
 */
export async function requeue(db: Db, queue: Queue3d, now: Date, olderThanMs = 2 * 60_000): Promise<number> {
  const stuck = await db.jobs3d
    .find(
      {
        status: 'queued',
        attempts: 0,
        createdAt: { $lt: new Date(now.getTime() - olderThanMs) },
        $or: [{ notBefore: { $exists: false } }, { notBefore: { $lte: now } }],
      },
      { projection: { _id: 1, kind: 1 } },
    )
    .limit(50)
    .toArray();
  for (const j of stuck) await queue.add(j.kind, j._id.toHexString());
  return stuck.length;
}

/** Fails dispatched jobs no dispatcher holds any more that have heard nothing for olderThanMs. */
export async function reap(db: Db, cfg: Pick<ThreeConfig, 'capUsd' | 'usdPerSecond'>, now: Date, olderThanMs = REAP_MS): Promise<number> {
  const lost = await db.jobs3d
    .find(
      {
        status: { $in: ['queued', 'running'] },
        attempts: { $gt: 0 },
        lastProgressAt: { $lt: new Date(now.getTime() - olderThanMs) },
        $or: [{ dispatchUntil: { $exists: false } }, { dispatchUntil: { $lt: now } }],
      },
      { projection: { _id: 1 } },
    )
    .limit(100)
    .toArray();
  for (const j of lost) await fail(db, j._id, { code: 'worker_unavailable', message: 'The 3D service did not answer. Please try again later.' }, 0, now, cfg);
  return lost.length;
}

/**
 * Every 10 minutes: delete expired avatars and fits (also with 3D switched off: photos must not outlive
 * their time), fail jobs that lost their dispatcher, and, with 3D on, queue again jobs that never reached Redis.
 */
export async function housekeeping(db: Db, queue: Queue3d | null, cfg: Pick<ThreeConfig, 'capUsd' | 'usdPerSecond'>, now: Date): Promise<void> {
  try {
    const swept = await sweep(db, now);
    const reaped = await reap(db, cfg, now);
    const again = queue ? await requeue(db, queue, now) : 0;
    if (swept || reaped || again) console.log(`dispatch: swept ${swept} expired, failed ${reaped} lost, requeued ${again}`);
  } catch (e) {
    console.error(`dispatch: housekeeping: ${safeError(e)}`);
  }
}

/** Runs the BullMQ workers (one per queue) plus the 10-minute housekeeping. */
export function startDispatch(db: Db, cfg: ThreeConfig, d: Dispatcher, queue: Queue3d): { close(): Promise<void> } {
  const connections = new Map<string, ReturnType<typeof redisConnection>>();
  const conn = (url: string) => connections.get(url) ?? connections.set(url, redisConnection(url)).get(url)!;
  const workers = QUEUES.map(
    (q) =>
      new Worker<QueuedJob>(q, async (job) => d.handle(job.data.jobId, job.attemptsMade + 1, job.opts.attempts ?? ATTEMPTS), {
        connection: conn(redisFor(cfg.redisUrls, q)),
        prefix: cfg.queuePrefix,
        concurrency: CONCURRENCY[q],
        settings: { backoffStrategy: (attemptsMade: number) => backoff(attemptsMade) },
        // Few idle Redis commands: free Redis plans count every one.
        drainDelay: 30,
        stalledInterval: 300_000,
      }),
  );
  for (const w of workers) w.on('error', (e) => console.error(`dispatch: queue ${w.name}: ${safeError(e)}`));

  const tick = () => housekeeping(db, queue, cfg, new Date());
  void tick();
  const timer = setInterval(() => void tick(), 10 * 60_000);
  return {
    async close() {
      clearInterval(timer);
      await Promise.all(workers.map((w) => w.close()));
      await Promise.all([...connections.values()].map((c) => c.quit().catch(() => undefined)));
    },
  };
}
