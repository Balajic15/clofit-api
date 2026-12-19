import bcrypt from 'bcryptjs';
import { Router, type RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { ObjectId, MongoServerError } from 'mongodb';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import { HttpError, parseBody } from '../http.js';
import { limiter } from '../limits.js';

const TOKEN_TTL = '30d';
// Compared against when the email is unknown, so timing does not reveal which emails have accounts.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

interface TokenBody {
  sub: string;
  role: 'user' | 'shop';
}

export function signToken(secret: string, id: ObjectId, role: 'user' | 'shop'): string {
  return jwt.sign({ role } satisfies Omit<TokenBody, 'sub'>, secret, { subject: id.toHexString(), expiresIn: TOKEN_TTL, algorithm: 'HS256' });
}

function readToken(deps: Deps, header: string | undefined) {
  if (!header?.startsWith('Bearer ')) return null;
  try {
    const body = jwt.verify(header.slice(7), deps.jwtSecret, { algorithms: ['HS256'] }) as TokenBody;
    if (!ObjectId.isValid(body.sub) || (body.role !== 'user' && body.role !== 'shop')) return null;
    return { id: new ObjectId(body.sub), role: body.role };
  } catch {
    return null;
  }
}

/** Sets req.user when a valid token is sent; never refuses. */
export function optionalAuth(deps: Deps): RequestHandler {
  return async (req, _res, next) => {
    const t = readToken(deps, req.headers.authorization);
    // The account may have been deleted since the token was made.
    if (t && (await deps.db.users.countDocuments({ _id: t.id }, { limit: 1 }))) req.user = t;
    next();
  };
}

export function requireAuth(deps: Deps): RequestHandler {
  const opt = optionalAuth(deps);
  return (req, res, next) =>
    opt(req, res, () => {
      if (!req.user) return next(new HttpError(401, 'unauthorized', 'Please log in'));
      next();
    });
}

export const requireShopRole: RequestHandler = (req, _res, next) => {
  if (req.user?.role !== 'shop') return next(new HttpError(403, 'forbidden', 'Only shop accounts can do this'));
  next();
};

const registerSchema = z.object({
  email: z.email().max(200).transform((e) => e.toLowerCase()),
  password: z.string().min(8).max(200),
  role: z.enum(['user', 'shop']).default('user'),
  consentVersion: z.string().min(1).max(40),
  adult: z.literal(true, { message: 'Only adults can use the app' }),
});

const loginSchema = z.object({
  email: z.email().transform((e) => e.toLowerCase()),
  password: z.string().max(200),
});

export function authRouter(deps: Deps): Router {
  const r = Router();

  r.post('/register', limiter(deps, { windowMs: 60 * 60 * 1000, limit: 20 }), async (req, res) => {
    const body = parseBody(registerSchema, req.body);
    if (body.consentVersion !== deps.consentVersion) {
      throw new HttpError(409, 'consent_outdated', 'Please read and accept the latest consent screen');
    }
    const now = new Date();
    const _id = new ObjectId();
    try {
      await deps.db.users.insertOne({
        _id,
        email: body.email,
        passwordHash: await bcrypt.hash(body.password, 12),
        role: body.role,
        consentVersion: body.consentVersion,
        consentAt: now,
        createdAt: now,
      });
    } catch (e) {
      if (e instanceof MongoServerError && e.code === 11000) throw new HttpError(409, 'email_taken', 'This email already has an account');
      throw e;
    }
    res.status(201).json({ token: signToken(deps.jwtSecret, _id, body.role), user: { id: _id, email: body.email, role: body.role } });
  });

  r.post('/login', limiter(deps, { windowMs: 15 * 60 * 1000, limit: 10 }), async (req, res) => {
    const body = parseBody(loginSchema, req.body);
    const user = await deps.db.users.findOne({ email: body.email });
    const ok = await bcrypt.compare(body.password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || !ok) throw new HttpError(401, 'bad_login', 'Email or password is wrong');
    res.json({ token: signToken(deps.jwtSecret, user._id, user.role), user: { id: user._id, email: user.email, role: user.role } });
  });

  return r;
}
