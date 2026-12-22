/**
 * The 3D job dispatcher, run as its own process and systemd service (clofit-dispatch), apart from the
 * API. It needs only MongoDB and the 3D settings. With 3D not set up it logs that once and idles, so
 * systemd doesn't restart it in a loop.
 *
 *   npm run dispatch        (production, after npm run build)
 *   npm run dev:dispatch    (laptop)
 */
import 'dotenv/config';
import { loadThreeConfig } from './config.js';
import { connectDb } from './db.js';
import { safeError } from './http.js';
import { Dispatcher, STALL_MS, startDispatch } from './three/dispatch.js';
import { bullQueue } from './three/queue.js';
import { httpWorker } from './three/worker-client.js';

process.on('unhandledRejection', (e) => console.error(`unhandled rejection: ${safeError(e)}`));

const three = loadThreeConfig(process.env);
if (!three) {
  console.log('dispatch: 3D is off: REDIS_URLS/WORKER_URL not set. Idling.');
  setInterval(() => {}, 1 << 30);
} else {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('Missing environment variable MONGODB_URI');
  const db = await connectDb(uri, process.env.MONGODB_DB ?? 'clofit');
  const stallMs = Number(process.env.STALL_MS) > 0 ? Number(process.env.STALL_MS) : STALL_MS;
  const queue = bullQueue(three);
  const running = startDispatch(db, three, new Dispatcher(db, httpWorker(three), three, { stallMs }), queue);
  console.log(`dispatch: running on ${three.redisUrls.length} Redis database(s), prefix ${three.queuePrefix}`);

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      // Running jobs are handed back by BullMQ (their lock lapses) and picked up after the restart.
      void running
        .close()
        .then(() => queue.close())
        .catch(() => undefined)
        .finally(() => void db.client.close().then(() => process.exit(0)));
      setTimeout(() => process.exit(0), 10_000).unref();
    });
  }
}
