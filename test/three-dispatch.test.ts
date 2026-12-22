import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectDb, type Db } from '../src/db.js';
import { addGpu } from '../src/three/budget.js';
import { Dispatcher, housekeeping, reap, requeue } from '../src/three/dispatch.js';
import { memoryQueue } from '../src/three/queue.js';
import { verifyRequest } from '../src/three/sign.js';
import { AVATAR_KEEP_MS, avatarKey, cancel, createOrReuse, dispatched, finish, garmentKey, progress } from '../src/three/store.js';
import { httpWorker, type WorkerClient } from '../src/three/worker-client.js';

const CFG = { capUsd: 25, usdPerSecond: 0.000222 };
const GLB = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(20)]);
let mongo: MongoMemoryServer;
let db: Db;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  db = await connectDb(mongo.getUri(), 'test');
});
afterAll(async () => {
  await db.client.close();
  await mongo.stop();
});
beforeEach(async () => {
  await db.jobs3d.deleteMany({});
  await db.gpuUsage.deleteMany({});
});

async function newAvatar(): Promise<ObjectId> {
  const { job } = await createOrReuse(db, { kind: 'avatar', cacheKey: avatarKey(new ObjectId(), String(Math.random())), params: {}, budgetDay: '2026-12-22' }, [], new Date());
  return job._id;
}

/** A worker that accepts jobs and then does what the test says. */
function fakeWorker(onRun: (jobId: string) => void | Promise<void> = () => {}): WorkerClient & { runs: string[] } {
  const w = {
    runs: [] as string[],
    async run(job: { jobId: string }) {
      w.runs.push(job.jobId);
      await onRun(job.jobId);
    },
    async warm() {},
  };
  return w;
}

const opts = { pollMs: 10, stallMs: 400 };
const statusOf = async (id: ObjectId) => (await db.jobs3d.findOne({ _id: id }))?.status;

describe('Dispatcher.handle', () => {
  it('finishes when the worker posts the result', async () => {
    const id = await newAvatar();
    const w = fakeWorker((jobId) => {
      setTimeout(() => void finish(db, new ObjectId(jobId), [{ name: 'full', data: GLB, mime: 'model/gltf-binary' }], {}, 1, new Date(), CFG), 30);
    });
    await new Dispatcher(db, w, CFG, opts).handle(id.toHexString(), 1, 3);
    expect(w.runs).toEqual([id.toHexString()]);
    expect(await statusOf(id)).toBe('done');
    expect((await db.jobs3d.findOne({ _id: id }))?.attempts).toBe(1);
  });

  it('keeps waiting while the worker reports progress', async () => {
    const id = await newAvatar();
    const w = fakeWorker((jobId) => {
      const oid = new ObjectId(jobId);
      // Progress every 100 ms for 900 ms: longer than the 400 ms stall limit, but never silent that long.
      for (let t = 100; t <= 900; t += 100) setTimeout(() => void progress(db, oid, { stage: 'Adding detail', progress: t / 10 }, new Date()), t);
      setTimeout(() => void finish(db, oid, [{ name: 'full', data: GLB, mime: 'model/gltf-binary' }], {}, 1, new Date(), CFG), 950);
    });
    await new Dispatcher(db, w, CFG, opts).handle(id.toHexString(), 1, 3);
    expect(await statusOf(id)).toBe('done');
  });

  it('asks BullMQ to retry when the worker can’t be reached', async () => {
    const id = await newAvatar();
    const w = fakeWorker(() => {
      throw new Error('connect ECONNREFUSED');
    });
    await expect(new Dispatcher(db, w, CFG, opts).handle(id.toHexString(), 1, 3)).rejects.toThrow(/ECONNREFUSED/);
    expect(await statusOf(id)).toBe('queued');
  });

  it('gives up on the last attempt with words for the shopper', async () => {
    const id = await newAvatar();
    const w = fakeWorker(() => {
      throw new Error('connect ECONNREFUSED');
    });
    await new Dispatcher(db, w, CFG, opts).handle(id.toHexString(), 3, 3);
    const job = await db.jobs3d.findOne({ _id: id });
    expect(job?.status).toBe('failed');
    expect(job?.error).toEqual({ code: 'worker_unavailable', message: 'The 3D service did not answer. Please try again later.' });
  });

  it('treats a silent worker as stalled and retries', async () => {
    const id = await newAvatar();
    await expect(new Dispatcher(db, fakeWorker(), CFG, opts).handle(id.toHexString(), 1, 3)).rejects.toThrow(/stalled/);
  });

  it('does not start GPU work over the monthly budget', async () => {
    const id = await newAvatar();
    await addGpu(db, 200_000, 0.000222, new Date());
    const w = fakeWorker();
    await new Dispatcher(db, w, CFG, opts).handle(id.toHexString(), 1, 3);
    expect(w.runs).toEqual([]);
    expect((await db.jobs3d.findOne({ _id: id }))?.error?.code).toBe('budget');
  });

  it('stops waiting when the shopper removes the avatar', async () => {
    const id = await newAvatar();
    const w = fakeWorker((jobId) => {
      setTimeout(() => void cancel(db, new ObjectId(jobId)), 30);
    });
    await new Dispatcher(db, w, CFG, opts).handle(id.toHexString(), 1, 3);
    expect(await statusOf(id)).toBe('cancelled');
  });

  it('runs a job on the GPU once even when it was queued twice', async () => {
    const id = await newAvatar();
    const w = fakeWorker((jobId) => {
      setTimeout(() => void finish(db, new ObjectId(jobId), [{ name: 'full', data: GLB, mime: 'model/gltf-binary' }], {}, 1, new Date(), CFG), 100);
    });
    const d = new Dispatcher(db, w, CFG, opts);
    await Promise.all([d.handle(id.toHexString(), 1, 3), d.handle(id.toHexString(), 1, 3)]);
    expect(w.runs).toEqual([id.toHexString()]);
    expect(await statusOf(id)).toBe('done');
  });

  it('skips a job that is already done or gone', async () => {
    const w = fakeWorker();
    await new Dispatcher(db, w, CFG, opts).handle(new ObjectId().toHexString(), 1, 3);
    expect(w.runs).toEqual([]);
  });
});

describe('requeue', () => {
  it('puts back queued jobs that never reached Redis', async () => {
    const id = await newAvatar();
    await db.jobs3d.updateOne({ _id: id }, { $set: { createdAt: new Date(Date.now() - 5 * 60_000) } });
    await newAvatar(); // just made: the API may still be adding it
    const q = memoryQueue();
    expect(await requeue(db, q, new Date())).toBe(1);
    expect(q.added).toEqual([{ kind: 'avatar', jobId: id.toHexString() }]);
  });
});

describe('reap', () => {
  it('fails jobs left running with no word from the worker for a long time', async () => {
    const { job: g } = await createOrReuse(db, { kind: 'garment3d', cacheKey: garmentKey(new ObjectId(), 'x'), params: {}, budgetDay: '2026-12-22' }, [], new Date());
    await dispatched(db, g._id, new Date(Date.now() - 20 * 60_000));
    const fresh = await newAvatar();
    await dispatched(db, fresh, new Date());
    expect(await reap(db, CFG, new Date(), 10 * 60_000)).toBe(1);
    expect((await db.jobs3d.findOne({ _id: g._id }))?.error?.code).toBe('worker_unavailable');
    expect(await statusOf(fresh)).toBe('queued');
  });
});

describe('housekeeping', () => {
  it('deletes expired photos and avatars even with 3D switched off', async () => {
    const id = await newAvatar();
    const later = new Date(Date.now() + AVATAR_KEEP_MS + 60_000);
    await housekeeping(db, null, CFG, later);
    expect(await db.jobs3d.findOne({ _id: id })).toBeNull();
  });
});

describe('httpWorker', () => {
  let server: Server;
  let seen: { path: string; ok: boolean; body: string }[] = [];
  let status = 202;
  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        seen.push({ path: req.url!, ok: verifyRequest('t'.repeat(32), req.method!, req.url!, body, req.headers.authorization), body: body.toString() });
        res.statusCode = status;
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  beforeEach(() => {
    seen = [];
    status = 202;
  });
  const url = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}/base`;

  it('hands a job over with a signed request', async () => {
    await httpWorker({ workerUrl: url(), workerToken: 't'.repeat(32) }).run({ jobId: 'abc', kind: 'avatar' });
    expect(seen).toEqual([{ path: '/base/run', ok: true, body: '{"jobId":"abc","kind":"avatar"}' }]);
  });

  it('throws when the worker refuses', async () => {
    status = 500;
    await expect(httpWorker({ workerUrl: url(), workerToken: 't'.repeat(32) }).run({ jobId: 'abc', kind: 'avatar' })).rejects.toThrow(/500/);
  });

  it('warm never throws', async () => {
    status = 500;
    await httpWorker({ workerUrl: url(), workerToken: 't'.repeat(32) }).warm();
    await httpWorker({ workerUrl: 'http://127.0.0.1:1', workerToken: 't'.repeat(32) }).warm();
    expect(seen.map((s) => [s.path, s.ok])).toEqual([['/base/warm', true]]);
  });
});
