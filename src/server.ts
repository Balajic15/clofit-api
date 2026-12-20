import { GeminiModel } from './agent/gemini.js';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { hfTryOn } from './tryon/hf.js';
import { connectDb } from './db.js';

process.on('unhandledRejection', (e) => console.error('unhandled rejection', e));

const config = loadConfig();
const db = await connectDb(config.mongoUri, config.dbName);
const app = createApp(
  {
    db,
    jwtSecret: config.jwtSecret,
    consentVersion: config.consentVersion,
    model: new GeminiModel(config.geminiApiKey, config.geminiModel, config.geminiImageModel),
    tryOnDailyLimit: config.tryOnDailyLimit,
    ...(config.hfToken ? { hf: hfTryOn(config.hfToken), hfDailyLimit: config.hfDailyLimit } : {}),
    rateLimits: true,
  },
  { webOrigins: config.webOrigins, trustProxy: ['1', 'true'].includes(process.env.TRUST_PROXY ?? '') },
);

const server = app.listen(config.port, () => console.log(`CloFit API listening on port ${config.port}`));
// Streamed agent replies can take a while; keep sockets open past the default.
// Try-on pictures can take up to a minute or two.
server.headersTimeout = 125_000;
server.keepAliveTimeout = 61_000;
server.requestTimeout = 180_000;

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    server.close(() => void db.client.close().then(() => process.exit(0)));
    // Do not hang on a slow client during a deploy.
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
