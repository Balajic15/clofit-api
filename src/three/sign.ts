/**
 * Signs requests between the API and the GPU worker, both ways, with one shared WORKER_TOKEN.
 *
 *   Authorization: CloFit-HMAC ts=<unix seconds>,sig=<hex>
 *   sig = HMAC-SHA256(token, "<METHOD>\n<path with query>\n<ts>\n<sha256 hex of the body>")
 *
 * The Python worker (worker3d/sign.py) implements the same scheme; a shared test vector keeps them equal.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** How far the two clocks may differ, and how long a captured request stays usable. */
const WINDOW_S = 300;

function signature(token: string, method: string, path: string, body: Buffer, ts: number): string {
  const bodyHash = createHash('sha256').update(body).digest('hex');
  return createHmac('sha256', token).update(`${method.toUpperCase()}\n${path}\n${ts}\n${bodyHash}`).digest('hex');
}

export function signRequest(token: string, method: string, path: string, body: Buffer, ts = Math.floor(Date.now() / 1000)): string {
  return `CloFit-HMAC ts=${ts},sig=${signature(token, method, path, body, ts)}`;
}

/** The header is well formed and its time is inside the window: checked before the body is read. */
export function freshHeader(header: string | undefined, now = Date.now()): boolean {
  const m = /^CloFit-HMAC ts=(\d{1,12}),sig=[0-9a-f]{64}$/.exec(header ?? '');
  return !!m && Math.abs(now / 1000 - Number(m[1])) <= WINDOW_S;
}

export function verifyRequest(token: string, method: string, path: string, body: Buffer, header: string | undefined, now = Date.now()): boolean {
  const m = /^CloFit-HMAC ts=(\d{1,12}),sig=([0-9a-f]{64})$/.exec(header ?? '');
  if (!m) return false;
  const ts = Number(m[1]);
  if (Math.abs(now / 1000 - ts) > WINDOW_S) return false;
  const want = Buffer.from(signature(token, method, path, body, ts), 'hex');
  return timingSafeEqual(want, Buffer.from(m[2]!, 'hex'));
}
