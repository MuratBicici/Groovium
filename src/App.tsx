import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DiskPlatter } from '@/components/player/DiskPlatter';
import { TrackDisplay } from '@/components/player/TrackDisplay';
import { ProgressBar } from '@/components/player/ProgressBar';
import { Notice } from '@/components/player/Notice';
import { LibraryDrawer } from '@/components/library/LibraryDrawer';
import { ImportProgress } from '@/components/library/ImportProgress';
import { PlaylistPickerProvider } from '@/components/playlists/PlaylistPicker';
import { SongMenu } from '@/components/menu/SongMenu';
import { AppMenu } from '@/components/menu/AppMenu';
import { ArtistSheet } from '@/components/spotify/ArtistSheet';
import { resumeAfterReload } from '@/core/session/reload';
import { LyricsMatchProvider } from '@/components/lyrics/LyricsMatch';
import { SheetHost } from '@/components/SheetHost';
import { DiscFlightProvider } from '@/components/player/DiscFlight';
import { DiscHoldProvider, useCarryKind } from '@/components/player/DiscHold';
import { Visualizer } from '@/components/player/Visualizer';
import { Backdrop } from '@/components/player/Backdrop';
import { Winter } from '@/components/player/Winter';
import { WindowGlow } from '@/components/player/WindowGlow';
import { CoverTheme } from '@/components/player/CoverTheme';
import { SettingsPanel } from '@/components/settings/SettingsPanel';
import { LyricsDrawer } from '@/components/lyrics/LyricsDrawer';
import { CompactLyrics } from '@/components/lyrics/CompactLyrics';
import { usePresence } from '@/components/lyrics/usePresence';
import {
  closeDrawer,
  compactShown,
  expand,
  fullShown,
  libraryShown,
  pressLyrics,
  pressSpotify,
  showSpotify,
  toCompact,
} from '@/core/lyrics/layout';
import { pressQueue, queueHidden } from '@/core/queue/view';
import { onDropHover, onDropped, onOpened } from '@/core/library';
import { ARRIVE_EASING } from '@/components/lyrics/motion';
import { QueueDrawer } from '@/components/queue/QueueDrawer';
import { QueueButton } from '@/components/queue/QueueButton';
import { useLyricsStore } from '@/core/lyrics/store';
import { followPlayer } from '@/core/lyrics/playhead';
import { keepListening } from '@/core/listening/listen';
import { clearNotice, useNotice } from '@/core/notice';
import { DropDock } from '@/components/queue/DropDock';
import { EqualiserDrawer } from '@/components/equaliser/EqualiserDrawer';
import { EqualiserLink } from '@/components/equaliser/EqualiserLink';
import { Tooltips } from '@/components/overlay/Tooltips';
import { declineSaving, dismissSavingNotice, usePower, usePowerAwareMotion } from '@/platform/power';
import { useUpdateStore, useUpdateWaiting } from '@/core/updates/store';
import { shouldOffer } from '@/core/updates/offer';
import { StationSetup } from '@/components/station/StationSetup';
import { ColourPicker } from '@/components/settings/ColourPicker';
import { WhatsNew } from '@/components/release/WhatsNew';
import { UpdateOffer } from '@/components/release/UpdateOffer';
import { summaryForThisVersion } from '@/core/release';
import { APP_VERSION } from '@/core/version';
import { TransportControls } from '@/components/controls/TransportControls';
import { VolumeKnob } from '@/components/controls/VolumeKnob';
import { PanelButton } from '@/components/controls/PanelButton';
import { WindowChrome } from '@/components/controls/WindowChrome';
import { FocusOverlay } from '@/components/focus/FocusOverlay';
import { useFocusStore } from '@/core/focus/store';
import { holdWeatherGlow } from '@/components/focus/weatherGlow';
import { usePlayerError, usePlayerStore } from '@/core/store';
import { useSettingsStore } from '@/core/settings/store';
import {
  shellSettled,
  SWAP_MS,
  SWAP_PAUSE_MS,
  sideArriving,
  useShellSize,
} from '@/components/controls/useShellSize';
import { prefersReducedMotion } from '@/core/utils/motion';
import { useT } from '@/core/i18n';
import { useLanguage } from '@/core/settings/store';
import { isTauri } from '@/core/utils/env';
import { startCommandBridge } from '@/platform/commandBridge';
import { syncTrayLabels } from '@/platform/tray';
import { startTaskbarSync } from '@/platform/taskbar';
import { startTaskbarPreview } from '@/platform/taskbarPreview';
import { startMediaControls } from '@/platform/mediaControls';
import { NO_FRAME, PLAYER_WIDTH, setWindowFrame, setWindowZoom, WINTER_FRAME } from '@/platform/window';

const PANEL_IDS = {
  settings: 'groovium-settings',
} as const;

/**
 * The drawer is not one of the stage overlays.
 *
 * `Overlay` is a union of things that cover the platter, one at a time. Spotify
 * used to be one of them and is not any more: it stands beside the player
 * instead, so it can be open while a panel is, and it has its own place to be
 * remembered — on disk, next to `compact`.
 */
const DRAWER_ID = 'groovium-spotify';
const LYRICS_ID = 'groovium-lyrics';
const QUEUE_ID = 'groovium-queue';
const EQUALISER_ID = 'groovium-equaliser';

/** Only one overlay covers the stage at a time; two would stack unreadably. */
type Overlay = 'none' | keyof typeof PANEL_IDS;

/**
 * How this window stacks, written down because the numbers live in five files
 * and drifted once already — a rising disc was thrown over an open menu.
 *
 * | Layer  | What                                            |
 * | ------ | ----------------------------------------------- |
 * | (auto) | The stage: platter, tonearm, track display      |
 * | z-[5]  | The title bar, over the lyrics record under it  |
 * | z-10   | Disc motion: the flight layer and the ghost     |
 * | z-20   | Panels: Library, Playlists, Spotify             |
 * | z-30   | Modal sheets: playlist picker, station setup, the search |
 * | z-40   | The picker's confirmation, over its own sheet   |
 * | z-50   | The window's edge and its light, which nothing may cover |
 *
 * Below all of it, at `-z-10`, is the visualiser. A negative index is the one
 * way to be under an element's content and still over its background, which is
 * exactly where an ornament belongs. It is also the reason the shell isolates:
 * a negative index resolves against the nearest stacking context, and without
 * one it would have meant "under the shell" — which is under the shell's own
 * gradient, where nothing can be seen. Everything in this table lives inside
 * the shell, so isolating changes nothing else about their order.
 *
 * A record is part of the deck, so it belongs under whatever covers the deck.
 * The shell below has no transform and no opacity, so nothing but that
 * `isolate` puts a boundary anywhere, and every number here resolves against
 * it — which is what lets a panel inside `main` sit above a layer that comes
 * after `main` in the DOM.
 *
 * The Spotify drawer is the one thing deliberately outside this table: it
 * isolates, and an opened crate stacks inside it. That layer covers the drawer
 * and nothing else, so it has no business holding a number in a scale about
 * what covers the deck — and while it did, it sat above the disc-motion layer
 * and hid a record being carried out of it.
 */

/**
 * How often the quiet update check is offered the chance to run.
 *
 * Not how often it asks — the store holds its own answer for six hours and
 * turns most of these away. This is short enough that a machine which slept
 * through the gap catches up on its next tick rather than waiting out another
 * whole one.
 */
const ASK_AGAIN_MS = 15 * 60_000;

export default function App() {
  const t = useT();
  const initialize = usePlayerStore((s) => s.initialize);
  const initializeSettings = useSettingsStore((s) => s.initialize);
  const checkForUpdates = useUpdateStore((s) => s.checkQuietly);
  const updateWaiting = useUpdateWaiting();
  const language = useLanguage();
  const error = usePlayerError();
  const clearError = usePlayerStore((s) => s.clearError);
  // How hard the window works: sixty frames, thirty, or still — see `power`.
  usePowerAwareMotion();
  const savingTold = usePower((s) => s.told);
  const notice = useNotice((s) => s.message);
  const noticeKind = useNotice((s) => s.kind);
  const noticeAction = useNotice((s) => s.action);

  const compact = useSettingsStore((s) => s.compact);
  const drawerOpen = useSettingsStore((s) => s.drawerOpen);
  const chosenSide = useSettingsStore((s) => s.drawerSide);
  /**
   * The side the window is laid out for, which lags the setting through a swap.
   *
   * Changing sides with the drawer already out used to move the whole window
   * sideways in one go, and a window teleporting six hundred and eighty pixels
   * is not an animation. It reads as what it is instead: the drawer shuts on
   * the side it was on, and opens on the other one.
   */
  const [drawerSide, setDrawerSide] = useState(chosenSide);
  const [swapping, setSwapping] = useState(false);
  const lyricsOn = useSettingsStore((s) => s.lyricsOn);
  const lyricsPlace = useSettingsStore((s) => s.lyricsPlace);
  const setLyricsLayout = useSettingsStore((s) => s.setLyricsLayout);
  const setLibraryTab = useSettingsStore((s) => s.setLibraryTab);
  /** The drawer and the lyrics together — see `src/core/lyrics/layout.ts`. */
  const layout = { drawerOpen, lyricsOn, lyricsPlace };
  const lyricsInDrawer = fullShown(layout);
  /**
   * The queue's palette, over whatever the drawer holds. Not remembered
   * between launches: it is looked at, not lived in. Only shown while the
   * drawer is out — anything that puts the drawer away puts it away too.
   */
  const [queue, setQueue] = useState(queueHidden);
  /**
   * Whether there is a song on the deck — playing, paused, or on its way. The
   * palette is the order of what follows it, and with nothing on the deck
   * there is nothing for anything to follow.
   */
  const deckHasSong = usePlayerStore((s) => (s.currentTrack ?? s.starting) !== null);
  // An empty deck puts the palette away for good, rather than leaving it to
  // come back by itself with whatever song is put on next.
  if (!deckHasSong && queue.shown) setQueue(queueHidden);
  const queueShown = queue.shown && drawerOpen && deckHasSong;
  /**
   * The equaliser, over whatever the drawer holds. It comes and goes as the
   * queue does, bringing the drawer out if need be and taking it away again.
   */
  const [equaliser, setEqualiser] = useState(queueHidden);
  const equaliserShown = equaliser.shown && drawerOpen;
  /**
   * The drawer came out for the big lyrics, and goes away again with them, as it
   * does for the equaliser. Not remembered between launches.
   */
  const [lyricsBroughtDrawer, setLyricsBroughtDrawer] = useState(false);
  /** The drawer's own close, from any of its faces. */
  const shutDrawer = () => {
    setQueue(queueHidden);
    setEqualiser(queueHidden);
    setLyricsBroughtDrawer(false);
    setLyricsLayout(closeDrawer(layout));
  };
  /** The lyrics button, and the big lyrics' own close: away as they found the drawer. */
  const pressLyricsButton = () => {
    setQueue(queueHidden);
    const next = pressLyrics(layout);
    if (fullShown(next)) {
      // Into the drawer, over the equaliser if it is there, and whoever brought
      // the drawer out has now handed it on.
      setEqualiser(queueHidden);
      setLyricsBroughtDrawer(equaliserShown && equaliser.openedDrawer);
    }
    const goingAway = fullShown(layout) && !fullShown(next) && !equaliserShown;
    if (goingAway) setLyricsBroughtDrawer(false);
    setLyricsLayout(goingAway && lyricsBroughtDrawer ? closeDrawer(next) : next);
  };
  /** The equaliser's button, and its own close: away as it found the drawer. */
  const pressEqualiser = () => {
    const next = pressQueue(equaliserShown ? equaliser : queueHidden, drawerOpen);
    setEqualiser(next.view);
    setQueue(queueHidden);
    if (next.drawerOpen === drawerOpen) return;
    setLyricsLayout(next.drawerOpen ? { ...layout, drawerOpen: true } : closeDrawer(layout));
  };
  const settingsReady = useSettingsStore((s) => s.ready);
  const windowBorder = useSettingsStore((s) => s.windowBorder);
  const scale = useSettingsStore((s) => s.scale);
  // The whole window at the size somebody chose: the page zoomed, and the
  // window sized to match. Once the stored choice has arrived, not before.
  useEffect(() => {
    if (settingsReady) void setWindowZoom(scale);
  }, [scale, settingsReady]);

  // Songs from outside. Dropped on the window, they are asked about in the
  // library drawer, opened on its local side; opened with Groovium while it
  // runs, they play.
  useEffect(() => {
    const stopDropped = onDropped((summary) => {
      usePlayerStore.getState().offer(summary);
      const settings = useSettingsStore.getState();
      settings.setLibraryTab('groovium');
      settings.setLyricsLayout(
        showSpotify({
          drawerOpen: settings.drawerOpen,
          lyricsOn: settings.lyricsOn,
          lyricsPlace: settings.lyricsPlace,
        }),
      );
    });
    const stopOpened = onOpened((ids) => void usePlayerStore.getState().playOpened(ids));
    return () => {
      stopDropped();
      stopOpened();
    };
  }, []);
  const visualizer = useSettingsStore((s) => s.visualizer);
  const visualizerLook = useSettingsStore((s) => s.visualizerLook);
  const visualizerBrightness = useSettingsStore((s) => s.visualizerBrightness);
  const backdrop = useSettingsStore((s) => s.backdrop);
  const backdropBrightness = useSettingsStore((s) => s.backdropBrightness);
  const backdropSpread = useSettingsStore((s) => s.backdropSpread);
  const backdropSpeed = useSettingsStore((s) => s.backdropSpeed);
  const backdropBreath = useSettingsStore((s) => s.backdropBreath);
  const backdropDust = useSettingsStore((s) => s.backdropDust);
  const winter = useSettingsStore((s) => s.winter);
  const windowGlow = useSettingsStore((s) => s.windowGlow);
  const glowStrength = useSettingsStore((s) => s.glowStrength);
  const glowSensitivity = useSettingsStore((s) => s.glowSensitivity);
  const glowSpeed = useSettingsStore((s) => s.glowSpeed);
  const glowFlash = useSettingsStore((s) => s.glowFlash);
  const glowFlare = useSettingsStore((s) => s.glowFlare);
  const glowListens = useSettingsStore((s) => s.glowListens);
  const lastSeenVersion = useSettingsStore((s) => s.lastSeenVersion);
  const markVersionSeen = useSettingsStore((s) => s.markVersionSeen);
  const declinedVersion = useSettingsStore((s) => s.declinedVersion);
  const declineVersion = useSettingsStore((s) => s.declineVersion);
  const offeredVersion = useUpdateStore((s) => s.version);
  // What was chosen, and what is on screen. Collapsing hides the drawer without
  // answering for it, the same way `shown` hides a panel without forgetting
  // which one was open — so expanding brings back whatever was out.
  const wide = drawerOpen && !compact && !swapping;

  /**
   * Whether the stored settings have landed once.
   *
   * What separates the side arriving from a file from somebody pressing the
   * setting. See `sideArriving`: until they have landed there is nothing on
   * screen, so a drawer that is out is out only in the file — and shutting it,
   * moving the widget and opening it again is three beats of choreography
   * performed on an empty window that end with it six hundred and eighty pixels
   * to the left.
   */
  const [drawn, setDrawn] = useState(false);
  if (settingsReady && !drawn) setDrawn(true);

  // Adjusted during render rather than in an effect, which is React's own
  // guidance for state derived from something else — and the shape the drawer's
  // own close already uses in `useShellSize`.
  if (!swapping) {
    const arriving = sideArriving(drawerSide, chosenSide, {
      drawn,
      drawerOut: drawerOpen && !compact,
    });
    if (arriving === 'take') setDrawerSide(chosenSide);
    else if (arriving === 'choreograph') setSwapping(true);
  }

  useEffect(() => {
    if (!swapping) return;

    // Three beats, and they must not run into each other.
    //
    // The drawer shuts on the side it was on. Then the widget changes sides,
    // which `useShellSize` does behind a fade because the window itself has to
    // move. Only then does the drawer open again — it used to start the moment
    // the side flipped, so a drawer was growing out of a shell that was fading
    // and a window that was travelling.
    //
    // The side changes once the shut has settled (`shellSettled`) rather than
    // after the animation's own length: the window is put right a little after
    // the shell stops moving, the shell starts moving only once the page is
    // drawing steadily, and anything that starts before both is working from
    // a window that is still the old size.
    //
    // With motion turned down there are no beats: both land in the same tick,
    // in this order, and the drawer is simply on the other side.
    let alive = true;
    let reopen: ReturnType<typeof setTimeout> | undefined;
    if (prefersReducedMotion()) {
      const now = setTimeout(() => {
        setDrawerSide(chosenSide);
        setSwapping(false);
      }, 0);
      return () => clearTimeout(now);
    }
    void shellSettled().then(() => {
      if (!alive) return;
      setDrawerSide(chosenSide);
      reopen = setTimeout(() => setSwapping(false), SWAP_MS + SWAP_PAUSE_MS);
    });
    return () => {
      alive = false;
      clearTimeout(reopen);
    };
  }, [swapping, chosenSide]);
  /** The progress bar, which the compact lyrics' timing strip sits over. */
  const progressRef = useRef<HTMLDivElement | null>(null);
  // Winter's margin round the shell, said before the window is first sized
  // (this runs before `useShellSize`'s own effects), so the first size
  // already has it and nothing moves to make room for it later.
  useEffect(() => {
    if (!settingsReady) return;
    void setWindowFrame(winter ? WINTER_FRAME : NO_FRAME);
  }, [settingsReady, winter]);
  const { shellRef, stageRef, trackRef, bottomRef, drawerPresent } = useShellSize(
    compact,
    wide,
    settingsReady,
    drawerSide,
  );
  // The shell as an element rather than a ref, for what is drawn into it from
  // inside a panel — the search — to be drawn again once it is there.
  const [shellEl, setShellEl] = useState<HTMLElement | null>(null);
  useEffect(() => setShellEl(shellRef.current), [shellRef]);
  // Files dragged over the window from outside: the record rises to take
  // them, a little larger and lit, and says where to let go where its title
  // was. Scaled and never moved — the record's centre is what its flights
  // measure — and played through the Web Animations API, so nothing of it is
  // left in the record's own styles once the files have gone.
  const [dropHover, setDropHover] = useState(false);
  useEffect(() => onDropHover(setDropHover), []);
  const lifts = useRef<Animation[]>([]);
  useEffect(() => {
    if (!dropHover && lifts.current.length === 0) return;
    const disc = stageRef.current?.querySelector<HTMLElement>('[data-morph="disc"]');
    if (!disc || prefersReducedMotion()) return;
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--color-brass-500').trim();
    const lit = `drop-shadow(0 0 16px color-mix(in srgb, ${accent || '#c8945a'} 50%, transparent))`;
    const lift = disc.animate(
      [
        { scale: '1', filter: 'drop-shadow(0 0 0 transparent)' },
        { scale: '1.05', filter: lit },
      ],
      { duration: 300, easing: ARRIVE_EASING, fill: 'forwards', direction: dropHover ? 'normal' : 'reverse' },
    );
    lifts.current.push(lift);
    if (dropHover) return;
    lift.finished.then(
      () => {
        for (const a of lifts.current) a.cancel();
        lifts.current = [];
      },
      () => {},
    );
  }, [dropHover, stageRef]);


  /** A focus session: the window is under water, and nothing under it can be reached. */
  const focusing = useFocusStore((s) => s.phase) !== 'idle';

  const [overlay, setOverlay] = useState<Overlay>('none');
  // Collapsing takes the panel buttons away with it, so nothing may be showing
  // over a bar that has no way to close it. Derived rather than reset: what was
  // open is still open when the player is opened back up, which is the same
  // answer any window gives after being minimised.
  const shown: Overlay = compact ? 'none' : overlay;
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const wantLyrics = useLyricsStore((s) => s.want);
  // Only while lyrics are on does anything about the song go to a lyrics
  // service, and only then does the clock need feeding.
  useEffect(() => {
    if (lyricsOn) wantLyrics(currentTrack);
  }, [lyricsOn, currentTrack, wantLyrics]);
  useEffect(() => (lyricsOn ? followPlayer() : undefined), [lyricsOn]);
  // What is listened to, written down for the shelves built from it.
  useEffect(() => keepListening(), []);
  /** Lyrics under the deck: on, not in the drawer, and a deck to be under. */
  const lyricsOnDeck = compactShown(layout) && !compact;
  // Not an `Overlay`: it is raised by the transport row rather than a panel
  // button, and it may sit over whichever panel happens to be open.
  const [stationSetup, setStationSetup] = useState(false);
  /** Which custom colour the picker is open on, if any. */
  const [pickingColour, setPickingColour] = useState<'primary' | 'secondary' | null>(null);
  /** Null on a build whose version has no section written for it. */
  const summary = useMemo(() => summaryForThisVersion(language), [language]);
  /** Asked for from Settings, after this version had already been shown once. */
  const [reopened, setReopened] = useState(false);
  /**
   * Whether this version's summary is still owed to whoever is sitting here.
   *
   * Each clause is a way of not lying. Nothing before the stored answer has
   * been read. Nothing while the window is collapsed, where a dialog would not
   * fit and would be marked read having been seen by nobody — it opens the
   * moment the window is expanded instead. And nothing once the version is
   * recorded, which is what makes the record itself the dismissal: closing
   * writes it, so no second piece of state is needed to remember that this
   * happened.
   */
  const owed = settingsReady && !compact && lastSeenVersion !== APP_VERSION;
  const closeWhatsNew = useCallback(() => {
    setReopened(false);
    markVersionSeen();
  }, [markVersionSeen]);
  const whatsNewOpen = !!summary && (owed || reopened);

  /**
   * The version put away for this launch without being answered.
   *
   * Keyed by version rather than a flag, for the same reason `declinedVersion`
   * is: putting one offer aside is not asking to be left alone about every
   * later one. Not persisted — the cross means "not now", and next launch is
   * not now.
   */
  const [putAwayVersion, setPutAwayVersion] = useState<string | null>(null);
  /**
   * Whether to offer the update that is waiting.
   *
   * The same guards the summary has — read the stored answer first, and not
   * over a collapsed window — plus two of its own. It queues behind the
   * summary, because on the launch that shows both, what you have just been
   * given comes before what you are being offered next. And it is asked once
   * per release: `declinedVersion` is what somebody said last time, and asking
   * again would be not listening.
   *
   * A version on offer is the whole of the first condition, rather than a list
   * of the statuses that count. `version` is set when a check finds something
   * and cleared when one does not, so it stays put through downloading, through
   * being installed, and through a download that failed — which is the point:
   * pressing Download and then watching the window vanish, with the reason for
   * it filed in Settings, is not a way to be told that something went wrong.
   */
  const offerUpdate = shouldOffer({
    settingsReady,
    compact,
    whatsNewOpen,
    offeredVersion,
    putAwayVersion,
    declinedVersion,
  });
  // Both read the version at the moment they are called rather than closing
  // over the one this render saw. A press lands on the DOM of whichever render
  // is committed, and if the offer had changed underneath it the closure would
  // put away the version that is no longer being offered — leaving the sheet
  // open on a question that had just been answered.
  const putOfferAway = useCallback(() => {
    setPutAwayVersion(useUpdateStore.getState().version);
  }, []);
  const declineUpdate = useCallback(() => {
    const offered = useUpdateStore.getState().version;
    setPutAwayVersion(offered);
    if (offered) declineVersion(offered);
  }, [declineVersion]);
  const toggle = (which: Exclude<Overlay, 'none'>) =>
    setOverlay((current) => (current === which ? 'none' : which));

  useEffect(() => {
    // No teardown on unmount by design: providers live for the lifetime of the
    // window, and disposing here would tear them down between StrictMode's
    // double-invoked effects in dev, leaving a dead audio element behind.
    void initialize();
  }, [initialize]);

  // Then the song a reload by hand was playing, if it left one. On the player
  // being ready rather than after `initialize`, which a second caller (React's
  // double effects in development) gets back before the first has finished.
  const playerReady = usePlayerStore((s) => s.initialized);
  useEffect(() => {
    if (!playerReady) return;
    const player = usePlayerStore.getState();
    void resumeAfterReload({ queueLast: player.queueLast, playList: player.playList });
  }, [playerReady]);

  useEffect(() => {
    // Separate from playback startup, and not awaited alongside it: a theme
    // should land as soon as it is read rather than behind provider setup, and
    // a failure to read preferences must not stop music from working.
    void initializeSettings();
  }, [initializeSettings]);

  useEffect(() => {
    // Last of the three, and quiet. Startup already reads the library and the
    // session, and music starting must not wait behind a network request that
    // nobody asked for — a failure here is not an event, it is an offline
    // launch.
    //
    // And then again, because for this app "on the way in" is almost never:
    // closing the window hides it to the tray, where it is meant to sit for
    // weeks. The store holds its own answer for six hours, so this ticks often
    // enough to survive a laptop lid rather than often enough to ask — a timer
    // that slept through the gap catches up on its next tick instead of waiting
    // out another whole one.
    void checkForUpdates();
    const asking = setInterval(() => void checkForUpdates(), ASK_AGAIN_MS);
    return () => clearInterval(asking);
  }, [checkForUpdates]);

  useEffect(() => {
    // Tray menu and global media keys arrive as events from Rust.
    return startCommandBridge();
  }, []);

  // And the buttons under the taskbar preview, which are told what to show.
  useEffect(() => startTaskbarSync(), []);
  // And the picture over them, drawn when Windows asks for it.
  useEffect(() => startTaskbarPreview(), []);
  // And Windows' own media controls: the volume-key box and the lock screen.
  useEffect(() => startMediaControls(), []);

  useEffect(() => {
    // The tray is the one part of the interface Rust draws, so it has to be
    // told when the language changes rather than re-rendering with everything
    // else. Depends on `language` and not on `ready`: the first run writes the
    // default, and loading the stored language changes it, which runs it again.
    void syncTrayLabels();
  }, [language]);

  useEffect(() => {
    if (shown === 'none') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOverlay('none');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [shown]);

  return (
    // The shell is the only opaque surface — the window behind it is transparent.
    // `relative` so the playlist picker can cover the whole widget: rendering it
    // inside a scrolling list is what made it clip and misbehave.
    <div
      ref={shellRef}
      // What the hover hints keep inside: the window can be wider than what is drawn.
      data-app-shell
      // `ml-auto` when the drawer is on the left, which is what makes the shell
      // grow leftwards inside a window that is already wide enough. The window
      // moves at the same instant it is resized, so the far edge — the one the
      // player is drawn against — never moves at all. Without this the shell
      // would stay pinned to the window's left edge and the player would jump
      // there with it.
      //
      // And nothing at all until the settings are in. The window comes back the
      // size it was quit at, which on the left is the drawer's width wider than
      // the player — while which side that width belongs to is in the file
      // still being read. Drawn before it arrives, the shell fills the whole
      // window and the player is painted hard against the wrong edge of it, for
      // one frame, on every launch. A transparent window showing nothing for
      // that frame is the honest version of not knowing yet.
      className={`relative isolate flex h-full flex-col overflow-hidden rounded-[var(--radius-widget)] ${
        settingsReady ? '' : 'invisible'
      } ${drawerSide === 'left' ? 'ml-auto' : ''}`}
    >
      {/* The shell's own background, on a layer of its own rather than on the
          shell: a colour fade walks this across step by step (see
          `fadePalette`), and on the shell every step restyled the drawer
          inside it as well. Also where the canvases read the palette as it
          looks this moment — `data-palette-face`. */}
      <div
        aria-hidden="true"
        data-palette-fast
        data-palette-face
        className="pointer-events-none absolute inset-0 -z-20 bg-gradient-to-b from-shell-700 to-shell-900"
      />
      <SheetHost.Provider value={shellEl}>
      <PlaylistPickerProvider>
      <LyricsMatchProvider>
      <DiscFlightProvider>
      <DiscHoldProvider>
      {/* Under the visualiser: the room, and the grooves in front of it. Inside
          the hold provider, as `CoverTheme` is, so a record lifted off the deck
          takes its colours with it. Both providers draw their children before
          their own layers, so these are still first in the shell. */}
      <Backdrop
        on={backdrop}
        brightness={backdropBrightness}
        spread={backdropSpread}
        speed={backdropSpeed}
        breath={backdropBreath}
        dust={backdropDust}
        snow={winter && !focusing}
      />
      <Visualizer
        on={visualizer}
        look={visualizerLook}
        brightness={visualizerBrightness}
        covered={lyricsInDrawer && !compact ? drawerSide : null}
      />

      {/* Draws nothing; it paints the palette from the sleeve on the deck.
          Inside the hold provider because "on the deck" is meant literally —
          a record in the hand is not one the window takes its colours from. */}
      <CoverTheme />
      <WindowChrome />

      {/* The window's two halves. The titlebar above spans both, so the drawer
          is part of the same window rather than a thing parked beside it.

          A row inside the shell rather than turning the shell itself sideways:
          `useCompactShell` reads the shell's height as chrome + stage + bottom,
          and that arithmetic only holds while the shell is a column. */}
      <div inert={focusing} data-focus-sinks="" className={`flex min-h-0 flex-1 ${drawerSide === 'left' ? 'flex-row-reverse' : ''}`}>
      {/* The player keeps its designed width whatever else is open, so that
          the shell narrowing around it during the drawer's animation moves
          nothing inside it.

          No `flex-1` here, and that is the whole point. It used to mean "take
          the rest of the height", because the shell was a column; in a row it
          means take the rest of the *width*, and it sets `flex-basis: 0%`,
          which overrides the width below. The player then measured whatever
          was left over — 340 only by arithmetic coincidence at rest, and less
          than that on every frame the shell was still opening. Height comes
          from the row's own stretch, which needs nothing said about it. */}
      <main
        data-palette-fast
        style={{ width: `${PLAYER_WIDTH}px` }}
        className="flex min-h-0 shrink-0 flex-col gap-3 pb-3"
      >
        {/* The stage. Overlays take it over rather than competing for a slice of
            the column — at this window size that slice was under one row tall. */}
        <div
          ref={stageRef}
          className={`relative flex min-h-0 flex-col justify-center gap-3 ${
            compact ? 'flex-none' : 'flex-1'
          }`}
        >
          {/* Kept mounted through the collapse so it can fade rather than
              vanish, and taken out of flow at the same moment so the stage's
              height answers to the track display alone. It stays centred in
              the shrinking stage, which reads as the record being drawn down
              into the bar. */}
          {/* `data-leaving` while collapsed: the deck and the bar both carry a
              record, and without this the one on its way out would be animated
              into place alongside the one arriving. */}
          <div
            data-leaving={compact ? '' : undefined}
            className={
              compact
                ? 'pointer-events-none absolute inset-0 flex items-center justify-center'
                : undefined
            }
          >
            {/* The deck puts itself away rather than being faded out from here:
                its record has to vanish at once while its well fades and its
                arm swings clear, and one opacity on the lot cannot do that. */}
            <DiskPlatter stowed={compact} />
          </div>
          <div ref={trackRef} className="relative">
            {/* Faded rather than removed while lyrics are on the deck: the
                collapse animation measures this box, and the title glides up
                out of it into the lyrics' small line. The fade itself is
                `CompactLyrics`'s to run, timed to the words travelling between
                the two, so this only says where it rests. */}
            <div data-lyrics-hides="" style={{ opacity: lyricsOnDeck ? 0 : 1 }}>
              {/* Out of the way as well while a notice is over it, rather than
                  cut in half by the card's edge. */}
              <div className="transition-opacity duration-200" style={{ opacity: dropHover || error ? 0 : 1 }}>
                <TrackDisplay compact={compact} />
              </div>
            </div>
            {/* Where the title was, while files hover over the window. */}
            <p
              aria-hidden={!dropHover}
              className="pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 text-center text-body font-medium text-brass-400 transition-opacity duration-200"
              style={{ opacity: dropHover ? 1 : 0 }}
            >
              {currentTrack ? t('library.dropOnRecord') : t('library.dropHere')}
            </p>
          </div>

          <SettingsPanel
            id={PANEL_IDS.settings}
            open={shown === 'settings'}
            onClose={() => setOverlay('none')}
            onSetUpSpotify={() => {
              setLibraryTab('spotify');
              setLyricsLayout(showSpotify(layout));
            }}
            onSetUpStation={() => setStationSetup(true)}
            onPickColour={setPickingColour}
            onShowWhatsNew={summary ? () => setReopened(true) : undefined}
            covered={pickingColour !== null || stationSetup || whatsNewOpen}
          />
          <CompactLyrics
            show={lyricsOnDeck}
            stageRef={stageRef}
            trackRef={trackRef}
            progressRef={progressRef}
            onExpand={() => {
              setEqualiser(queueHidden);
              setLyricsBroughtDrawer(!drawerOpen);
              setLyricsLayout(expand(layout));
            }}
          />
          {/* Over the foot of the stage, just above the controls, whatever is
              on the stage: a notice takes no room from anything. */}
          {/* Something gone wrong first, then something done (a link
              copied), then battery saver coming on. */}
          <Notice
            message={error ?? notice ?? (savingTold ? t('power.savingOn') : null)}
            kind={error ? 'problem' : notice ? noticeKind : 'info'}
            onDismiss={error ? clearError : notice ? clearNotice : dismissSavingNotice}
            action={
              error
                ? undefined
                : notice
                  ? noticeAction
                    ? {
                        label: noticeAction.label,
                        onPress: () => {
                          clearNotice();
                          noticeAction.onPress();
                        },
                      }
                    : undefined
                  : savingTold
                    ? { label: t('power.turnOff'), onPress: declineSaving }
                    : undefined
            }
          />
        </div>

        <div className="relative">
          {/* The settings' surface, carried on behind the controls to the foot
              of the window, gaps included. It stopped at the transport row, and
              however that edge was softened it still read as a cut. */}
          <div
            aria-hidden="true"
            className={`groove-dock-foot pointer-events-none absolute inset-x-0 -top-3 -bottom-3 transition-all duration-200 ease-out ${
              shown === 'settings' ? 'translate-y-0 opacity-100' : 'translate-y-3 opacity-0'
            }`}
          />
          {/* Positioned, so the controls stay over the surface above. */}
          <div className="relative flex flex-col gap-3">
        {/* Always reachable, including while an overlay is open — except under
            the lyrics' timing strip, which seeks as well and takes its place. */}
        <div ref={progressRef}>
          <ProgressBar />
        </div>
        <TransportControls />

        <div
          ref={bottomRef}
          inert={compact}
          className={`flex items-center justify-between px-4 transition-opacity duration-200 ${
            compact ? 'h-0 overflow-hidden opacity-0' : 'opacity-100'
          }`}
        >
          {/* With the volume, as the other thing here that changes how it sounds. */}
          <div className="flex items-center gap-2">
            <VolumeKnob />
            <div className="groove-knob-neighbour">
              <PanelButton
                panel="equaliser"
                open={equaliserShown}
                controls={EQUALISER_ID}
                onToggle={pressEqualiser}
              />
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            {/* The library: this computer's music, Groovium's playlists and
                Spotify, in the drawer beside the player. One button for what
                used to be three.

                Lit only while the library is what is showing. Pressed with the
                equaliser or big lyrics in the drawer, it is asking for the
                library, and they make way for it. */}
            <PanelButton
              panel="library"
              open={libraryShown(layout) && !equaliserShown}
              onToggle={() => {
                setLyricsBroughtDrawer(false);
                if (drawerOpen) setQueue(queueHidden);
                if (equaliserShown) {
                  setEqualiser(queueHidden);
                  setLyricsLayout(showSpotify(layout));
                  return;
                }
                setLyricsLayout(pressSpotify(layout));
              }}
              controls={DRAWER_ID}
            />
            {/* The lookup is Rust's, so like Spotify this is the app's alone —
                apart from a development build, which has made-up lyrics. */}
            {(isTauri() || import.meta.env.DEV) && (
              <PanelButton
                panel="lyrics"
                open={lyricsOn}
                onToggle={pressLyricsButton}
                controls={LYRICS_ID}
              />
            )}
            <QueueButton
              open={queueShown}
              disabled={!deckHasSong}
              controls={QUEUE_ID}
              onToggle={() => {
                const next = pressQueue(queueShown ? queue : queueHidden, drawerOpen);
                setQueue(next.view);
                setEqualiser(queueHidden);
                if (next.drawerOpen === drawerOpen) return;
                setLyricsLayout(next.drawerOpen ? { ...layout, drawerOpen: true } : closeDrawer(layout));
              }}
            />
            <PanelButton
              panel="settings"
              open={shown === 'settings'}
              onToggle={() => toggle('settings')}
              controls={PANEL_IDS.settings}
              badge={updateWaiting ? t('update.waiting') : undefined}
            />
          </div>
        </div>
          </div>
        </div>
      </main>

      {drawerPresent && (
        <DrawerSlot
          lyrics={lyricsInDrawer}
          queue={queueShown}
          deckHasSong={deckHasSong}
          equaliser={equaliserShown}
          equaliserView={<EqualiserDrawer id={EQUALISER_ID} onClose={pressEqualiser} />}
          queueView={<QueueDrawer id={QUEUE_ID} side={drawerSide} onClose={shutDrawer} />}
          spotify={
            <LibraryDrawer id={DRAWER_ID} onClose={shutDrawer} />
          }
          lyricsView={
            <LyricsDrawer
              id={LYRICS_ID}
              side={drawerSide}
              onClose={pressLyricsButton}
              onCompact={() => {
                setLyricsBroughtDrawer(false);
                setLyricsLayout(lyricsBroughtDrawer ? closeDrawer(layout) : toCompact(layout));
              }}
            />
          }
        />
      )}
      </div>

      {/* Out here rather than inside the settings panel, for the reason the
          station's setup is: these cover the whole window, and the panel only
          covers the stage. */}
      {/* Not keyed. A key per colour would remount on every open, which is a
          tidy way to seed the picker's state and destroys the instance that
          was supposed to animate the sheet out. It seeds itself instead. */}
      <ColourPicker editing={pickingColour} onClose={() => setPickingColour(null)} />

      <StationSetup
        open={stationSetup}
        onClose={() => setStationSetup(false)}
        onConfigured={() => setStationSetup(false)}
      />

      {/* Only ever rendered with something to say — `summary` being null is
          what keeps a version with no changelog section from opening an empty
          dialog, and it is checked here rather than inside so the component can
          take a summary rather than a maybe-summary. */}
      {summary && (
        <WhatsNew open={whatsNewOpen} summary={summary} onClose={closeWhatsNew} />
      )}

      <UpdateOffer
        open={offerUpdate}
        onDismiss={putOfferAway}
        onLater={declineUpdate}
      />

      <ImportProgress />
      {/* The window's own edge, drawn last and over everything.

          It is what separates a frameless transparent window from the desktop
          behind it, so there is always exactly one. The accent replaces the
          black rather than stacking on it: two rings is a 2px edge, and on a
          340px widget that reads as a border somebody drew rather than as the
          edge of an object.

          `ring-inset` is load-bearing, not decoration. A ring is a box-shadow
          drawn *outside* the element, and this fills the window — so on all
          four straight edges the line would land outside the window and be
          clipped away, leaving a border made of four corners.

          Its own layer rather than a ring on the shell, because the shell
          paints below its children: a panel is `inset-0` across the full width
          and covered the line down both sides for as long as it was open, and
          a sheet's backdrop did the same to all four. An edge that a menu can
          switch off is not an edge. Nothing is above this, and
          `pointer-events-none` means nothing has to be. */}
      {/* Under the edge and on the same layer, so the hairline stays crisp on
          top of the light rather than being drawn through it. */}
      {focusing && (
        <FocusOverlay
          compact={compact}
          drawerOpen={drawerOpen}
          onToggleDrawer={() =>
            setLyricsLayout(drawerOpen ? closeDrawer(layout) : showSpotify(layout))
          }
        />
      )}
      {/* The weather card's lightning, over the whole window: see `weatherGlow`. */}
      <div ref={holdWeatherGlow} aria-hidden="true" className="groove-weather-glow" />
      <EqualiserLink />
      {/* The hover hints, in the app's dress: every `title` in it is taken over. */}
      <Tooltips />
      {/* Snow lying on the deck, the lights along the top, frost in the corners. */}
      <Winter on={winter && !focusing} />
      {/* Out under water: the edge light answers the music, and a focus session has none. */}
      <WindowGlow
        on={windowGlow && !focusing}
        strength={glowStrength}
        sensitivity={glowSensitivity}
        speed={glowSpeed}
        flash={glowFlash}
        flare={glowFlare}
        listens={glowListens}
      />
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 z-50 rounded-[var(--radius-widget)] ring-1 ring-inset ${
          windowBorder ? 'ring-brass-500/70' : 'ring-black/50'
        }`}
      />
      </DiscHoldProvider>
      </DiscFlightProvider>
      </LyricsMatchProvider>
      {/* Inside the picker, which its "New playlist…" opens, and over the shell. */}
      <SongMenu />
      <AppMenu />
      <ArtistSheet />
      </PlaylistPickerProvider>
      </SheetHost.Provider>
    </div>
  );
}

/**
 * The drawer's one slot, and the two things it can hold.
 *
 * Spotify stays mounted underneath while lyrics are over it — faded out and
 * unreachable, but with its shelves, scroll and search where they were — so
 * switching back is a crossfade rather than a reload. Lyrics come and go over
 * it. The slot's width never changes, so the window does not move.
 */
function DrawerSlot({
  lyrics,
  spotify,
  lyricsView,
  queue,
  queueView,
  deckHasSong,
  equaliser,
  equaliserView,
}: {
  lyrics: boolean;
  spotify: React.ReactNode;
  lyricsView: React.ReactNode;
  /** The queue's palette is over everything else in the drawer. */
  queue: boolean;
  queueView: React.ReactNode;
  deckHasSong: boolean;
  /** The equaliser takes the whole drawer while it is out. */
  equaliser: boolean;
  equaliserView: React.ReactNode;
}) {
  /**
   * A song carried out of the drawer brings the queue out beside it, so the
   * hand has both places to go: the deck to play it, the palette to queue it.
   * Only a song — a crate is a whole playlist and has no place in a queue —
   * and only one from the drawer: the deck's own record is already playing.
   * It goes again when the hand is empty, unless it was open already.
   */
  const carry = useCarryKind();
  const carryingSong = carry !== null && carry.visiting && carry.look === 'record';
  // With the dock chosen, a carry raises the dock instead of the palette.
  const dock = useSettingsStore((s) => s.dropZone) === 'dock';
  const showQueue = queue || (!dock && carryingSong && deckHasSong);
  const { present, ref } = usePresence(lyrics);
  const { present: queuePresent, ref: queueRef } = usePresence(showQueue);
  const { present: equaliserPresent, ref: equaliserRef } = usePresence(equaliser);
  return (
    // Slow in a colour fade: the drawers are most of the window, and take the
    // fade's steps four times a second rather than thirty — see `fadePalette`.
    <div data-palette-slow className="relative flex shrink-0">
      <div
        inert={lyrics || equaliser}
        className="flex transition-opacity duration-300 ease-out"
        style={{ opacity: lyrics || equaliser ? 0 : 1 }}
      >
        {spotify}
      </div>
      {present && (
        <div ref={ref} inert={equaliser} className="absolute inset-0 flex">
          <div className="flex transition-opacity duration-300 ease-out" style={{ opacity: equaliser ? 0 : 1 }}>
            {lyricsView}
          </div>
        </div>
      )}
      {equaliserPresent && (
        <div ref={equaliserRef} className="absolute inset-0 flex">
          {equaliserView}
        </div>
      )}
      {/* The queue lies over whatever the drawer shows, which stays as it was and
          in reach, rather than being put away. */}
      {queuePresent && (
        <div ref={queueRef} className="pointer-events-none absolute inset-0 flex">
          {queueView}
        </div>
      )}
      {dock && !queue && !equaliser && <DropDock deckHasSong={deckHasSong} />}
    </div>
  );
}
