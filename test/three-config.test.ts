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
      redisUrls: [BASE.REDIS_URL],
      queuePrefix: 'clofit-dev',
      workerUrl: 'https://w.example',
      workerToken: 'k'.repeat(32),
      publicApiUrl: 'https://api.example',
      capUsd: 25,
      usdPerSecond: 0.000222,
      workerKind: 'http',
      hfToken: '',
      dailyGpuSeconds: 0,
    });
  });

  it('knows a Hugging Face ZeroGPU Space: free, with a daily GPU allowance', () => {
    const space = { ...BASE, WORKER_URL: 'https://someone-clofit-worker3d.hf.space', HF_TOKEN: 'hf_' + 'x'.repeat(30) };
    expect(loadThreeConfig(space)).toMatchObject({ workerKind: 'hf-space', hfToken: space.HF_TOKEN, dailyGpuSeconds: 270, usdPerSecond: 0 });
    expect(loadThreeConfig({ ...space, GPU_DAILY_SECONDS: '120' })?.dailyGpuSeconds).toBe(120);
    expect(() => loadThreeConfig({ ...space, HF_TOKEN: '' })).toThrow(/HF_TOKEN/);
  });

  it('takes up to four Redis databases, split by job type', () => {
    const urls = ['rediss://a:1', 'rediss://b:2', 'rediss://c:3', 'rediss://d:4'];
    expect(loadThreeConfig({ ...BASE, REDIS_URL: '', REDIS_URLS: urls.join(' , ') })?.redisUrls).toEqual(urls);
    expect(() => loadThreeConfig({ ...BASE, REDIS_URLS: [...urls, 'rediss://e:5'].join(',') })).toThrow(/REDIS_URLS/);
    expect(() => loadThreeConfig({ ...BASE, REDIS_URLS: 'http://a:1' })).toThrow(/REDIS_URLS/);
  });

  it('needs TLS to Redis in production', () => {
    expect(() => loadThreeConfig({ ...BASE, NODE_ENV: 'production' })).toThrow(/rediss/);
    expect(loadThreeConfig({ ...BASE, NODE_ENV: 'production', REDIS_URL: 'rediss://x:1' })?.redisUrls).toEqual(['rediss://x:1']);
  });

  it('keeps laptops off the production queues', () => {
    expect(() => loadThreeConfig({ ...BASE, QUEUE_PREFIX: 'clofit' })).toThrow(/QUEUE_PREFIX/);
    expect(loadThreeConfig({ ...BASE, NODE_ENV: 'production', REDIS_URL: 'rediss://x:1' })?.queuePrefix).toBe('clofit');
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
    const prod = { ...BASE, NODE_ENV: 'production', REDIS_URL: 'rediss://x:1' };
    expect(() => loadThreeConfig({ ...prod, WORKER_URL: 'http://w.example' })).toThrow(/WORKER_URL/);
    expect(loadThreeConfig(prod)?.workerUrl).toBe('https://w.example');
  });

  it('drops a trailing slash so paths join cleanly', () => {
    expect(loadThreeConfig({ ...BASE, WORKER_URL: 'https://w.example/', PUBLIC_API_URL: 'https://api.example/' })).toMatchObject({
      workerUrl: 'https://w.example',
      publicApiUrl: 'https://api.example',
    });
  });
});
