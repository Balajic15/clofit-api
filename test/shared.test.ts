import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** The web app keeps its own copy of the shared types; they must not drift apart. */
const body = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').split('\n').slice(2).join('\n');

// Runs when the web app's folder sits next to this one (../web), as on the developer's PC.
// The API repo on its own (CI, Render) has no web copy to compare with.
const webShared = new URL('../../web/src/app/shared/', import.meta.url);

describe.skipIf(!existsSync(webShared))('shared code', () => {
  it('GarmentSpec is the same in the API and the web app', () => {
    expect(body('../../web/src/app/shared/garment-spec.ts')).toBe(body('../src/shared/garment-spec.ts'));
  });
  it('the colour helpers are the same in the API and the web app', () => {
    expect(readFileSync(new URL('../../web/src/app/shared/color.ts', import.meta.url), 'utf8')).toBe(readFileSync(new URL('../src/shared/color.ts', import.meta.url), 'utf8'));
  });
});
