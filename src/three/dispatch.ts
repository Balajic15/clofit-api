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
import { overBudget } from './budget.js';
import { ATTEMPTS, backoff, redisConnection, redisFor, type Queue3d, type QueuedJob } from './queue.js';
import { dispatched, fail, sweep } from './store.js';
import { CONCURRENCY, QUEUES, type Job3dStatus } from './types.js';
import type { WorkerClient } from './worker-client.js';

export const STALL_MS = 180_000;
const ENDED: Job3dStatus[] = ['done', 'failed', 'cancelled'];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Dispatcher {
  private readonly pollMs: number;
  private readonly stallMs: number;
  private readonly now: () => Date;

  constructor(
    private readonly db: Db,
    private readonly worker: WorkerClient,
    private readonly cfg: Pick<ThreeConfig, 'capUsd' | 'usdPerSecond'>,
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
    await dispatched(this.db, id, this.now());
    try {
      await this.worker.run({ jobId, kind: job.kind });
    } catch (e) {
      return this.retryOrGiveUp(id, attempt, maxAttempts, e);
    }
    for (;;) {
      await sleep(this.pollMs);
      const now = await this.db.jobs3d.findOne({ _id: id }, { projection: { status: 1, lastProgressAt: 1 } });
      if (!now || ENDED.includes(now.status)) return;
      if (this.now().getTime() - now.lastProgressAt.getTime() > this.stallMs) {
        return this.retryOrGiveUp(id, attempt, maxAttempts, new Error('stalled: no progress from the worker'));
      }
    }
  }

  private async retryOrGiveUp(id: ObjectId, attempt: number, maxAttempts: number, e: unknown): Promise<void> {
    if (attempt < maxAttempts) throw e instanceof Error ? e : new Error(String(e));
    console.warn(`dispatch: job ${id.toHexString()} gave up after ${attempt} attempts: ${safeError(e)}`);
    await fail(this.db, id, { code: 'worker_unavailable', message: 'The 3D service did not answer. Please try again later.' }, 0, this.now(), this.cfg);
  }
}

/** Queued jobs that never reached Redis (both their Redis and the standby were down): add them again. */
export async function requeue(db: Db, queue: Queue3d, now: Date, olderThanMs = 2 * 60_000): Promise<number> {
  const stuck = await db.jobs3d
    .find({ status: 'queued', attempts: 0, createdAt: { $lt: new Date(now.getTime() - olderThanMs) } }, { projection: { _id: 1, kind: 1 } })
    .limit(50)
    .toArray();
  for (const j of stuck) await queue.add(j.kind, j._id.toHexString());
  return stuck.length;
}

/** Runs the BullMQ workers (one per queue) plus the 10-minute sweep and requeue. */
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

  const tick = async () => {
    try {
      const swept = await sweep(db, new Date());
      const again = await requeue(db, queue, new Date());
      if (swept || again) console.log(`dispatch: swept ${swept} expired, requeued ${again}`);
    } catch (e) {
      console.error(`dispatch: housekeeping: ${safeError(e)}`);
    }
  };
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
