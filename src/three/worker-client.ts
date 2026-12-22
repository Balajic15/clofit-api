/** Talks to the GPU worker (Modal now, any GPU host later) over signed HTTPS. */
import type { Job3dKind } from './types.js';

export interface WorkerClient {
  /** Hands a job to the worker; resolves once it has accepted it (202), not when it is done. */
  run(job: { jobId: string; kind: Job3dKind }): Promise<void>;
  /** Starts a worker early, so the shopper's job doesn't wait for a cold start. Never throws. */
  warm(): Promise<void>;
}
