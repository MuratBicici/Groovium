import { useEffect, useRef } from 'react';
import { levelFrom, watchBars } from '@/core/visualizer';
import { usePlayerStore } from '@/core/store';
import { prefersReducedMotion } from '@/core/utils/motion';
import { useShown } from '@/platform/shown';
import { DRAWER_WIDTH, PLAYER_WIDTH } from '@/platform/window';
import { BULB_COLOURS, bulbsAlong, capDepth, settled, twinkle } from './snowAndLights';

/**
 * Winter over the window, in front of everything: snow settling on the deck's
 * buttons and along the top edge, a string of lights under the top edge, and
 * frost in the corners. The falling snow is the backdrop's, behind; this is
 * what lies on things.
 *
 * What snow settles on is marked in the markup with `data-snow`, so a button
 * moving, or a drawer opening, carries its snow along: each is measured every
 * frame. A button something else is lying over — a sheet, a menu — has its
 * snow hidden rather than drawn on top of what covers it. Pressing one shakes
 * its snow off, and it starts settling again.
 *
 * Drawn about thirty times a second while nothing moves, and on every frame
 * while something does — a drawer opening carries the buttons along, and snow
 * drawn a frame late slid behind them — or snow is falling off a button;
 * nothing at all while the window is not shown. How deep it lies is kept
 * while the window is away, so it is still there when it comes back.
 */

/** How long snow takes to settle to its full depth, in seconds. */
const SETTLE_SECONDS = 75;
/** How often what is lying over each button is looked at again, in milliseconds. */
const COVER_EVERY_MS = 300;
/** How often the marked buttons are looked for again, in milliseconds: some come and go. */
const FIND_EVERY_MS = 1000;

interface Lying {
  /** How deep it has got, in CSS pixels. */
  depth: number;
  /** Whether something lies over the button just now. */
  covered: boolean;
  /** A number of its own, so no two caps have the same bumps. */
  seed: number;
}

interface Crumb {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  life: number;
}

export function Winter({ on }: { on: boolean }) {
  const shown = useShown();
  const canvas = useRef<HTMLCanvasElement | null>(null);
  /** How deep it lies on each button and along the top, kept across the window being put away. */
  const lying = useRef(new WeakMap<HTMLElement, Lying>());
  const edge = useRef<Lying>({ depth: 0, covered: false, seed: 0.7 });
  useEffect(() => {
    if (on) return;
    // Turned off, it melts: turned on again, it starts settling afresh.
    lying.current = new WeakMap();
    edge.current = { depth: 0, covered: false, seed: 0.7 };
  }, [on]);
  const playing = usePlayerStore((s) => s.playbackState === 'PLAYING');
  const playingRef = useRef(playing);
  useEffect(() => {
    playingRef.current = playing;
  }, [playing]);

  /** The music's level and how hard the last hit was, for the lights. */
  const heard = useRef({ level: 0, average: 0, kick: 0, since: 0 });
  useEffect(() => {
    if (!on || !shown) return;
    return watchBars((bars) => {
      const h = heard.current;
      const level = levelFrom(bars);
      h.average = h.average * 0.92 + level * 0.08;
      h.since += 1;
      // A jump above where it has been lately, not too soon after the last one.
      if (level > h.average * 1.3 + 0.04 && h.since > 6) {
        h.kick = 1;
        h.since = 0;
      }
      h.level = level;
    });
  }, [on, shown]);

  useEffect(() => {
    const c = canvas.current;
    if (!on || !shown || !c) return;
    const g = c.getContext('2d');
    if (!g) return;
    const still = prefersReducedMotion();
    const shell = c.parentElement?.parentElement;
    if (!shell) return;

    const deep = lying.current;
    const top = edge.current;
    if (still) top.depth = 6;
    let marked: HTMLElement[] = [];
    let foundAt = -Infinity;
    let coveredAt = -Infinity;
    let topCovered = false;
    const crumbs: Crumb[] = [];
    let frost: (HTMLCanvasElement | undefined)[] = [];
    let frostFor = '';
    let last = performance.now();
    let drawnAt = 0;
    /** Where everything was when last drawn, so a frame where something moved is never skipped. */
    let placed = '';
    /** The backing store's size, in CSS pixels: as wide as the window ever gets, and only ever grown. */
    let storeWidth = 0;
    let storeHeight = 0;
    let storeDpr = 0;
    let frame = 0;

    const shake = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-snow]') : null;
      if (!target) return;
      const snow = deep.get(target);
      if (!snow || snow.depth < 0.5 || still) {
        if (snow) snow.depth = 0;
        return;
      }
      const box = shell.getBoundingClientRect();
      const rect = target.getBoundingClientRect();
      const across = rect.width;
      for (let i = 0; i < Math.round(snow.depth * 5); i += 1) {
        crumbs.push({
          x: rect.left - box.left + Math.random() * across,
          y: rect.top - box.top + snow.depth * 0.3,
          vx: (Math.random() - 0.5) * 70,
          vy: -25 - Math.random() * 45,
          r: 0.8 + Math.random() * 1.5,
          life: 0.8 + Math.random() * 0.4,
        });
      }
      snow.depth = 0;
    };
    document.addEventListener('pointerdown', shake, true);

    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      const box = shell.getBoundingClientRect();
      const width = shell.clientWidth;
      const height = shell.clientHeight;
      if (width === 0 || height === 0) return;
      if (now - foundAt > FIND_EVERY_MS) {
        foundAt = now;
        marked = [...shell.querySelectorAll<HTMLElement>('[data-snow]')];
      }
      const rects = marked.map((el) => el.getBoundingClientRect());
      const where = `${box.left},${box.top},${width},${height}|${rects
        .map((r) => `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)}`)
        .join('|')}`;
      const moved = where !== placed;
      // Thirty a second is plenty for snow settling; every frame while
      // something moves or snow falls off.
      if (!moved && crumbs.length === 0 && now - drawnAt < 32) return;
      placed = where;
      drawnAt = now;
      const seconds = Math.min(0.1, (now - last) / 1000);
      last = now;

      // The page may be zoomed: rectangles come in the window's pixels, drawing is in the shell's.
      const per = width / box.width;
      const dpr = window.devicePixelRatio || 1;
      // Made as large as the window gets, once, and grown only: made again on
      // every frame of a drawer opening, it was a fresh backing store a frame,
      // and stretched to the new size in between, which is what slid.
      const needWidth = Math.max(width, PLAYER_WIDTH + DRAWER_WIDTH);
      if (needWidth > storeWidth || height > storeHeight || dpr !== storeDpr) {
        storeWidth = Math.max(storeWidth, needWidth);
        storeHeight = Math.max(storeHeight, height);
        storeDpr = dpr;
        c.width = Math.ceil(storeWidth * dpr);
        c.height = Math.ceil(storeHeight * dpr);
        c.style.width = `${storeWidth}px`;
        c.style.height = `${storeHeight}px`;
      }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, storeWidth, storeHeight);
      const light = document.documentElement.dataset.ground === 'light';
      const snowColour = light ? 'rgba(255,255,255,0.98)' : 'rgba(244,248,252,0.96)';
      const snowShade = light ? 'rgba(90,105,125,0.35)' : 'rgba(0,0,0,0.25)';

      const lookAgain = now - coveredAt > COVER_EVERY_MS;
      if (lookAgain) coveredAt = now;

      // Frost first, under the rest: each corner drawn once, then put in its place.
      const frostKey = `${dpr}/${light}`;
      if (frostKey !== frostFor) {
        frostFor = frostKey;
        frost = [0, 1, 2, 3].map((k) => paintFrostCorner(k, dpr, light));
      }
      const corners: [number, number, number, number][] = [
        [0, 0, 1, 1],
        [width, 0, -1, 1],
        [0, height, 1, -1],
        [width, height, -1, -1],
      ];
      corners.forEach(([cx, cy, sx, sy], k) => {
        const piece = frost[k];
        if (!piece) return;
        g.save();
        g.translate(cx, cy);
        g.scale(sx, sy);
        g.drawImage(piece, 0, 0, FROST_SIZE, FROST_SIZE);
        g.restore();
      });

      // Along the top edge, under the lights.
      if (lookAgain) {
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + 3);
        topCovered = !!hit && !hit.closest('header');
      }
      top.depth = settled(top.depth, 6, seconds, still ? 0 : SETTLE_SECONDS);
      if (!topCovered) {
        const radius = parseFloat(getComputedStyle(shell).borderTopLeftRadius) || 18;
        g.save();
        g.beginPath();
        g.roundRect(0, 0, width, height, radius);
        g.clip();
        bumps(g, 0, top.depth + 0.5, width, top.depth, top.seed, snowColour);
        g.restore();
        lights(g, width, now / 1000, heard.current, playingRef.current, still);
      }
      heard.current.kick *= Math.exp(-seconds / 0.3);

      marked.forEach((el, at) => {
        let snow = deep.get(el);
        if (!snow) {
          snow = { depth: still ? Infinity : 0, covered: false, seed: Math.random() * 10 };
          deep.set(el, snow);
        }
        const rect = rects[at];
        if (!rect || rect.width === 0 || rect.height === 0) return;
        const x = (rect.left - box.left) * per;
        const y = (rect.top - box.top) * per;
        const w = rect.width * per;
        const h = rect.height * per;
        const round = el.dataset.snow !== 'flat';
        const full = capDepth(Math.min(w, h) / 2);
        snow.depth = Math.min(full, settled(Math.min(snow.depth, full), full, seconds, still ? 0 : SETTLE_SECONDS));
        if (lookAgain) {
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + Math.min(4, rect.height / 3));
          snow.covered = !hit || !el.contains(hit);
        }
        if (snow.covered || snow.depth < 0.3) return;
        if (round) roundCap(g, x + w / 2, y + h / 2, Math.min(w, h) / 2, snow.depth, snow.seed, snowColour, snowShade);
        else bumps(g, x + 3, y + 0.5, w - 6, snow.depth, snow.seed, snowColour);
      });

      for (let i = crumbs.length - 1; i >= 0; i -= 1) {
        const p = crumbs[i] as Crumb;
        p.vy += 260 * seconds;
        p.x += p.vx * seconds;
        p.y += p.vy * seconds;
        p.life -= seconds;
        if (p.life <= 0 || p.y > height + 4) {
          crumbs.splice(i, 1);
          continue;
        }
        g.globalAlpha = Math.min(1, p.life * 1.5);
        g.fillStyle = snowColour;
        g.beginPath();
        g.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        g.fill();
      }
      g.globalAlpha = 1;
    };
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('pointerdown', shake, true);
      g.clearRect(0, 0, c.width, c.height);
    };
  }, [on, shown]);

  if (!on) return null;
  // Pinned to the corner of a box over the shell that clips it, as the
  // backdrop's canvases are, rather than stretched to the shell's size.
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-[45] overflow-clip rounded-[var(--radius-widget)]"
    >
      <canvas ref={canvas} className="absolute top-0 left-0" />
    </div>
  );
}

/** A drift of snow along a flat top: bumps of uneven height over `w`, sitting on `y`. */
function bumps(g: CanvasRenderingContext2D, x: number, y: number, w: number, depth: number, seed: number, colour: string): void {
  if (depth < 0.3 || w <= 0) return;
  const n = Math.max(3, Math.round(w / 9));
  const tops: [number, number][] = [];
  for (let i = 0; i <= n; i += 1) {
    // Thinner at the ends, as snow is at the edge of what it lies on.
    const ends = Math.min(1, Math.min(i, n - i) / 1.5 + 0.35);
    tops.push([x + (w * i) / n, y - depth * ends * (0.62 + 0.38 * Math.sin(seed + i * 1.7))]);
  }
  g.fillStyle = colour;
  g.beginPath();
  g.moveTo(x, y);
  g.lineTo(...(tops[0] as [number, number]));
  // Through the midpoints, each top a control point: soft mounds rather than teeth.
  for (let i = 1; i < tops.length; i += 1) {
    const [px, py] = tops[i - 1] as [number, number];
    const [qx, qy] = tops[i] as [number, number];
    g.quadraticCurveTo(px, py, (px + qx) / 2, (py + qy) / 2);
  }
  g.lineTo(...(tops[tops.length - 1] as [number, number]));
  g.lineTo(x + w, y);
  g.closePath();
  g.fill();
}

/** A cap of snow on top of something round, thickest at the top. */
function roundCap(
  g: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  depth: number,
  seed: number,
  colour: string,
  shade: string,
): void {
  const from = Math.PI * 1.12;
  const to = Math.PI * 1.88;
  const steps = 10;
  const outline = () => {
    g.beginPath();
    g.arc(cx, cy, r + 0.4, from, to);
    for (let i = steps; i >= 0; i -= 1) {
      const a = from + ((to - from) * i) / steps;
      const lift = depth * (0.6 + 0.4 * Math.sin(seed + i * 1.3)) * Math.sin((Math.PI * i) / steps);
      g.lineTo(cx + Math.cos(a) * (r + lift), cy + Math.sin(a) * (r + lift));
    }
    g.closePath();
  };
  // A soft line under it, so it reads as lying on the button and not painted on.
  g.save();
  g.translate(0, 0.8);
  g.fillStyle = shade;
  outline();
  g.fill();
  g.restore();
  g.fillStyle = colour;
  outline();
  g.fill();
}

/** The string of lights under the top edge, twinkling slowly, and with the beat while music plays. */
function lights(
  g: CanvasRenderingContext2D,
  width: number,
  seconds: number,
  heard: { kick: number },
  playing: boolean,
  still: boolean,
): void {
  const bulbs = bulbsAlong(width);
  if (bulbs.length === 0) return;
  g.strokeStyle = 'rgba(20,18,16,0.85)';
  g.lineWidth = 1;
  g.beginPath();
  for (let x = 0; x <= width; x += 4) g.lineTo(x, wireAt(x));
  g.stroke();
  bulbs.forEach((x, i) => {
    const y = wireAt(x) + 2.5;
    const colour = BULB_COLOURS[i % BULB_COLOURS.length] as string;
    const glow = still ? 0.8 : twinkle(i, seconds, playing ? heard.kick : 0);
    const halo = g.createRadialGradient(x, y, 0, x, y, 7.5);
    halo.addColorStop(0, `${colour}aa`);
    halo.addColorStop(1, `${colour}00`);
    g.globalAlpha = glow;
    g.fillStyle = halo;
    g.beginPath();
    g.arc(x, y, 7.5, 0, Math.PI * 2);
    g.fill();
    g.globalAlpha = 0.45 + 0.55 * glow;
    g.fillStyle = colour;
    g.beginPath();
    g.ellipse(x, y, 2, 2.9, 0, 0, Math.PI * 2);
    g.fill();
  });
  g.globalAlpha = 1;
}

/** Where the wire hangs at `x`: shallow swags between hooks ninety pixels apart, above the title bar's buttons. */
function wireAt(x: number): number {
  const swag = 90;
  const t = (((x % swag) + swag) % swag) / swag;
  return 5 + 4.5 * Math.sin(Math.PI * t);
}

/** How far frost reaches in from a corner, in CSS pixels: its piece's size. */
const FROST_SIZE = 48;

/**
 * Frost grown in from a corner, drawn once as a piece of its own with the
 * corner at its top left; turned to each corner as it is put there. Each of
 * the four a little different, by `k`.
 */
function paintFrostCorner(k: number, dpr: number, light: boolean): HTMLCanvasElement | undefined {
  const out = document.createElement('canvas');
  out.width = Math.ceil(FROST_SIZE * dpr);
  out.height = Math.ceil(FROST_SIZE * dpr);
  const g = out.getContext('2d');
  if (!g) return undefined;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.strokeStyle = light ? 'rgba(120,145,175,0.45)' : 'rgba(220,235,250,0.3)';
  g.lineWidth = 0.8;
  g.lineCap = 'round';
  const cx = 3;
  const cy = 3;
  for (let i = 0; i < 7; i += 1) {
    const a = (i / 6) * (Math.PI / 2);
    const length = 26 + 14 * Math.sin(i * 2.1 + k);
    g.beginPath();
    g.moveTo(cx, cy);
    g.lineTo(cx + Math.cos(a) * length, cy + Math.sin(a) * length);
    g.stroke();
    for (let j = 1; j < 4; j += 1) {
      const mx = cx + (Math.cos(a) * length * j) / 4;
      const my = cy + (Math.sin(a) * length * j) / 4;
      const twig = 7 - j * 1.4;
      g.beginPath();
      g.moveTo(mx, my);
      g.lineTo(mx + Math.cos(a + 0.6) * twig, my + Math.sin(a + 0.6) * twig);
      g.moveTo(mx, my);
      g.lineTo(mx + Math.cos(a - 0.6) * twig, my + Math.sin(a - 0.6) * twig);
      g.stroke();
    }
  }
  return out;
}
