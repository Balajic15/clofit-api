/**
 * Talks to the GPU worker over HTTPS, every job signed with WORKER_TOKEN:
 *  - hfSpaceWorker: our Hugging Face ZeroGPU Space (free; jobs go through the Space's Gradio API);
 *  - httpWorker: any other host running worker3d/app.py (POST /run).
 */
import { safeError } from '../http.js';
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

/** How long the Space may take on one job before we stop listening (the dispatcher has its own stall clock). */
const SPACE_LISTEN_MS = 20 * 60_000;

/**
 * Our Hugging Face ZeroGPU Space. A job is queued on the Space's Gradio API ("run"), with the job signed
 * as POST /run so the Space knows it came from CloFit. Calls carry our HF token, so the GPU time counts
 * against our account's free daily allowance. The Space reports progress and results to the API itself;
 * here we only keep its result stream open (Gradio runs a queued call while someone listens) and log errors.
 */
export function hfSpaceWorker(cfg: Pick<ThreeConfig, 'workerUrl' | 'workerToken' | 'hfToken'>): WorkerClient {
  const auth = { Authorization: `Bearer ${cfg.hfToken}` };
  async function listen(eventId: string, jobId: string): Promise<void> {
    try {
      const res = await fetch(`${cfg.workerUrl}/gradio_api/call/run/${encodeURIComponent(eventId)}`, { headers: auth, signal: AbortSignal.timeout(SPACE_LISTEN_MS) });
      const text = await res.text();
      if (/^event: error/m.test(text)) console.warn(`3d: Space reported an error for job ${jobId}: ${text.slice(0, 300).replace(/\s+/g, ' ')}`);
    } catch (e) {
      console.warn(`3d: lost the Space's result stream for job ${jobId}: ${safeError(e)}`);
    }
  }
  return {
    async run(job) {
      const payload = JSON.stringify({ jobId: job.jobId, kind: job.kind });
      const signature = signRequest(cfg.workerToken, 'POST', '/run', Buffer.from(payload));
      const res = await fetch(`${cfg.workerUrl}/gradio_api/call/run`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: [payload, signature] }),
        signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`Space refused the job: HTTP ${res.status}`);
      const { event_id: eventId } = (await res.json()) as { event_id?: string };
      if (!eventId) throw new Error('Space gave no event id');
      void listen(eventId, job.jobId);
    },
    async warm() {
      try {
        await fetch(cfg.workerUrl, { headers: auth, signal: AbortSignal.timeout(WARM_TIMEOUT_MS) }); // wakes a sleeping Space
      } catch {
        // Warming only saves time.
      }
    },
  };
}

/** The client for the configured kind of worker. */
export function workerFor(cfg: Pick<ThreeConfig, 'workerUrl' | 'workerToken' | 'hfToken' | 'workerKind'>): WorkerClient {
  return cfg.workerKind === 'hf-space' ? hfSpaceWorker(cfg) : httpWorker(cfg);
}
