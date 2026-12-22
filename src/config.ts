import 'dotenv/config';

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable ${name} (see api/.env.example)`);
  return v;
}

export interface Config {
  port: number;
  mongoUri: string;
  dbName: string;
  jwtSecret: string;
  geminiApiKey: string;
  geminiModel: string;
  ai: AiConfig;
  webOrigins: string[];
  consentVersion: string;
  /** 3D avatars and garment models; null when Redis or the GPU worker is not set up. */
  three: ThreeConfig | null;
}

export interface ThreeConfig {
  /** 1 to 4 Redis databases, split by job type: avatar, garment3d, fit, standby (see three/queue.ts). */
  redisUrls: string[];
  /** BullMQ key prefix: "clofit" in production, "clofit-dev" on a laptop sharing the same Redis. */
  queuePrefix: string;
  workerUrl: string;
  /** Signs every request between the API and the worker (both ways). */
  workerToken: string;
  /** The API's own public address, which the worker calls back to. */
  publicApiUrl: string;
  /** New avatar jobs stop for the month above this GPU spend. */
  capUsd: number;
  usdPerSecond: number;
  /** 'hf-space': a Hugging Face ZeroGPU Space (free, daily allowance); 'http': any host running worker3d/app.py. */
  workerKind: 'http' | 'hf-space';
  /** Hugging Face token the Space's GPU time is counted against (hf-space only). */
  hfToken: string;
  /** GPU seconds a day; new avatars stop and garment models wait until tomorrow above it. 0 = no daily limit. */
  dailyGpuSeconds: number;
}

export type DressProviderName = 'photoroom' | 'fake';
/** No 3D provider is in use for real shoppers: `fake` is for local demos and tests only. */
export type ModelProviderName = 'fake';

export interface AiConfig {
  /** One provider for real use (Photoroom); there is deliberately no fallback chain. */
  dress: DressProviderName[];
  model: ModelProviderName[];
  photoroomApiKey: string;
  photoroomCostUsd: number;
  /** Dressed pictures, and separately 3D models, per day across all servers. */
  dailyLimit: number;
  /** Jobs one server runs at once. */
  workerConcurrency: number;
}

function list<T extends string>(raw: string | undefined, allowed: readonly T[], name: string): T[] | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const items = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const bad = items.filter((i) => !(allowed as readonly string[]).includes(i));
  if (bad.length) throw new Error(`${name} has unknown providers: ${bad.join(', ')} (allowed: ${allowed.join(', ')})`);
  return items as T[];
}

function int(raw: string | undefined, fallback: number, name: string, min = 0): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`${name} must be a whole number of at least ${min}`);
  return n;
}

/**
 * Which AI providers to use. Try-on: Photoroom when a key is set. Outside production a
 * PHOTOROOM_SANDBOX_KEY (free, watermarked) is used in place of the paid key, so local work costs
 * nothing. Production refuses sandbox keys unless PHOTOROOM_ALLOW_SANDBOX=1 says so on purpose
 * (every picture then carries Photoroom's watermark), e.g. while the paid plan isn't set up.
 */
export function loadAiConfig(env: NodeJS.ProcessEnv): AiConfig {
  const production = env.NODE_ENV === 'production';
  const allowSandbox = !production || env.PHOTOROOM_ALLOW_SANDBOX === '1';
  const photoroomApiKey = (allowSandbox && env.PHOTOROOM_SANDBOX_KEY) || env.PHOTOROOM_API_KEY || '';
  const dress = list(env.AI_DRESS_PROVIDERS, ['photoroom', 'fake'] as const, 'AI_DRESS_PROVIDERS') ?? (photoroomApiKey ? (['photoroom'] as const) : []);
  const model = list(env.AI_MODEL_PROVIDERS, ['fake'] as const, 'AI_MODEL_PROVIDERS') ?? [];
  if (dress.length > 1) throw new Error('AI_DRESS_PROVIDERS takes one provider');
  if (dress.includes('photoroom') && !photoroomApiKey) throw new Error('AI_DRESS_PROVIDERS lists photoroom but PHOTOROOM_API_KEY is empty');
  if (!allowSandbox && photoroomApiKey.startsWith('sandbox_')) throw new Error('PHOTOROOM_API_KEY is a sandbox key: it watermarks every picture; use the live key in production');
  if (production && (dress.includes('fake') || model.includes('fake'))) throw new Error('The fake AI provider is for development only');
  const photoroomCostUsd = Number(env.PHOTOROOM_COST_USD ?? 0.1);
  if (!Number.isFinite(photoroomCostUsd) || photoroomCostUsd < 0) throw new Error('PHOTOROOM_COST_USD must be a number');
  return {
    dress: [...dress],
    model: [...model],
    photoroomApiKey,
    photoroomCostUsd,
    dailyLimit: int(env.AI_DAILY_LIMIT, 60, 'AI_DAILY_LIMIT'),
    workerConcurrency: int(env.AI_WORKER_CONCURRENCY, 2, 'AI_WORKER_CONCURRENCY', 1),
  };
}

export function loadConfig(): Config {
  const jwtSecret = need('JWT_SECRET');
  if (jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
  const webOrigins = (process.env.WEB_ORIGINS ?? 'http://localhost:4200').split(',').map((s) => s.trim()).filter(Boolean);
  if (process.env.NODE_ENV === 'production') {
    // The camera needs https, and an open CORS list would let any site use the API with a stolen token.
    const bad = webOrigins.filter((o) => !/^https:\/\/[^*]+$/.test(o));
    if (bad.length) throw new Error(`WEB_ORIGINS must be https addresses in production: ${bad.join(', ')}`);
  }
  return {
    port: int(process.env.PORT, 3000, 'PORT', 1),
    mongoUri: need('MONGODB_URI'),
    dbName: process.env.MONGODB_DB ?? 'clofit',
    jwtSecret,
    geminiApiKey: need('GEMINI_API_KEY'),
    geminiModel: process.env.GEMINI_MODEL ?? 'gemini-flash-latest',
    ai: loadAiConfig(process.env),
    webOrigins,
    consentVersion: process.env.CONSENT_VERSION ?? '2026-12-19',
    three: loadThreeConfig(process.env),
  };
}

function money(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a number of at least 0`);
  return n;
}

/**
 * 3D is on only when both Redis (the job queue) and the GPU worker are set. Without them the rest of
 * the API runs as before and /v1/3d/status says 3D is off.
 */
export function loadThreeConfig(env: NodeJS.ProcessEnv): ThreeConfig | null {
  const redisUrls = (env.REDIS_URLS?.trim() || env.REDIS_URL?.trim() || '').split(',').map((u) => u.trim()).filter(Boolean);
  const workerUrl = (env.WORKER_URL?.trim() ?? '').replace(/\/+$/, '');
  if (!redisUrls.length || !workerUrl) return null;
  if (redisUrls.length > 4) throw new Error('REDIS_URLS takes at most 4 addresses (avatar, garment3d, fit, standby)');
  if (redisUrls.some((u) => !/^rediss?:\/\//.test(u))) throw new Error('REDIS_URLS must be redis:// or rediss:// addresses');
  if (env.NODE_ENV === 'production' && redisUrls.some((u) => !u.startsWith('rediss://'))) throw new Error('Redis must use TLS (rediss://) in production');
  const workerToken = env.WORKER_TOKEN ?? '';
  if (workerToken.length < 32) throw new Error('WORKER_TOKEN must be at least 32 characters');
  const publicApiUrl = (env.PUBLIC_API_URL?.trim() ?? '').replace(/\/+$/, '');
  if (!publicApiUrl) throw new Error('PUBLIC_API_URL must be set when 3D is on (the worker calls back to it)');
  if (env.NODE_ENV === 'production' && !workerUrl.startsWith('https://')) throw new Error('WORKER_URL must be an https address in production');
  // Laptops share the production Redis: only production may use the production queues.
  const production = env.NODE_ENV === 'production';
  const queuePrefix = env.QUEUE_PREFIX?.trim() || (production ? 'clofit' : 'clofit-dev');
  if (!production && queuePrefix === 'clofit') throw new Error('QUEUE_PREFIX "clofit" is for production only: use e.g. clofit-dev');
  const workerKind = env.WORKER_KIND === 'http' || env.WORKER_KIND === 'hf-space' ? env.WORKER_KIND : new URL(workerUrl).hostname.endsWith('.hf.space') ? 'hf-space' : 'http';
  const hfToken = env.HF_TOKEN?.trim() ?? '';
  if (workerKind === 'hf-space' && !hfToken) throw new Error('HF_TOKEN must be set when the worker is a Hugging Face Space');
  const space = workerKind === 'hf-space';
  return {
    redisUrls,
    queuePrefix,
    workerUrl,
    workerToken,
    publicApiUrl,
    capUsd: money(env.GPU_MONTHLY_USD_CAP, 25, 'GPU_MONTHLY_USD_CAP'),
    usdPerSecond: money(env.GPU_USD_PER_SECOND, space ? 0 : 0.000222, 'GPU_USD_PER_SECOND'),
    workerKind,
    hfToken: space ? hfToken : '',
    dailyGpuSeconds: money(env.GPU_DAILY_SECONDS, space ? 270 : 0, 'GPU_DAILY_SECONDS'),
  };
}
