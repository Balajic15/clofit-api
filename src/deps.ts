import type { ObjectId } from 'mongodb';
import type { ChatModel } from './agent/model.js';
import type { HfTryOn } from './tryon/hf.js';
import type { Db, Role } from './db.js';

export interface Deps {
  db: Db;
  jwtSecret: string;
  consentVersion: string;
  model: ChatModel;
  /** Try-on pictures allowed per day (all shoppers together). Default 240. */
  tryOnDailyLimit?: number;
  /** The 360° look through CloFit's Hugging Face account, when a phone's own free allowance is used up. */
  hf?: HfTryOn;
  /** Pictures and 3D models made that way per day (the account's free allowance is small). Default 60. */
  hfDailyLimit?: number;
  /** Rate limits are on unless a test turns them off. */
  rateLimits: boolean;
}

export interface AuthUser {
  id: ObjectId;
  role: Role;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}
