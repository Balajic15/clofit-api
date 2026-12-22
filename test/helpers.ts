import { deflateSync } from 'node:zlib';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import type { ChatModel, Message, ModelTurn, ToolDecl } from '../src/agent/model.js';
import { createApp } from '../src/app.js';
import { AiGateway } from '../src/ai/gateway.js';
import type { ModelProvider, TryOnProvider } from '../src/ai/types.js';
import { JobWorker, type WorkerOptions } from '../src/jobs/worker.js';
import { connectDb, type Db } from '../src/db.js';
import type { ThreeConfig } from '../src/config.js';
import { memoryQueue } from '../src/three/queue.js';
import type { WorkerClient } from '../src/three/worker-client.js';

export const CONSENT = 'test-consent';

/** A model that answers from a script and records what it was sent. */
export class ScriptedModel implements ChatModel {
  jsonReplies: (string | Error)[] = [];
  turnReplies: ModelTurn[] = [];
  jsonCalls = 0;
  turnCalls: { system: string; history: Message[]; tools: ToolDecl[] }[] = [];

  async json(): Promise<string> {
    this.jsonCalls++;
    const next = this.jsonReplies.shift();
    if (next === undefined) throw new Error('ScriptedModel: no json reply left');
    if (next instanceof Error) throw next;
    return next;
  }

  async turn(req: { system: string; history: Message[]; tools: ToolDecl[] }): Promise<ModelTurn> {
    this.turnCalls.push(structuredClone(req));
    const next = this.turnReplies.shift();
    if (!next) throw new Error('ScriptedModel: no turn reply left');
    return next;
  }
}

export interface TestEnv {
  mongo: MongoMemoryServer;
  db: Db;
  model: ScriptedModel;
  app: ReturnType<typeof createApp>;
  ai?: AiGateway;
  worker?: JobWorker;
  three?: ThreeTestRig;
  close(): Promise<void>;
}

export const THREE_CFG: ThreeConfig = {
  redisUrls: ['redis://unused'],
  queuePrefix: 'test',
  workerUrl: 'http://worker.test',
  workerToken: 'w'.repeat(32),
  publicApiUrl: 'http://api.test',
  capUsd: 25,
  usdPerSecond: 0.000222,
  workerKind: 'http',
  hfToken: '',
  dailyGpuSeconds: 0,
};

export interface ThreeTestRig {
  cfg: ThreeConfig;
  queue: ReturnType<typeof memoryQueue>;
  worker: WorkerClient & { runs: { jobId: string; kind: string }[]; warms: number };
}

/** 3D wired to an in-memory queue and a worker that only records what it was asked. */
export function threeRig(): ThreeTestRig {
  const worker = {
    runs: [] as { jobId: string; kind: string }[],
    warms: 0,
    async run(job: { jobId: string; kind: string }) {
      worker.runs.push(job);
    },
    async warm() {
      worker.warms++;
    },
  };
  return { cfg: THREE_CFG, queue: memoryQueue(), worker };
}

export async function startEnv(
  opts: { dress?: TryOnProvider[]; model?: ModelProvider[]; aiDailyLimit?: number; worker?: WorkerOptions | false; three?: boolean } = {},
): Promise<TestEnv> {
  const mongo = await MongoMemoryServer.create();
  const db = await connectDb(mongo.getUri(), 'test');
  const model = new ScriptedModel();
  const settings = { timeoutMs: 5_000, concurrency: 2, breakerThreshold: 3, breakerCoolMs: 60_000 };
  const ai = opts.dress || opts.model ? new AiGateway((opts.dress ?? []).map((provider) => ({ provider, settings })), (opts.model ?? []).map((provider) => ({ provider, settings }))) : undefined;
  const worker = ai && opts.worker !== false ? new JobWorker(db, ai, { pollMs: 50, sweepMs: 60_000, backoffMs: [20, 20], ...(opts.worker ?? {}) }) : undefined;
  worker?.start();
  const three = opts.three ? threeRig() : undefined;
  const app = createApp({ db, jwtSecret: 'x'.repeat(40), consentVersion: CONSENT, model, rateLimits: false, ai, worker, aiDailyLimit: opts.aiDailyLimit, three }, { log: false });
  return {
    mongo,
    db,
    model,
    app,
    ai,
    worker,
    three,
    async close() {
      await worker?.stop();
      await db.client.close();
      await mongo.stop();
    },
  };
}

let counter = 0;
export async function register(env: TestEnv, role: 'user' | 'shop' = 'user') {
  const email = `p${++counter}-${Date.now()}@example.com`;
  const res = await request(env.app).post('/auth/register').send({ email, password: 'long enough pw', role, consentVersion: CONSENT, adult: true });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { token: res.body.token as string, id: res.body.user.id as string, email, auth: { Authorization: `Bearer ${res.body.token}` } };
}

/** A real, tiny PNG of one colour. */
export function makePng(w = 8, h = 8, rgb: [number, number, number] = [30, 60, 120]): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 255]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export const SPEC = {
  shape: 'kurta',
  sleeve: 'full',
  length: 'knee',
  baseColor: '#1f3a5f',
  surface: 'pattern',
  confidence: 0.9,
  unsure: [],
} as const;

export async function addGarment(env: TestEnv, auth: Record<string, string>, extra: Record<string, unknown> = {}, photo?: Buffer) {
  let q = request(env.app)
    .post('/garments')
    .set(auth)
    .field('data', JSON.stringify({ name: 'Blue kurta', spec: SPEC, ...extra }))
    .attach('fabric', makePng(), { filename: 'fabric.png', contentType: 'image/png' });
  if (photo) q = q.attach('photo', photo, { filename: 'photo.png', contentType: 'image/png' });
  const res = await q;
  if (res.status !== 201) throw new Error(`add garment failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as { id: string; fabricUrl: string; hasPhoto: boolean };
}

export async function makeShop(env: TestEnv, name = 'Meena Fashions') {
  const owner = await register(env, 'shop');
  const shop = await request(env.app).post('/shops').set(owner.auth).send({ name });
  if (shop.status !== 201) throw new Error(`shop failed: ${shop.status} ${JSON.stringify(shop.body)}`);
  return { owner, shop: shop.body as { id: string; qrToken: string; name: string } };
}

export async function addRackItem(env: TestEnv, auth: Record<string, string>, extra: Record<string, unknown> = {}, photo?: Buffer) {
  return addGarment(env, auth, { forShop: true, price: 899, rack: '12', sizes: ['S', 'M', 'L'], tags: ['wedding'], ...extra }, photo);
}

/** Reads an NDJSON agent response into events. */
export function events(text: string): { type: string; [k: string]: unknown }[] {
  return text
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}
