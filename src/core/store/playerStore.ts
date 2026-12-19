import { create } from 'zustand';
import type {
  AudioProvider,
  PlaybackState,
  ProviderEvent,
  SourceType,
  TrackMetadata,
} from '@/core/types';
import {
  LocalAudioProvider,
  SpotifyProvider,
  YTMusicProvider,
  AppleMusicProvider,
  registerProvider,
  getProvider,
} from '@/core/providers';
import {
  addToPlaylist as addToPlaylistFile,
  attachCoverArtUrls,
  cancelImport as cancelImportFile,
  createPlaylist as createPlaylistFile,
  deletePlaylist as deletePlaylistFile,
  importPaths,
  libraryStoreDir,
  libraryTrackToMetadata,
  loadLibrary,
  loadPlaylists,
  pickFilesToImport,
  pickFolderToImport,
  playlistItemToMetadata,
  removeFromLibrary,
  removeFromPlaylist as removeFromPlaylistFile,
  attachPlaylistCovers,
  movePlaylistItemFile,
  renamePlaylistFile,
  setLibraryTrackCover,
  linkPaths,
  copyIntoLibrary,
  takeOpened,
  setLibraryTrackLyrics,
  clearLibraryTrackLyrics,
  setPlaylistCoverFile,
  updateLibraryTrack,
  type TrackNames,
  type ImportProgress,
  type LibraryTrack,
  type Playlist,
  type PlaylistItem,
  type ScanSummary,
} from '@/core/library';
import { loadSession, saveSession } from '@/core/session';
import { useLyricsStore } from '@/core/lyrics/store';
import { moved, nextUnskipped, stepWithin, type QueuedTrack, type Upcoming } from './order';
import {
  isAuthenticated as spotifyIsAuthenticated,
  signOut as spotifySignOut,
  clearClientId as spotifyClearClientId,
} from '@/core/security/spotifyAuth';
import {
  artistKey,
  forgetStationRest,
  resolveNextTracks,
  trackKey,
} from '@/core/station';
import { searchTracks, tracksLikeArtist } from '@/core/providers/spotifyApi';
import { nextOnRadio, radioById, radioContext, radioOf } from '@/core/radio';
import { artistCandidates, tagTracks } from '@/core/station/listenbrainz';
import { getLyrics } from '@/core/lyrics/api';
import { clamp } from '@/core/utils/time';
import { volumeToAmplitude } from '@/core/utils/volume';
import { say } from '@/core/i18n';
import { tellNotice } from '@/core/notice';
import { noteOpened } from '@/core/listening/opened';
import { unplayable, whyUnplayable } from '@/core/spotify/playable';
import { log } from '@/platform/log';
import { errorText } from '@/core/utils/errorText';

export type RepeatMode = 'off' | 'one' | 'all';

/**
 * What playback is running over.
 *
 * `library` and `playlist:<id>` are saved collections; `single` is one track
 * played on its own, which is what a Spotify search result does — it plays and
 * stops. Continuing afterwards means putting it in a playlist first.
 */
export type ContextId = 'library' | 'single' | `playlist:${string}` | `spotify:${string}` | `radio:${string}`;

/**
 * Whether this app can rebuild the collection from what it holds.
 *
 * The library and this app's own playlists live in the store, so a queue built
 * from one can be refreshed when it changes. A single track and a Spotify
 * crate cannot: they are lists handed over once, and there is nothing here to
 * compare them against. Asking anyway returns nothing, and nothing used to be
 * read as "the collection was deleted" — which emptied the queue.
 */
function isLocalContext(id: ContextId): boolean {
  return id === 'library' || id.startsWith('playlist:');
}

/** Treat a `previous` press past this point as "restart the track" instead. */
const RESTART_THRESHOLD_MS = 3000;

/** Quiet period before playback settings are written. */
const SESSION_SAVE_DEBOUNCE_MS = 800;

/**
 * How many recently played tracks the station refuses to suggest again.
 *
 * Without this the station ping-pongs between two songs that each name the
 * other as their closest match, which is common near the top of ListenBrainz's
 * results. Capped so a long run does not grow without bound.
 */
const STATION_MEMORY = 60;

/**
 * How many recent artists a radio holds back from its next song.
 *
 * Radios only. Infinite play has one rule about artists, no more than four
 * songs in a row by one (`MAX_ARTIST_RUN`), and reads it off the run's own
 * seeds: holding the last three back sent a vocal HOYO-MiX song to somebody
 * else's instrumental soundtrack every time.
 */
const STATION_ARTIST_MEMORY = 3;

/**
 * How many of a run's own tracks the next suggestion is drawn from.
 *
 * The station used to ask about exactly one track, so a single song ListenBrainz has
 * never heard of ended a run that was going fine. Asking about the run instead
 * of the song makes a dead end cost a lookup rather than the music.
 *
 * Four, weighted toward the newest. Further back and a run would take too long
 * to turn; fewer and one unknown track still has too much say.
 */
const STATION_SEEDS = 4;

/**
 * How far back a station run stays walkable with Previous.
 *
 * Each suggestion is appended to the playing collection, so an overnight run
 * grew the array — and the shuffle order beside it — without limit, copying
 * both on every advance. The other two station collections were capped from
 * the start; this one was not.
 */
const STATION_TRAIL = 100;

export interface PlaybackContext {
  id: ContextId;
  /** Resolved view of the collection being played. */
  tracks: TrackMetadata[];
  index: number;
}

export interface PlayerState {
  activeProviderId: SourceType;
  currentTrack: TrackMetadata | null;
  playbackState: PlaybackState;
  positionMs: number;
  durationMs: number;
  volume: number;
  muted: boolean;
  /**
   * How far the music is turned down for something else to be heard over it,
   * as a factor on its amplitude: 1 for not at all. Not the volume, which stays
   * as it was set and comes back the moment this returns to 1; never saved.
   */
  ducked: number;
  repeat: RepeatMode;
  shuffle: boolean;
  error: string | null;
  initialized: boolean;

  /** Imported local tracks, owned by the app. */
  library: LibraryTrack[];
  playlists: Playlist[];
  /** Absolute path of the app's audio store, for building asset URLs. */
  storeDir: string;

  playback: PlaybackContext;
  /**
   * The track the player is trying to start, for as long as it is trying.
   *
   * `currentTrack` is written once the provider that owns the track is ready,
   * which on a local file is the same instant and on a Spotify track on a cold
   * start is the SDK loading, a token, and a device being claimed — seconds,
   * routinely. Between the two there is a track on its way and nothing in the
   * store that says so, and anything waiting for it has to guess with a timer.
   *
   * Null the rest of the time, including while a track plays.
   *
   * The whole track rather than its id, because the deck draws it: a record
   * dropped on an empty deck is on the deck from that moment, and what it looks
   * like cannot wait for a provider to come up.
   */
  starting: TrackMetadata | null;
  /** Playback order when shuffle is on. Indices into `playback.tracks`. */
  shuffleOrder: number[];
  /**
   * Songs queued by hand, to play before the collection carries on.
   *
   * Each is played as an interjection: the collection's place is left where it
   * was, so when the queue is empty again it carries on from there. Kept when
   * a different collection is chosen — that is what a queue is for — and
   * emptied only by clearing it or throwing the record away.
   */
  upNext: QueuedTrack[];
  /**
   * Places in the collection taken off the queue for this time round.
   *
   * The song stays in its playlist; it is only stepped over once, and the skip
   * is spent when the order passes it.
   */
  skipped: number[];
  /** Non-null while files are being copied in. */
  importing: ImportProgress | null;
  /**
   * Files dropped on the window, waiting for the listener to say whether to
   * copy them in or link them. Shown in the library drawer.
   */
  offered: ScanSummary | null;

  /**
   * Infinite play. When the current collection runs out, a similar track is
   * found and played instead of stopping.
   */
  station: boolean;
  /** True while a suggestion is being looked up. */
  stationSearching: boolean;
  /**
   * Somebody is waiting on that lookup: Next was pressed, or a track ended,
   * with nothing lined up to follow. `stationSearching` is also true for the
   * lookup made quietly ahead of time, which nobody is waiting for; this is
   * only the one where the music has been asked to move on and cannot yet.
   */
  findingNext: boolean;
  /**
   * Suggestions lined up to follow, found while the current track still plays.
   *
   * A queue rather than a single track because one ListenBrainz call answers with
   * fifty candidates: keeping several costs nothing and spares the next few
   * presses a round trip.
   */
  stationQueue: TrackMetadata[];
  /**
   * The tracks of the current run, newest first, for the next lookup to ask
   * about.
   *
   * Cleared wherever `stationQueue` is, and for the same reason: both belong to
   * one run, and choosing a song by hand starts a different one. That boundary
   * is what stops two K-pop songs answering for a Turkish song picked out of
   * search — the pool resets to the new song rather than reaching back past it.
   */
  stationSeeds: TrackMetadata[];
  /** Name-based keys of what has played, so the station does not loop. */
  stationHistory: string[];
  /** Artists of the last few tracks, so runs do not settle on one band. */
  stationArtists: string[];
  /**
   * Ids of the tracks the station appended to the current collection.
   *
   * The station extends `playback.tracks` rather than replacing them, so its
   * picks end up sitting in the collection next to whatever someone actually
   * chose. Once they are in there, nothing distinguished them — walk back to
   * the first song, switch infinite play off, and the ending track advanced
   * into a station pick, because by then it was simply "the next track".
   */
  stationAdded: string[];

  /**
   * The record is in the user's hand, lifted off the deck.
   *
   * Playback truth rather than animation state: the deck's own drag lives in
   * refs and gets written to the DOM frame by frame, and none of that belongs
   * in a store. What belongs here is that the machine is waiting — nothing is
   * on the platter, so the transport has nothing to act on.
   */
  holdingRecord: boolean;
}

export interface PlayerActions {
  initialize: () => Promise<void>;
  setActiveProvider: (id: SourceType) => Promise<void>;

  refreshLibrary: () => Promise<void>;
  refreshPlaylists: () => Promise<void>;

  /** Play a saved collection from the given position. */
  playFrom: (contextId: ContextId, index: number) => Promise<void>;
  /** Play one track on its own — no continuation. */
  playSingle: (track: TrackMetadata) => Promise<void>;
  /**
   * Play a list this app did not build, such as a Spotify crate.
   *
   * The tracks come with it rather than being looked up, because there is
   * nowhere here to look them up. Shuffling is asked for at the door instead of
   * being toggled afterwards: a crate played shuffled starts on a random one of
   * its records, and turning the setting on after the first track had already
   * been chosen would leave that one track always the same.
   *
   * With `from`, a song was picked out of the list rather than the list put on:
   * it starts there and plays on through the rest of the list. Either way, with
   * infinite play on, the station follows once the list has ended.
   *
   * `fromMs` starts that song that far in, for carrying on after a reload.
   */
  playList: (id: ContextId, tracks: TrackMetadata[], shuffle?: boolean, from?: number, fromMs?: number) => Promise<void>;

  /**
   * More songs for the list that is playing, after its own and before anything
   * infinite play would bring: an artist's other songs, once their most
   * played have been found to be only the start. Nothing happens if `id` is no
   * longer the list playing, or infinite play has already taken over from it.
   */
  extendList: (id: ContextId, tracks: TrackMetadata[]) => void;
  /** Put a song at the end of the queue. */
  queueLast: (track: TrackMetadata) => void;
  /** Put a song at the front of the queue, to play when this one ends. */
  queueNext: (track: TrackMetadata) => void;
  /** Put a song at a place in the queue — where a record was dropped on it. */
  queueAt: (track: TrackMetadata, at: number) => void;
  /** Move a queued song to another place in the queue. */
  moveQueued: (from: number, to: number) => void;
  /**
   * Something still to come, to the front of the queue. A queued song moves;
   * a song of the collection or a station pick is taken from its place and
   * queued instead.
   */
  promoteUpcoming: (entry: Upcoming) => void;
  /** Something still to come, not played: out of the queue, or skipped once. */
  skipUpcoming: (entry: Upcoming) => void;
  /** Something still to come, played now. */
  playUpcoming: (entry: Upcoming) => Promise<void>;
  clearQueue: () => void;

  togglePlayPause: () => Promise<void>;
  next: () => Promise<void>;
  previous: () => Promise<void>;
  seek: (positionMs: number) => Promise<void>;
  setVolume: (volume: number) => Promise<void>;
  toggleMute: () => Promise<void>;
  /** Turn the music down to `factor` of its amplitude, or back up with 1, gently, over about half a second. */
  duck: (factor: number) => Promise<void>;
  cycleRepeat: () => void;
  toggleShuffle: () => void;
  /** Infinite play on or off. Nothing to set up first: its sources need no key. */
  toggleStation: () => Promise<void>;
  /**
   * Put a radio on: one of Groovium's stations, which plays its kind of music
   * until something else is put on. Which one is playing is read off the
   * collection — see `radioOf`.
   */
  tuneRadio: (id: string, onFound?: (first: TrackMetadata) => void) => Promise<void>;
  /** Leave the radio. The song playing plays on, on its own. */
  leaveRadio: () => void;
  /** Sign out, and stop anything that was playing because of that account. */
  signOutOfSpotify: () => Promise<void>;
  /**
   * Sign out, and forget the Client ID as well.
   *
   * One action rather than two calls at each place that offers it, because the
   * order matters and both places got it wrong: Settings and the drawer's
   * "change Client ID" cleared the ID and nothing else, so the tokens stayed,
   * a Spotify track went on playing, and the station went on searching.
   */
  forgetSpotify: () => Promise<void>;

  /** Take the record off the deck: the music stops while it is off. */
  liftRecord: () => Promise<void>;
  /** Put it back, and carry on if it was playing when it was picked up. */
  lowerRecord: () => Promise<void>;
  /** It did not go back. Empty the deck and forget what was lined up. */
  discardRecord: () => Promise<void>;
  clearError: () => void;

  /** Open a picker and report what importing would copy. */
  chooseFiles: () => Promise<ScanSummary | null>;
  chooseFolder: () => Promise<ScanSummary | null>;
  /** Copy the chosen files in. Progress lands on `importing`. */
  runImport: (paths: string[]) => Promise<void>;
  /** Add files without copying them, played from where they are. */
  runLink: (paths: string[]) => Promise<void>;
  /** Copy a linked song into the library after all. */
  copyTrackIn: (libraryId: string) => Promise<void>;
  /** Put dropped files up to be confirmed, or put them away with null. */
  offer: (summary: ScanSummary | null) => void;
  /** Play songs that were opened with Groovium, the first of them now. */
  playOpened: (libraryIds: string[]) => Promise<void>;
  cancelImport: () => Promise<void>;
  removeTrack: (libraryId: string) => Promise<void>;

  newPlaylist: (name: string) => Promise<Playlist | null>;
  removePlaylist: (id: string) => Promise<void>;
  /** Resolves false when the track was already in that playlist. */
  addTrackToPlaylist: (playlistId: string, track: TrackMetadata) => Promise<boolean>;
  removePlaylistItem: (playlistId: string, index: number) => Promise<void>;
  /** Move an item of a Groovium playlist, by its place in the file. */
  movePlaylistItem: (playlistId: string, from: number, to: number) => Promise<void>;
  renamePlaylist: (playlistId: string, name: string) => Promise<void>;
  /** A cover for a Groovium playlist, as base64 JPEG. */
  setPlaylistCover: (playlistId: string, jpeg: string) => Promise<void>;
  /** Rename a song on this computer. */
  renameTrack: (libraryId: string, names: TrackNames) => Promise<void>;
  /** A cover for a song on this computer, as base64 JPEG. */
  setTrackCover: (libraryId: string, jpeg: string) => Promise<void>;
  /**
   * Match a song with lyrics found by hand (`key` from `searchLyrics`), or
   * forget the match. Whether it worked; a failure is reported as any is.
   */
  matchLyrics: (libraryId: string, key: string) => Promise<boolean>;
  unmatchLyrics: (libraryId: string) => Promise<boolean>;
}

export type PlayerStore = PlayerState & PlayerActions;

let unsubscribeFromProvider: (() => void) | null = null;
let subscribedProvider: AudioProvider | null = null;

const EMPTY_CONTEXT: PlaybackContext = { id: 'single', tracks: [], index: -1 };

const initialState: PlayerState = {
  activeProviderId: 'local',
  currentTrack: null,
  playbackState: 'IDLE',
  positionMs: 0,
  durationMs: 0,
  volume: 0.8,
  muted: false,
  ducked: 1,
  repeat: 'off',
  shuffle: false,
  error: null,
  initialized: false,
  library: [],
  playlists: [],
  storeDir: '',
  playback: EMPTY_CONTEXT,
  starting: null,
  shuffleOrder: [],
  upNext: [],
  skipped: [],
  importing: null,
  offered: null,
  station: false,
  stationSearching: false,
  findingNext: false,
  stationQueue: [],
  stationSeeds: [],
  stationHistory: [],
  stationArtists: [],
  stationAdded: [],
  holdingRecord: false,
};

export { stepWithin } from './order';

/**
 * Whether a song has words, by its lyrics: for a radio of songs without them.
 * The same lookup the lyrics view makes, so the answer is kept for it too.
 */
async function hasWords(track: TrackMetadata): Promise<boolean | null> {
  const found = await getLyrics(track);
  if (!found) return null;
  const { status } = found.result;
  return status === 'Synced' || status === 'Plain' ? true : status === 'Instrumental' ? false : null;
}

/** Counted up by each turn of the radio's dial, so a slow answer for a station left behind is dropped. */
let radioTurn = 0;

export const usePlayerStore = create<PlayerStore>()((set, get) => {
  function outputAmplitude(): number {
    const { muted, volume, ducked } = get();
    return muted ? 0 : volumeToAmplitude(volume) * ducked;
  }

  /** Counts duck moves, so a newer one takes over from one still stepping. */
  let duckTurn = 0;

  /** A key for a newly queued song, unique for the life of the window. */
  let queuedSoFar = 0;
  const queueKey = () => `queued:${(queuedSoFar += 1)}`;

  /**
   * Whether the song on the deck came from the queue rather than the
   * collection. Repeat-one replays it rather than the collection's song, and
   * Previous goes back to the collection's song rather than before it.
   */
  let interjecting = false;

  /** The first queued song, taken off the queue. */
  function takeQueued(): QueuedTrack | null {
    const [first, ...rest] = get().upNext;
    if (!first) return null;
    set({ upNext: rest });
    return first;
  }

  function playbackOrder(): number[] {
    const { shuffle, shuffleOrder, playback } = get();
    if (shuffle && shuffleOrder.length === playback.tracks.length) return shuffleOrder;
    return playback.tracks.map((_, index) => index);
  }

  function neighborIndex(step: number): number | null {
    const { playback, repeat, skipped } = get();
    // Songs Spotify said do not play here are passed over the way songs taken
    // off the queue for this time are, only for good: a playlist with one in
    // it played on past it rather than stopping there with a refusal.
    const refused = playback.tracks.flatMap((track, at) => (unplayable(track) ? [at] : []));
    if (step > 0 && (skipped.length > 0 || refused.length > 0)) {
      const { index, passed } = nextUnskipped(playbackOrder(), playback.index, repeat === 'all', [
        ...skipped,
        ...refused,
      ]);
      if (passed.length > 0) set({ skipped: skipped.filter((at) => !passed.includes(at)) });
      return index;
    }
    return stepWithin(playbackOrder(), playback.index, step, repeat === 'all');
  }

  /** Turn a context id into the tracks it stands for. */
  function resolveContext(contextId: ContextId): TrackMetadata[] {
    const { library, playlists } = get();

    if (contextId === 'library') {
      return library.map((track) => libraryTrackToMetadata(track));
    }
    if (contextId.startsWith('playlist:')) {
      const id = contextId.slice('playlist:'.length);
      const playlist = playlists.find((p) => p.id === id);
      if (!playlist) return [];
      return playlist.items
        .map((item) => playlistItemToMetadata(item, library))
        .filter((track): track is TrackMetadata => track !== null);
    }
    return [];
  }

  // --- Station ---------------------------------------------------------------

  /** Guards against two lookups running at once for the same seed. */
  let prefetchSeedKey: string | null = null;
  /**
   * The running lookup, so a caller that needs its answer can wait for it.
   *
   * Without this, `playStationTrack`'s "look it up now" fallback was a no-op in
   * exactly the two cases it existed for — a lookup already in flight, and one
   * that had already come back — because the seed guard below returned early
   * and the press was swallowed.
   */
  let prefetchInFlight: Promise<void> | null = null;

  /**
   * Look up what should follow the current track, while it is still playing.
   *
   * Runs the same way whether or not infinite play is switched on. The toggle
   * decides one thing and one thing only — whether a track ending by itself
   * continues — and it is read in `handleTrackEnded`, nowhere else. Everything
   * here is what makes the answer ready before it is wanted, and Next wants it
   * just as much as an ending track does.
   *
   * Done ahead of time on purpose: a ListenBrainz round trip plus a Spotify search
   * started at the moment of silence would be audible as a gap, and under a
   * press it is felt as one.
   */
  /**
   * Rebuild the playing collection after the library or a playlist changed.
   *
   * `playback.tracks` is a snapshot taken when playback started, and nothing
   * used to refresh it. Deleting a song mid-listen left the snapshot holding a
   * track that no longer existed: the wrong row showed as playing, and Next
   * walked into it and raised "Unknown track" over the music.
   *
   * The playing track is followed to its new position rather than the index
   * being kept, because everything after a removal has shifted by one.
   */
  function reconcilePlayback(): void {
    const { playback, currentTrack, shuffle } = get();
    // Nothing here can stale a list this app did not build.
    if (!isLocalContext(playback.id) || playback.tracks.length === 0) return;

    const tracks = resolveContext(playback.id);
    if (tracks.length === 0) {
      set({ playback: { ...playback, tracks, index: -1 }, shuffleOrder: [] });
      return;
    }

    const found = currentTrack ? tracks.findIndex((t) => t.id === currentTrack.id) : -1;
    // When the playing track is the one that went, hold the position so Next
    // carries on from about where the listener was.
    const index = found >= 0 ? found : Math.min(playback.index, tracks.length - 1);

    set({
      playback: { ...playback, tracks, index },
      // Rebuilt rather than kept: `playbackOrder` needs the two lengths to
      // match, and a stale order silently turns shuffle back into sequential.
      shuffleOrder: shuffle ? shuffledIndices(tracks.length, index) : [],
    });
  }

  /**
   * Throw away suggestions that belong to a track no longer playing.
   *
   * The seed guard goes with them. Without that, the lookup still in flight for
   * the old track would come back and refill the queue it was just emptied
   * from, and the next lookup would be skipped because the queue looked stocked
   * — which is the same stale suggestion arriving by a slower route.
   *
   * The run's seeds go with them. This is the line between one run and the
   * next: play two K-pop songs, pick a Turkish song out of search, and the pool
   * the next lookup asks about must be the Turkish song alone. `startTrack`
   * puts the newly chosen track back in immediately afterwards.
   */
  function discardStationQueue(): void {
    prefetchSeedKey = null;
    if (get().stationQueue.length > 0) set({ stationQueue: [] });
    if (get().stationSeeds.length > 0) set({ stationSeeds: [] });
  }

  /**
   * Find what could follow the playing track, and hold it ready.
   *
   * `asked` is the difference between somebody pressing for a successor and
   * this getting one ready in case. Speculating is only worth requests when the
   * station is switched on: the queue is emptied on every ordinary track change
   * — that is what keeps one run's suggestions out of the next — so without
   * this guard every skip, every next track of a playlist, every song picked by
   * hand spent a ListenBrainz lookup and up to a dozen Spotify searches finding a
   * successor for a listener who had the feature turned off and would never see
   * it. Invisible, and by far the largest thing this app was spending.
   *
   * Pressing next at the end of a collection still reaches this with the toggle
   * off, which is deliberate and is what `asked` carries: the toggle governs an
   * ending track, not a button somebody pushed.
   */
  /** How many times a radio looks again during one song after finding nothing, and how long between. */
  const RADIO_RETRIES = 3;
  const RADIO_RETRY_MS = 12_000;
  let radioRetry: { seedKey: string; left: number; timer: ReturnType<typeof setTimeout> | null } | null = null;

  function retryRadioFill(seedKey: string): void {
    if (radioRetry?.seedKey !== seedKey) {
      if (radioRetry?.timer) clearTimeout(radioRetry.timer);
      radioRetry = { seedKey, left: RADIO_RETRIES, timer: null };
    }
    const retry = radioRetry;
    if (retry.left <= 0 || retry.timer) return;
    retry.left -= 1;
    retry.timer = setTimeout(() => {
      retry.timer = null;
      const { currentTrack, stationQueue, playback } = get();
      // Only for the song it was looking after, still on a radio, still with nothing.
      if (!currentTrack || trackKey(currentTrack) !== seedKey) return;
      if (!radioOf(playback.id) || stationQueue.length > 0) return;
      void prefetchStationTrack();
    }, RADIO_RETRY_MS);
  }

  async function prefetchStationTrack(asked = false): Promise<void> {
    const { currentTrack, stationQueue, station } = get();
    if (!currentTrack) return;
    // A radio never stops looking for what is next: that is what it is.
    const radio = radioOf(get().playback.id);
    if (!station && !asked && !radio) return;
    // Already stocked. Refilling early would spend a lookup to replace answers
    // that have not been used yet.
    if (stationQueue.length > 0) return;

    const seedKey = trackKey(currentTrack);
    if (prefetchSeedKey === seedKey) {
      // Looking right now: wait for that answer rather than reporting nothing.
      // Already finished: the result stands, and asking again would only get
      // the same nothing back.
      if (prefetchInFlight) await prefetchInFlight;
      return;
    }

    prefetchSeedKey = seedKey;
    set({ stationSearching: true });

    let settle = () => {};
    const inFlight = new Promise<void>((resolve) => {
      settle = resolve;
    });
    prefetchInFlight = inFlight;

    try {
      const { library, stationHistory, stationArtists, stationQueue, stationSeeds } = get();
      const found = radio
        ? await nextOnRadio(
            radio,
            [...stationHistory, seedKey, ...stationQueue.map(trackKey)],
            [...stationArtists, artistKey(currentTrack.artist)],
            { tagTracks, artistTracks: artistCandidates, searchSpotify: searchTracks, hasWords },
          )
        : await resolveNextTracks({
        // The run, newest first. Falling back to the playing track covers the
        // opening moment before `rememberPlayed` has run for it.
        seeds: stationSeeds.length > 0 ? stationSeeds : [currentTrack],
        library,
        // Oldest first, which `stationHistory` already is — it is appended to.
        // The order matters now: when a pool has genuinely been heard out, the
        // resolver reaches for the least stale thing rather than falling quiet,
        // and it needs to know which that is.
        //
        // The seed and anything already queued go on the end, as the most
        // recent things there are: a refill must not hand back what is still
        // waiting to play, and it must not answer a song with itself.
        played: [...stationHistory, seedKey, ...stationQueue.map(trackKey)],
        spotifyAvailable: await spotifyIsAuthenticated(),
        searchSpotify: searchTracks,
        tracksLikeArtist,
        hasWords,
      });

      // The user may have moved on mid-lookup.
      if (prefetchSeedKey !== seedKey) return;
      set({ stationQueue: [...get().stationQueue, ...found] });
      // A radio that came back empty-handed is not out of songs: it looked at
      // two pages by chance and spent its searches on songs Spotify lacks or
      // that have words. Pinning that answer to the song, as a station's is,
      // left the radio with nothing when the song ended, and it stopped. So
      // the answer is not kept, and it looks again while the song still plays.
      if (radio && found.length === 0) {
        prefetchSeedKey = null;
        if (!asked) retryRadioFill(seedKey);
      }
    } catch (err) {
      // A station that cannot find anything should fall quiet, not interrupt
      // playback with an error banner over a background lookup. But a failure
      // must not pin the seed either: leaving it set meant one network blip
      // silenced the station for that song for the rest of the session.
      log('warn', 'station', 'could not find a next track', err);
      if (prefetchSeedKey === seedKey) prefetchSeedKey = null;
    } finally {
      // Only tidy up after ourselves. A newer lookup may already own these —
      // clearing them unconditionally destroyed its handle and switched off its
      // indicator while it was still running, which put the swallowed press
      // this handle exists to prevent straight back.
      if (prefetchInFlight === inFlight) {
        prefetchInFlight = null;
        set({ stationSearching: false });
      }
      settle();
    }
  }

  /**
   * Extend the current context with the station's pick and play it.
   *
   * Appending rather than replacing keeps `previous` working: a station run
   * reads back as one growing collection, which is what it sounds like.
   */
  async function playStationTrack(): Promise<boolean> {
    if (get().stationQueue.length === 0) {
      // Nothing queued — a very short track, or a press that arrived before the
      // lookup finished. Look it up now and accept the gap. Asked for, because
      // reaching here at all is somebody wanting a successor.
      //
      // The gap is said out loud: a press that does nothing for several seconds
      // reads as a press that was lost.
      const seed = get().currentTrack?.id ?? null;
      set({ findingNext: true });
      try {
        await prefetchStationTrack(true);
        // A radio asks again rather than stopping: each ask reads other pages.
        for (let again = 0; again < 2; again += 1) {
          if (get().stationQueue.length > 0 || !radioOf(get().playback.id)) break;
          if ((get().starting ?? get().currentTrack)?.id !== seed) break;
          await prefetchStationTrack(true);
        }
      } finally {
        set({ findingNext: false });
      }
      // Somebody chose something else while this was looking. That choice is
      // the answer to the press, and playing the find now would take it away
      // from them — or, finding nothing, starting the collection over would.
      if ((get().starting ?? get().currentTrack)?.id !== seed) return true;
    }
    const [track, ...rest] = get().stationQueue;
    if (!track) return false;

    const { playback, shuffle, shuffleOrder } = get();
    // Trim from the front once the trail is long enough. Previous still walks
    // back a hundred tracks, which is further than anyone reaches.
    const kept = [...playback.tracks, track].slice(-STATION_TRAIL);
    const dropped = playback.tracks.length + 1 - kept.length;
    const tracks = kept;
    const index = tracks.length - 1;

    set({
      playback: { ...playback, tracks, index },
      // `playbackOrder` falls back to sequential unless these stay the same
      // length, which would silently undo shuffle for the rest of the run.
      // Indices shift when the front is trimmed, so the order shifts with them.
      shuffleOrder:
        shuffle && shuffleOrder.length > 0
          ? [...shuffleOrder, playback.tracks.length]
              .map((i) => i - dropped)
              .filter((i) => i >= 0)
          : shuffleOrder,
      stationQueue: rest,
      // Trimmed alongside the trail: an id for a track no longer in the
      // collection would keep this list growing for the length of a session.
      stationAdded: [...get().stationAdded, track.id].filter((id) =>
        tracks.some((entry) => entry.id === id),
      ),
    });
    // Only re-open the lookup once the queue is spent; the entries still in it
    // are good answers for the seed they came from.
    if (rest.length === 0) prefetchSeedKey = null;

    await startTrack(index, true);
    return true;
  }

  function rememberPlayed(track: TrackMetadata): void {
    // Newest first, which is the order the lookup weights them in. Kept here
    // rather than derived from `playback.tracks`: that array is the collection,
    // not the listening order, and skipping around inside one would make the
    // last few entries something other than the last few tracks heard.
    const seeds = get().stationSeeds.filter((entry) => entry.id !== track.id);
    set({ stationSeeds: [track, ...seeds].slice(0, STATION_SEEDS) });

    const artist = artistKey(track.artist);
    const artists = get().stationArtists.filter((entry) => entry !== artist);
    artists.push(artist);
    set({ stationArtists: artists.slice(-STATION_ARTIST_MEMORY) });

    const key = trackKey(track);
    const history = get().stationHistory.filter((entry) => entry !== key);
    history.push(key);
    set({ stationHistory: history.slice(-STATION_MEMORY) });
  }

  /**
   * An album or playlist playing its own last song, about to hand over to the
   * station: which of the two, so the notice can say so. Null for anything else
   * — the library, a single song, a radio, or the station's own picks.
   */
  function listEnding(): 'album' | 'artist' | 'list' | null {
    const { id, index } = get().playback;
    if (isStationTrack(index)) return null;
    if (id.startsWith('spotify:album:')) return 'album';
    if (id.startsWith('spotify:artist:')) return 'artist';
    if (id.startsWith('spotify:') || id.startsWith('playlist:')) return 'list';
    return null;
  }

  /** Say that the list is over and infinite play has taken over, so the change is not a surprise. */
  function tellListEnded(what: 'album' | 'artist' | 'list'): void {
    const text = { album: 'station.albumEnded', artist: 'station.artistEnded', list: 'station.listEnded' } as const;
    tellNotice(say(text[what]), 'info');
  }

  /** Whether the track at `index` was put there by the station, not by anyone. */
  function isStationTrack(index: number): boolean {
    const id = get().playback.tracks[index]?.id;
    return id !== undefined && get().stationAdded.includes(id);
  }

  async function handleTrackEnded(trackId: string | null): Promise<void> {
    const { repeat, playback, currentTrack } = get();

    // A track ending a moment after the user clicked a different one arrives
    // here with the *outgoing* track's id, while the store has already moved
    // on. Acting on it advanced past the song that was just chosen.
    if (trackId !== null && currentTrack !== null && trackId !== currentTrack.id) {
      // Said, because when it is wrong the music stops here without a word.
      log('info', 'playback', 'an end for a song no longer on the deck was let go', {
        ended: trackId,
        onDeck: currentTrack.id,
      });
      return;
    }

    if (repeat === 'one' && playback.index >= 0) {
      if (interjecting && currentTrack) await startQueued(currentTrack);
      else await startTrack(playback.index);
      return;
    }

    // Songs queued by hand come before the rest of the collection.
    const queued = takeQueued();
    if (queued) {
      await startQueued(queued.track);
      return;
    }

    const nextIndex = neighborIndex(1);
    if (nextIndex !== null) {
      // The toggle governs the station's own picks even after they have been
      // appended to the collection — otherwise going back to the first song
      // and switching infinite play off still ran on into the trail, because
      // by then those tracks were indistinguishable from a chosen collection.
      // Tracks someone chose play through regardless; the toggle was never
      // about those.
      const stationsOwn = isStationTrack(nextIndex);
      if (!stationsOwn) {
        await startTrack(nextIndex);
        return;
      }
      if (get().station || radioOf(get().playback.id)) {
        const ending = listEnding();
        // Continuing the run, so the queued suggestions stay good.
        await startTrack(nextIndex, true);
        if (ending) tellListEnded(ending);
        return;
      }
    } else if (get().station || radioOf(get().playback.id)) {
      // The collection is finished. With infinite play on, find something to
      // follow it; without it, stop. Everything else about finding a successor
      // runs the same either way.
      const ending = listEnding();
      if (await playStationTrack()) {
        if (ending) tellListEnded(ending);
        return;
      }
    }

    set({ playbackState: 'IDLE', positionMs: 0 });
    log('info', 'playback', 'nothing to play after the song; stopping', {
      station: get().station,
      next: nextIndex,
      queued: get().stationQueue.length,
    });
    // A radio that stops has failed at the one thing it is, and says why.
    const stopped = radioOf(get().playback.id);
    if (stopped) set({ error: say('radio.nothingFound', { name: stopped.name }) });
  }

  function handleProviderEvent(event: ProviderEvent): void {
    switch (event.type) {
      case 'state':
        set({ playbackState: event.state });
        break;
      case 'progress':
        set({
          positionMs: event.positionMs,
          durationMs: event.durationMs > 0 ? event.durationMs : get().durationMs,
        });
        break;
      case 'track':
        set({ currentTrack: event.track });
        break;
      case 'error':
        set({ error: event.error });
        break;
      case 'ended':
        // Nothing else waits on this, so a failure in it was lost entirely —
        // and with it the next song.
        handleTrackEnded(event.trackId).catch((err: unknown) => {
          log('error', 'playback', 'moving on after the song failed', err);
          set({ error: errorText(err) });
        });
        break;
    }
  }

  /**
   * Run an action that can fail, and show the user when it does.
   *
   * A policy rather than a habit. Error wrapping had been added one bug at a
   * time, so seven actions were still bare — including `removeTrack`, where the
   * user confirms an irreversible delete, the call fails, the row stays put and
   * nothing is said.
   */
  /**
   * Read the library again after a song was renamed or given a cover, and if
   * that song is on the deck, show it as it now is: its title under the
   * record and its cover on the label, without waiting for it to play again.
   */
  async function refreshTrackOnDeck(libraryId: string): Promise<void> {
    await get().refreshLibrary();
    await get().refreshPlaylists();
    const onDeck = get().currentTrack;
    if (onDeck?.id !== `library:${libraryId}`) return;
    const changed = get().library.find((track) => track.id === libraryId);
    if (changed) set({ currentTrack: libraryTrackToMetadata(changed) });
  }

  /** Copy files in or link them, with the same progress strip either way. */
  async function bringIn(paths: string[], add: (paths: string[]) => Promise<unknown>): Promise<void> {
    if (paths.length === 0) return;
    set({ importing: { done: 0, total: paths.length, currentName: '' } });
    try {
      await reporting(async () => {
        await add(paths);
        await get().refreshLibrary();
      }, undefined);
    } finally {
      set({ importing: null });
    }
  }

  async function reporting<T>(action: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await action();
    } catch (err) {
      set({ error: errorText(err) });
      return fallback;
    }
  }

  async function withProvider(
    action: (provider: NonNullable<ReturnType<typeof getProvider>>) => Promise<void>,
  ): Promise<void> {
    const provider = getProvider(get().activeProviderId);
    if (!provider) {
      set({ error: `No provider registered for "${get().activeProviderId}".` });
      return;
    }
    try {
      await action(provider);
    } catch (err) {
      set({ error: errorText(err) });
    }
  }

  /**
   * Play the track at `index` of the current context.
   *
   * `continuingStation` is what tells a station run apart from someone
   * choosing a song. The queue holds suggestions for one particular track, and
   * the moment a different track starts they are answers to a question nobody
   * asked any more — play a K-pop song, let it stock the queue, then pick a
   * Turkish song from search, and the queue would still be K-pop when the
   * Turkish song ended. The station's own hand-off is the one case where the
   * queue outlives a track change, because there it is the same run.
   */
  async function startTrack(index: number, continuingStation = false, fromMs = 0): Promise<void> {
    const track = get().playback.tracks[index];
    if (!track) return;
    interjecting = false;
    await begin(track, index, continuingStation, fromMs);
  }

  /**
   * Play a song from the queue, as an interjection.
   *
   * The collection's place is not moved: when this ends, Next and a track
   * ending both carry on with the collection from where it was. The station's
   * run is not ended either — a song queued by hand is a detour in it, not a
   * different run.
   */
  async function startQueued(track: TrackMetadata): Promise<void> {
    interjecting = true;
    await begin(track, get().playback.index, true);
  }

  async function begin(
    track: TrackMetadata,
    index: number,
    continuingStation: boolean,
    fromMs = 0,
  ): Promise<void> {
    if (!continuingStation) discardStationQueue();
    // From here to the end, however it ends: this track is on its way. The
    // record flying to the deck rests until this clears rather than until a
    // timer it cannot know the right length of runs out.
    set({ starting: track });
    try {
      await startingTrack(track, index, fromMs);
    } finally {
      // Only if it is still this one. A second choice while the first was
      // still opening owns the slot now, and clearing it here would tell the
      // deck that nothing is coming while something is.
      if (get().starting?.id === track.id) set({ starting: null });
    }
  }

  /**
   * Take a provider into use.
   *
   * `keepDeck` is the difference between the two reasons for doing this. On its
   * own — signing out, or being told to use another source — the switch is the
   * end of something, and what was playing is gone from the deck with it. As
   * part of starting a track it is the *beginning* of something, and the record
   * that was on the deck has to stay there until the new one is ready, because
   * coming up can take a while: a cold Spotify start is the SDK loading, a
   * token, and a device to claim. Emptying the deck first is a record vanishing
   * the moment somebody puts another one on, and staying gone until the music
   * starts. The caller writes the new record itself, a line later.
   */
  async function takeProvider(id: SourceType, keepDeck: boolean): Promise<void> {
    const provider = getProvider(id);
    if (!provider) {
      set({ error: `No provider registered for "${id}".` });
      return;
    }
    if (subscribedProvider === provider) return;

    unsubscribeFromProvider?.();
    unsubscribeFromProvider = provider.subscribe(handleProviderEvent);
    subscribedProvider = provider;

    set({
      activeProviderId: id,
      playbackState: 'IDLE',
      error: null,
      // Whatever was playing is not playing through this one.
      ...(keepDeck ? {} : { currentTrack: null, positionMs: 0, durationMs: 0 }),
    });

    const ready = await provider.initialize();
    if (!ready) {
      if (!get().error) {
        set({ error: say('error.providerUnavailable', { provider: provider.displayName }) });
      }
      return;
    }
    await provider.setVolume(outputAmplitude());
  }

  /**
   * The starting itself, so the flag above is cleared however this leaves.
   *
   * Every wait in here is a place a second choice can arrive. The one that
   * arrives last is the one somebody made last, and it owns the deck: an
   * earlier attempt coming back from a slow provider must not write its track
   * over it. That is the record on the deck being a different song from the one
   * playing — the same sleeve sitting there through track after track, which is
   * how it was reported — and `starting` already says whose turn it is.
   */
  async function startingTrack(track: TrackMetadata, index: number, fromMs = 0): Promise<void> {
    /** Whether this attempt is still the one that counts. */
    const mine = () => get().starting?.id === track.id;

    // Signing out does not empty the collections a Spotify track is sitting in,
    // so stepping onto one afterwards is ordinary. Without this it reached the
    // provider and came back as "Spotify player is not connected." — true, and
    // no help at all to someone who simply needs to sign in again.
    //
    // One extra call, and only on the Spotify path, which already makes several
    // to fetch a token and find a device.
    if (track.source === 'spotify' && !(await spotifyIsAuthenticated())) {
      set({ playbackState: 'IDLE', positionMs: 0, error: say('error.spotifyDisconnected') });
      return;
    }
    if (!mine()) return;

    // A collection can mix sources; the track says which provider owns it.
    // The record already on the deck stays there through the switch: this one
    // is not ready to take its place yet, and an empty deck in between is the
    // record somebody just chose disappearing until it starts.
    if (track.source !== get().activeProviderId) {
      await withProvider((provider) => provider.pause());
      if (!mine()) return;
      await takeProvider(track.source, true);
      if (get().error || !mine()) return;
    }

    set({
      playback: { ...get().playback, index },
      currentTrack: track,
      positionMs: fromMs,
      durationMs: track.duration,
      error: null,
    });
    rememberPlayed(track);
    await withProvider((provider) => provider.play(track.id, fromMs || undefined));
    // And one last time, for the sound rather than the picture: two plays that
    // overlapped would leave the provider on the earlier of them.
    if (!mine()) return;

    // Deliberately not awaited: finding the successor must not delay playback.
    void prefetchStationTrack();
  }

  /** The last collection worth restoring, kept across single-track detours. */
  /**
   * Whether the record was playing when it was picked up.
   *
   * A closure latch rather than store state: nothing renders from it, and it is
   * only ever true between one action and the next.
   */
  let resumeAfterHold = false;

  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let persistenceStarted = false;
  /** Startup in progress. Separate from `initialized`, which means it worked. */
  let starting = false;
  /** So a failing save reports once rather than on every settings change. */
  let warnedAboutSaving = false;

  function startPersisting(): void {
    if (persistenceStarted) return;
    persistenceStarted = true;

    usePlayerStore.subscribe((state, prev) => {
      const unchanged =
        state.volume === prev.volume &&
        state.muted === prev.muted &&
        state.repeat === prev.repeat &&
        state.shuffle === prev.shuffle &&
        state.station === prev.station;
      if (unchanged) return;

      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        saveTimer = null;
        const { volume, muted, repeat, shuffle, station } = get();
        void saveSession({ volume, muted, repeat, shuffle, station }).then((saved) => {
          // Once per session. Every settings change would otherwise report the
          // same failure again, which is noise rather than information.
          if (saved || warnedAboutSaving) return;
          warnedAboutSaving = true;
          set({ error: say('error.settingsNotSaved') });
        });
      }, SESSION_SAVE_DEBOUNCE_MS);
    });
  }

  return {
    ...initialState,

    async initialize() {
      if (get().initialized || starting) return;
      // A separate latch from `initialized`, which is now only set on success.
      // The flag used to be raised first, so anything below throwing left the
      // app looking normal with an empty library, no message, no way to retry,
      // and settings silently no longer being saved.
      starting = true;

      try {
        if (import.meta.env.MODE === 'demo') {
          // The demo's players keep time and make no sound: see `src/demo`.
          const { DemoProvider } = await import('@/demo/provider');
          registerProvider(new DemoProvider('local'));
          registerProvider(new DemoProvider('spotify'));
        } else {
          registerProvider(new LocalAudioProvider());
          registerProvider(new SpotifyProvider());
        }
        registerProvider(new YTMusicProvider());
        registerProvider(new AppleMusicProvider());

        await get().setActiveProvider('local');

        const session = await loadSession();
        if (session) {
          const repeat: RepeatMode =
            session.repeat === 'all' || session.repeat === 'one' ? session.repeat : 'off';
          set({
            volume: clamp(session.volume, 0, 1),
            muted: session.muted,
            repeat,
            shuffle: session.shuffle,
            station: session.station === true,
          });
        }

        set({ storeDir: await libraryStoreDir() });
        await get().refreshLibrary();
        await get().refreshPlaylists();
        await withProvider((provider) => provider.setVolume(outputAmplitude()));
        startPersisting();
        set({ initialized: true });
        // Started by opening a song with Groovium: that song, now.
        const opened = await takeOpened();
        if (opened.length > 0) await get().playOpened(opened);
      } catch (err) {
        set({
          error: say('error.startup', {
            message: errorText(err),
          }),
        });
      } finally {
        starting = false;
      }
    },

    async setActiveProvider(id) {
      await takeProvider(id, false);
    },

    async refreshLibrary() {
      // Cover URLs are derived here, once, so every consumer below —
      // rows, playlist mapping, the station — sees them for free.
      const library = await attachCoverArtUrls(await loadLibrary(), get().storeDir);
      set({ library });

      // Hand the provider everything it might be asked to play.
      const provider = getProvider('local');
      if (provider instanceof LocalAudioProvider) {
        await provider.useLibrary(library, get().storeDir);
      }
      reconcilePlayback();
    },

    async refreshPlaylists() {
      set({ playlists: await attachPlaylistCovers(await loadPlaylists(), get().storeDir) });
      reconcilePlayback();
    },

    async playFrom(contextId, index) {
      const tracks = resolveContext(contextId);
      if (tracks.length === 0) return;

      set({
        playback: { id: contextId, tracks, index },
        shuffleOrder: get().shuffle ? shuffledIndices(tracks.length, index) : [],
        // A new collection; the old trail went with it.
        stationAdded: [],
        skipped: [],
      });
      await startTrack(index);
    },

    async playList(id, tracks, shuffle, from, fromMs) {
      if (tracks.length === 0) return;
      const shuffling = shuffle ?? get().shuffle;
      const picked = from !== undefined && from >= 0 && from < tracks.length ? from : null;
      // Started on a song that plays here; the rest are passed over as they come.
      const playable = tracks.flatMap((track, at) => (unplayable(track) ? [] : [at]));
      if (playable.length === 0 || (picked !== null && unplayable(tracks[picked] as TrackMetadata))) {
        set({ error: whyUnplayable(unplayable(tracks[picked ?? 0] as TrackMetadata) ?? 'unknown') });
        return;
      }
      const index =
        picked ??
        (shuffling ? (playable[Math.floor(Math.random() * playable.length)] as number) : (playable[0] as number));
      set({
        playback: { id, tracks, index },
        shuffle: shuffling,
        shuffleOrder: shuffling ? shuffledIndices(tracks.length, index) : [],
        stationAdded: [],
        skipped: [],
      });
      await startTrack(index, false, fromMs);
    },

    async playSingle(track) {
      // Somebody chose this song: on the front page's shelf of what was opened.
      if (track.source === 'spotify') noteOpened({ kind: 'song', id: track.id, track, at: Date.now() });
      set({
        playback: { id: 'single', tracks: [track], index: 0 },
        // `[0]`, not `[]`, when shuffle is on. `playbackOrder` needs the order
        // and the track list to be the same length; an empty one could never
        // match again, so a station run started from a single track spent the
        // rest of its life sequential with the shuffle button still lit.
        shuffleOrder: get().shuffle ? [0] : [],
        stationAdded: [],
        skipped: [],
      });
      await startTrack(0);
    },

    extendList(id, more) {
      const { playback, stationAdded, shuffle, shuffleOrder } = get();
      if (playback.id !== id) return;
      if (playback.tracks.some((track) => stationAdded.includes(track.id))) return;
      const have = new Set(playback.tracks.map((track) => track.id));
      const fresh = more.filter((track) => !have.has(track.id));
      if (fresh.length === 0) return;
      // Shuffled lists keep their order whole, the new songs after it.
      const ordered = shuffle && shuffleOrder.length === playback.tracks.length;
      set({
        playback: { ...playback, tracks: [...playback.tracks, ...fresh] },
        shuffleOrder: ordered ? [...shuffleOrder, ...fresh.map((_, k) => playback.tracks.length + k)] : shuffleOrder,
      });
      log('info', 'playback', 'the list goes on with more of its own', { added: fresh.length });
    },

    queueLast(track) {
      set({ upNext: [...get().upNext, { key: queueKey(), track }] });
    },

    queueNext(track) {
      get().queueAt(track, 0);
    },

    queueAt(track, at) {
      const list = [...get().upNext];
      list.splice(Math.max(0, Math.min(at, list.length)), 0, { key: queueKey(), track });
      set({ upNext: list });
    },

    moveQueued(from, to) {
      set({ upNext: moved(get().upNext, from, to) });
    },

    promoteUpcoming(entry) {
      if (entry.kind === 'queued') {
        const at = get().upNext.findIndex((q) => q.key === entry.key);
        if (at > 0) set({ upNext: moved(get().upNext, at, 0) });
        return;
      }
      get().skipUpcoming(entry);
      get().queueNext(entry.track);
    },

    skipUpcoming(entry) {
      if (entry.kind === 'queued') {
        set({ upNext: get().upNext.filter((q) => q.key !== entry.key) });
      } else if (entry.kind === 'station') {
        set({ stationQueue: get().stationQueue.filter((t) => t.id !== entry.track.id) });
      } else if (!get().skipped.includes(entry.index)) {
        set({ skipped: [...get().skipped, entry.index] });
      }
    },

    async playUpcoming(entry) {
      if (entry.kind === 'queued') {
        // What was queued before it is played past, as it would have been.
        const at = get().upNext.findIndex((q) => q.key === entry.key);
        if (at < 0) return;
        set({ upNext: get().upNext.slice(at + 1) });
        await startQueued(entry.track);
        return;
      }
      if (entry.kind === 'station') {
        // To the front of what the station found, and played the way the
        // station plays its own: appended to the collection, the run going on.
        set({
          stationQueue: [
            entry.track,
            ...get().stationQueue.filter((t) => t.id !== entry.track.id),
          ],
        });
        await playStationTrack();
        return;
      }
      set({ skipped: [] });
      await startTrack(entry.index, isStationTrack(entry.index));
    },

    clearQueue() {
      set({ upNext: [] });
    },

    async togglePlayPause() {
      const { playbackState, playback } = get();

      if (playbackState === 'PLAYING') {
        await withProvider((provider) => provider.pause());
        return;
      }
      if (playbackState === 'PAUSED') {
        await withProvider((provider) => provider.resume());
        return;
      }
      if (playback.tracks.length > 0) {
        await startTrack(playback.index >= 0 ? playback.index : 0);
      }
    },

    async next() {
      // Already being answered. A second press while the station looks would
      // take the first find and then skip straight past it to a second one.
      if (get().findingNext) return;
      const queued = takeQueued();
      if (queued) {
        await startQueued(queued.track);
        return;
      }
      const index = neighborIndex(1);
      if (index !== null) {
        await startTrack(index);
        return;
      }

      // Out of tracks, but the button was pressed. Same machinery as infinite
      // play, toggle or no toggle — the toggle only governs an ending track.
      if (await playStationTrack()) return;

      // Nothing to suggest — no ListenBrainz token, or it knows nothing about this
      // track. Rather than leave the press unanswered, start the collection
      // again. Pointless for a lone track, which would just replay itself.
      const { playback } = get();
      // Not on a radio, whose collection is only what it has already played:
      // starting that over is the radio repeating itself. It says so instead.
      const radio = radioOf(playback.id);
      if (radio) {
        set({ error: say('radio.nothingFound', { name: radio.name }) });
        return;
      }
      if (playback.tracks.length > 1) {
        const order = playbackOrder();
        const first = order[0];
        if (first !== undefined) await startTrack(first);
      }
    },

    async previous() {
      if (get().positionMs > RESTART_THRESHOLD_MS) {
        await get().seek(0);
        return;
      }
      // A queued song was a detour; back is the collection's song it
      // interrupted, which is where the collection still is.
      if (interjecting && get().playback.index >= 0) {
        await startTrack(get().playback.index);
        return;
      }
      const index = neighborIndex(-1);
      if (index === null) {
        await get().seek(0);
        return;
      }
      await startTrack(index);
    },

    async seek(positionMs) {
      const target = clamp(positionMs, 0, get().durationMs || positionMs);
      set({ positionMs: target });
      await withProvider((provider) => provider.seek(target));
    },

    async setVolume(volume) {
      const next = clamp(volume, 0, 1);
      set({ volume: next, muted: next === 0 ? get().muted : false });
      await withProvider((provider) => provider.setVolume(outputAmplitude()));
    },

    async toggleMute() {
      set({ muted: !get().muted });
      await withProvider((provider) => provider.setVolume(outputAmplitude()));
    },

    async duck(factor) {
      const to = clamp(factor, 0, 1);
      const from = get().ducked;
      if (to === from) return;
      const turn = ++duckTurn;
      // In steps: a provider's volume is set, not ramped, and one jump is heard as one.
      const STEPS = 8;
      for (let step = 1; step <= STEPS; step += 1) {
        if (turn !== duckTurn) return;
        // Even in decibels, as the ear hears a fade.
        const ducked = step === STEPS ? to : from * (to / Math.max(from, 1e-3)) ** (step / STEPS);
        set({ ducked });
        await withProvider((provider) => provider.setVolume(outputAmplitude()));
        if (step < STEPS) await new Promise((resolve) => setTimeout(resolve, 70));
      }
    },

    cycleRepeat() {
      const order: RepeatMode[] = ['off', 'all', 'one'];
      const nextMode = order[(order.indexOf(get().repeat) + 1) % order.length];
      set({ repeat: nextMode ?? 'off' });
    },

    toggleShuffle() {
      const shuffle = !get().shuffle;
      const { playback } = get();
      set({
        shuffle,
        shuffleOrder: shuffle ? shuffledIndices(playback.tracks.length, playback.index) : [],
      });
    },

    async forgetSpotify() {
      await get().signOutOfSpotify();
      await spotifyClearClientId();
    },

    async signOutOfSpotify() {
      await spotifySignOut();

      // Suggestions were found while signed in and some of them are Spotify
      // tracks, which can no longer play. Better none than a queue that fails
      // one track at a time.
      discardStationQueue();

      // Local playback has nothing to do with a Spotify account and must not
      // be interrupted by signing out of one.
      if (get().currentTrack?.source !== 'spotify') return;

      // The record comes off, rather than being stopped where it stands.
      //
      // Stopping it was not enough: the record stayed on the deck and the
      // transport stayed lit, so it read as something that could be started
      // again — and pressing play only produced the same message a second
      // time. A record that cannot be played is not on the deck, so this is
      // the same clearing a throw does.
      await get().discardRecord();
      // After the clearing, so it survives it — and so a failure inside it,
      // which reports through the same field, does not stand in for this.
      set({ error: say('error.spotifyDisconnected') });
    },

    /**
     * Lift the record off the deck.
     *
     * The music stops, because a record that is not on the platter is not
     * under the needle. What it was doing is remembered rather than assumed:
     * a paused record has to still be paused when it goes back down.
     */
    async liftRecord() {
      const { currentTrack, playbackState, holdingRecord } = get();
      if (!currentTrack || holdingRecord) return;

      resumeAfterHold = playbackState === 'PLAYING';
      set({ holdingRecord: true });
      if (!resumeAfterHold) return;

      await withProvider((provider) => provider.pause());
      // Said here rather than left to the provider's own event, the way
      // signing out does it. The events do arrive, but a frame or two later,
      // and for those frames the widget read "Now Playing" over an empty deck
      // with the record visibly in someone's hand.
      set({ playbackState: 'PAUSED' });
    },

    async lowerRecord() {
      if (!get().holdingRecord) return;
      set({ holdingRecord: false });

      // Only if it was playing when it was picked up. Putting a paused record
      // back on the deck is not a request to play it.
      if (!resumeAfterHold) return;
      resumeAfterHold = false;
      await withProvider((provider) => provider.resume());
    },

    /**
     * The record did not go back on. Empty the deck.
     *
     * Not gated on holding: this is also what the keyboard route does, where
     * the record is taken off and thrown in one gesture.
     *
     * `playback` goes back to empty so the transport has nothing to act on —
     * an empty deck with a working Next button would put a record back that
     * nobody asked for.
     */
    async discardRecord() {
      if (!get().currentTrack) return;
      resumeAfterHold = false;

      await withProvider((provider) => provider.pause());
      // Suggestions were found for the record that just left, so they are
      // answers to a question nobody is asking any more.
      discardStationQueue();

      set({
        holdingRecord: false,
        currentTrack: null,
        playbackState: 'IDLE',
        positionMs: 0,
        durationMs: 0,
        playback: EMPTY_CONTEXT,
        shuffleOrder: [],
        stationAdded: [],
        upNext: [],
        skipped: [],
      });
    },

    async toggleStation() {
      if (get().station) {
        // The queue stays: with the toggle off the machinery is unchanged, so
        // discarding it would only make the next press pay for a lookup again.
        set({ station: false });
        return;
      }

      // A run of fills that searched and found nothing leaves Spotify alone
      // for a while. Pressing this is somebody saying they want the station
      // now, which is a better reason to ask than the timer's is not to.
      forgetStationRest();
      set({ station: true });
      void prefetchStationTrack();
    },

    async tuneRadio(id, onFound) {
      const radio = radioById(id);
      if (!radio) return;
      if (!(await spotifyIsAuthenticated())) {
        set({ error: say('radio.needsSpotify') });
        return;
      }
      // Turned past before it answered: only the station asked for last comes on.
      const turn = ++radioTurn;
      set({ findingNext: true });
      let found: TrackMetadata[] = [];
      try {
        const { stationHistory, stationArtists } = get();
        found = await nextOnRadio(radio, stationHistory, stationArtists, {
          tagTracks,
          artistTracks: artistCandidates,
          searchSpotify: searchTracks,
          hasWords,
        });
      } catch (err) {
        log('warn', 'radio', 'could not tune in', err);
      } finally {
        if (turn === radioTurn) set({ findingNext: false });
      }
      if (turn !== radioTurn) return;
      const [first, ...rest] = found;
      if (!first) {
        set({ error: say('radio.nothingFound', { name: radio.name }) });
        return;
      }
      // Told first, so a record can be sent to the deck before the deck has it.
      onFound?.(first);
      discardStationQueue();
      set({
        playback: { id: radioContext(radio.id), tracks: [first], index: 0 },
        shuffleOrder: get().shuffle ? [0] : [],
        // Every song of a radio is the radio's own, the first as much as the rest.
        stationAdded: [first.id],
        stationQueue: rest,
        skipped: [],
      });
      await startTrack(0, true);
    },

    leaveRadio() {
      const { playback, currentTrack } = get();
      if (!radioOf(playback.id)) return;
      radioTurn += 1;
      discardStationQueue();
      set({
        findingNext: false,
        playback: { id: 'single', tracks: currentTrack ? [currentTrack] : [], index: 0 },
        shuffleOrder: get().shuffle && currentTrack ? [0] : [],
        stationAdded: [],
        skipped: [],
      });
    },

    clearError() {
      set({ error: null });
    },

    async chooseFiles() {
      return reporting(() => pickFilesToImport(), null);
    },

    async chooseFolder() {
      return reporting(() => pickFolderToImport(), null);
    },

    async runImport(paths) {
      await bringIn(paths, importPaths);
    },

    async runLink(paths) {
      await bringIn(paths, linkPaths);
    },

    async copyTrackIn(libraryId) {
      const song = get().library.find((track) => track.id === libraryId);
      await reporting(async () => {
        try {
          await copyIntoLibrary(libraryId);
        } catch (err) {
          if (errorText(err) !== 'missing') throw err;
          throw new Error(say('library.copyMissing', { path: song?.sourcePath ?? '' }), { cause: err });
        }
        await get().refreshLibrary();
      }, undefined);
    },

    offer(summary) {
      set({ offered: summary });
    },

    async playOpened(libraryIds) {
      await get().refreshLibrary();
      const index = get().library.findIndex((track) => track.id === libraryIds[0]);
      if (index >= 0) await get().playFrom('library', index);
    },

    async cancelImport() {
      await reporting(() => cancelImportFile(), undefined);
    },

    async removeTrack(libraryId) {
      await reporting(async () => {
        await removeFromLibrary(libraryId);
        await get().refreshLibrary();
        // Playlists may have referenced it; Rust already pruned them.
        await get().refreshPlaylists();
      }, undefined);
    },

    async newPlaylist(name) {
      return reporting(async () => {
        const playlist = await createPlaylistFile(name);
        await get().refreshPlaylists();
        return playlist;
      }, null);
    },

    async removePlaylist(id) {
      await reporting(async () => {
        await deletePlaylistFile(id);
        await get().refreshPlaylists();
      }, undefined);
    },

    async addTrackToPlaylist(playlistId, track) {
      const item = toPlaylistItem(track);
      if (!item) {
        set({ error: say('error.notPlayable') });
        return false;
      }
      // A rejected payload used to surface as an unhandled promise rejection
      // and nothing else, so the track just quietly failed to appear.
      return reporting(async () => {
        const added = await addToPlaylistFile(playlistId, item);
        if (added) await get().refreshPlaylists();
        return added;
      }, false);
    },

    async movePlaylistItem(playlistId, from, to) {
      await reporting(async () => {
        await movePlaylistItemFile(playlistId, from, to);
        await get().refreshPlaylists();
      }, undefined);
    },

    async renamePlaylist(playlistId, name) {
      await reporting(async () => {
        await renamePlaylistFile(playlistId, name);
        await get().refreshPlaylists();
      }, undefined);
    },

    async setPlaylistCover(playlistId, jpeg) {
      await reporting(async () => {
        await setPlaylistCoverFile(playlistId, jpeg);
        await get().refreshPlaylists();
      }, undefined);
    },

    async renameTrack(libraryId, names) {
      await reporting(async () => {
        await updateLibraryTrack(libraryId, names);
        await refreshTrackOnDeck(libraryId);
      }, undefined);
    },

    async setTrackCover(libraryId, jpeg) {
      await reporting(async () => {
        await setLibraryTrackCover(libraryId, jpeg);
        await refreshTrackOnDeck(libraryId);
      }, undefined);
    },

    async matchLyrics(libraryId, key) {
      return reporting(async () => {
        await setLibraryTrackLyrics(libraryId, key);
        await get().refreshLibrary();
        useLyricsStore.getState().reload(`library:${libraryId}`);
        return true;
      }, false);
    },

    async unmatchLyrics(libraryId) {
      return reporting(async () => {
        await clearLibraryTrackLyrics(libraryId);
        await get().refreshLibrary();
        useLyricsStore.getState().reload(`library:${libraryId}`);
        return true;
      }, false);
    },

    async removePlaylistItem(playlistId, index) {
      await reporting(async () => {
        await removeFromPlaylistFile(playlistId, index);
        await get().refreshPlaylists();
      }, undefined);
    },
  };
});

/**
 * Turn a playable track into something storable.
 *
 * Local tracks are stored as a reference into the library; Spotify tracks carry
 * their metadata because nothing else holds it.
 */
export function toPlaylistItem(track: TrackMetadata): PlaylistItem | null {
  if (track.source === 'spotify') {
    const item: PlaylistItem = {
      source: 'spotify',
      uri: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album,
      durationMs: track.duration,
    };
    if (track.coverArtUrl) item.coverArtUrl = track.coverArtUrl;
    return item;
  }

  if (track.source === 'local' && track.id.startsWith('library:')) {
    return { source: 'local', libraryId: track.id.slice('library:'.length) };
  }

  // A local file that never entered the library has nothing stable to point at.
  return null;
}

/** Fisher-Yates over context indices, pinning whatever is playing to the front. */
function shuffledIndices(length: number, pinnedIndex = -1): number[] {
  const indices = Array.from({ length }, (_, i) => i);

  for (let i = indices.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const a = indices[i] as number;
    const b = indices[j] as number;
    indices[i] = b;
    indices[j] = a;
  }

  if (pinnedIndex >= 0) {
    const at = indices.indexOf(pinnedIndex);
    if (at > 0) {
      indices.splice(at, 1);
      indices.unshift(pinnedIndex);
    }
  }
  return indices;
}
