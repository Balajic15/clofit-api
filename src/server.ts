import { GeminiModel } from './agent/gemini.js';
import { buildGateway } from './ai/setup.js';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { connectDb } from './db.js';
import { safeError } from './http.js';
import { JobWorker } from './jobs/worker.js';
import { bullQueue } from './three/queue.js';
import { httpWorker } from './three/worker-client.js';

process.on('unhandledRejection', (e) => console.error(`unhandled rejection: ${safeError(e)}`));

const config = loadConfig();
const db = await connectDb(config.mongoUri, config.dbName);
const ai = buildGateway(config.ai);
const worker = new JobWorker(db, ai, { concurrency: config.ai.workerConcurrency });
if (process.env.NODE_ENV === 'production' && process.env.PHOTOROOM_ALLOW_SANDBOX === '1' && process.env.PHOTOROOM_SANDBOX_KEY)
  console.warn('ai: using the Photoroom SANDBOX key: every try-on picture is watermarked');
if (process.env.NODE_ENV === 'production' && !ai.canDress) console.warn('ai: no try-on provider: set PHOTOROOM_API_KEY; try-on is switched off');
console.log(`ai: dress via [${config.ai.dress.join(', ') || 'none'}], 3D via [${config.ai.model.join(', ') || 'none'}]`);
// 3D avatars and garment models: this process only stores and queues jobs; clofit-dispatch runs them.
const three = config.three ? { cfg: config.three, queue: bullQueue(config.three), worker: httpWorker(config.three) } : undefined;
console.log(`3d: ${three ? `on, ${config.three!.redisUrls.length} Redis database(s)` : 'off (REDIS_URLS/WORKER_URL not set)'}`);

const app = createApp(
  {
    db,
    jwtSecret: config.jwtSecret,
    consentVersion: config.consentVersion,
    model: new GeminiModel(config.geminiApiKey, config.geminiModel),
    ai,
    worker,
    aiDailyLimit: config.ai.dailyLimit,
    rateLimits: true,
    three,
  },
  { webOrigins: config.webOrigins, trustProxy: ['1', 'true'].includes(process.env.TRUST_PROXY ?? '') },
);

const server = app.listen(config.port, () => console.log(`CloFit API listening on port ${config.port}`));
// Streamed agent replies can take a while; AI work runs in the background worker, not in requests.
server.headersTimeout = 65_000;
server.keepAliveTimeout = 61_000;
server.requestTimeout = 90_000;
worker.start();

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    // Hand running jobs back to the queue first, so the other server (or this one after restart) continues them.
    void worker
      .stop()
      .then(() => three?.queue.close())
      .catch(() => undefined)
      .finally(() => server.close(() => void db.client.close().then(() => process.exit(0))));
    // Do not hang on a slow client during a deploy.
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
