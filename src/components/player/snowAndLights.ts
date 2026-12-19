/**
 * The numbers behind winter's snow and lights (`Winter.tsx`), kept apart from
 * the drawing so they can be tested.
 */

/** The bulbs' colours, in turn along the wire. */
export const BULB_COLOURS = ['#ff6b6b', '#ffd166', '#7bd389', '#6cb4ff'] as const;

/** How far apart the bulbs hang, in CSS pixels. */
const BULB_GAP = 24;

/** Where the bulbs hang across a window `width` wide: evenly, clear of the rounded corners. */
export function bulbsAlong(width: number): number[] {
  const clear = 16;
  const room = width - 2 * clear;
  if (room <= 0) return [];
  const count = Math.floor(room / BULB_GAP) + 1;
  const gap = count > 1 ? room / (count - 1) : 0;
  return Array.from({ length: count }, (_, i) => clear + i * gap);
}

/** How deep snow lies on something round of radius `r` once settled: more on larger ones, within reason. */
export function capDepth(r: number): number {
  return Math.max(2.5, Math.min(7, r * 0.28));
}

/**
 * Snow a frame on: deeper by the share of `full` that `seconds` is of the time
 * it takes to settle, and never past `full`. With no time to settle, it is
 * there at once — for reduced motion.
 */
export function settled(depth: number, full: number, seconds: number, settleSeconds: number): number {
  if (settleSeconds <= 0) return full;
  return Math.min(full, Math.max(0, depth) + (full * Math.max(0, seconds)) / settleSeconds);
}

/**
 * How brightly bulb `i` shows, nought to one: each slowly in its own time,
 * and on a hit of the music every other one flashes, the two halves taking
 * turns from hit to hit.
 */
export function twinkle(i: number, seconds: number, kick: number): number {
  const calm = 0.55 + 0.35 * Math.sin(seconds * 1.3 + i * 2.4);
  const k = Math.max(0, Math.min(1, kick));
  if (k === 0) return calm;
  const turn = Math.floor(seconds * 2) % 2;
  const lit = (i + turn) % 2 === 0;
  return Math.min(1, lit ? calm + (1 - calm) * k : calm * (1 - 0.5 * k));
}
