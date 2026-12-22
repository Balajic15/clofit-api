import type { ObjectId } from 'mongodb';
import type { ChatModel } from './agent/model.js';
import type { AiGateway } from './ai/gateway.js';
import type { JobWorker } from './jobs/worker.js';
import type { Db, Role } from './db.js';
import type { ThreeConfig } from './config.js';
import type { Queue3d } from './three/queue.js';
import type { WorkerClient } from './three/worker-client.js';

export interface Deps {
  db: Db;
  jwtSecret: string;
  consentVersion: string;
  model: ChatModel;
  /** The AI try-on providers. Absent: try-on is switched off. */
  ai?: AiGateway;
  /** Runs try-on jobs in the background; told when a job is added. */
  worker?: JobWorker;
  /** Dressed pictures, and separately 3D models, allowed per day across all servers. Default 60. */
  aiDailyLimit?: number;
  /** Rate limits are on unless a test turns them off. */
  rateLimits: boolean;
  /** 3D avatars and garment models. Absent: 3D is off and /v1/3d/status says so. */
  three?: { cfg: ThreeConfig; queue: Queue3d; worker: WorkerClient };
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
