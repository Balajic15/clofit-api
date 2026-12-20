/** Builds the AI gateway from configuration (see config.ts loadAiConfig). */
import type { AiConfig } from '../config.js';
import { AiGateway, type ProviderSettings } from './gateway.js';
import { fakeModel, fakeTryOn } from './providers/fake.js';
import { photoroomTryOn } from './providers/photoroom.js';
import type { ModelProvider, TryOnProvider } from './types.js';

/**
 * Time and concurrency per provider. Photoroom's default limit is 60 pictures a minute per account,
 * shared by both servers; its tutorial suggests a 180-second timeout.
 */
const SETTINGS: Record<string, ProviderSettings> = {
  photoroom: { timeoutMs: 180_000, concurrency: 4 },
  fake: { timeoutMs: 10_000, concurrency: 4 },
};

export function buildGateway(cfg: AiConfig): AiGateway {
  const dress = cfg.dress.map((name): { provider: TryOnProvider; settings: ProviderSettings } => ({
    provider: name === 'photoroom' ? photoroomTryOn(cfg.photoroomApiKey, { costPerCall: cfg.photoroomCostUsd }) : fakeTryOn(),
    settings: SETTINGS[name]!,
  }));
  const model = cfg.model.map((name): { provider: ModelProvider; settings: ProviderSettings } => ({ provider: fakeModel(), settings: SETTINGS[name]! }));
  return new AiGateway(dress, model);
}
