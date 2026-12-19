import { describe, expect, it } from 'vitest';
import { bulbsAlong, capDepth, settled, twinkle } from './snowAndLights';

describe("winter's snow and lights", () => {
  it('hangs the bulbs evenly, clear of the corners', () => {
    const bulbs = bulbsAlong(340);
    expect(bulbs[0]).toBe(16);
    expect(bulbs.at(-1)).toBe(324);
    const gaps = bulbs.slice(1).map((x, i) => x - (bulbs[i] as number));
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThan(1e-9);
    expect(bulbsAlong(20)).toEqual([]);
  });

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

  it('twinkles calmly, and flashes half the bulbs on a hit', () => {
    for (let i = 0; i < 8; i += 1) {
      const calm = twinkle(i, 3.1, 0);
      expect(calm).toBeGreaterThanOrEqual(0.2);
      expect(calm).toBeLessThanOrEqual(0.9);
    }
    const lit = [0, 1, 2, 3].map((i) => twinkle(i, 3.1, 1));
    expect(lit.filter((v) => v === 1)).toHaveLength(2);
  });
});
