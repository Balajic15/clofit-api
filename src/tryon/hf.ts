/**
 * The server's way to Hugging Face's free FASHN and Stable Fast 3D demos, with CloFit's own
 * Hugging Face token (HF_TOKEN). Phones call the demos themselves first; they come here only
 * when their own free allowance is used up. Nothing is stored.
 */
import type { GarmentSpec } from '../shared/garment-spec.js';

export const TRY_ON_SPACE = 'https://fashn-ai-fashn-vton-1-5.hf.space';
export const MODEL_SPACE = 'https://stabilityai-stable-fast-3d.hf.space';
const STEP_MS = 150_000;

export class HfQuotaError extends Error {}
export class HfError extends Error {}

interface FileData {
  path: string;
  url?: string;
  orig_name?: string;
  meta: { _type: 'gradio.FileData' };
}
interface QueueMessage {
  msg: string;
  event_id?: string;
  success?: boolean;
  output?: { data?: unknown[]; error?: string | null; title?: string };
}

export function fashnCategory(spec: Pick<GarmentSpec, 'shape' | 'length'>): 'tops' | 'bottoms' | 'one-pieces' {
  if (spec.shape === 'trousers') return 'bottoms';
  if (spec.shape === 'dress') return 'one-pieces';
  if (spec.shape === 'kurta' && (spec.length === 'knee' || spec.length === 'ankle')) return 'one-pieces';
  return 'tops';
}

export function jobError(m: QueueMessage): Error {
  const text = [m.output?.title, m.output?.error].filter(Boolean).join(': ') || 'The AI demo could not finish.';
  return /ZeroGPU|GPU quota|quota exceeded|runs limit/i.test(text) ? new HfQuotaError(text) : new HfError(text);
}

class Space {
  private session = Math.random().toString(36).slice(2, 13);
  private prefix = '';
  private deps: { api_name?: string | false }[] = [];
  constructor(private base: string, private token: string, private fetchFn: typeof fetch) {}

  private headers(extra: Record<string, string> = {}) {
    return { Authorization: `Bearer ${this.token}`, ...extra };
  }

  async connect() {
    const r = await this.fetchFn(`${this.base}/config`, { headers: this.headers(), signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (!r?.ok) throw new HfError('The AI demo is not reachable right now.');
    const cfg = (await r.json()) as { api_prefix?: string; dependencies?: { api_name?: string | false }[] };
    this.prefix = cfg.api_prefix ?? '';
    this.deps = cfg.dependencies ?? [];
  }

  async upload(data: Buffer, mime: string, name: string): Promise<FileData> {
    const f = new FormData();
    f.append('files', new Blob([new Uint8Array(data)], { type: mime }), name);
    const r = await this.fetchFn(`${this.base}${this.prefix}/upload`, { method: 'POST', body: f, headers: this.headers(), signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new HfError('The picture could not be sent to the AI demo.');
    const [path] = (await r.json()) as string[];
    return { path: path!, orig_name: name, meta: { _type: 'gradio.FileData' } };
  }

  async run(apiName: string, data: unknown[]): Promise<unknown[]> {
    const fn_index = this.deps.findIndex((d) => d.api_name === apiName);
    if (fn_index < 0) throw new HfError(`The AI demo has changed (no "${apiName}").`);
    const signal = AbortSignal.timeout(STEP_MS);
    const join = await this.fetchFn(`${this.base}${this.prefix}/queue/join`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ data, fn_index, trigger_id: null, session_hash: this.session, event_data: null }),
      signal,
    });
    if (!join.ok) throw new HfError('The AI demo is busy or down.');
    const { event_id } = (await join.json()) as { event_id: string };
    const stream = await this.fetchFn(`${this.base}${this.prefix}/queue/data?session_hash=${this.session}`, { headers: this.headers(), signal });
    if (!stream.ok || !stream.body) throw new HfError('The AI demo stopped answering.');
    const reader = stream.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new HfError('The AI demo stopped answering.');
        buf += dec.decode(value, { stream: true });
        const blocks = buf.split(/\r?\n\r?\n/);
        buf = blocks.pop() ?? '';
        for (const b of blocks) {
          const line = b.split(/\r?\n/).find((l) => l.startsWith('data:'));
          if (!line) continue;
          let m: QueueMessage;
          try {
            m = JSON.parse(line.slice(5)) as QueueMessage;
          } catch {
            continue;
          }
          if (m.event_id && m.event_id !== event_id) continue;
          if (m.msg === 'process_completed') {
            if (!m.success || !m.output?.data) throw jobError(m);
            return m.output.data;
          }
        }
      }
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  }

  async download(file: unknown): Promise<{ mime: string; data: Buffer }> {
    const f = (file && typeof file === 'object' && 'path' in file ? file : (file as { value?: FileData })?.value) as FileData | undefined;
    if (!f?.path) throw new HfError('The AI demo sent nothing back.');
    const r = await this.fetchFn(f.url ?? `${this.base}${this.prefix}/file=${f.path}`, { headers: this.headers(), signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new HfError('The result could not be downloaded.');
    return { mime: r.headers.get('content-type') ?? 'application/octet-stream', data: Buffer.from(await r.arrayBuffer()) };
  }
}

export interface HfTryOn {
  dress(person: { mime: string; data: Buffer }, garment: { mime: string; data: Buffer }, spec: GarmentSpec): Promise<{ mime: string; data: Buffer }>;
  model(cutout: { mime: string; data: Buffer }): Promise<{ mime: string; data: Buffer }>;
}

export function hfTryOn(token: string, fetchFn: typeof fetch = (u, i) => fetch(u, i)): HfTryOn {
  return {
    async dress(person, garment, spec) {
      const s = new Space(TRY_ON_SPACE, token, fetchFn);
      await s.connect();
      const [p, g] = await Promise.all([s.upload(person.data, person.mime, 'person.jpg'), s.upload(garment.data, garment.mime, 'garment.png')]);
      const out = await s.run('try_on', [p, g, fashnCategory(spec), 'flat-lay', 30, 1.5, 42, true]);
      return s.download(out[0]);
    },
    async model(cutout) {
      const s = new Space(MODEL_SPACE, token, fetchFn);
      await s.connect();
      const img = await s.upload(cutout.data, cutout.mime, 'dressed.png');
      const check = await s.run('requires_bg_remove', [img, 0.85]);
      if ((check[0] as { value?: string } | undefined)?.value === 'Remove Background') await s.run('run_button', ['Remove Background', img, null, 0.85, 'None', -1, 1024]);
      const out = await s.run('run_button', ['Run', img, null, 0.85, 'None', -1, 1024]);
      const glb = await s.download(out[4]);
      return { mime: 'model/gltf-binary', data: glb.data };
    },
  };
}
