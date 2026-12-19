import { describe, expect, it } from 'vitest';
import { isBusy, modelChain } from '../src/agent/gemini.js';

describe('gemini model chain', () => {
  it('tries the chosen models first, then the backups, without repeats', () => {
    expect(modelChain('gemini-flash-latest')).toEqual(['gemini-flash-latest', 'gemini-3.5-flash', 'gemini-flash-lite-latest']);
    expect(modelChain('a, gemini-3.5-flash')).toEqual(['a', 'gemini-3.5-flash', 'gemini-flash-lite-latest']);
  });

  it('moves on only when Google is busy or failing', () => {
    expect(isBusy({ status: 503 })).toBe(true);
    expect(isBusy({ status: 429 })).toBe(true);
    expect(isBusy(new Error('{"error":{"code":503,"status":"UNAVAILABLE"}}'))).toBe(true);
    expect(isBusy(new Error('{"error":{"code":404,"message":"This model is no longer available"}}'))).toBe(true);
    expect(isBusy(new Error('{"error":{"code":504,"status":"DEADLINE_EXCEEDED"}}'))).toBe(true);
    expect(isBusy({ status: 400 })).toBe(false);
    expect(isBusy({ status: 403 })).toBe(false);
  });
});
