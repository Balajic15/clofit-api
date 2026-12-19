/** Colour distance in CIELAB (ΔE 1976). Under about 10 reads as "the same colour" for clothes. */

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function toLinear(c: number): number {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

export function hexToLab(hex: string): [number, number, number] {
  const [r, g, b] = hexToRgb(hex).map(toLinear) as [number, number, number];
  const x = (r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047;
  const y = r * 0.2126 + g * 0.7152 + b * 0.0722;
  const z = (r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const [fx, fy, fz] = [f(x), f(y), f(z)];
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function deltaE(a: string, b: string): number {
  const [l1, a1, b1] = hexToLab(a);
  const [l2, a2, b2] = hexToLab(b);
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2);
}

/** A few colour words the agent may be given instead of a hex value. */
export const COLOR_WORDS: Record<string, string> = {
  black: '#1a1a1a', white: '#f5f5f5', grey: '#8a8a8a', gray: '#8a8a8a', red: '#c0262d', maroon: '#7a1f2b',
  pink: '#e98aa8', orange: '#e8792b', yellow: '#f2c230', mustard: '#d4a017', green: '#2f8a4c', olive: '#6b7a2c',
  teal: '#1f7a7a', blue: '#2a5bd7', navy: '#1f2f5f', indigo: '#33407a', purple: '#6f3a9c', brown: '#7a4b2a',
  beige: '#d9c3a0', cream: '#f3ead2', gold: '#c9a227',
};

export function toHex(color: string): string | null {
  const c = color.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(c)) return c;
  return COLOR_WORDS[c] ?? null;
}
