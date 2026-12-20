/**
 * Runs try-on jobs in the background. Every server runs one worker on the shared database: a job is
 * claimed with a lease, so exactly one worker runs it; if that server stops or crashes, the lease
 * runs out and another worker (or the same one after a restart) picks the job up again.
 */
import { randomBytes } from 'node:crypto';
import { AiUnavailable, type AiGateway } from '../ai/gateway.js';
import { ProviderError } from '../ai/types.js';
import type { Db, TryOnJobDoc } from '../db.js';
import { readFile } from '../garments/fabrics.js';
import { QUEUE_MAX_MS, RESULT_KEEP_MS, TABLET_IDLE_MS, dropFile, dropInputs, getFile, giveBack, jobError, putFile } from './store.js';

export interface WorkerOptions {
  /** Jobs this server runs at once. */
  concurrency?: number;
  leaseMs?: number;
  pollMs?: number;
  sweepMs?: number;
  /** Waits before the 2nd, 3rd… attempt. */
  backoffMs?: number[];
  now?: () => Date;
}

class Gone extends Error {}

/** A rejected photo, in words for the shopper. */
function rejectionCode(e: ProviderError): string {
  if (e.code === 'ContentModerationError') return 'photo_not_allowed';
  if (e.code === 'ImageLoadError' || e.code === 'InputValidationError') return 'photo_unreadable';
  return 'photo_rejected';
}

export class JobWorker {
  readonly id = `${process.pid}-${randomBytes(4).toString('hex')}`;
  private readonly running = new Map<string, AbortController>();
  private readonly tasks = new Set<Promise<void>>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private stopped = true;
  private ticking = false;
  private readonly concurrency: number;
  private readonly leaseMs: number;
  private readonly backoffMs: number[];
  private readonly now: () => Date;

  constructor(
    private readonly db: Db,
    private readonly ai: AiGateway,
    private readonly opts: WorkerOptions = {},
  ) {
    this.concurrency = opts.concurrency ?? 2;
    this.leaseMs = opts.leaseMs ?? 60_000;
    this.backoffMs = opts.backoffMs ?? [5_000, 30_000];
    this.now = opts.now ?? (() => new Date());
  }

  get busy() {
    return this.running.size;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.timers.push(setInterval(() => this.kick(), this.opts.pollMs ?? 1_000));
    this.timers.push(setInterval(() => void this.sweep().catch((e) => console.error('jobs: sweep failed', (e as Error).message)), this.opts.sweepMs ?? 15_000));
    for (const t of this.timers) t.unref?.();
    this.kick();
  }

  /** Looks for work now (called when a job is added). */
  kick() {
    if (this.stopped || this.ticking) return;
    this.ticking = true;
    void this.fill()
      .catch((e) => console.error('jobs: claim failed', (e as Error).message))
      .finally(() => (this.ticking = false));
  }

  /** Stops claiming, and hands running jobs back to the queue so another server can take them now. */
  async stop() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const c of this.running.values()) c.abort(new Gone('shutting down'));
    await Promise.allSettled([...this.tasks]);
  }

  /** Aborts a job if it is running here (it was cancelled). */
  abortLocal(id: string) {
    this.running.get(id)?.abort(new Gone('cancelled'));
  }

  private async fill() {
    while (!this.stopped && this.running.size < this.concurrency) {
      const job = await this.claim();
      if (!job) return;
      const ctrl = new AbortController();
      this.running.set(job._id.toHexString(), ctrl);
      const task = this.execute(job, ctrl).finally(() => {
        this.running.delete(job._id.toHexString());
        this.tasks.delete(task);
        this.kick();
      });
      this.tasks.add(task);
    }
  }

  private async claim(): Promise<TryOnJobDoc | null> {
    const now = this.now();
    return this.db.tryonJobs.findOneAndUpdate(
      {
        $or: [
          { status: 'queued', runAfter: { $lte: now } },
          // A worker that stopped answering: its lease ran out.
          { status: 'running', leaseUntil: { $lt: now } },
        ],
      },
      {
        $set: { status: 'running', workerId: this.id, leaseUntil: new Date(now.getTime() + this.leaseMs), startedAt: now, updatedAt: now },
        $inc: { attempts: 1 },
      },
      { sort: { createdAt: 1 }, returnDocument: 'after' },
    );
  }

  private async execute(job: TryOnJobDoc, ctrl: AbortController) {
    const mine = { _id: job._id, workerId: this.id, status: 'running' as const };
    // Keep the lease while working; stop if the job was cancelled or taken over.
    const renew = setInterval(() => {
      const now = this.now();
      void this.db.tryonJobs
        .updateOne(mine, { $set: { leaseUntil: new Date(now.getTime() + this.leaseMs) } })
        .then((r) => {
          if (r.matchedCount === 0) ctrl.abort(new Gone('cancelled'));
        })
        .catch(() => undefined);
    }, Math.max(1_000, Math.floor(this.leaseMs / 4)));
    renew.unref?.();
    try {
      if (job.attempts > job.maxAttempts) return await this.fail(job, mine, 'ai_unavailable');
      await this.db.tryonJobs.updateOne(mine, { $set: { stage: job.kind === 'dress' ? 'dressing' : 'modelling', updatedAt: this.now() } });
      const started = Date.now();
      const res = job.kind === 'dress' ? await this.dress(job, ctrl.signal) : await this.model(job, ctrl.signal);
      ctrl.signal.throwIfAborted();
      const now = this.now();
      const fileId = await putFile(this.db, res.out.data, res.out.mime, now);
      const done = await this.db.tryonJobs.updateOne(mine, {
        $set: {
          status: 'done',
          stage: 'done',
          result: { fileId, mime: res.out.mime, provider: res.provider, cost: res.cost },
          finishedAt: now,
          updatedAt: now,
          expireAt: new Date(now.getTime() + (job.tablet ? TABLET_IDLE_MS : RESULT_KEEP_MS)),
        },
        $unset: { leaseUntil: '', error: '' },
      });
      if (done.matchedCount === 0) await dropFile(this.db, fileId); // cancelled meanwhile
      await dropInputs(this.db, job);
      console.log(`jobs: ${job.kind} done by ${res.provider} in ${Math.round((Date.now() - started) / 100) / 10} s (attempt ${job.attempts})`);
    } catch (e) {
      if (ctrl.signal.aborted && ctrl.signal.reason instanceof Gone) {
        if (ctrl.signal.reason.message === 'shutting down') await this.requeue(job, mine, 0);
        return;
      }
      if (e instanceof ProviderError && e.kind === 'rejected') return await this.fail(job, mine, rejectionCode(e));
      if (e instanceof AiUnavailable && e.kind === 'quota') return await this.fail(job, mine, 'ai_busy');
      if (e instanceof Gone || (e as Error)?.name === 'GarmentGone') return await this.fail(job, mine, 'garment_gone');
      if (job.attempts < job.maxAttempts) {
        console.warn(`jobs: ${job.kind} attempt ${job.attempts} failed, will retry: ${(e as Error).message?.slice(0, 120)}`);
        return await this.requeue(job, mine, this.backoffMs[job.attempts - 1] ?? this.backoffMs.at(-1) ?? 5_000);
      }
      console.warn(`jobs: ${job.kind} failed after ${job.attempts} attempts: ${(e as Error).message?.slice(0, 120)}`);
      await this.fail(job, mine, 'ai_unavailable');
    } finally {
      clearInterval(renew);
    }
  }

  private async dress(job: TryOnJobDoc, signal: AbortSignal) {
    const person = job.input.personId ? await getFile(this.db, job.input.personId) : null;
    if (!person) throw Object.assign(new Error('The photo is gone'), { name: 'GarmentGone' });
    let garment: { mime: string; data: Buffer } | null = null;
    let spec = job.input.spec;
    if (job.input.garmentFileId) garment = await getFile(this.db, job.input.garmentFileId);
    else if (job.input.garmentId) {
      const g = await this.db.garments.findOne({ _id: job.input.garmentId });
      if (g?.photoId) garment = await readFile(this.db, g.photoId);
      spec = g?.spec;
    }
    if (!garment || (job.input.garmentId && !spec)) throw Object.assign(new Error('The garment is gone'), { name: 'GarmentGone' });
    return this.ai.dress({ person, garment, spec }, signal);
  }

  private async model(job: TryOnJobDoc, signal: AbortSignal) {
    const cutout = job.input.cutoutId ? await getFile(this.db, job.input.cutoutId) : null;
    if (!cutout) throw Object.assign(new Error('The picture is gone'), { name: 'GarmentGone' });
    return this.ai.model(cutout, signal);
  }

  private async requeue(job: TryOnJobDoc, mine: object, waitMs: number) {
    const now = this.now();
    await this.db.tryonJobs.updateOne(mine, {
      $set: { status: 'queued', stage: waitMs ? 'retrying' : 'waiting', runAfter: new Date(now.getTime() + waitMs), updatedAt: now },
      $unset: { workerId: '', leaseUntil: '' },
      ...(waitMs ? {} : { $inc: { attempts: -1 } }),
    });
  }

  private async fail(job: TryOnJobDoc, mine: object, code: string) {
    const now = this.now();
    const r = await this.db.tryonJobs.updateOne(mine, {
      $set: { status: 'failed', stage: 'done', error: jobError(code), finishedAt: now, updatedAt: now, expireAt: new Date(now.getTime() + (job.tablet ? TABLET_IDLE_MS : RESULT_KEEP_MS)) },
      $unset: { leaseUntil: '' },
    });
    if (r.matchedCount) await giveBack(this.db, job.kind, job.budgetDay);
    await dropInputs(this.db, job);
  }

  /** Deletes expired jobs and their pictures, and gives up on jobs that waited too long. */
  async sweep() {
    const now = this.now();
    const stale = await this.db.tryonJobs.find({ status: 'queued', createdAt: { $lt: new Date(now.getTime() - QUEUE_MAX_MS) } }).limit(100).toArray();
    for (const j of stale) {
      const r = await this.db.tryonJobs.updateOne(
        { _id: j._id, status: 'queued' },
        { $set: { status: 'failed', stage: 'done', error: jobError('ai_busy'), finishedAt: now, updatedAt: now, expireAt: new Date(now.getTime() + (j.tablet ? TABLET_IDLE_MS : RESULT_KEEP_MS)) } },
      );
      if (r.matchedCount) {
        await giveBack(this.db, j.kind, j.budgetDay);
        await dropInputs(this.db, j);
      }
    }
    const expired = await this.db.tryonJobs.find({ expireAt: { $lt: now } }).limit(200).toArray();
    for (const j of expired) {
      this.abortLocal(j._id.toHexString());
      await dropInputs(this.db, j);
      await dropFile(this.db, j.result?.fileId);
      await this.db.tryonJobs.deleteOne({ _id: j._id, expireAt: { $lt: now } });
    }
    // Files whose job is already gone (a crash between steps).
    const orphans = await this.db.tryonFiles.find({ 'metadata.expireAt': { $lt: now } }).limit(200).toArray();
    for (const f of orphans) await dropFile(this.db, f._id);
  }
}
