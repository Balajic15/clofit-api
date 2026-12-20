import { GeminiModel } from './agent/gemini.js';
import { buildGateway } from './ai/setup.js';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { connectDb } from './db.js';
import { safeError } from './http.js';
import { JobWorker } from './jobs/worker.js';

process.on('unhandledRejection', (e) => console.error(`unhandled rejection: ${safeError(e)}`));

const config = loadConfig();
const db = await connectDb(config.mongoUri, config.dbName);
const ai = buildGateway(config.ai);
const worker = new JobWorker(db, ai, { concurrency: config.ai.workerConcurrency });
const demoOnly = ai.health().filter((p) => !p.commercial && p.name !== 'fake');
if (process.env.NODE_ENV === 'production' && demoOnly.length) {
  console.warn(`ai: using free research demos (${demoOnly.map((p) => p.name).join(', ')}): not for commercial use; set FASHN_API_KEY for try-on`);
}
console.log(`ai: dress via [${config.ai.dress.join(', ') || 'none'}], 3D via [${config.ai.model.join(', ') || 'none'}]`);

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
      .catch(() => undefined)
      .finally(() => server.close(() => void db.client.close().then(() => process.exit(0))));
    // Do not hang on a slow client during a deploy.
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
