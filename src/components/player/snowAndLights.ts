/**
 * The numbers behind winter's snow and lights (`Winter.tsx`), kept apart from
 * the drawing so they can be tested.
 */

/** The bulbs' colours, in turn along the wire. */
export const BULB_COLOURS = ['#ff5a5a', '#ffcd52', '#62d488', '#58adff', '#ff8ad0'] as const;

/** How far along the edge one turn of the wire round it takes, in CSS pixels, near enough. */
export const WIRE_PERIOD = 30;
/** How far either side of its middle the wire swings as it turns round the edge, in CSS pixels. */
export const WIRE_SWING = 5.5;
/** How many bulbs flow by as one: the length of the chase, in bulbs. */
const CHASE_LENGTH = 6;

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
 * How deep the snow on the window's roof is at a point of its edge, in CSS
 * pixels: deep on top, thinning round the corners as the edge turns away from
 * the sky (`up`, one facing straight up to nought facing sideways), and on the
 * sides only a few clumps that cling below the corners and soon give out.
 *
 * `x` is where across the page the point is, so the drifts stay where they
 * are while the window widens round them; `fromTop` how far down a side it
 * is; `side` tells the two sides' clumps apart; `share` how much of it has
 * settled, nought to one.
 */
export function roofDepth(x: number, up: number, fromTop: number, side: -1 | 0 | 1, share: number): number {
  const drift = 11 + 2.4 * Math.sin(x * 0.085 + 1) + 1.4 * Math.sin(x * 0.21 + 2) + 0.7 * Math.sin(x * 0.5);
  let depth = drift * Math.pow(Math.max(0, Math.min(1, up)), 1.7);
  if (side !== 0 && fromTop >= 0) {
    const clump = Math.pow(Math.max(0, Math.sin(fromTop * 0.19 + (side > 0 ? 1.3 : 0.2))), 8);
    depth += 2.6 * clump * Math.exp(-fromTop / 40);
  }
  return depth * Math.max(0, Math.min(1, share));
}

/** How many times the wire turns round an edge `length` long: whole turns, about `WIRE_PERIOD` apart. */
export function wireTurns(length: number): number {
  return Math.max(1, Math.round(length / WIRE_PERIOD));
}

/**
 * The wire at `s` along an edge `length` long: how far out from the edge it
 * is (negative is over the window), and whether it is passing in front of the
 * edge or round behind it. It rides on the snow on top — half in it — and
 * close against the window down the sides.
 */
export function wireAt(s: number, length: number, depth: number, up: number): { offset: number; front: boolean } {
  const phi = (2 * Math.PI * s * wireTurns(length)) / Math.max(1, length);
  const u = Math.max(0, Math.min(1, up));
  const middle = depth * 0.55 * u + (1 - u) * 1.5;
  const turn = ((phi % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  return { offset: middle + WIRE_SWING * Math.cos(phi), front: turn > 0 && turn < Math.PI };
}

/** Where along an edge `length` long the bulbs hang: two to a turn, a quarter of a turn in. */
export function bulbPlaces(length: number): number[] {
  const turn = Math.max(1, length) / wireTurns(length);
  const places: number[] = [];
  for (let s = turn * 0.25; s <= length; s += turn / 2) places.push(s);
  return places;
}

/**
 * How brightly bulb `n` shows as the light flows along the string, nought to
 * one: brightest where the flow is, fading behind it, and dim but never dark
 * in between. `flow` is how many bulbs it has come along. Still, every bulb
 * glows the same — for reduced motion.
 */
export function chaseGlow(n: number, flow: number, still: boolean): number {
  if (still) return 0.8;
  const behind = (((flow - n) % CHASE_LENGTH) + CHASE_LENGTH) % CHASE_LENGTH;
  return 0.3 + 0.7 * Math.max(0, 1 - behind / 2.2);
}

/** How fast the light flows, in bulbs a second: steady, quicker on a hit, slower with nothing playing. */
export function chaseSpeed(kick: number, playing: boolean): number {
  const k = Math.max(0, Math.min(1, kick));
  return playing ? 5 + 14 * k : 3;
}
