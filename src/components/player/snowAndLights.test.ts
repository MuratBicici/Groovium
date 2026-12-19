import { describe, expect, it } from 'vitest';
import {
  bulbPlaces,
  capDepth,
  chaseGlow,
  chaseSpeed,
  roofDepth,
  settled,
  WIRE_SWING,
  wireAt,
  wireTurns,
} from './snowAndLights';

describe("winter's snow and lights", () => {
  it('lets more snow lie on larger buttons, within reason', () => {
    expect(capDepth(6)).toBe(2.5);
    expect(capDepth(18)).toBeCloseTo(5.04);
    expect(capDepth(60)).toBe(7);
  });

  it('settles over its time, stops at full, and is there at once without time', () => {
    expect(settled(0, 6, 10, 60)).toBe(1);
    expect(settled(5.9, 6, 10, 60)).toBe(6);
    expect(settled(0, 6, 0.016, 0)).toBe(6);
    expect(settled(-3, 6, 0, 60)).toBe(0);
  });

  it('lies deep on the roof, thins round the corner, and all but goes down the sides', () => {
    const top = roofDepth(120, 1, -1, 0, 1);
    const corner = roofDepth(120, Math.SQRT1_2, -1, 0, 1);
    expect(top).toBeGreaterThan(6);
    expect(corner).toBeLessThan(top * 0.6);
    expect(roofDepth(120, 0, -1, 0, 1)).toBe(0);
    // Down a side only clumps, and fewer the further down.
    const near = Math.max(...Array.from({ length: 40 }, (_, y) => roofDepth(0, 0, y, -1, 1)));
    const far = Math.max(...Array.from({ length: 40 }, (_, y) => roofDepth(0, 0, 200 + y, -1, 1)));
    expect(near).toBeGreaterThan(0.5);
    expect(near).toBeLessThan(3);
    expect(far).toBeLessThan(0.05);
    // Half settled is half as deep.
    expect(roofDepth(120, 1, -1, 0, 0.5)).toBeCloseTo(top / 2);
  });

  it('turns the wire round the edge in whole turns, in front and behind by halves', () => {
    expect(wireTurns(1200)).toBe(40);
    expect(wireTurns(5)).toBe(1);
    const length = 300;
    const samples = Array.from({ length: 300 }, (_, s) => wireAt(s, length, 0, 0));
    const front = samples.filter((w) => w.front).length;
    expect(front / samples.length).toBeCloseTo(0.5, 1);
    for (const w of samples) expect(Math.abs(w.offset - 1.5)).toBeLessThanOrEqual(WIRE_SWING + 1e-9);
    // On top it rides on the snow, half in it.
    expect(wireAt(0, length, 10, 1).offset).toBeCloseTo(5.5 + WIRE_SWING);
  });

  it('hangs two bulbs to a turn, all along the edge', () => {
    const places = bulbPlaces(300);
    expect(places).toHaveLength(20);
    expect(places[0]).toBeCloseTo(7.5);
    expect(places.at(-1)).toBeLessThanOrEqual(300);
  });

  it('flows: brightest where the flow is, dim behind, and steady when still', () => {
    expect(chaseGlow(4, 4, false)).toBe(1);
    expect(chaseGlow(1, 4, false)).toBeCloseTo(0.3);
    expect(chaseGlow(3, 4, false)).toBeLessThan(1);
    expect(chaseGlow(3, 4, false)).toBeGreaterThan(chaseGlow(5, 4, false));
    expect(chaseGlow(4, 4, true)).toBe(0.8);
    expect(chaseSpeed(1, true)).toBeGreaterThan(chaseSpeed(0, true));
    expect(chaseSpeed(1, false)).toBeLessThan(chaseSpeed(0, true));
  });
});
