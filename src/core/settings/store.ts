import { heldBands, heldDb, withSaved, withoutSaved } from '@/core/equaliser';
import { create } from 'zustand';
import {
  DEFAULT_SETTINGS,
  loadSettings,
  nearestScale,
  saveSettings,
  type BackdropKnob,
  type DrawerSide,
  type GlowKnob,
  type GlowListens,
  type PickAnimation,
  type TaskbarPreview,
  type DropZone,
  type VolumeStyle,
  type VisualizerLook,
  type LibraryTab,
  type Language,
  type Settings,
} from '@/core/settings';
import {
  CUSTOM_DEFAULTS,
  CUSTOM_THEME,
  DEFAULT_THEME,
  isThemeId,
} from '@/core/settings/themes';
import { NOTCHES } from '@/core/visualizer';
import type { CoverPalette } from '@/core/theme/fromCover';
import { fadePalette, palettePeek } from '@/core/theme/palette';
import { APP_VERSION } from '@/core/version';
import { parseCssColour, toHex, type Rgb } from '@/core/utils/colour';
import { derivePalette, edgeFor, onAccentFor, strengthenText } from '@/core/utils/contrast';
import type { LyricsLayout } from '@/core/lyrics/layout';
import { log } from '@/platform/log';

/** How long a setting has to hold still before it is written to the file. */
const QUIET_SAVE_MS = 400;

/**
 * Preferences, in their own store.
 *
 * Not part of `playerStore`, which is nine hundred lines about what is playing.
 * A theme has nothing to do with playback, and the two have different lifetimes:
 * these load once at startup and change when someone opens a panel, rather than
 * four times a second.
 *
 * The window setting is held here but **applied** by `WindowChrome`. `src/core`
 * is deliberately unaware that there is a window at all — that boundary is why
 * `src/platform/window.ts` exists — so the store owns the value and the
 * component owns the call.
 */

interface SettingsStore extends Settings {
  /** False until disk has been read, so nothing saves over what is on it. */
  ready: boolean;
  initialize: () => Promise<void>;
  setTheme: (theme: string) => void;
  setLanguage: (language: Language) => void;
  setReduceMotion: (reduce: boolean) => void;
  setAlwaysOnTop: (onTop: boolean) => void;
  setCompact: (compact: boolean) => void;
  setDrawerOpen: (open: boolean) => void;
  /** Drawer and lyrics together, as `src/core/lyrics/layout.ts` works them out. */
  setLyricsLayout: (layout: LyricsLayout) => void;
  setDrawerSide: (side: DrawerSide) => void;
  setCustomColour: (which: 'primary' | 'secondary', colour: string) => void;
  setBoostContrast: (boost: boolean) => void;
  setWindowBorder: (on: boolean) => void;
  setVisualizer: (on: boolean) => void;
  setWindowGlow: (on: boolean) => void;
  setWinter: (on: boolean) => void;
  setSleepWhenHidden: (on: boolean) => void;
  setScale: (scale: number) => void;
  setLibraryTab: (tab: LibraryTab) => void;
  setFocus: (
    patch: Partial<Pick<Settings, 'focusMinutes' | 'focusVolume' | 'focusRain' | 'focusChange' | 'focusThunder' | 'focusPower'>>,
  ) => void;
  setThemeFromCover: (on: boolean) => void;
  /** The palette taken from the cover on the deck, or null for none. */
  coverPalette: CoverPalette | null;
  setCoverPalette: (palette: CoverPalette | null) => void;
  setGlow: (knob: GlowKnob, notch: number) => void;
  setGlowListens: (listens: GlowListens) => void;
  setVisualizerLook: (look: VisualizerLook) => void;
  setPickAnimation: (how: PickAnimation) => void;
  setTaskbarPreview: (what: TaskbarPreview) => void;
  setBatterySaver: (on: boolean) => void;
  setBatterySaverOnBattery: (on: boolean) => void;
  setDropZone: (where: DropZone) => void;
  setVolumeStyle: (style: VolumeStyle) => void;
  setEqualiserOn: (on: boolean) => void;
  setEqualiserPreamp: (db: number) => void;
  setEqualiserBands: (bands: readonly number[]) => void;
  saveEqualiserCurve: (name: string, bands: readonly number[]) => void;
  removeEqualiserCurve: (name: string) => void;
  setVisualizerBrightness: (notch: number) => void;
  setBackdrop: (on: boolean) => void;
  setBackdropKnob: (knob: BackdropKnob, notch: number) => void;
  /** Record that this version's summary has been shown, so it is not shown again. */
  markVersionSeen: () => void;
  /** Record that an offer to install this version was turned down. */
  declineVersion: (version: string) => void;
}

/**
 * The language to start in when nobody has chosen one.
 *
 * Consulted on a first run only. Once a choice is stored it wins, including the
 * choice to use English on a Turkish system — which is why `language: null` is
 * a distinct state from `language: 'en'` rather than a default value.
 */
function systemLanguage(): Language {
  if (typeof navigator === 'undefined') return 'en';
  return navigator.language.toLowerCase().startsWith('tr') ? 'tr' : 'en';
}

/**
 * Push what the document itself needs to know onto the document.
 *
 * The default palette sets no attribute, so `@theme` in `styles.css` stands
 * unoverridden — one palette that is the real one rather than four that are all
 * exceptions.
 *
 * `lang` is here because `text-transform: uppercase` is language-sensitive and
 * this app uppercases every section heading. Turkish has two i's: dotted and
 * dotless, and they stay distinct in capitals. With the document still claiming
 * English, "Dil" came out as "DIL" — the wrong letter — and "Kitaplık" as
 * "KITAPLIK". Telling the document what language it is in fixes both, and every
 * other case rule that comes with a language, without a single special case in
 * the components.
 */
/**
 * Put the settings on the document, fading the colours there — see
 * `fadePalette`, which does the fading on the window's own clock.
 */
function applyToDocument(settings: Settings, cover: CoverPalette | null = null): void {
  if (typeof document === 'undefined') return;
  fadePalette(document.documentElement, () => applyNow(settings, cover));
}

function applyNow(settings: Settings, cover: CoverPalette | null): void {

  const root = document.documentElement;
  root.lang = settings.language ?? 'en';
  const wear = (theme: string | null) => {
    if (theme) root.dataset.theme = theme;
    else delete root.dataset.theme;
  };

  const wanted =
    settings.theme && settings.theme !== DEFAULT_THEME && isThemeId(settings.theme)
      ? settings.theme
      : null;

  /**
   * Where the palette is going, fetched before it sets off.
   *
   * The five built-in palettes are read back off the document rather than
   * copied into TypeScript, so a palette added later needs no telling. But the
   * variables are registered and transitioned, and read at the moment the theme
   * changes they give the palette on its way *out* — so everything derived from
   * them was a theme behind, the hairline between the player and the drawer
   * most visibly of all.
   */
  // Read only on the road that uses it — a hand-written theme's. A cover's
  // colours and a custom pair are built here and need nothing read back, and
  // each read is the whole window's styles worked out again: done on every
  // record picked up, it was a third of the frame that ran long.
  const builtIn = !(settings.themeFromCover && cover) && settings.theme !== CUSTOM_THEME;
  const arriving = !builtIn
    ? null
    : wanted === (root.dataset.theme ?? null)
      ? readPalette(root)
      : palettePeek(root, wanted, wear, () => readPalette(root));

  wear(wanted);

  // Anything this function set last time. Cleared before the new palette is
  // written so a switch away from a custom theme cannot leave one shade of the
  // old one behind — the bug a growing list of property names invites.
  for (const name of applied) root.style.removeProperty(name);
  applied.clear();

  const set = (name: string, value: string) => {
    root.style.setProperty(name, value);
    applied.add(name);
  };

  let lightGround = false;
  let faintAccent = false;

  // A cover's colours go down the same road a hand-picked pair does, which is
  // the whole reason this is two colours and not a palette: everything that
  // keeps the text readable is `derivePalette`'s, and it does not care where
  // the pair came from. Layered over the chosen theme rather than replacing
  // it, so switching the setting off puts back exactly what was there.
  const painting = settings.themeFromCover ? cover : null;

  if (painting || settings.theme === CUSTOM_THEME) {
    const primary = painting?.surface ?? settings.customPrimary ?? CUSTOM_DEFAULTS.primary;
    const secondary = painting?.accent ?? settings.customSecondary ?? CUSTOM_DEFAULTS.secondary;

    // The whole ramp is derived here rather than by `color-mix()` in the
    // stylesheet. Not a preference: CSS cannot measure what it produced, and
    // what it produced for a light surface was light text on a light ground.
    const derived = derivePalette(primary, secondary, settings.boostContrast);
    // The last way a cover's colours could be dropped without a word: a pair
    // that will not parse builds no ramp, nothing is written, and the window
    // keeps the theme it had — which from the outside is a record whose colours
    // were not taken.
    if (!derived && painting) {
      log('warn', 'theme', 'the cover pair would not make a palette', { primary, secondary });
    }
    if (derived) {
      for (const [name, value] of Object.entries(derived.variables)) set(name, value);
      lightGround = derived.lightGround;
      faintAccent = derived.accentUnreadable;
    }
    // The light in the room, which every palette tints to match its own.
    // `DiscLight` needs raw channels to mix its own alphas against, so this is
    // the one value that cannot be a colour.
    set('--sheen', sheenFrom(primary, lightGround));
  } else {
    // The five hand-written palettes are calibrated hex in the stylesheet, so
    // there is nothing to rebuild. Two things still have to be computed from
    // them, and both are read back off the document rather than copied into
    // TypeScript, so a palette added later gets them without being told.
    const seen = arriving;
    if (seen) {
      // What reads on an accent-filled button. Every palette needs this, not
      // just a custom one — the five built-in accents are all light, but a
      // hard-coded dark text colour is a guess that happens to be right rather
      // than an answer.
      set('--color-on-accent', toHex(onAccentFor(seen.accents, settings.boostContrast)));

      // The hairline around inputs, sheets and swatches. Handed straight back
      // for these five — their rings already read — but computed rather than
      // assumed, so a palette added later cannot lose its edges silently.
      set(
        '--color-edge',
        // The recess fill and the panel behind it — the two surfaces a
        // hairline actually separates. `shell-700` is deliberately not here.
        toHex(edgeFor(seen.surfaces.slice(1), seen.edge, settings.boostContrast)),
      );

      if (settings.boostContrast) {
        for (const [name, value] of Object.entries(
          strengthenText(seen.surfaces, seen.text, true),
        )) {
          set(name, value);
        }
      }
    }
  }

  if (faintAccent) {
    root.dataset.accent = 'faint';
  } else {
    delete root.dataset.accent;
  }

  if (lightGround) {
    root.dataset.ground = 'light';
  } else {
    delete root.dataset.ground;
  }

  if (settings.windowBorder) {
    root.dataset.border = 'on';
  } else {
    delete root.dataset.border;
  }

  if (settings.reduceMotion) {
    root.dataset.motion = 'off';
  } else {
    delete root.dataset.motion;
  }
}

/**
 * Property names this module has written onto the root element.
 *
 * Module-level rather than recomputed: the set of names changed when the custom
 * ramp moved out of the stylesheet, and a hard-coded list of what to clean up
 * is a list that goes stale silently — leaving one variable from the previous
 * theme behind, which reads as a palette that half-applied.
 */
const applied = new Set<string>();

/**
 * The palette as the document currently resolves it.
 *
 * Returns null outside a browser, and whenever a value comes back empty —
 * which is what happens if these variables are ever renamed. Better to leave
 * the palette untouched than to strengthen text against a colour of `''`.
 */
function readPalette(root: HTMLElement): {
  surfaces: Rgb[];
  accents: Rgb[];
  /** The shade hairlines are drawn in today. */
  edge: Rgb;
  text: { strong: Rgb; body: Rgb; quiet: Rgb };
} | null {
  if (typeof getComputedStyle !== 'function') return null;
  const styles = getComputedStyle(root);
  const read = (name: string): Rgb | null => {
    const value = styles.getPropertyValue(name).trim();
    // `parseCssColour`, not `parseHex`: the palette variables are registered
    // with `@property` so they can animate, and a registered colour comes back
    // re-serialised as `rgb(...)` rather than as the hex that was written.
    return value ? parseCssColour(value) : null;
  };

  const surfaces = ['--color-shell-700', '--color-shell-800', '--color-shell-900'].map(read);
  // 600 first: it is the darker of the two a button fills with, so it leads the
  // list `onAccentFor` tints from.
  const accents = ['--color-brass-600', '--color-brass-500'].map(read);
  const edge = read('--color-shell-600');
  const strong = read('--color-cream-50');
  const body = read('--color-cream-200');
  const quiet = read('--color-cream-400');

  if (surfaces.some((s) => s === null) || accents.some((a) => a === null)) return null;
  if (!edge || !strong || !body || !quiet) return null;
  return {
    surfaces: surfaces as Rgb[],
    accents: accents as Rgb[],
    edge,
    text: { strong, body, quiet },
  };
}

/**
 * The light in the room, carrying a trace of the surface it will fall on.
 *
 * Plain sRGB rather than anything perceptual on purpose: this is a highlight
 * drawn at a quarter opacity or less, where the difference between colour
 * spaces is far below what anyone can see, and the alternative is computing
 * something invisible.
 *
 * On a light surface it inverts. The deck is lit from above by something
 * brighter than the shell, and on a pale shell nothing is brighter — a
 * near-white highlight over near-white is not a highlight. There the same
 * gradients have to read as shadow instead, so this returns a near-black
 * tinted the same way.
 */
function sheenFrom(hex: string, lightGround: boolean): string {
  const fallback = lightGround ? '20 16 12' : '255 247 235';
  const value = hex.replace('#', '');
  if (value.length !== 6) return fallback;
  const channels = [0, 2, 4].map((at) => parseInt(value.slice(at, at + 2), 16));
  if (channels.some(Number.isNaN)) return fallback;

  const towards = lightGround ? 0 : 255;
  return channels.map((c) => Math.round(c * 0.08 + towards * 0.92)).join(' ');
}

export const useSettingsStore = create<SettingsStore>((set, get) => {
  /**
   * Everything that goes to disk, as it stands.
   *
   * One place, because two callers need it now: the commit that saves and the
   * cover palette that only repaints. A second copy of this list is a second
   * place to forget a field.
   */
  const settingsNow = (): Settings => {
    const { theme, language, reduceMotion, alwaysOnTop, compact, drawerOpen, drawerSide } = get();
    const { customPrimary, customSecondary, boostContrast, windowBorder } = get();
    const { visualizer, windowGlow, winter, sleepWhenHidden, scale, themeFromCover } = get();
    const { glowStrength, glowSensitivity, glowSpeed, glowFlash, glowFlare, glowListens } = get();
    const { visualizerLook, visualizerBrightness, pickAnimation, batterySaver, batterySaverOnBattery, dropZone, volumeStyle } = get();
    const { taskbarPreview } = get();
    const { equaliserOn, equaliserPreamp, equaliserBands, equaliserSaved } = get();
    const { backdrop, backdropBrightness, backdropSpread, backdropSpeed, backdropBreath, backdropDust } = get();
    const { lastSeenVersion, declinedVersion, lyricsOn, lyricsPlace, libraryTab, focusMinutes, focusVolume } = get();
    const { focusRain, focusChange, focusThunder, focusPower } = get();
    // Named one by one rather than spread, so that adding a field to `Settings`
    // and forgetting it here is a type error instead of a value that quietly
    // stops being saved.
    const settings: Settings = {
      theme,
      language,
      reduceMotion,
      alwaysOnTop,
      compact,
      drawerOpen,
      drawerSide,
      customPrimary,
      customSecondary,
      boostContrast,
      windowBorder,
      visualizer,
      windowGlow,
      winter,
      sleepWhenHidden,
      scale,
      themeFromCover,
      glowStrength,
      glowSensitivity,
      glowSpeed,
      glowFlash,
      glowFlare,
      glowListens,
      visualizerLook,
      pickAnimation,
      taskbarPreview,
      batterySaver,
      batterySaverOnBattery,
      dropZone,
      volumeStyle,
      equaliserOn,
      equaliserPreamp,
      equaliserBands,
      equaliserSaved,
      visualizerBrightness,
      backdrop,
      backdropBrightness,
      backdropSpread,
      backdropSpeed,
      backdropBreath,
      backdropDust,
      lastSeenVersion,
      declinedVersion,
      lyricsOn,
      lyricsPlace,
      libraryTab,
      focusMinutes,
      focusVolume,
      focusRain,
      focusChange,
      focusThunder,
      focusPower,
    };
    return settings;
  };

  /** Apply, then persist. Never called before `ready`. */
  const commit = (patch: Partial<Settings>) => {
    set(patch);
    const settings = settingsNow();
    applyToDocument(settings, get().coverPalette);
    void saveSettings(settings);
  };

  /**
   * For what changes many times a second under a hand and has no bearing on how
   * the page looks. `commit` rewrites the colours on the root, which restyles
   * thousands of elements, and writes the file. A drag on the equaliser did both
   * for every decibel, and could be felt. This writes the file once it stops.
   */
  let saveDue: ReturnType<typeof setTimeout> | null = null;
  const commitQuietly = (patch: Partial<Settings>) => {
    set(patch);
    if (saveDue) clearTimeout(saveDue);
    saveDue = setTimeout(() => {
      saveDue = null;
      void saveSettings(settingsNow());
    }, QUIET_SAVE_MS);
  };

  return {
    ...DEFAULT_SETTINGS,
    ready: false,
    coverPalette: null,

    async initialize() {
      if (get().ready) return;

      const stored = await loadSettings();
      const settings: Settings = {
        ...stored,
        language: stored.language ?? systemLanguage(),
      };
      applyToDocument(settings, get().coverPalette);
      set({ ...settings, ready: true });
    },

    setTheme: (theme) => commit({ theme }),
    setLanguage: (language) => commit({ language }),
    setReduceMotion: (reduceMotion) => commit({ reduceMotion }),
    setAlwaysOnTop: (alwaysOnTop) => commit({ alwaysOnTop }),
    // Collapsing hides the drawer but does not answer for it. `drawerOpen` is
    // what somebody chose; whether it is on screen is a question about the
    // window, and `App` derives that from the two together. Clearing it here
    // would make expanding back up an amnesiac, and would leave no way to go
    // from collapsed straight back to open-with-drawer.
    setCompact: (compact) => commit({ compact }),
    setDrawerOpen: (drawerOpen) => commit({ drawerOpen }),
    setLyricsLayout: ({ drawerOpen, lyricsOn, lyricsPlace }) =>
      commit({ drawerOpen, lyricsOn, lyricsPlace }),
    setDrawerSide: (drawerSide) => commit({ drawerSide }),
    setCustomColour: (which, colour) =>
      commit(
        which === 'primary'
          ? { customPrimary: colour, theme: CUSTOM_THEME }
          : { customSecondary: colour, theme: CUSTOM_THEME },
      ),
    setBoostContrast: (boostContrast) => commit({ boostContrast }),
    setWindowBorder: (windowBorder) => commit({ windowBorder }),
    setVisualizer: (visualizer) => commit({ visualizer }),
    setWindowGlow: (windowGlow) => commit({ windowGlow }),
    setWinter: (winter) => commit({ winter }),
    setSleepWhenHidden: (sleepWhenHidden) => commit({ sleepWhenHidden }),
    setScale: (scale) => commit({ scale: nearestScale(scale) }),
    setLibraryTab: (libraryTab) => commit({ libraryTab }),
    setFocus: (patch) => commit(patch),
    setThemeFromCover: (themeFromCover) => commit({ themeFromCover }),

    /**
     * What the artwork on the deck came out as.
     *
     * Not a setting and never written to disk: it belongs to whatever is
     * playing, and a palette from last night's last song is not a preference.
     * Applied through the same path as everything else, because that path is
     * the one that knows how to take a pair of colours apart.
     */
    setCoverPalette(coverPalette) {
      const { coverPalette: was } = get();
      if (was?.surface === coverPalette?.surface && was?.accent === coverPalette?.accent) return;
      set({ coverPalette });
      applyToDocument(settingsNow(), coverPalette);
    },
    setGlow: (knob, notch) =>
      commit({ [knob]: Math.max(-NOTCHES, Math.min(NOTCHES, Math.round(notch))) }),
    setGlowListens: (glowListens) => commit({ glowListens }),
    setVisualizerLook: (visualizerLook) => commit({ visualizerLook }),
    setPickAnimation: (pickAnimation) => commit({ pickAnimation }),
    setTaskbarPreview: (taskbarPreview) => commit({ taskbarPreview }),
    setBatterySaver: (batterySaver) => commit({ batterySaver }),
    setBatterySaverOnBattery: (batterySaverOnBattery) => commit({ batterySaverOnBattery }),
    setDropZone: (dropZone) => commit({ dropZone }),
    setVolumeStyle: (volumeStyle) => commit({ volumeStyle }),
    setEqualiserOn: (equaliserOn) => commitQuietly({ equaliserOn }),
    setEqualiserPreamp: (db) => commitQuietly({ equaliserPreamp: heldDb(db) }),
    setEqualiserBands: (bands) => commitQuietly({ equaliserBands: heldBands(bands) }),
    saveEqualiserCurve: (name, bands) =>
      commitQuietly({ equaliserSaved: withSaved(get().equaliserSaved, name, bands) }),
    removeEqualiserCurve: (name) => commitQuietly({ equaliserSaved: withoutSaved(get().equaliserSaved, name) }),
    setVisualizerBrightness: (notch) =>
      commit({ visualizerBrightness: Math.max(-NOTCHES, Math.min(NOTCHES, Math.round(notch))) }),
    setBackdrop: (backdrop) => commit({ backdrop }),
    setBackdropKnob: (knob, notch) =>
      commit({ [knob]: Math.max(-NOTCHES, Math.min(NOTCHES, Math.round(notch))) }),
    // Through `commit` like everything else: it is the one place that knows the
    // whole shape of what goes to disk, and going around it is how a write ends
    // up dropping a field. Re-applying the palette on the way is wasted work
    // once, and worth the single writer.
    markVersionSeen: () => {
      // Guarded rather than written every time. Settings can be re-opened and
      // the summary re-read from there, and each of those closes would
      // otherwise be another whole-file write saying nothing new.
      if (get().lastSeenVersion === APP_VERSION) return;
      commit({ lastSeenVersion: APP_VERSION });
    },
    declineVersion: (version) => {
      if (get().declinedVersion === version) return;
      commit({ declinedVersion: version });
    },
  };
});

/** The current language, readable outside React — the tray labels need it. */
export function currentLanguage(): Language {
  return useSettingsStore.getState().language ?? 'en';
}

export const useLanguage = () => useSettingsStore((s) => s.language ?? 'en');
export const useTheme = () => useSettingsStore((s) => s.theme ?? DEFAULT_THEME);
