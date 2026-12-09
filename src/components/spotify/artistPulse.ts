import { useEffect, useRef } from 'react';
import { levelFrom, watchBars } from '@/core/visualizer';
import { listen, NO_BEAT } from '@/core/visualizer/onset';
import { BACKDROP } from '@/core/visualizer/backdrop';
import { prefersReducedMotion } from '@/core/utils/motion';

/**
 * How long without a frame of the music before the page breathes on its own.
 *
 * The frames come from listening to this app's own sound, which a plain
 * browser has none of and a machine can refuse; a page whose artist is
 * playing should not stand still because of either.
 */
const UNHEARD_MS = 1200;

/**
 * The artist's page moving with the music, while one of their songs plays.
 *
 * Writes two numbers onto the element the returned ref is given, as it hears
 * them — `--pulse-level`, how loud, and `--pulse-kick`, a hit still being
 * felt — and the styles make of them a light that breathes and a picture that
 * beats (`.artist-hero` in styles.css).
 * Eased the way the light behind the deck is, so the two move alike. With no
 * frames coming, `data-breathing` asks for a slow breath on its own instead.
 */
export function useArtistPulse<T extends HTMLElement>(active: boolean): React.RefObject<T | null> {
  const el = useRef<T | null>(null);
  useEffect(() => {
    const node = el.current;
    if (!node) return;
    const still = () => {
      node.style.setProperty('--pulse-level', '0');
      node.style.setProperty('--pulse-kick', '0');
      delete node.dataset.breathing;
    };
    if (!active || prefersReducedMotion()) {
      still();
      return;
    }

    let level = 0;
    let kick = 0;
    let beat = NO_BEAT;
    let last = performance.now();
    let heardAt = 0;
    const unwatch = watchBars((bars) => {
      const now = performance.now();
      const seconds = Math.min(0.25, (now - last) / 1000);
      last = now;
      heardAt = now;
      level += (levelFrom(bars) - level) * (1 - Math.exp(-seconds / BACKDROP.levelTau));
      const heard = listen(beat, bars, seconds);
      beat = heard.beat;
      kick = Math.max(heard.hit, kick * Math.exp(-seconds / BACKDROP.kickTau));
      node.style.setProperty('--pulse-level', level.toFixed(3));
      node.style.setProperty('--pulse-kick', kick.toFixed(3));
      delete node.dataset.breathing;
    });
    const quiet = setInterval(() => {
      if (performance.now() - heardAt > UNHEARD_MS) node.dataset.breathing = '';
    }, UNHEARD_MS / 2);
    return () => {
      unwatch();
      clearInterval(quiet);
      still();
    };
  }, [active]);
  return el;
}
