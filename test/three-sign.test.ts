import { describe, expect, it } from 'vitest';
import { signRequest, verifyRequest } from '../src/three/sign.js';

const TOKEN = 'k'.repeat(32);
const BODY = Buffer.from('{"a":1}');
const TS = 1_700_000_000;
const NOW = TS * 1000;

describe('worker request signing', () => {
  it('matches the vector the Python worker also checks', () => {
    expect(signRequest(TOKEN, 'POST', '/run', BODY, TS)).toBe(SHARED_VECTOR);
  });

  it('verifies its own signature', () => {
    const h = signRequest(TOKEN, 'POST', '/run', BODY, TS);
    expect(verifyRequest(TOKEN, 'POST', '/run', BODY, h, NOW)).toBe(true);
    expect(verifyRequest(TOKEN, 'post', '/run', BODY, h, NOW)).toBe(true);
  });

  it('refuses any change to the body, method, path or token', () => {
    const h = signRequest(TOKEN, 'POST', '/run', BODY, TS);
    expect(verifyRequest(TOKEN, 'POST', '/run', Buffer.from('{"a":2}'), h, NOW)).toBe(false);
    expect(verifyRequest(TOKEN, 'GET', '/run', BODY, h, NOW)).toBe(false);
    expect(verifyRequest(TOKEN, 'POST', '/run?x=1', BODY, h, NOW)).toBe(false);
    expect(verifyRequest('j'.repeat(32), 'POST', '/run', BODY, h, NOW)).toBe(false);
  });

  it('refuses a signature more than 300 s old or ahead', () => {
    const h = signRequest(TOKEN, 'POST', '/run', BODY, TS);
    expect(verifyRequest(TOKEN, 'POST', '/run', BODY, h, NOW + 300_000)).toBe(true);
    expect(verifyRequest(TOKEN, 'POST', '/run', BODY, h, NOW + 301_000)).toBe(false);
    expect(verifyRequest(TOKEN, 'POST', '/run', BODY, h, NOW - 301_000)).toBe(false);
  });

  it('refuses a missing or garbled header', () => {
    for (const h of [undefined, '', 'Bearer x', 'CloFit-HMAC ts=abc,sig=00', `CloFit-HMAC ts=${TS},sig=zz`, `CloFit-HMAC ts=${TS}`]) {
      expect(verifyRequest(TOKEN, 'POST', '/run', BODY, h, NOW)).toBe(false);
    }
  });
});

// Pinned once from the implementation; worker3d/tests/test_sign.py checks the same string.
const SHARED_VECTOR = 'CloFit-HMAC ts=1700000000,sig=0cca856f1166f20ee169d84dcb077ef19cd86fa0ff5ba5f623e123bf8b8af57b';
