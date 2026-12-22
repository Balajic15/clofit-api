import { describe, expect, it } from 'vitest';
import { loadThreeConfig } from '../src/config.js';

const BASE = {
  REDIS_URL: 'redis://localhost:6379',
  WORKER_URL: 'https://w.example',
  WORKER_TOKEN: 'k'.repeat(32),
  PUBLIC_API_URL: 'https://api.example',
};

describe('loadThreeConfig', () => {
  it('is off when Redis and the worker are not set', () => {
    expect(loadThreeConfig({})).toBeNull();
    expect(loadThreeConfig({ REDIS_URL: BASE.REDIS_URL })).toBeNull();
    expect(loadThreeConfig({ WORKER_URL: BASE.WORKER_URL })).toBeNull();
  });

  it('uses the defaults from the design', () => {
    expect(loadThreeConfig(BASE)).toEqual({
      redisUrl: BASE.REDIS_URL,
      queuePrefix: 'clofit',
      workerUrl: 'https://w.example',
      workerToken: 'k'.repeat(32),
      publicApiUrl: 'https://api.example',
      capUsd: 25,
      usdPerSecond: 0.000222,
    });
  });

  it('refuses a short worker token', () => {
    expect(() => loadThreeConfig({ ...BASE, WORKER_TOKEN: 'short' })).toThrow(/WORKER_TOKEN/);
  });

  it('needs the public API address the worker calls back to', () => {
    expect(() => loadThreeConfig({ ...BASE, PUBLIC_API_URL: '' })).toThrow(/PUBLIC_API_URL/);
  });

  it('refuses a bad monthly cap', () => {
    expect(() => loadThreeConfig({ ...BASE, GPU_MONTHLY_USD_CAP: '-1' })).toThrow(/GPU_MONTHLY_USD_CAP/);
    expect(() => loadThreeConfig({ ...BASE, GPU_MONTHLY_USD_CAP: 'abc' })).toThrow(/GPU_MONTHLY_USD_CAP/);
    expect(loadThreeConfig({ ...BASE, GPU_MONTHLY_USD_CAP: '0' })?.capUsd).toBe(0);
  });

  it('needs https to the worker in production', () => {
    expect(() => loadThreeConfig({ ...BASE, NODE_ENV: 'production', WORKER_URL: 'http://w.example' })).toThrow(/WORKER_URL/);
    expect(loadThreeConfig({ ...BASE, NODE_ENV: 'production' })?.workerUrl).toBe('https://w.example');
  });

  it('drops a trailing slash so paths join cleanly', () => {
    expect(loadThreeConfig({ ...BASE, WORKER_URL: 'https://w.example/', PUBLIC_API_URL: 'https://api.example/' })).toMatchObject({
      workerUrl: 'https://w.example',
      publicApiUrl: 'https://api.example',
    });
  });
});
