/**
 * Runs the API with an in-memory database and a sample shop, for trying the app
 * without MongoDB Atlas. Uses Gemini when GEMINI_API_KEY is set, otherwise a small
 * offline stand-in that guesses from colours and keywords.
 *
 *   npm run demo
 */
import 'dotenv/config';
import { deflateSync } from 'node:zlib';
import bcrypt from 'bcryptjs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ObjectId } from 'mongodb';
import { GeminiModel } from './src/agent/gemini.js';
import type { ChatModel, ModelTurn } from './src/agent/model.js';
import { createApp } from './src/app.js';
import { buildGateway } from './src/ai/setup.js';
import { loadAiConfig, loadThreeConfig } from './src/config.js';
import { Dispatcher, STALL_MS, startDispatch } from './src/three/dispatch.js';
import { bullQueue } from './src/three/queue.js';
import { httpWorker } from './src/three/worker-client.js';
import { JobWorker } from './src/jobs/worker.js';
import { readFileSync } from 'node:fs';
import { connectDb } from './src/db.js';
import { storeFabric } from './src/garments/fabrics.js';
import { COLOR_WORDS } from './src/shared/color.js';
import type { GarmentSpec } from './src/shared/garment-spec.js';

const CONSENT = process.env.CONSENT_VERSION ?? '2026-12-19';

/** A small striped or plain PNG, as a stand-in fabric picture. */
function fabricPng(a: [number, number, number], b: [number, number, number] | null, size = 64): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const x of buf) c = crcTable[(c ^ x) & 255]! ^ (c >>> 8);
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
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows: Buffer[] = [];
  for (let y = 0; y < size; y++) {
    const row = [0];
    for (let x = 0; x < size; x++) {
      const dot = b && ((x % 16 < 5 && y % 16 < 5) || (b && x % 16 === 8));
      row.push(...(dot ? b! : a));
    }
    rows.push(Buffer.from(row));
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const hex = (h: string): [number, number, number] => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

const RACK: { name: string; price: number; rack: string; tags: string[]; spec: Omit<GarmentSpec, 'confidence' | 'unsure'>; dots?: string }[] = [
  { name: 'Indigo buti kurta', price: 899, rack: '12', tags: ['wedding', 'festival'], spec: { shape: 'kurta', sleeve: 'full', length: 'knee', baseColor: '#33407a', surface: 'pattern' }, dots: '#f3b53f' },
  { name: 'Mustard kurta', price: 949, rack: '12', tags: ['festival'], spec: { shape: 'kurta', sleeve: 'elbow', length: 'knee', baseColor: '#d4a017', surface: 'plain' } },
  { name: 'Rose leaf kurta', price: 899, rack: '13', tags: ['party'], spec: { shape: 'kurta', sleeve: 'short', length: 'hip', baseColor: '#8f2348', surface: 'pattern' }, dots: '#f6c3bd' },
  { name: 'Madder leaf dress', price: 1249, rack: '9', tags: ['party', 'wedding'], spec: { shape: 'dress', sleeve: 'short', length: 'ankle', baseColor: '#7a1f2b', surface: 'pattern' }, dots: '#f0a53b' },
  { name: 'Teal leaf dress', price: 1199, rack: '9', tags: ['office'], spec: { shape: 'dress', sleeve: 'none', length: 'knee', baseColor: '#1f7a7a', surface: 'pattern' }, dots: '#f0a53b' },
  { name: 'Blue stripe shirt', price: 749, rack: '4', tags: ['office'], spec: { shape: 'shirt', sleeve: 'full', length: 'hip', baseColor: '#2a5bd7', surface: 'pattern' }, dots: '#ffffff' },
  { name: 'Olive T-shirt', price: 399, rack: '5', tags: ['casual'], spec: { shape: 'shirt', sleeve: 'short', length: 'hip', baseColor: '#6b7a2c', surface: 'plain' } },
  { name: 'Navy wide trousers', price: 1099, rack: '7', tags: ['office', 'wedding'], spec: { shape: 'trousers', sleeve: 'none', length: 'ankle', leg: 'wide', baseColor: '#1f2f5f', surface: 'plain' } },
];

/** Offline stand-in for Gemini: enough to click through the app. */
class OfflineModel implements ChatModel {
  async json(): Promise<string> {
    return JSON.stringify({ verdict: 'garment', shape: 'kurta', sleeve: 'full', length: 'knee', baseColor: '#33407a', surface: 'pattern', confidence: 0.6, unsure: ['length'] });
  }
  async turn(req: Parameters<ChatModel['turn']>[0]): Promise<ModelTurn> {
    const last = req.history.at(-1)!;
    const result = last.parts.find((p) => 'result' in p);
    if (result && 'result' in result) {
      const items = (result.result.response.items as { id: string; name: string }[] | undefined) ?? [];
      if (result.result.name === 'search_rack' && items[0]) return { calls: [{ name: 'wear', args: { garmentId: items[0].id } }] };
      if (result.result.name === 'search_rack') return { text: 'Nothing on the rack matches that. Try another colour.', calls: [] };
      return { text: 'Here it is on you. (Offline demo: set GEMINI_API_KEY for the real helper.)', calls: [] };
    }
    const text = last.parts.map((p) => ('text' in p ? p.text : '')).join(' ').toLowerCase();
    const color = Object.keys(COLOR_WORDS).find((w) => text.includes(w));
    const occasion = ['wedding', 'office', 'party', 'festival', 'casual'].find((w) => text.includes(w));
    const shape = ['kurta', 'dress', 'shirt', 'trousers'].find((w) => text.includes(w));
    return { calls: [{ name: 'search_rack', args: { ...(color ? { color } : {}), ...(occasion ? { occasion } : {}), ...(shape ? { shape } : {}) } }] };
  }
}

const mongo = await MongoMemoryServer.create();
const db = await connectDb(mongo.getUri(), 'demo');
const model: ChatModel = process.env.GEMINI_API_KEY ? new GeminiModel(process.env.GEMINI_API_KEY, process.env.GEMINI_MODEL ?? 'gemini-flash-latest') : new OfflineModel();
// Try-on providers come from the same settings as the server (AI_DRESS_PROVIDERS, PHOTOROOM_SANDBOX_KEY / PHOTOROOM_API_KEY).
// AI_DRESS_PROVIDERS=fake AI_MODEL_PROVIDERS=fake tries the whole flow offline.
const ai = buildGateway(loadAiConfig(process.env));
const worker = new JobWorker(db, ai, { concurrency: 2 });
worker.start();

const ownerId = new ObjectId();
const shopId = new ObjectId();
const qrToken = 'demo-meena-fashions-0001';
const now = new Date();
await db.users.insertOne({ _id: ownerId, email: 'shop@example.com', passwordHash: await bcrypt.hash('demo-password', 10), role: 'shop', consentVersion: CONSENT, consentAt: now, createdAt: now });
await db.users.insertOne({ _id: new ObjectId(), email: 'me@example.com', passwordHash: await bcrypt.hash('demo-password', 10), role: 'user', consentVersion: CONSENT, consentAt: now, createdAt: now });
await db.shops.insertOne({ _id: shopId, ownerId, name: 'Meena Fashions', qrToken, createdAt: now });
for (const [i, item] of RACK.entries()) {
  const fabricId = await storeFabric(db, ownerId, fabricPng(hex(item.spec.baseColor), item.dots ? hex(item.dots) : null), 'image/png');
  // DEMO_GARMENT_PHOTO: a garment picture for the first item, so it can be tried on.
  const photoId = i === 0 && process.env.DEMO_GARMENT_PHOTO ? await storeFabric(db, ownerId, readFileSync(process.env.DEMO_GARMENT_PHOTO), process.env.DEMO_GARMENT_PHOTO.endsWith('.webp') ? 'image/webp' : 'image/png', 'photo') : undefined;
  await db.garments.insertOne({
    _id: new ObjectId(),
    ownerId,
    shopId,
    spec: { ...item.spec, confidence: 1, unsure: [] },
    fabricId,
    ...(photoId ? { photoId } : {}),
    name: item.name,
    tileCm: item.spec.surface === 'pattern' ? 8 : 0,
    price: item.price,
    rack: item.rack,
    sizes: ['S', 'M', 'L', 'XL'],
    tags: item.tags,
    createdAt: new Date(now.getTime() - i * 1000),
  });
}

// 3D: with REDIS_URLS and WORKER_URL set (e.g. the CPU stand-in worker on :8800), the demo also runs the
// dispatcher in this process, because the in-memory database lives here. In production it is its own service.
const threeCfg = loadThreeConfig(process.env);
const three = threeCfg ? { cfg: threeCfg, queue: bullQueue(threeCfg), worker: httpWorker(threeCfg) } : undefined;
if (threeCfg && three) {
  const stallMs = Number(process.env.STALL_MS) > 0 ? Number(process.env.STALL_MS) : STALL_MS;
  startDispatch(db, threeCfg, new Dispatcher(db, three.worker, threeCfg, { stallMs }), three.queue);
  console.log(`3D on: worker ${threeCfg.workerUrl}, ${threeCfg.redisUrls.length} Redis database(s), prefix ${threeCfg.queuePrefix}`);
}

const port = Number(process.env.PORT ?? 3000);
const app = createApp(
  { db, jwtSecret: process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32 ? process.env.JWT_SECRET : 'demo-only-secret-'.repeat(3), consentVersion: CONSENT, model, ai, worker, rateLimits: false, three },
  { webOrigins: (process.env.WEB_ORIGINS ?? 'http://localhost:4200').split(',') },
);
app.listen(port, () => {
  console.log(`Demo API on http://localhost:${port} (${model instanceof OfflineModel ? 'offline helper' : 'Gemini'})`);
  console.log(`Shop rack:   http://localhost:4200/r/${qrToken}`);
  console.log('Shop login:  shop@example.com / demo-password');
  console.log('User login:  me@example.com / demo-password');
});
