/** Talks to the GPU worker (Modal now, any GPU host later) over signed HTTPS. */
import { signRequest } from './sign.js';
import type { ThreeConfig } from '../config.js';
import type { Job3dKind } from './types.js';

export interface WorkerClient {
  /** Hands a job to the worker; resolves once it has accepted it (202), not when it is done. */
  run(job: { jobId: string; kind: Job3dKind }): Promise<void>;
  /** Starts a worker early, so the shopper's job doesn't wait for a cold start. Never throws. */
  warm(): Promise<void>;
}

const RUN_TIMEOUT_MS = 15_000;
const WARM_TIMEOUT_MS = 5_000;

export function httpWorker(cfg: Pick<ThreeConfig, 'workerUrl' | 'workerToken'>): WorkerClient {
  async function post(route: string, payload: unknown, timeoutMs: number): Promise<Response> {
    const url = new URL(`${cfg.workerUrl}${route}`);
    const body = Buffer.from(JSON.stringify(payload));
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: signRequest(cfg.workerToken, 'POST', url.pathname + url.search, body) },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  }
  return {
    async run(job) {
      const res = await post('/run', { jobId: job.jobId, kind: job.kind }, RUN_TIMEOUT_MS);
      if (!res.ok) throw new Error(`worker refused the job: HTTP ${res.status}`);
    },
    async warm() {
      try {
        await post('/warm', {}, WARM_TIMEOUT_MS);
      } catch {
        // A cold worker still starts on the real job; warming only saves time.
      }
    },
  };
}
