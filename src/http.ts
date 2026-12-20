import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError, type ZodType } from 'zod';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

export const notFound = () => new HttpError(404, 'not_found', 'Not found');

export function parseBody<T>(schema: ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body);
  if (!r.success) throw new HttpError(400, 'bad_request', r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return r.data;
}

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.code, message: err.message });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({ error: 'bad_request', message: err.message });
    return;
  }
  if (err?.type === 'entity.too.large' || err?.code === 'LIMIT_FILE_SIZE') {
    res.status(413).json({ error: 'too_large', message: 'File is too large' });
    return;
  }
  if (err?.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'bad_request', message: 'Body is not valid JSON' });
    return;
  }
  if (err?.name === 'MulterError') {
    res.status(400).json({ error: 'bad_request', message: 'Unexpected upload' });
    return;
  }
  console.error(`server error on ${req.method} ${req.route?.path ?? '?'}: ${safeError(err)}`);
  res.status(500).json({ error: 'server_error', message: 'Something went wrong' });
};

/**
 * An error as one log line without personal data: database errors quote the values they reject
 * (e.g. a duplicate email), and some messages carry tokens or picture data.
 */
export function safeError(err: unknown): string {
  const e = err as { name?: string; code?: unknown; message?: string; stack?: string };
  const message = String(e?.message ?? err)
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
    .replace(/(Bearer\s+|hf_|eyJ|nvapi-|(?:sandbox_)?sk_pr_)[\w.-]+/g, '[secret]')
    .replace(/[A-Za-z0-9+/=]{100,}/g, '[data]')
    .replace(/dup key: \{.*?\}/g, 'dup key: [redacted]')
    .slice(0, 300);
  const where = (e?.stack ?? '').split('\n').slice(1, 4).map((l) => l.trim()).join(' | ');
  return `${e?.name ?? 'Error'}${e?.code !== undefined ? ` (${String(e.code)})` : ''}: ${message}${where ? ` @ ${where}` : ''}`;
}

export const noRoute: RequestHandler = (_req, res) => {
  res.status(404).json({ error: 'not_found', message: 'Not found' });
};
