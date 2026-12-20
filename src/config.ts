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
}

export type DressProviderName = 'fashn' | 'hf-demo' | 'fake';
export type ModelProviderName = 'hf-demo' | 'fake';

export interface AiConfig {
  /** Tried in this order. */
  dress: DressProviderName[];
  model: ModelProviderName[];
  hfToken: string;
  fashnApiKey: string;
  fashnCostUsd: number;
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

/** Which AI providers to use. Default: the commercial FASHN API when its key is set, then the HF demos. */
export function loadAiConfig(env: NodeJS.ProcessEnv): AiConfig {
  const hfToken = env.HF_TOKEN ?? '';
  const fashnApiKey = env.FASHN_API_KEY ?? '';
  const dress = list(env.AI_DRESS_PROVIDERS, ['fashn', 'hf-demo', 'fake'] as const, 'AI_DRESS_PROVIDERS') ?? [...(fashnApiKey ? (['fashn'] as const) : []), ...(hfToken ? (['hf-demo'] as const) : [])];
  const model = list(env.AI_MODEL_PROVIDERS, ['hf-demo', 'fake'] as const, 'AI_MODEL_PROVIDERS') ?? (hfToken ? (['hf-demo'] as const) : []);
  if (dress.includes('fashn') && !fashnApiKey) throw new Error('AI_DRESS_PROVIDERS lists fashn but FASHN_API_KEY is empty');
  if ((dress.includes('hf-demo') || model.includes('hf-demo')) && !hfToken) throw new Error('hf-demo is listed but HF_TOKEN is empty');
  if (env.NODE_ENV === 'production' && (dress.includes('fake') || model.includes('fake'))) throw new Error('The fake AI provider is for development only');
  const fashnCostUsd = Number(env.FASHN_COST_USD ?? 0.075);
  if (!Number.isFinite(fashnCostUsd) || fashnCostUsd < 0) throw new Error('FASHN_COST_USD must be a number');
  return {
    dress: [...dress],
    model: [...model],
    hfToken,
    fashnApiKey,
    fashnCostUsd,
    dailyLimit: int(env.AI_DAILY_LIMIT ?? env.HF_DAILY_LIMIT, 60, 'AI_DAILY_LIMIT'),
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
  };
}
