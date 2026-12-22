import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { agentRouter } from './agent/agent.js';
import { authRouter } from './auth/auth.js';
import type { Deps } from './deps.js';
import { fabricsRouter } from './garments/fabrics.js';
import { garmentsRouter } from './garments/garments.js';
import { errorHandler, noRoute } from './http.js';
import { looksRouter } from './looks/looks.js';
import { meRouter } from './me.js';
import { jobsRouter } from './jobs/routes.js';
import { threeRouter } from './three/routes.js';
import { workerRouter } from './three/worker-routes.js';
import { ordersRouter, rackRouter, shopsRouter } from './shops/shops.js';

export function createApp(deps: Deps, opts: { webOrigins?: string[]; trustProxy?: boolean; log?: boolean } = {}) {
  const app = express();
  if (opts.trustProxy) app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(cors({ origin: opts.webOrigins ?? false, credentials: false }));
  // The GPU worker's signed callbacks read their raw body, so they come before the JSON parser.
  app.use('/v1/worker', workerRouter(deps));
  // Room for one base64 cut-out on agent messages.
  app.use(express.json({ limit: '2.5mb' }));

  // One line per request: method, route pattern, status, time. Never query strings,
  // bodies or ids, so tokens and personal details stay out of the logs.
  if (opts.log !== false) {
    app.use((req, res, next) => {
      const start = process.hrtime.bigint();
      res.on('finish', () => {
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        const route = req.originalUrl
          .split('?')[0]!
          .replace(/\/[0-9a-f]{24}(?=\/|$)/gi, '/:id')
          .replace(/^\/rack\/[^/]+/, '/rack/:token');
        console.log(JSON.stringify({ t: new Date().toISOString(), m: req.method, r: route, s: res.statusCode, ms: Math.round(ms) }));
      });
      next();
    });
  }

  // For the host's health check: fails when the database is unreachable.
  app.get('/health', async (_req, res) => {
    try {
      await deps.db.db.command({ ping: 1 });
      res.json({ ok: true });
    } catch {
      res.status(503).json({ ok: false });
    }
  });
  app.get('/config', (_req, res) => {
    res.json({ consentVersion: deps.consentVersion });
  });
  app.use('/auth', authRouter(deps));
  app.use('/me', meRouter(deps));
  app.use('/garments', garmentsRouter(deps));
  app.use('/fabrics', fabricsRouter(deps));
  app.use('/looks', looksRouter(deps));
  app.use('/shops', shopsRouter(deps));
  app.use('/rack', rackRouter(deps));
  app.use('/orders', ordersRouter(deps));
  app.use('/agent', agentRouter(deps));
  app.use('/v1/tryon', jobsRouter(deps));
  app.use('/v1/3d', threeRouter(deps));

  app.use(noRoute);
  app.use(errorHandler);
  return app;
}
