import { heldBands, heldDb, heldSaved, type EqSaved } from '@/core/equaliser';
import { isTauri } from '@/core/utils/env';
import { NOTCHES } from '@/core/visualizer';
import { log } from '@/platform/log';
import { heldMinutes } from '@/core/focus/clock';
import { CALM_WEATHER, heldWeather } from '@/core/focus/weather';
import type { LyricsPlace } from '@/core/lyrics/layout';

/**
 * Preferences that survive a restart.
 *
 * Written by Rust into the same `config.json` that holds the Spotify Client ID
 * (and once the Last.fm key), through the same read-mutate-write path — which is why
 * saving a theme cannot drop a provider's key. Kept separate from
 * `src/core/session`, which is playback state: what the record deck was doing,
 * as opposed to how someone wants the app to look.
 *
 * Same shape as `src/core/session/index.ts` and `src/platform/window.ts`: a thin
 * wrapper that becomes a no-op outside Tauri, so the browser build keeps working
 * against defaults.
 */

export type Language = 'en' | 'tr';

export interface Settings {
  /** `null` is the default palette — see `DEFAULT_THEME`. */
  theme: string | null;
  /** `null` means nothing has been chosen and the OS decides. */
  language: Language | null;
  /**
   * Independent of the OS `prefers-reduced-motion` setting rather than a mirror
   * of it. Either one being on is enough to stop the motion, so turning this on
   * cannot be undone by the OS and turning the OS one on cannot be undone here.
   */
  reduceMotion: boolean;
  alwaysOnTop: boolean;
  /**
   * Collapsed to the controls.
   *
   * Remembered because the window plugin saves position only — every launch
   * starts at the size in `tauri.conf.json`, so if this is not applied at
   * startup the window comes back full height every time.
   */
  compact: boolean;
  /**
   * The Spotify drawer, pulled out beside the player.
   *
   * Remembered for the reason `compact` is: the window plugin saves position
   * only, so every launch starts at the width in `tauri.conf.json` and a drawer
   * that was open would close itself overnight.
   */
  drawerOpen: boolean;
  /**
   * Which side of the player the drawer comes out of.
   *
   * The window grows sideways to make room, and which edge stays still is the
   * whole of the difference: opening right moves the right edge, opening left
   * moves the left one so the player stays where the eye left it. Worth having
   * because a widget parked near the right edge of a screen has nowhere to grow
   * to the right.
   */
  drawerSide: DrawerSide;
  /**
   * The two colours a hand-rolled palette is built from.
   *
   * Kept even while a preset is selected, so switching away and back does not
   * throw the choice away.
   */
  customPrimary: string | null;
  customSecondary: string | null;
  /**
   * Raise every contrast target by a grade.
   *
   * Applies to all palettes, not only the custom one. The five hand-written
   * ones are calibrated for legibility already; this is for eyes they were not
   * calibrated for, and it only ever strengthens text — no other colour moves.
   */
  boostContrast: boolean;
  /**
   * A hairline in the accent colour around the window.
   *
   * Off by default: the shell already carries a black ring, which is what
   * separates a frameless transparent window from the desktop behind it. This
   * replaces that ring rather than adding to it.
   */
  windowBorder: boolean;
  /**
   * Bars behind the deck, moving to what this app is playing.
   *
   * Fed by listening to this app's own webview — where both Spotify and the
   * local player make their sound — and to nothing else on the machine.
   */
  visualizer: boolean;
  /**
   * Light around the window's edge, climbing with how loud the music is.
   *
   * Fed by the same frames as the visualiser, read as one number rather than
   * two dozen. Off unless asked for: the blocks are behind the deck where an
   * ornament belongs, and this is on the window's own border — which starting
   * to move on its own after an update would read as the app changing shape
   * rather than as something added to it.
   */
  windowGlow: boolean;
  /**
   * Winter on whatever theme is chosen: snow falling instead of the dust,
   * snow settling on the deck's buttons, a string of lights along the top and
   * frost in the corners. On unless turned off, for the season: a config
   * from before winter came has no say in it, and one where it was turned off
   * keeps it off.
   */
  winter: boolean;
  /**
   * Stop drawing while the window cannot be seen.
   *
   * Put away to the tray, minimised, or buried under something full-screen
   * with this window not pinned above it — in each case nothing on it is being
   * looked at, and everything that moves can stop: the blocks, the edges, the
   * lights on the record, the loop that follows the song. It puts the audio
   * capture down with them, since the drawing is what holds it open.
   *
   * On by default, and worth having a switch for anyway. What it costs is real
   * on a laptop's own graphics, and what it takes away is the one thing a
   * person cannot check for themselves: whether this app is still working when
   * they are not looking at it.
   */
  sleepWhenHidden: boolean;
  /**
   * How large the whole window is drawn, as a multiple of its designed size.
   *
   * One of `SCALES`. The webview is zoomed by it and the window sized by it,
   * so the record, the type and the drawer all grow and shrink together.
   */
  scale: number;
  /**
   * Take the palette from the cover of whatever is playing.
   *
   * The two colours come out of the artwork the same way a person picks them
   * in the colour settings, and the same machinery builds the ramp — so the
   * text stays readable by the route it always did. What a cover cannot supply
   * is refused rather than invented: a sleeve with no colour in it leaves the
   * chosen theme alone.
   *
   * Kept apart from `theme` and the two custom colours on purpose. This is a
   * layer over whatever was chosen, not a replacement for it, so switching it
   * off puts back exactly what was there.
   */
  themeFromCover: boolean;
  /**
   * How the edge light is tuned: a notch from -4 to 4 each, nought in the
   * middle.
   *
   * Nought is not an arbitrary default: it is what these were before there was
   * anything to move them with, so a config file from before they existed and
   * a slider nobody has touched are the same thing. `strength` is how wide and
   * how hard the lights burn, `sensitivity` how readily the music sets one
   * off, `speed` how fast they climb.
   */
  glowStrength: number;
  glowSensitivity: number;
  glowSpeed: number;
  glowFlash: number;
  glowFlare: number;
  /**
   * What the edge light listens to: the whole of the music, or the bass alone
   * — the bottom third of the spectrum, about 45–300Hz, where the kick is.
   */
  glowListens: GlowListens;
  /**
   * How the visualiser behind the deck is drawn: as grooves — thin lines
   * stacked like a record's, a glint travelling along them — or as the grid of
   * blocks it used to be.
   */
  visualizerLook: VisualizerLook;
  /**
   * How a record comes to the deck when a song is pressed: thrown there in a
   * short arc, as it always was, or falling like a meteor — up over the
   * platter, round past its far side and down onto it trailing light.
   */
  pickAnimation: PickAnimation;
  /**
   * What the taskbar shows when Groovium is pointed at: Windows' own live
   * picture of the window, or the song's cover, name and progress drawn here
   * (whose peek can only be a still picture). See `src-tauri/src/taskbar.rs`.
   */
  taskbarPreview: TaskbarPreview;
  /**
   * Battery saver, turned on by hand: everything that moves is drawn thirty
   * times a second instead of sixty. See `pace`.
   */
  batterySaver: boolean;
  /**
   * Battery saver turned on by itself while the computer runs on its battery,
   * with a notice saying so that can turn it back off until the next time.
   */
  batterySaverOnBattery: boolean;
  /**
   * Where the places to drop a carried record appear: a dock rising at the
   * foot of the drawer, or the queue's round palette as it always was.
   */
  dropZone: DropZone;
  /**
   * How the volume moves: a slider the knob opens out into when it is pointed at,
   * which is the one people found easy, or the knob turned by hand, which is the one
   * the app always had.
   */
  volumeStyle: VolumeStyle;
  /** Whether the equaliser is on. Flat, it stands aside even so. */
  equaliserOn: boolean;
  /** The level going in, in decibels; see `@/core/equaliser`. */
  equaliserPreamp: number;
  /** Each band, in decibels, one for each of `EQ_BANDS`. */
  equaliserBands: number[];
  /** The settings the listener has kept, each with its name; three at most. */
  equaliserSaved: EqSaved[];
  /**
   * How brightly the visualiser shows through, a notch from -4 to 4. Nought is
   * the quarter it has always been drawn at; see `visualizerOpacity`.
   */
  visualizerBrightness: number;
  /**
   * The light behind everything: the cover's colours turning with the record,
   * and dust in the lamp over the deck (`src/core/visualizer/backdrop.ts`).
   *
   * On unless turned off, as the visualiser is: it is the room the turntable
   * stands in, not a change to the window's shape.
   */
  backdrop: boolean;
  /**
   * How the light is tuned, a notch from -4 to 4 each, nought in the middle:
   * how strongly it shows, how far it spreads, how fast it turns, how much it
   * breathes with the music, and how much dust is in the air.
   */
  backdropBrightness: number;
  backdropSpread: number;
  backdropSpeed: number;
  backdropBreath: number;
  backdropDust: number;
  /**
   * The last version whose "what's new" was actually shown.
   *
   * Not a preference, and the odd one out here for that reason — but this is
   * the only durable per-install store on this side, and the Rust path behind
   * it is read-mutate-write, so writing it cannot drop a provider's key. `null`
   * means nobody has been told anything yet, which is true of a first run and
   * of every install that predates this field alike; both are answered the same
   * way, by showing the summary once.
   */
  lastSeenVersion: string | null;
  /**
   * The version somebody was offered and said "later" to.
   *
   * The whole of what keeps the offer from being a nag: it is made once per
   * release, and answering it is answering it. The mark on the settings button
   * stays either way, so saying no here loses nobody the update — it only stops
   * the question being asked again about the same version.
   */
  declinedVersion: string | null;
  /**
   * Lyrics are showing — in the player, or in the drawer.
   *
   * Off unless turned on: showing them asks lyrics services about the song
   * that is playing, and nothing is sent anywhere until somebody asks.
   */
  lyricsOn: boolean;
  /** Where lyrics show while the drawer is out; see `src/core/lyrics/layout.ts`. */
  lyricsPlace: LyricsPlace;
  /** Which side of the library drawer is showing. */
  libraryTab: LibraryTab;
  /** The length a focus session was last given, in minutes. */
  focusMinutes: number;
  /** The focus sound's volume, 0 to 1 of its own ceiling — not the music's. */
  focusVolume: number;
  /** A focus session's weather, each 0 to 1: see `src/core/focus/weather.ts`. */
  focusRain: number;
  focusChange: number;
  focusThunder: number;
  focusPower: number;
}

export type DrawerSide = 'left' | 'right';

/** The library drawer's sides: this computer and Groovium's playlists, Spotify, and focus sessions. */
export type LibraryTab = 'groovium' | 'spotify' | 'focus';

/** What the edge light listens to; see `glowListens`. */
export type GlowListens = 'all' | 'bass';

/** How the visualiser is drawn; see `visualizerLook`. */
export type VisualizerLook = 'grooves' | 'blocks';

/** Where a carried record's places to go appear; see `dropZone`. */
export type DropZone = 'dock' | 'mat';

/** How the volume moves; see `volumeStyle`. */
export type VolumeStyle = 'knob' | 'slider';

/** How a pressed song's record comes to the deck; see `pickAnimation`. */
export type PickAnimation = 'arc' | 'meteor';

/** What the taskbar shows for Groovium; see `taskbarPreview`. */
export type TaskbarPreview = 'window' | 'cover';

/** Which of the edge light's dials the settings panel is moving. */
export const GLOW_KNOBS = [
  'glowStrength',
  'glowSensitivity',
  'glowSpeed',
  'glowFlash',
  'glowFlare',
] as const;

export type GlowKnob = (typeof GLOW_KNOBS)[number];

/** Which of the light's dials the settings panel is moving. */
export const BACKDROP_KNOBS = [
  'backdropBrightness',
  'backdropSpread',
  'backdropSpeed',
  'backdropBreath',
  'backdropDust',
] as const;

export type BackdropKnob = (typeof BACKDROP_KNOBS)[number];

export const DEFAULT_SETTINGS: Settings = {
  theme: null,
  language: null,
  reduceMotion: false,
  alwaysOnTop: false,
  compact: false,
  drawerOpen: false,
  drawerSide: 'right',
  customPrimary: null,
  customSecondary: null,
  boostContrast: false,
  windowBorder: false,
  visualizer: true,
  windowGlow: false,
  winter: true,
  sleepWhenHidden: true,
  scale: 1,
  themeFromCover: false,
  glowStrength: 0,
  glowSensitivity: 0,
  glowSpeed: 0,
  glowFlash: 0,
  glowFlare: 0,
  glowListens: 'all',
  visualizerLook: 'grooves',
  pickAnimation: 'meteor',
  taskbarPreview: 'window',
  batterySaver: false,
  batterySaverOnBattery: true,
  dropZone: 'dock',
  volumeStyle: 'slider',
  equaliserOn: false,
  equaliserPreamp: 0,
  equaliserBands: heldBands(null),
  equaliserSaved: [],
  visualizerBrightness: 0,
  backdrop: true,
  backdropBrightness: 0,
  backdropSpread: 0,
  backdropSpeed: 0,
  backdropBreath: 0,
  backdropDust: 0,
  lastSeenVersion: null,
  declinedVersion: null,
  lyricsOn: false,
  lyricsPlace: 'compact',
  libraryTab: 'groovium',
  focusMinutes: 25,
  focusVolume: 0.5,
  focusRain: CALM_WEATHER.rain,
  focusChange: CALM_WEATHER.change,
  focusThunder: CALM_WEATHER.thunder,
  focusPower: CALM_WEATHER.power,
};

/** The sizes the window can be drawn at. */
export const SCALES = [0.8, 0.9, 1, 1.1, 1.25, 1.5] as const;

/** The allowed size nearest to `value`, or the designed one for nonsense. */
export function nearestScale(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return SCALES.reduce((best, step) => (Math.abs(step - value) < Math.abs(best - value) ? step : best), 1);
}

export async function loadSettings(): Promise<Settings> {
  if (!isTauri()) return DEFAULT_SETTINGS;

  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const stored = await invoke<Partial<Settings>>('load_settings');
    // Spread over the defaults rather than trusting the payload: a config file
    // is editable by hand, and a missing field should read as its default
    // instead of arriving as `undefined` and being written back that way.
    const settings = { ...DEFAULT_SETTINGS, ...stored };
    // And the same argument one step further for the one field with a shape
    // narrower than its type. `drawerSide` decides which way the window grows;
    // a word nobody recognises would leave it growing in neither.
    if (settings.drawerSide !== 'left') settings.drawerSide = 'right';
    if (settings.lyricsPlace !== 'full') settings.lyricsPlace = 'compact';
    if (settings.libraryTab !== 'spotify' && settings.libraryTab !== 'focus') settings.libraryTab = 'groovium';
    settings.focusMinutes = heldMinutes(settings.focusMinutes);
    const focusVolume = Number(settings.focusVolume);
    settings.focusVolume = Number.isFinite(focusVolume) ? Math.max(0, Math.min(1, focusVolume)) : 0.5;
    const weather = heldWeather({
      rain: Number(settings.focusRain),
      change: Number(settings.focusChange),
      thunder: Number(settings.focusThunder),
      power: Number(settings.focusPower),
    });
    settings.focusRain = weather.rain;
    settings.focusChange = weather.change;
    settings.focusThunder = weather.thunder;
    settings.focusPower = weather.power;
    if (settings.glowListens !== 'bass') settings.glowListens = 'all';
    if (settings.visualizerLook !== 'blocks') settings.visualizerLook = 'grooves';
    if (settings.pickAnimation !== 'arc') settings.pickAnimation = 'meteor';
    if (settings.taskbarPreview !== 'cover') settings.taskbarPreview = 'window';
    if (settings.dropZone !== 'mat') settings.dropZone = 'dock';
    if (settings.volumeStyle !== 'knob') settings.volumeStyle = 'slider';
    settings.equaliserOn = settings.equaliserOn === true;
    settings.equaliserPreamp = heldDb(settings.equaliserPreamp);
    settings.equaliserBands = heldBands(settings.equaliserBands);
    settings.equaliserSaved = heldSaved(settings.equaliserSaved);
    settings.lyricsOn = settings.lyricsOn === true;
    settings.winter = settings.winter !== false;
    settings.backdrop = settings.backdrop !== false;
    settings.scale = nearestScale(Number(settings.scale));
    // And the sliders, which are numbers somebody could put anything in — a
    // fraction among them, since these were fractions for one afternoon.
    for (const knob of [...GLOW_KNOBS, ...BACKDROP_KNOBS, 'visualizerBrightness'] as const) {
      const held = Math.round(Number(settings[knob]));
      settings[knob] = Number.isFinite(held) ? Math.max(-NOTCHES, Math.min(NOTCHES, held)) : 0;
    }
    return settings;
  } catch (err) {
    log('warn', 'settings', 'could not load settings', err);
    return DEFAULT_SETTINGS;
  }
}

/**
 * Reports rather than throws.
 *
 * A preference that failed to save is worth telling someone about — they will
 * find it reset next launch — but it is not worth interrupting playback for.
 */
export async function saveSettings(settings: Settings): Promise<boolean> {
  if (!isTauri()) return true;

  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('save_settings', { settings });
    return true;
  } catch (err) {
    log('warn', 'settings', 'could not save settings', err);
    return false;
  }
}
