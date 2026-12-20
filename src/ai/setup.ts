/** Builds the AI gateway from configuration (see config.ts loadAiConfig). */
import type { AiConfig } from '../config.js';
import { AiGateway, type ProviderSettings } from './gateway.js';
import { fakeModel, fakeTryOn } from './providers/fake.js';
import { fashnTryOn } from './providers/fashn.js';
import { hfDemoModel, hfDemoTryOn } from './providers/hf-demo.js';
import type { ModelProvider, TryOnProvider } from './types.js';

/** Time and concurrency per provider. FASHN allows 6 predictions at once per organisation, shared by both servers. */
const SETTINGS: Record<string, ProviderSettings> = {
  fashn: { timeoutMs: 120_000, concurrency: 3 },
  'hf-demo': { timeoutMs: 150_000, concurrency: 2 },
  fake: { timeoutMs: 10_000, concurrency: 4 },
};

export function buildGateway(cfg: AiConfig): AiGateway {
  const dress = cfg.dress.map((name): { provider: TryOnProvider; settings: ProviderSettings } => {
    const provider = name === 'fashn' ? fashnTryOn(cfg.fashnApiKey, { costPerCall: cfg.fashnCostUsd }) : name === 'hf-demo' ? hfDemoTryOn(cfg.hfToken) : fakeTryOn();
    return { provider, settings: SETTINGS[name]! };
  });
  const model = cfg.model.map((name): { provider: ModelProvider; settings: ProviderSettings } => ({
    provider: name === 'hf-demo' ? hfDemoModel(cfg.hfToken) : fakeModel(),
    settings: SETTINGS[name]!,
  }));
  return new AiGateway(dress, model);
}
