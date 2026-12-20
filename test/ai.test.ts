import { describe, expect, it } from 'vitest';
import { AiGateway, AiUnavailable } from '../src/ai/gateway.js';
import { fakeModel, tinyGlb } from '../src/ai/providers/fake.js';
import { fashnTryOn } from '../src/ai/providers/fashn.js';
import { jobError } from '../src/ai/providers/hf-demo.js';
import { CircuitBreaker, Semaphore, TimeoutError, withTimeout } from '../src/ai/resilience.js';
import { ProviderError, fashnCategory, type Img, type TryOnProvider } from '../src/ai/types.js';
import { checkDressed, checkModel } from '../src/ai/validate.js';
import { loadAiConfig } from '../src/config.js';
import type { GarmentSpec } from '../src/shared/garment-spec.js';
import { SPEC as RAW_SPEC, makePng } from './helpers.js';

const SPEC = { ...RAW_SPEC, unsure: [] } as GarmentSpec;

const person: Img = { mime: 'image/png', data: makePng(300, 400, [10, 20, 30]) };
const garment: Img = { mime: 'image/png', data: makePng(300, 400, [200, 0, 0]) };
const dressed: Img = { mime: 'image/png', data: makePng(320, 420, [0, 200, 0]) };
const settings = { timeoutMs: 1_000, concurrency: 1, breakerThreshold: 2, breakerCoolMs: 60_000 };

function provider(name: string, impl: () => Promise<Img>): TryOnProvider & { calls: number } {
  const p = { name, commercial: false, costPerCall: 0, calls: 0, dress: async () => (p.calls++, impl()) };
  return p;
}

describe('circuit breaker', () => {
  it('opens after repeated failures, lets one trial through after the cool-down, closes on success', () => {
    let t = 0;
    const b = new CircuitBreaker(2, 1_000, () => t);
    b.failure();
    expect(b.tryAcquire()).toBe(true);
    b.failure();
    expect(b.state()).toBe('open');
    expect(b.tryAcquire()).toBe(false);
    t = 1_500;
    expect(b.state()).toBe('half-open');
    expect(b.tryAcquire()).toBe(true);
    expect(b.tryAcquire()).toBe(false); // only one trial at a time
    b.success();
    expect(b.state()).toBe('closed');
  });
});

describe('semaphore and time limit', () => {
  it('never runs more than max at once', async () => {
    const s = new Semaphore(2);
    let now = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        s.run(async () => {
          peak = Math.max(peak, ++now);
          await new Promise((r) => setTimeout(r, 5));
          now--;
        }),
      ),
    );
    expect(peak).toBe(2);
    expect(s.busy).toBe(0);
  });

  it('gives up on time, and at once when the caller cancels, even if the work ignores its signal', async () => {
    await expect(withTimeout(20, undefined, () => new Promise(() => undefined))).rejects.toBeInstanceOf(TimeoutError);
    const ctrl = new AbortController();
    const p = withTimeout(10_000, ctrl.signal, () => new Promise(() => undefined));
    ctrl.abort(new Error('cancelled'));
    await expect(p).rejects.toThrow('cancelled');
  });
});

describe('output checks', () => {
  it('accepts a real dressed picture', async () => {
    expect((await checkDressed(dressed, person)).mime).toBe('image/png');
  });
  it('refuses the input sent back unchanged, tiny pictures and non-pictures', async () => {
    await expect(checkDressed(person, person)).rejects.toMatchObject({ kind: 'bad_output', code: 'unchanged' });
    await expect(checkDressed({ mime: 'image/png', data: makePng(64, 64) }, person)).rejects.toMatchObject({ code: 'small' });
    await expect(checkDressed({ mime: 'image/png', data: Buffer.from('<html>error</html>') }, person)).rejects.toMatchObject({ code: 'type' });
  });
  it('accepts a whole GLB and refuses a cut-short one', () => {
    expect(checkModel({ mime: 'x', data: tinyGlb() }).mime).toBe('model/gltf-binary');
    expect(() => checkModel({ mime: 'x', data: tinyGlb().subarray(0, 1100) })).toThrow(ProviderError);
  });
});

describe('gateway', () => {
  it('moves on to the next provider when one fails, and reports which one answered', async () => {
    const down = provider('down', async () => {
      throw new ProviderError('unavailable', 'down');
    });
    const up = provider('up', async () => dressed);
    const ai = new AiGateway([{ provider: down, settings }, { provider: up, settings }], []);
    const r = await ai.dress({ person, garment, spec: SPEC });
    expect(r.provider).toBe('up');
    expect(r.skipped).toEqual([{ provider: 'down', kind: 'unavailable' }]);
  });

  it('a provider that sends garbage counts as failed', async () => {
    const echo = provider('echo', async () => person);
    const up = provider('up', async () => dressed);
    const ai = new AiGateway([{ provider: echo, settings }, { provider: up, settings }], []);
    expect((await ai.dress({ person, garment, spec: SPEC })).skipped[0]).toEqual({ provider: 'echo', kind: 'bad_output' });
  });

  it('stops at once when the photo itself is refused (no failover, breaker stays closed)', async () => {
    const picky = provider('picky', async () => {
      throw new ProviderError('rejected', 'no pose', 'PoseError');
    });
    const up = provider('up', async () => dressed);
    const ai = new AiGateway([{ provider: picky, settings }, { provider: up, settings }], []);
    await expect(ai.dress({ person, garment, spec: SPEC })).rejects.toMatchObject({ kind: 'rejected', code: 'PoseError' });
    expect(up.calls).toBe(0);
    expect(ai.health()[0]!.state).toBe('closed');
  });

  it('skips a provider whose breaker is open, and says "quota" when all allowances are used up', async () => {
    const q = provider('q', async () => {
      throw new ProviderError('quota', 'used up');
    });
    const ai = new AiGateway([{ provider: q, settings }], []);
    for (let i = 0; i < 2; i++) await expect(ai.dress({ person, garment, spec: SPEC })).rejects.toBeInstanceOf(AiUnavailable);
    expect(ai.health()[0]!.state).toBe('open');
    const e = (await ai.dress({ person, garment, spec: SPEC }).catch((x) => x)) as AiUnavailable;
    expect(e.kind).toBe('quota');
    expect(q.calls).toBe(2); // the third call never reached it
  });

  it('times out a provider that hangs', async () => {
    const hang = provider('hang', () => new Promise(() => undefined));
    const ai = new AiGateway([{ provider: hang, settings: { ...settings, timeoutMs: 30 } }], []);
    await expect(ai.dress({ person, garment, spec: SPEC })).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('makes 3D models through the model providers', async () => {
    const ai = new AiGateway([], [{ provider: fakeModel(1), settings }]);
    expect((await ai.model(dressed)).out.mime).toBe('model/gltf-binary');
  });
});

describe('FASHN adapter (against FASHN’s documented API, with a stand-in for the network)', () => {
  type Call = { url: string; init?: RequestInit };
  function fakeFashn(statuses: object[], runStatus = 200, runBody: object = { id: 'pred-1', error: null }) {
    const calls: Call[] = [];
    const fetchFn = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith('/v1/run')) return new Response(JSON.stringify(runBody), { status: runStatus });
      return new Response(JSON.stringify(statuses.shift()), { status: 200 });
    };
    return { calls, fetchFn };
  }
  const b64 = `data:image/jpeg;base64,${dressed.data.toString('base64')}`;
  const signal = new AbortController().signal;

  it('starts tryon-v1.6 with base64 images and the short-retention option, polls, and returns the picture', async () => {
    const f = fakeFashn([{ id: 'pred-1', status: 'in_queue' }, { id: 'pred-1', status: 'completed', output: [b64], error: null }]);
    const out = await fashnTryOn('k', { fetchFn: f.fetchFn, pollMs: 1 }).dress({ person, garment, spec: SPEC }, signal);
    expect(out.data.equals(dressed.data)).toBe(true);
    const run = JSON.parse(String(f.calls[0]!.init!.body));
    expect(run.model_name).toBe('tryon-v1.6');
    expect(run.inputs).toMatchObject({ category: 'one-pieces', return_base64: true, num_samples: 1 });
    expect(run.inputs.model_image).toMatch(/^data:image\/png;base64,/);
    expect((f.calls[0]!.init!.headers as Record<string, string>).Authorization).toBe('Bearer k');
    expect(f.calls[1]!.url).toBe('https://api.fashn.ai/v1/status/pred-1');
  });

  it('maps FASHN’s errors to what CloFit does next', async () => {
    const pose = fakeFashn([{ id: 'p', status: 'failed', error: { name: 'PoseError', message: 'no pose' } }]);
    await expect(fashnTryOn('k', { fetchFn: pose.fetchFn, pollMs: 1 }).dress({ person, garment, spec: SPEC }, signal)).rejects.toMatchObject({ kind: 'rejected', code: 'PoseError' });
    const busy = fakeFashn([{ id: 'p', status: 'failed', error: { name: 'UnavailableError', message: 'overloaded' } }]);
    await expect(fashnTryOn('k', { fetchFn: busy.fetchFn, pollMs: 1 }).dress({ person, garment, spec: SPEC }, signal)).rejects.toMatchObject({ kind: 'unavailable' });
    const credits = fakeFashn([], 429, { error: 'OutOfCredits', message: 'none left' });
    await expect(fashnTryOn('k', { fetchFn: credits.fetchFn }).dress({ person, garment, spec: SPEC }, signal)).rejects.toMatchObject({ kind: 'quota' });
    const key = fakeFashn([], 401, { error: 'UnauthorizedAccess', message: 'Unauthorized: Invalid token' });
    await expect(fashnTryOn('k', { fetchFn: key.fetchFn }).dress({ person, garment, spec: SPEC }, signal)).rejects.toMatchObject({ kind: 'config' });
  });
});

describe('Hugging Face demo errors and categories', () => {
  it('treats GPU quota as "used up", a missing person as a refused photo, anything else as down', () => {
    expect(jobError({ msg: 'process_completed', output: { error: 'You have exceeded your GPU quota' } }).kind).toBe('quota');
    expect(jobError({ msg: 'process_completed', output: { error: 'No pose detected in the image' } }).kind).toBe('rejected');
    expect(jobError({ msg: 'process_completed', output: { error: 'CUDA error' } }).kind).toBe('unavailable');
  });
  it('picks FASHN categories from the garment', () => {
    expect(fashnCategory({ shape: 'kurta', length: 'knee' })).toBe('one-pieces');
    expect(fashnCategory({ shape: 'kurta', length: 'hip' })).toBe('tops');
    expect(fashnCategory({ shape: 'trousers', length: 'ankle' })).toBe('bottoms');
    expect(fashnCategory({ shape: 'shirt', length: 'hip' })).toBe('tops');
  });
});

describe('AI configuration', () => {
  it('uses FASHN first when its key is set, then the demos', () => {
    expect(loadAiConfig({ FASHN_API_KEY: 'f', HF_TOKEN: 'h' }).dress).toEqual(['fashn', 'hf-demo']);
    expect(loadAiConfig({ HF_TOKEN: 'h' })).toMatchObject({ dress: ['hf-demo'], model: ['hf-demo'], dailyLimit: 60 });
    expect(loadAiConfig({})).toMatchObject({ dress: [], model: [] });
  });
  it('refuses unknown providers, missing keys, the fake provider in production, and bad numbers', () => {
    expect(() => loadAiConfig({ AI_DRESS_PROVIDERS: 'magic' })).toThrow(/unknown providers/);
    expect(() => loadAiConfig({ AI_DRESS_PROVIDERS: 'fashn' })).toThrow(/FASHN_API_KEY/);
    expect(() => loadAiConfig({ NODE_ENV: 'production', AI_DRESS_PROVIDERS: 'fake' })).toThrow(/development only/);
    expect(() => loadAiConfig({ AI_DAILY_LIMIT: 'lots' })).toThrow(/whole number/);
  });
});

describe('log lines', () => {
  it('leave out emails, tokens, picture data and rejected database values', async () => {
    const { safeError } = await import('../src/http.js');
    const line = safeError(
      Object.assign(new Error(`E11000 duplicate key error dup key: { email: "a@b.com" } for x@y.org Bearer abc.def hf_${'x'.repeat(20)} ${'A'.repeat(150)}`), { name: 'MongoServerError', code: 11000 }),
    );
    expect(line).toMatch(/^MongoServerError \(11000\)/);
    for (const leak of ['a@b.com', 'x@y.org', 'abc.def', 'hf_x', 'AAAA']) expect(line).not.toContain(leak);
  });
});
