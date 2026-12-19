import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { levelFrom, watchBars } from '@/core/visualizer';
import { usePlayerStore } from '@/core/store';
import { prefersReducedMotion } from '@/core/utils/motion';
import { useShown } from '@/platform/shown';
import { DRAWER_WIDTH, PLAYER_WIDTH, WINTER_FRAME } from '@/platform/window';
import {
  BULB_COLOURS,
  bulbPlaces,
  capDepth,
  chaseGlow,
  chaseSpeed,
  roofDepth,
  settled,
  wireAt,
} from './snowAndLights';

/**
 * Winter round the window: snow on its roof, a string of lights wrapped round
 * its edge, frost in its corners and snow settling on the deck's buttons.
 *
 * Drawn over the whole page, which with winter on is larger than the shell by
 * a transparent margin (`WINTER_FRAME`, `setWindowFrame`): the roof's snow
 * sits on the shell's top edge and over it, thins round the rounded corners
 * as they turn from the sky and gives out in a few clumps down the sides; it
 * casts a soft shadow into the window, and the bulbs' colours fall on it and
 * on the window's edge. The wire turns round the edge all the way down both
 * sides — in front, then round behind — half buried in the snow on top, and
 * the light flows along it, quicker on the beat.
 *
 * What snow settles on inside is marked in the markup with `data-snow`, and
 * pressing one shakes its snow off; a button something lies over has its snow
 * hidden.
 *
 * What does not move — the roof, the wire, the shadow, the frost — is drawn
 * onto a canvas of its own only when the window or its snow has changed; each
 * frame copies that and draws the bulbs, the glints and the buttons' snow on
 * it. Sixty frames a second while music plays or something moves, thirty
 * otherwise, nothing while the window is not shown. The snow's depth is kept
 * while the window is away.
 */

/** How long snow takes to settle to its full depth, in seconds. */
const SETTLE_SECONDS = 75;
/** How often what is lying over each button is looked at again, in milliseconds. */
const COVER_EVERY_MS = 300;
/** How often the marked buttons are looked for again, in milliseconds: some come and go. */
const FIND_EVERY_MS = 1000;
/** How far apart the roof's edge is measured, in CSS pixels. */
const STEP = 1.5;
/** How far the glow of a bulb reaches, in CSS pixels. */
const GLOW = 13;

interface Lying {
  /** How deep it has got, in CSS pixels; for the roof, the share of its full depth. */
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

/** A point of the shell's edge, with which way is out, how far along it is, and the snow on it. */
interface Edge {
  x: number;
  y: number;
  nx: number;
  ny: number;
  s: number;
  depth: number;
}

interface Bulb {
  x: number;
  y: number;
  angle: number;
  n: number;
}

interface Glint {
  x: number;
  y: number;
  phase: number;
  pace: number;
}

export function Winter({ on }: { on: boolean }) {
  const shown = useShown();
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const playing = usePlayerStore((s) => s.playbackState === 'PLAYING');
  const playingRef = useRef(playing);
  useEffect(() => {
    playingRef.current = playing;
  }, [playing]);

  /** How deep it lies on each button and on the roof, kept across the window being put away. */
  const lying = useRef(new WeakMap<HTMLElement, Lying>());
  const roof = useRef<Lying>({ depth: 0, covered: false, seed: 0 });
  useEffect(() => {
    if (on) return;
    // Turned off, it melts: turned on again, it starts settling afresh.
    lying.current = new WeakMap();
    roof.current = { depth: 0, covered: false, seed: 0 };
  }, [on]);

  /** The music's level and how hard the last hit was, for the lights. */
  const heard = useRef({ average: 0, kick: 0, since: 0 });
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
    });
  }, [on, shown]);

  useEffect(() => {
    const c = canvas.current;
    if (!on || !shown || !c) return;
    const g = c.getContext('2d');
    const layer = document.createElement('canvas');
    const lg = layer.getContext('2d');
    if (!g || !lg) return;
    const still = prefersReducedMotion();

    const deep = lying.current;
    const top = roof.current;
    if (still) top.depth = 1;
    let marked: HTMLElement[] = [];
    let foundAt = -Infinity;
    let coveredAt = -Infinity;
    const crumbs: Crumb[] = [];
    const sprites = new Map<string, HTMLCanvasElement>();
    let last = performance.now();
    let drawnAt = 0;
    let frame = 0;
    let flow = 0;
    /** What the still layer was drawn for; drawn again when this changes. */
    let layerFor = '';
    let bulbs: Bulb[] = [];
    let glints: Glint[] = [];
    /** Where everything was when last drawn, so a frame where something moved is never skipped. */
    let placed = '';
    let storeWidth = 0;
    let storeHeight = 0;
    let storeDpr = 0;

    const shake = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-snow]') : null;
      if (!target) return;
      const snow = deep.get(target);
      if (!snow || snow.depth < 0.5 || still) {
        if (snow) snow.depth = 0;
        return;
      }
      const rect = target.getBoundingClientRect();
      for (let i = 0; i < Math.round(snow.depth * 5); i += 1) {
        crumbs.push({
          x: rect.left + Math.random() * rect.width,
          y: rect.top + snow.depth * 0.3,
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
      const shell = document.querySelector<HTMLElement>('[data-app-shell]');
      if (!shell) return;
      const box = shell.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) return;
      if (now - foundAt > FIND_EVERY_MS) {
        foundAt = now;
        marked = [...shell.querySelectorAll<HTMLElement>('[data-snow]')];
      }
      const rects = marked.map((el) => el.getBoundingClientRect());
      const where = `${box.left},${box.top},${box.width},${box.height}|${rects
        .map((r) => `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)}`)
        .join('|')}`;
      const moved = where !== placed;
      // Sixty a second while music plays — the light flows with it — and on
      // every frame while something moves; thirty otherwise.
      const gap = playingRef.current || crumbs.length > 0 ? 15 : 32;
      if (!moved && now - drawnAt < gap) return;
      placed = where;
      drawnAt = now;
      const seconds = Math.min(0.1, (now - last) / 1000);
      last = now;

      const width = Math.max(window.innerWidth, PLAYER_WIDTH + DRAWER_WIDTH + 2 * WINTER_FRAME.side);
      const height = window.innerHeight;
      const dpr = window.devicePixelRatio || 1;
      // Made as large as the page gets, once, and grown only, as the
      // backdrop's canvases are: made again on every frame of a drawer
      // opening, it was a fresh backing store a frame.
      if (width > storeWidth || height > storeHeight || dpr !== storeDpr) {
        storeWidth = Math.max(storeWidth, width);
        storeHeight = Math.max(storeHeight, height);
        storeDpr = dpr;
        for (const each of [c, layer]) {
          each.width = Math.ceil(storeWidth * dpr);
          each.height = Math.ceil(storeHeight * dpr);
        }
        c.style.width = `${storeWidth}px`;
        c.style.height = `${storeHeight}px`;
        layerFor = '';
      }
      const light = document.documentElement.dataset.ground === 'light';
      const radius = parseFloat(getComputedStyle(shell).borderTopLeftRadius) || 18;

      top.depth = settled(top.depth, 1, seconds, still ? 0 : SETTLE_SECONDS);
      const share = Math.round(top.depth * 40) / 40;
      const layerKey = `${box.left},${box.top},${box.width},${box.height},${radius}/${share}/${light}/${dpr}`;
      if (layerKey !== layerFor) {
        layerFor = layerKey;
        const edge = outline(box, radius, share);
        lg.setTransform(1, 0, 0, 1, 0, 0);
        lg.clearRect(0, 0, layer.width, layer.height);
        lg.setTransform(dpr, 0, 0, dpr, 0, 0);
        paintRoof(lg, edge, box, radius, light, share, storeWidth, storeHeight);
        bulbs = bulbsOn(edge);
        glints = glintsOn(edge);
      }

      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, c.width, c.height);
      g.drawImage(layer, 0, 0);
      g.setTransform(dpr, 0, 0, dpr, 0, 0);

      // The buttons' snow.
      const lookAgain = now - coveredAt > COVER_EVERY_MS;
      if (lookAgain) coveredAt = now;
      const snowColour = 'rgba(244,248,252,0.96)';
      const snowShade = light ? 'rgba(90,105,125,0.35)' : 'rgba(0,0,0,0.25)';
      marked.forEach((el, at) => {
        let snow = deep.get(el);
        if (!snow) {
          snow = { depth: still ? Infinity : 0, covered: false, seed: Math.random() * 10 };
          deep.set(el, snow);
        }
        const rect = rects[at];
        if (!rect || rect.width === 0 || rect.height === 0) return;
        const full = capDepth(Math.min(rect.width, rect.height) / 2);
        snow.depth = Math.min(full, settled(Math.min(snow.depth, full), full, seconds, still ? 0 : SETTLE_SECONDS));
        if (lookAgain) {
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + Math.min(4, rect.height / 3));
          snow.covered = !hit || !el.contains(hit);
        }
        if (snow.covered || snow.depth < 0.3) return;
        const r = Math.min(rect.width, rect.height) / 2;
        roundCap(g, rect.left + rect.width / 2, rect.top + rect.height / 2, r, snow.depth, snow.seed, snowColour, snowShade);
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

      // Glints in the roof's snow.
      if (!still) {
        const t = now / 1000;
        g.strokeStyle = '#fff';
        g.lineWidth = 0.7;
        for (const glint of glints) {
          const a = Math.sin(t * glint.pace * 2 + glint.phase);
          if (a < 0.7) continue;
          const k = (a - 0.7) / 0.3;
          g.globalAlpha = k;
          g.beginPath();
          g.moveTo(glint.x - 2.2 * k, glint.y);
          g.lineTo(glint.x + 2.2 * k, glint.y);
          g.moveTo(glint.x, glint.y - 2.2 * k);
          g.lineTo(glint.x, glint.y + 2.2 * k);
          g.stroke();
        }
        g.globalAlpha = 1;
      }

      // The lights: the light flowing along them, quicker on a hit.
      const h = heard.current;
      flow += seconds * chaseSpeed(h.kick, playingRef.current);
      h.kick *= Math.exp(-seconds / 0.3);
      // Laid over, not added: added light over the transparent margin came
      // out as opaque rings of colour rather than a glow.
      for (const bulb of bulbs) {
        const glow = chaseGlow(bulb.n, flow, still);
        g.globalAlpha = glow * glow * 0.75;
        g.drawImage(sprite(sprites, 'glow', bulb.n, dpr), bulb.x - GLOW, bulb.y - GLOW, GLOW * 2, GLOW * 2);
      }
      for (const bulb of bulbs) {
        const glow = chaseGlow(bulb.n, flow, still);
        g.save();
        g.translate(bulb.x, bulb.y);
        g.rotate(bulb.angle);
        g.globalAlpha = 1;
        g.drawImage(sprite(sprites, 'dim', bulb.n, dpr), -5, -9, 10, 12);
        g.globalAlpha = Math.max(0, (glow - 0.3) / 0.7);
        g.drawImage(sprite(sprites, 'lit', bulb.n, dpr), -5, -9, 10, 12);
        g.restore();
      }
      g.globalAlpha = 1;
    };
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('pointerdown', shake, true);
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, c.width, c.height);
    };
  }, [on, shown]);

  if (!on || typeof document === 'undefined') return null;
  // Over the whole page, not inside the shell: the roof and the lights are in
  // the margin round it, which the shell's own rounded clip would cut off.
  return createPortal(
    <canvas ref={canvas} aria-hidden="true" className="pointer-events-none fixed top-0 left-0 z-[9000]" />,
    document.body,
  );
}

/**
 * The shell's edge from the foot of its left side, up and round its top, to
 * the foot of its right side — all but the bottom corners — with the roof's
 * snow worked out at each point.
 */
function outline(box: DOMRect, radius: number, share: number): Edge[] {
  const edge: Edge[] = [];
  const r = Math.min(radius, box.width / 2, box.height / 2);
  const left = box.left;
  const right = box.right;
  const top = box.top;
  const foot = box.bottom - r;
  let s = 0;
  const push = (x: number, y: number, nx: number, ny: number, side: -1 | 0 | 1) => {
    const before = edge[edge.length - 1];
    if (before) s += Math.hypot(x - before.x, y - before.y);
    edge.push({ x, y, nx, ny, s, depth: roofDepth(x, Math.max(0, -ny), y - (top + r), side, share) });
  };
  for (let y = foot; y >= top + r; y -= STEP) push(left, y, -1, 0, -1);
  for (let a = Math.PI; a <= 1.5 * Math.PI; a += STEP / r) {
    push(left + r + r * Math.cos(a), top + r + r * Math.sin(a), Math.cos(a), Math.sin(a), 0);
  }
  for (let x = left + r; x <= right - r; x += STEP) push(x, top, 0, -1, 0);
  for (let a = 1.5 * Math.PI; a <= 2 * Math.PI; a += STEP / r) {
    push(right - r + r * Math.cos(a), top + r + r * Math.sin(a), Math.cos(a), Math.sin(a), 0);
  }
  for (let y = top + r; y <= foot; y += STEP) push(right, y, 1, 0, 1);
  return edge;
}

/** How far the snow reaches over the window's edge, so the edge itself is under it. */
function overlap(p: Edge): number {
  return 2.2 * Math.sqrt(Math.max(0, -p.ny)) * Math.min(1, p.depth / 0.5);
}

function snowPath(g: CanvasRenderingContext2D, edge: readonly Edge[]): void {
  g.beginPath();
  edge.forEach((p, i) => {
    const x = p.x + p.nx * p.depth;
    const y = p.y + p.ny * p.depth;
    if (i === 0) g.moveTo(x, y);
    else g.lineTo(x, y);
  });
  for (let i = edge.length - 1; i >= 0; i -= 1) {
    const p = edge[i] as Edge;
    const o = overlap(p);
    g.lineTo(p.x - p.nx * o, p.y - p.ny * o);
  }
  g.closePath();
}

function roundedShell(g: CanvasRenderingContext2D, box: DOMRect, radius: number): void {
  g.roundRect(box.left, box.top, box.width, box.height, radius);
}

/** The wire's front or back half, as one path. */
function wirePath(g: CanvasRenderingContext2D, edge: readonly Edge[], front: boolean): void {
  const length = edge[edge.length - 1]?.s ?? 0;
  let drawing = false;
  g.beginPath();
  for (const p of edge) {
    const w = wireAt(p.s, length, p.depth, Math.max(0, -p.ny));
    if (w.front !== front) {
      drawing = false;
      continue;
    }
    const x = p.x + p.nx * w.offset;
    const y = p.y + p.ny * w.offset;
    if (!drawing) {
      g.moveTo(x, y);
      drawing = true;
    } else g.lineTo(x, y);
  }
}

/**
 * Everything that only changes when the window or its snow does: the wire
 * passing round behind the edge, the snow's shadow in the window, the roof,
 * its icicles, the wire passing in front, and frost in the corners.
 */
function paintRoof(
  g: CanvasRenderingContext2D,
  edge: readonly Edge[],
  box: DOMRect,
  radius: number,
  light: boolean,
  share: number,
  width: number,
  height: number,
): void {
  // Behind: only outside the window, which hides the rest of it.
  g.save();
  g.beginPath();
  g.rect(0, 0, width, height);
  roundedShell(g, box, radius);
  g.clip('evenodd');
  wirePath(g, edge, false);
  g.strokeStyle = 'rgba(28,40,26,0.7)';
  g.lineWidth = 1.1;
  g.lineCap = 'round';
  g.stroke();
  g.restore();

  if (share > 0.02) {
    // The snow's shadow, into the window.
    g.save();
    g.beginPath();
    roundedShell(g, box, radius);
    g.clip();
    g.shadowColor = 'rgba(0,0,0,0.55)';
    g.shadowBlur = 7;
    g.shadowOffsetY = 3;
    snowPath(g, edge);
    g.fillStyle = '#000';
    g.fill();
    g.restore();

    // The snow: bright on top, blue where it meets the window.
    snowPath(g, edge);
    const body = g.createLinearGradient(0, box.top - 15, 0, box.top + 5);
    body.addColorStop(0, '#ffffff');
    body.addColorStop(0.6, '#eef4fb');
    body.addColorStop(1, '#bcd0e6');
    g.fillStyle = body;
    g.fill();
    g.save();
    snowPath(g, edge);
    g.clip();
    g.strokeStyle = 'rgba(112,142,182,0.55)';
    g.lineWidth = 3;
    g.beginPath();
    edge.forEach((p, i) => {
      const o = overlap(p);
      const x = p.x - p.nx * o;
      const y = p.y - p.ny * o;
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    });
    g.stroke();
    // A lit rim along the top of it.
    g.strokeStyle = '#ffffff';
    g.lineWidth = 1.3;
    g.beginPath();
    edge.forEach((p, i) => {
      const d = Math.max(0, p.depth - 0.8);
      const x = p.x + p.nx * d;
      const y = p.y + p.ny * d;
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    });
    g.stroke();
    g.restore();
    // A faint line round it, so it reads against a light desktop.
    snowPath(g, edge);
    g.strokeStyle = 'rgba(60,80,110,0.22)';
    g.lineWidth = 0.6;
    g.stroke();

    // Icicles from the overhang, longer towards the corners where it drips.
    for (let x = box.left + radius + 6; x < box.right - radius - 4; x += 15) {
      const k = Math.floor(x / 15);
      const across = (x - box.left) / box.width;
      const corner = Math.abs(across - 0.5) * 2;
      const length = (2 + 5 * Math.abs(Math.sin(k * 2.7 + 1)) * (0.5 + corner * 0.8)) * share;
      if (length < 2.5) continue;
      const y = box.top + 2;
      const fall = g.createLinearGradient(x, y, x, y + length);
      fall.addColorStop(0, 'rgba(236,246,255,0.95)');
      fall.addColorStop(1, 'rgba(200,226,252,0.25)');
      g.fillStyle = fall;
      g.beginPath();
      g.moveTo(x - 1.5, y);
      g.quadraticCurveTo(x, y + length * 0.55, x, y + length);
      g.quadraticCurveTo(x, y + length * 0.55, x + 1.5, y);
      g.closePath();
      g.fill();
    }
  }

  // In front.
  wirePath(g, edge, true);
  g.strokeStyle = 'rgba(28,40,26,0.98)';
  g.lineWidth = 1.3;
  g.lineCap = 'round';
  g.stroke();

  // Frost grown in from the window's corners.
  g.save();
  g.beginPath();
  roundedShell(g, box, radius);
  g.clip();
  g.strokeStyle = light ? 'rgba(120,145,175,0.45)' : 'rgba(220,235,250,0.3)';
  g.lineWidth = 0.8;
  g.lineCap = 'round';
  const corners: [number, number, number, number][] = [
    [box.left + 3, box.top + 3, 1, 1],
    [box.right - 3, box.top + 3, -1, 1],
    [box.left + 3, box.bottom - 3, 1, -1],
    [box.right - 3, box.bottom - 3, -1, -1],
  ];
  corners.forEach(([cx, cy, sx, sy], k) => {
    for (let i = 0; i < 7; i += 1) {
      const a = (i / 6) * (Math.PI / 2);
      const length = 26 + 14 * Math.sin(i * 2.1 + k);
      g.beginPath();
      g.moveTo(cx, cy);
      g.lineTo(cx + sx * Math.cos(a) * length, cy + sy * Math.sin(a) * length);
      g.stroke();
      for (let j = 1; j < 4; j += 1) {
        const mx = cx + (sx * Math.cos(a) * length * j) / 4;
        const my = cy + (sy * Math.sin(a) * length * j) / 4;
        const twig = 7 - j * 1.4;
        g.beginPath();
        g.moveTo(mx, my);
        g.lineTo(mx + sx * Math.cos(a + 0.6) * twig, my + sy * Math.sin(a + 0.6) * twig);
        g.moveTo(mx, my);
        g.lineTo(mx + sx * Math.cos(a - 0.6) * twig, my + sy * Math.sin(a - 0.6) * twig);
        g.stroke();
      }
    }
  });
  g.restore();
}

/** Where the bulbs hang on the wire, pointing out from the window, each a little askew. */
function bulbsOn(edge: readonly Edge[]): Bulb[] {
  const length = edge[edge.length - 1]?.s ?? 0;
  if (length === 0) return [];
  let at = 0;
  return bulbPlaces(length).map((s, n) => {
    while (at < edge.length - 1 && (edge[at] as Edge).s < s) at += 1;
    const p = edge[at] as Edge;
    const w = wireAt(p.s, length, p.depth, Math.max(0, -p.ny));
    return {
      x: p.x + p.nx * w.offset,
      y: p.y + p.ny * w.offset,
      angle: Math.atan2(p.ny, p.nx) + Math.PI / 2 + 0.35 * Math.sin(n * 1.9),
      n,
    };
  });
}

/** Places in the roof's snow that catch the light now and then. */
function glintsOn(edge: readonly Edge[]): Glint[] {
  const glints: Glint[] = [];
  edge.forEach((p, i) => {
    if (p.depth < 2 || i % 9 !== 0) return;
    const into = 0.25 + 0.6 * Math.abs(Math.sin(i * 12.9898));
    glints.push({
      x: p.x + p.nx * p.depth * into,
      y: p.y + p.ny * p.depth * into,
      phase: (i * 7.31) % 20,
      pace: 0.5 + Math.abs(Math.sin(i * 3.7)),
    });
  });
  return glints;
}

/**
 * A bulb's look, drawn once for each colour and kept: its glow, and its glass
 * dim and lit. The glass is drawn pointing up from its socket at the origin,
 * in a box ten wide and twelve tall starting five left and nine above.
 */
function sprite(
  cache: Map<string, HTMLCanvasElement>,
  kind: 'glow' | 'dim' | 'lit',
  n: number,
  dpr: number,
): HTMLCanvasElement {
  const colour = BULB_COLOURS[n % BULB_COLOURS.length] as string;
  const key = `${kind}/${colour}/${dpr}`;
  const known = cache.get(key);
  if (known) return known;
  const out = document.createElement('canvas');
  const g = out.getContext('2d');
  if (kind === 'glow') {
    out.width = Math.ceil(GLOW * 2 * dpr);
    out.height = out.width;
    if (g) {
      g.scale(dpr, dpr);
      const halo = g.createRadialGradient(GLOW, GLOW, 0, GLOW, GLOW, GLOW);
      halo.addColorStop(0, `${colour}66`);
      halo.addColorStop(0.45, `${colour}26`);
      halo.addColorStop(1, `${colour}00`);
      g.fillStyle = halo;
      g.fillRect(0, 0, GLOW * 2, GLOW * 2);
    }
  } else {
    out.width = Math.ceil(10 * dpr);
    out.height = Math.ceil(12 * dpr);
    if (g) {
      g.scale(dpr, dpr);
      g.translate(5, 9);
      g.fillStyle = '#24331f';
      g.fillRect(-1.4, -1.2, 2.8, 2.6);
      const lit = kind === 'lit';
      const glass = g.createRadialGradient(-0.8, -4.2, 0, 0, -3.5, 4.2);
      glass.addColorStop(0, lit ? 'rgba(255,255,255,1)' : 'rgba(255,255,255,0.35)');
      glass.addColorStop(0.35, colour);
      glass.addColorStop(1, shade(colour, lit ? 1 : 0.55));
      g.fillStyle = glass;
      g.beginPath();
      g.moveTo(-1.6, -1);
      g.bezierCurveTo(-3.2, -3, -2.6, -6.2, 0, -7.4);
      g.bezierCurveTo(2.6, -6.2, 3.2, -3, 1.6, -1);
      g.closePath();
      g.fill();
    }
  }
  cache.set(key, out);
  return out;
}

/** A colour `k` times as bright. */
function shade(hex: string, k: number): string {
  const v = parseInt(hex.slice(1), 16);
  const r = (v >> 16) & 255;
  const g = (v >> 8) & 255;
  const b = v & 255;
  return `rgb(${Math.round(r * k)},${Math.round(g * k)},${Math.round(b * k)})`;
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
  shadeColour: string,
): void {
  const from = Math.PI * 1.12;
  const to = Math.PI * 1.88;
  const steps = 10;
  const path = () => {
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
  g.fillStyle = shadeColour;
  path();
  g.fill();
  g.restore();
  g.fillStyle = colour;
  path();
  g.fill();
}
