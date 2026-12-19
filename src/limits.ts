import type { RequestHandler } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import type { Deps } from './deps.js';

/** A rate limit keyed by account when logged in, else by IP address. */
export function limiter(deps: Deps, opts: { windowMs: number; limit: number }): RequestHandler {
  if (!deps.rateLimits) return (_req, _res, next) => next();
  return rateLimit({
    windowMs: opts.windowMs,
    limit: opts.limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) => req.user?.id.toHexString() ?? ipKeyGenerator(req.ip ?? ''),
    message: { error: 'rate_limited', message: 'Too many tries. Please wait a little and try again.' },
  });
}
