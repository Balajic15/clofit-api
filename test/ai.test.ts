import { describe, expect, it } from 'vitest';
import { AiGateway, AiUnavailable } from '../src/ai/gateway.js';
import { fakeModel, tinyGlb } from '../src/ai/providers/fake.js';
import { photoroomPrompt, photoroomTryOn } from '../src/ai/providers/photoroom.js';
import { CircuitBreaker, Semaphore, TimeoutError, withTimeout } from '../src/ai/resilience.js';
import { ProviderError, garmentCategory, type Img, type TryOnProvider } from '../src/ai/types.js';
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

describe('Photoroom adapter (against Photoroom’s documented API, with a stand-in for the network)', () => {
  type Call = { url: string; init?: RequestInit };
  function fakePhotoroom(answer: () => Response) {
    const calls: Call[] = [];
    const fetchFn = async (url: string, init?: RequestInit) => (calls.push({ url, init }), answer());
    return { calls, fetchFn };
  }
  const signal = new AbortController().signal;
  const picture = () => new Response(new Uint8Array(dressed.data), { status: 200, headers: { 'content-type': 'image/jpeg' } });

  it('sends the garment, and the shopper’s photo as both model and scene, and returns the picture', async () => {
    const f = fakePhotoroom(picture);
    const got = await photoroomTryOn('k', { fetchFn: f.fetchFn }).dress({ person, garment, spec: SPEC }, signal);
    expect(got).toMatchObject({ mime: 'image/jpeg' });
    expect(got.data.equals(dressed.data)).toBe(true);
    const call = f.calls[0]!;
    expect(call.url).toBe('https://image-api.photoroom.com/v2/edit');
    expect((call.init!.headers as Record<string, string>)['x-api-key']).toBe('k');
    const form = call.init!.body as FormData;
    expect(form.get('virtualModel.mode')).toBe('ai.auto');
    expect(form.get('removeBackground')).toBe('false');
    expect(form.get('referenceBox')).toBe('originalImage');
    expect(form.get('imageFile')).toBeInstanceOf(Blob);
    const me = Buffer.from(await (form.get('virtualModel.model.custom.imageFile') as Blob).arrayBuffer());
    const scene = Buffer.from(await (form.get('virtualModel.scene.custom.imageFile') as Blob).arrayBuffer());
    expect(me.equals(person.data) && scene.equals(person.data)).toBe(true);
    expect(String(form.get('virtualModel.prompt'))).toMatch(/^Preserve the original person/);
    expect(form.get('virtualModel.pose')).toBeNull();
  });

  it('maps Photoroom’s errors to what CloFit does next', async () => {
    const answer = (status: number, message = 'x') => fakePhotoroom(() => new Response(JSON.stringify({ error: { message } }), { status })).fetchFn;
    const run = (status: number) => photoroomTryOn('k', { fetchFn: answer(status) }).dress({ person, garment, spec: SPEC }, signal);
    await expect(run(400)).rejects.toMatchObject({ kind: 'rejected', code: '400' });
    await expect(run(401)).rejects.toMatchObject({ kind: 'config' });
    await expect(run(402)).rejects.toMatchObject({ kind: 'quota' });
    await expect(run(429)).rejects.toMatchObject({ kind: 'unavailable' });
    await expect(run(500)).rejects.toMatchObject({ kind: 'unavailable' });
    const notPicture = fakePhotoroom(() => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
    await expect(photoroomTryOn('k', { fetchFn: notPicture.fetchFn }).dress({ person, garment, spec: SPEC }, signal)).rejects.toMatchObject({ kind: 'bad_output' });
  });

  it('asks to change only the part of the outfit the garment replaces', () => {
    expect(photoroomPrompt({ shape: 'trousers', length: 'ankle' })).toMatch(/lower-body clothing to the garment.*keep the upper-body/);
    expect(photoroomPrompt({ shape: 'shirt', length: 'hip' })).toMatch(/upper-body clothing to the garment.*keep the lower-body/);
    expect(photoroomPrompt({ shape: 'dress', length: 'knee' })).toMatch(/only the outfit/);
    expect(photoroomPrompt()).toMatch(/only the clothing that the garment shown replaces/);
    expect(photoroomPrompt()).toMatch(/whole body from head to feet exactly as in the original photo: do not crop, zoom, re-pose/);
    expect(garmentCategory({ shape: 'kurta', length: 'knee' })).toBe('one-pieces');
    expect(garmentCategory({ shape: 'kurta', length: 'hip' })).toBe('tops');
  });
});

describe('AI configuration', () => {
  it('uses Photoroom when its key is set, with no fallback and no 3D provider', () => {
    expect(loadAiConfig({ PHOTOROOM_API_KEY: 'sk_pr_live' })).toMatchObject({ dress: ['photoroom'], model: [], photoroomApiKey: 'sk_pr_live', dailyLimit: 60 });
    expect(loadAiConfig({})).toMatchObject({ dress: [], model: [] });
    expect(() => loadAiConfig({ AI_DRESS_PROVIDERS: 'photoroom,fake', PHOTOROOM_API_KEY: 'k' })).toThrow(/one provider/);
  });
  it('uses the free sandbox key outside production only, and refuses it in production', () => {
    expect(loadAiConfig({ PHOTOROOM_API_KEY: 'sk_pr_live', PHOTOROOM_SANDBOX_KEY: 'sandbox_sk_pr_x' }).photoroomApiKey).toBe('sandbox_sk_pr_x');
    expect(loadAiConfig({ NODE_ENV: 'production', PHOTOROOM_API_KEY: 'sk_pr_live', PHOTOROOM_SANDBOX_KEY: 'sandbox_sk_pr_x' }).photoroomApiKey).toBe('sk_pr_live');
    expect(() => loadAiConfig({ NODE_ENV: 'production', PHOTOROOM_API_KEY: 'sandbox_sk_pr_x' })).toThrow(/sandbox/);
    // Only on purpose: PHOTOROOM_ALLOW_SANDBOX=1 (watermarked pictures while the paid plan isn't set up).
    expect(loadAiConfig({ NODE_ENV: 'production', PHOTOROOM_ALLOW_SANDBOX: '1', PHOTOROOM_SANDBOX_KEY: 'sandbox_sk_pr_x' })).toMatchObject({ dress: ['photoroom'], photoroomApiKey: 'sandbox_sk_pr_x' });
    expect(() => loadAiConfig({ NODE_ENV: 'production', PHOTOROOM_ALLOW_SANDBOX: 'yes', PHOTOROOM_API_KEY: 'sandbox_sk_pr_x' })).toThrow(/sandbox/);
  });
  it('refuses unknown providers, missing keys, the fake provider in production, and bad numbers', () => {
    expect(() => loadAiConfig({ AI_DRESS_PROVIDERS: 'hf-demo' })).toThrow(/unknown providers/);
    expect(() => loadAiConfig({ AI_DRESS_PROVIDERS: 'photoroom' })).toThrow(/PHOTOROOM_API_KEY/);
    expect(() => loadAiConfig({ NODE_ENV: 'production', AI_DRESS_PROVIDERS: 'fake' })).toThrow(/development only/);
    expect(() => loadAiConfig({ AI_DAILY_LIMIT: 'lots' })).toThrow(/whole number/);
  });
});

describe('log lines', () => {
  it('leave out emails, tokens, picture data and rejected database values', async () => {
    const { safeError } = await import('../src/http.js');
    const line = safeError(
      Object.assign(new Error(`E11000 duplicate key error dup key: { email: "a@b.com" } for x@y.org Bearer abc.def hf_${'x'.repeat(20)} sk_pr_default_abc123 nvapi-zzz999 ${'A'.repeat(150)}`), { name: 'MongoServerError', code: 11000 }),
    );
    expect(line).toMatch(/^MongoServerError \(11000\)/);
    for (const leak of ['a@b.com', 'x@y.org', 'abc.def', 'hf_x', 'AAAA', 'sk_pr_', 'nvapi-']) expect(line).not.toContain(leak);
  });
});
