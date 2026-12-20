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
  geminiImageModel: string;
  /** Try-on pictures allowed per day across all shoppers, to cap the cost. */
  tryOnDailyLimit: number;
  hfToken: string;
  hfDailyLimit: number;
  webOrigins: string[];
  consentVersion: string;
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
    port: Number(process.env.PORT ?? 3000),
    mongoUri: need('MONGODB_URI'),
    dbName: process.env.MONGODB_DB ?? 'clofit',
    jwtSecret,
    geminiApiKey: need('GEMINI_API_KEY'),
    geminiModel: process.env.GEMINI_MODEL ?? 'gemini-flash-latest',
    geminiImageModel: process.env.GEMINI_IMAGE_MODEL ?? '',
    tryOnDailyLimit: Number(process.env.TRYON_DAILY_LIMIT ?? 240),
    hfToken: process.env.HF_TOKEN ?? '',
    hfDailyLimit: Number(process.env.HF_DAILY_LIMIT ?? 60),
    webOrigins,
    consentVersion: process.env.CONSENT_VERSION ?? '2026-12-19',
  };
}
