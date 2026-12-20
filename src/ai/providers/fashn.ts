/**
 * The commercial FASHN API (https://docs.fashn.ai), model "tryon-v1.6". Paid per successful picture
 * (1 credit per output; failed predictions cost nothing). Switched on by FASHN_API_KEY.
 *
 * Privacy, from FASHN's data-retention page (read 2026-12-20): images sent as base64 are used only
 * for the request and deleted when it finishes (1-day cleanup backstop); with return_base64 the result
 * is available for 60 minutes, then expires; Customer Content is not used for training unless the
 * customer opts in. Request records (parameters, status) are kept until deletion is asked for.
 *
 * Built from the docs without a key: the run call, statuses and error names are as documented; the
 * status path `/v1/status/{id}` follows the docs' "poll /v1/status/" wording. Verify with a real key
 * before relying on it (see docs/AUDIT-2026-12-20.md).
 */
import { ProviderError, fashnCategory, type Img, type TryOnProvider } from '../types.js';

const BASE = 'https://api.fashn.ai/v1';
const POLL_MS = 2_000;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

interface RunAnswer {
  id?: string;
  error?: string | { name?: string; message?: string } | null;
  message?: string;
}
interface StatusAnswer {
  id: string;
  status: 'starting' | 'in_queue' | 'processing' | 'completed' | 'failed' | string;
  output?: string[] | null;
  error?: { name?: string; message?: string } | null;
}

/** FASHN's runtime error names, sorted by what CloFit should do about them. */
const REJECTED = new Set(['PoseError', 'ContentModerationError', 'ImageLoadError', 'InputValidationError']);

export function fashnFailure(name: string | undefined, message: string | undefined): ProviderError {
  const n = name ?? 'Unknown';
  const text = `${n}: ${(message ?? '').slice(0, 160)}`;
  return REJECTED.has(n) ? new ProviderError('rejected', text, n) : new ProviderError('unavailable', text, n);
}

/** HTTP-level errors (no prediction id): 401 key, 429 credits/rate/concurrency, 5xx. */
export async function fashnHttpFailure(res: Response): Promise<ProviderError> {
  let body: RunAnswer = {};
  try {
    body = (await res.json()) as RunAnswer;
  } catch {
    // Not JSON.
  }
  const name = typeof body.error === 'string' ? body.error : (body.error?.name ?? '');
  if (res.status === 401) return new ProviderError('config', 'FASHN refused the API key', 'UnauthorizedAccess');
  if (res.status === 429 && name === 'OutOfCredits') return new ProviderError('quota', 'FASHN credits are used up', name);
  if (res.status === 429) return new ProviderError('unavailable', 'FASHN is rate limiting', name || 'RateLimitExceeded');
  if (res.status === 400) return new ProviderError('rejected', `FASHN refused the request: ${name}`, name || 'BadRequest');
  return new ProviderError('unavailable', `FASHN answered ${res.status}`, name || String(res.status));
}

function dataUri(img: Img): string {
  return `data:${img.mime};base64,${img.data.toString('base64')}`;
}

async function fromOutput(out: string, fetchFn: Fetch, signal: AbortSignal): Promise<Img> {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(out);
  if (m) return { mime: m[1]!, data: Buffer.from(m[2]!, 'base64') };
  if (!/^https:\/\//.test(out)) throw new ProviderError('bad_output', 'FASHN sent an unknown result', 'output');
  const r = await fetchFn(out, { signal });
  if (!r.ok) throw new ProviderError('unavailable', 'The FASHN result could not be downloaded', 'download');
  return { mime: r.headers.get('content-type') ?? 'image/png', data: Buffer.from(await r.arrayBuffer()) };
}

export function fashnTryOn(apiKey: string, opts: { costPerCall?: number; fetchFn?: Fetch; pollMs?: number; mode?: 'performance' | 'balanced' | 'quality' } = {}): TryOnProvider {
  const fetchFn = opts.fetchFn ?? ((u, i) => fetch(u, i));
  const pollMs = opts.pollMs ?? POLL_MS;
  const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
  return {
    name: 'fashn',
    commercial: true,
    costPerCall: opts.costPerCall ?? 0.075,
    async dress({ person, garment, spec }, signal) {
      const run = await fetchFn(`${BASE}/run`, {
        method: 'POST',
        headers,
        signal,
        body: JSON.stringify({
          model_name: 'tryon-v1.6',
          inputs: {
            model_image: dataUri(person),
            garment_image: dataUri(garment),
            category: fashnCategory(spec),
            garment_photo_type: 'flat-lay',
            mode: opts.mode ?? 'balanced',
            moderation_level: 'conservative',
            num_samples: 1,
            output_format: 'jpeg',
            // Shortest retention: the result is kept 60 minutes instead of three days on their CDN.
            return_base64: true,
          },
        }),
      });
      if (!run.ok) throw await fashnHttpFailure(run);
      const started = (await run.json()) as RunAnswer;
      if (!started.id) throw new ProviderError('unavailable', 'FASHN did not start the job', 'no_id');
      for (;;) {
        await new Promise((r) => setTimeout(r, pollMs));
        signal.throwIfAborted();
        const st = await fetchFn(`${BASE}/status/${encodeURIComponent(started.id)}`, { headers: { Authorization: headers.Authorization }, signal });
        if (!st.ok) throw await fashnHttpFailure(st);
        const s = (await st.json()) as StatusAnswer;
        if (s.status === 'completed') {
          const out = s.output?.[0];
          if (!out) throw new ProviderError('bad_output', 'FASHN finished with no picture', 'empty');
          return fromOutput(out, fetchFn, signal);
        }
        if (s.status === 'failed') throw fashnFailure(s.error?.name, s.error?.message);
      }
    },
  };
}
