import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { learnLiked, setLiked, useLikes } from '@/core/spotify/likes';
import type { TrackMetadata } from '@/core/types';
import { useUnplayable, whyUnplayable } from '@/core/spotify/playable';
import { refuse, refuseUnplayable, UNPLAYABLE_LOOK } from './Unplayable';
import type { SpotifyPlaylist } from '@/core/providers/spotifyPlaylists';
import { useSpotifyPlaylistsStore } from '@/core/spotify/store';
import { usePlayerStore } from '@/core/store';
import { useDiscFlight } from '@/components/player/DiscFlight';
import { useCarriedTrack, useDiscHold } from '@/components/player/DiscHold';
import { VinylDisc } from '@/components/player/VinylDisc';
import { readCover } from '@/core/theme/readCover';
import { prefersReducedMotion } from '@/core/utils/motion';
import { formatDuration } from '@/core/utils/time';
import { useT } from '@/core/i18n';
import { pickCoverImage, type CoverPickFailure } from '@/core/spotify/cover';
import { isTauri } from '@/core/utils/env';
import {
  CoverCrop,
  DetailsSheet,
  ListDetailsSheet,
  RemoveSheet,
  SheetPresence,
} from './CrateSheets';
import {
  backwards,
  bubbleFrames,
  coverDriftFrames,
  flightFrames,
  hoursAndMinutes,
  minutesOf,
  mouthOf,
  type Box,
} from './crateMotion';
import { gridGeometry, previewOrder, recordKeys, slotAt } from './reorder';
import { openSongMenu } from '@/components/menu/songMenuStore';
import { SongArtists } from './ArtistLinks';
import { TITLE_LEADING, TITLE_MAX_PX, TITLE_ROOM_PX, oneLineSize, twoLineSizes } from './fitTitle';

/** What each reason a picture was refused is called on screen. */
export const COVER_FAILURES = {
  unsupported: 'spotify.coverUnsupported',
  too_large: 'spotify.coverTooLarge',
  unreadable: 'spotify.coverUnreadable',
} as const satisfies Record<CoverPickFailure, string>;

/**
 * A crate, opened: its cover to one side and its records in a list beside it.
 *
 * Covers the drawer and nothing else. That is a requirement rather than a
 * preference — a record is meant to be draggable from here onto the deck, and
 * the deck has to be visible for there to be anywhere to drag it to.
 *
 * The page swells out of the crate that was pressed, a rounded shape filling the
 * drawer short of its edges, and the cover goes with it to its place on the left.
 * The records then come out of that cover one after another, each in an arc to its
 * own row, which appears as it lands, so what you see is a crate emptying rather
 * than a list appearing. Closing, they go back the same way before the page does.
 */

/** How long the page takes to swell into place, and its bounce on arriving. */
const OPEN_MS = 560;
const OPEN_EASING = 'cubic-bezier(.3,1.32,.5,1)';

/** The heading and the buttons, coming up once the page has nearly arrived. */
const RISE_DELAY_MS = 300;
const RISE_STAGGER_MS = 30;
const RISE_MS = 300;

/**
 * When the first record leaves the cover, from the page starting to open.
 *
 * Long before the page has arrived, so that the opening and the unpacking are one
 * movement. The records ride on the cover until it has got there.
 */
const FLIGHTS_FROM_MS = 120;
/** How long one record takes to reach its row, and the gap to the next. */
const FLIGHT_MS = 440;
const STAGGER_MS = 62;
/**
 * How far through its flight a record's row comes up to meet it, and how fast.
 *
 * The two add up to the moment the record starts handing over: any later and the
 * record was gone before the row had come.
 */
const ROW_AFTER_MS = 250;
const ROW_MS = 170;

/**
 * How many records fly, one after another, before the rest are simply there.
 *
 * About what the page shows at once. A playlist of two hundred would otherwise take
 * twelve seconds to unpack, nearly all of it below the fold.
 */
const STAGGERED = 9;

/**
 * Going back in is quicker than coming out, and from fewer of them.
 *
 * Unpacking is the thing worth watching; packing is what happens on the way to
 * somewhere else, and a close that takes as long as an open feels like the app
 * arguing about it.
 */
const RETURN_MS = 260;
const RETURN_STAGGER_MS = 30;
/** How long the page takes to go back into its crate. */
const SHRINK_MS = 300;
/** How long before the last record is home the page starts to go. */
const SHRINK_OVERLAP_MS = 120;

const EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

/** How far the pointer travels before a press becomes a lift rather than a click. */
const DRAG_THRESHOLD = 5;

/** The gap between rows, which is `gap-0.5`. Measured lists need it as a number. */
const ROW_GAP = 2;

/** Records making room for one being moved, and settling after a removal. */
const MAKE_ROOM_MS = 200;

/** A record leaving when it is taken out of the playlist. */
const REMOVE_MS = 150;

/** How close to the top or bottom of the crate a held record scrolls it, and how fast. */
const EDGE_PX = 40;
const EDGE_STEP_PX = 10;

/**
 * How wide a record's row sets its parts: number, sleeve, words, length.
 *
 * The sleeve is 36px and its column is wider, for the record to come out into when
 * the pointer is on the row, short of the words. The number's is only as wide as
 * this playlist's numbers are, or the highlight starts a long way left of them.
 */
const ROW_COLUMNS = 'grid-cols-[var(--crate-number)_44px_minmax(0,1fr)_40px]';
/** How wide one digit of a row's number is. */
const NUMBER_DIGIT_PX = 6;

/** Where the crate was on screen, so the page can grow out of it. */
type Origin = { x: number; y: number; width: number; height: number };

/**
 * What an opened crate holds, and what can be done to it.
 *
 * The page — the records flying out of the sleeve and back, the grid, taking
 * one to the deck by hand, edit mode — is the same whoever's playlist it is.
 * What differs is where the records come from and what changing them means,
 * and that is this: Spotify's playlists come from its store and are changed
 * through its Web API, Groovium's are the app's own file.
 */
export interface CrateSource {
  name: string;
  trackCount: number;
  tracks: TrackMetadata[];
  loading: boolean;
  /** More records to come, as Spotify hands them over a page at a time. */
  cursor: string | null;
  error: string | null;
  more: () => void;
  editing: boolean;
  /** Edit mode read only the first part of a very long playlist. */
  editCapped: boolean;
  setEditing: (on: boolean) => unknown;
  /** Take out the record at `index`. */
  takeOut: (track: TrackMetadata, index: number) => unknown;
  /** Move a record to a new place, where the order can be changed at all. */
  move?: (from: number, to: number) => unknown;
  /** Play the record at `index`, the way this crate's records play. */
  play: (track: TrackMetadata, index: number) => Promise<unknown>;
  /** Play the whole crate; shuffled, or as the deck is set to when not asked. */
  playAll: (shuffled?: boolean) => unknown;
  writeError: string | null;
  clearWriteError: () => void;
  /** A Spotify playlist, for its details, its cover and its removal. */
  spotify?: SpotifyPlaylist;
  /** A Groovium playlist, deleted from the app. */
  deleteCrate?: () => unknown;
  /** A Groovium playlist, renamed. Its details sheet is there when this is. */
  rename?: (name: string) => unknown;
  /** A Groovium playlist's cover, as base64 JPEG. */
  setCover?: (jpeg: string) => unknown;
  /** The cover the details sheet shows. */
  coverUrl?: string;
  /**
   * Nothing here can be changed: an album, or the liked songs. No edit mode,
   * no details; the songs are only played.
   */
  readOnly?: boolean;
  /** An album, which can be saved to the library or taken out of it from its page. */
  albumUri?: string;
}

interface CrateLayerProps {
  source: CrateSource;
  origin: Origin;
  onClose: () => void;
}

interface OpenCrateProps {
  playlist: SpotifyPlaylist;
  /** An album or the liked songs, or a playlist not on the shelf: shown and played, not changed. */
  readOnly?: boolean;
  origin: Origin;
  onClose: () => void;
}

/** A Spotify playlist opened: the page, fed from Spotify's store. */
export function OpenCrate({ playlist, readOnly = false, origin, onClose }: OpenCrateProps) {
  return <CrateLayer source={useSpotifyCrate(playlist, readOnly)} origin={origin} onClose={onClose} />;
}

function useSpotifyCrate(playlist: SpotifyPlaylist, readOnly: boolean): CrateSource {
  const tracks = useSpotifyPlaylistsStore((s) => s.tracks);
  const loading = useSpotifyPlaylistsStore((s) => s.tracksLoading);
  const cursor = useSpotifyPlaylistsStore((s) => s.tracksCursor);
  const error = useSpotifyPlaylistsStore((s) => s.tracksError);
  const moreTracks = useSpotifyPlaylistsStore((s) => s.moreTracks);
  const editing = useSpotifyPlaylistsStore((s) => s.editing);
  const editCapped = useSpotifyPlaylistsStore((s) => s.editCapped);
  const setEditing = useSpotifyPlaylistsStore((s) => s.setEditing);
  const removeFromCrate = useSpotifyPlaylistsStore((s) => s.removeFromCrate);
  const moveInCrate = useSpotifyPlaylistsStore((s) => s.moveInCrate);
  const writeError = useSpotifyPlaylistsStore((s) => s.writeError);
  const clearWriteError = useSpotifyPlaylistsStore((s) => s.clearWriteError);
  const playCrate = useSpotifyPlaylistsStore((s) => s.playCrate);
  const playCrateFrom = useSpotifyPlaylistsStore((s) => s.playCrateFrom);
  return {
    name: playlist.name,
    // An album opened from the shelf of what was opened comes without a count:
    // the songs on its page are the count, once they have all come.
    trackCount: playlist.trackCount > 0 || cursor !== null ? playlist.trackCount : tracks.length,
    tracks,
    loading,
    cursor,
    error,
    more: moreTracks,
    editing,
    editCapped,
    setEditing,
    // Spotify takes a song out by its address, every copy of it at once.
    takeOut: (track) => removeFromCrate(playlist.id, track.id),
    move: (from, to) => moveInCrate(playlist.id, from, to),
    // From the song taken out on through the rest of the crate, and the station after it.
    play: (track, index) => playCrateFrom(playlist.id, track, index),
    playAll: (shuffled) => playCrate(playlist.id, shuffled),
    writeError,
    clearWriteError,
    // An album or the liked songs has no details to edit and no songs to move.
    ...(!readOnly
      ? { spotify: playlist }
      : {
          readOnly: true,
          ...(playlist.coverArtUrl ? { coverUrl: playlist.coverArtUrl } : {}),
          ...(playlist.id.startsWith('album:') ? { albumUri: `spotify:album:${playlist.id.slice('album:'.length)}` } : {}),
        }),
  };
}

/** The transform that takes this element's box onto the crate's. */
function ontoCrate(el: HTMLElement, origin: Origin): string | null {
  const box = el.getBoundingClientRect();
  if (box.width === 0) return null;
  // The crate is square and so is a record, so one ratio covers both axes.
  const scale = origin.width / box.width;
  const dx = origin.x + origin.width / 2 - (box.left + box.width / 2);
  const dy = origin.y + origin.height / 2 - (box.top + box.height / 2);
  return `translate(${dx}px, ${dy}px) scale(${scale})`;
}

/**
 * Send a copy of a row's record along a path, over everything, and clear it up after.
 *
 * `riding` is movement laid under the path, which the path is added on top of. The
 * copy is unseen of itself because adding counts opacity too, on top of its own.
 */
function flyRecord(
  row: HTMLElement,
  over: HTMLElement,
  frames: Keyframe[],
  timing: KeyframeAnimationOptions,
  riding?: { frames: Keyframe[]; timing: KeyframeAnimationOptions },
): void {
  const disc = row.querySelector<HTMLElement>('[data-disc]');
  if (!disc) return;
  const copy = disc.cloneNode(true) as HTMLElement;
  copy.removeAttribute('data-disc');
  copy.className = 'absolute top-0 left-0';
  copy.style.opacity = '0';
  over.appendChild(copy);
  if (riding) copy.animate(riding.frames, { fill: 'both', ...riding.timing });
  const flight = copy.animate(frames, { fill: 'both', composite: riding ? 'add' : 'replace', ...timing });
  const gone = () => copy.remove();
  flight.finished.then(gone, gone);
}

/**
 * Where the cover belongs on the page, from the layout.
 *
 * Not from where it is on screen: for the first half second it is on its way from
 * the crate, and records measured off that were dealt out from the shelf.
 */
function coverPlace(cover: HTMLElement): Box {
  const column = cover.offsetParent as HTMLElement | null;
  return {
    left: cover.offsetLeft + (column?.offsetLeft ?? 0),
    top: cover.offsetTop + (column?.offsetTop ?? 0),
    width: cover.offsetWidth,
    height: cover.offsetHeight,
  };
}

/** Where a box is, measured from another's corner. */
function within(box: DOMRect, outer: DOMRect): Box {
  return { left: box.left - outer.left, top: box.top - outer.top, width: box.width, height: box.height };
}

/**
 * A crate opened: its records out of the sleeve and laid out on a page.
 *
 * Whose crate it is comes in as `source`; everything the page does with its
 * records — the flight out and back, carrying one to the deck, edit mode — is
 * the same for Spotify's playlists and Groovium's.
 */
export function CrateLayer({ source, origin, onClose }: CrateLayerProps) {
  const t = useT();
  const { tracks, loading, cursor, error, editing, editCapped, writeError, spotify } = source;
  const {
    more: moreTracks,
    setEditing,
    clearWriteError,
    takeOut: takeOutOf,
    move: moveRecord,
    play,
    deleteCrate: deleteOwn,
    rename,
    setCover,
  } = source;
  /** Whether the pencil opens anything: Spotify's details, or a Groovium playlist's. */
  const hasDetails = spotify !== undefined || rename !== undefined;
  const setCrateDetails = useSpotifyPlaylistsStore((s) => s.setCrateDetails);
  const deleteCrate = useSpotifyPlaylistsStore((s) => s.deleteCrate);
  const setCrateCover = useSpotifyPlaylistsStore((s) => s.setCrateCover);

  /** The ⋯ menu, or one of the sheets it opens. One at a time. */
  const [surface, setSurface] = useState<'details' | 'remove' | null>(null);
  /**
   * The picture chosen for a new cover, while its square is being chosen.
   *
   * Not a `surface`: the crop opens over the details sheet, which stays open
   * underneath with whatever was typed in it, and is where it returns to.
   */
  const [coverImage, setCoverImage] = useState<string | null>(null);
  /** Why a picture could not be used, said in the details sheet. Nothing was sent. */
  const [coverNotice, setCoverNotice] = useState<string | null>(null);
  /** A colour from the cover, for the wash behind it. */
  const [tint, setTint] = useState<string | null>(null);
  const tintFrom = source.coverUrl ?? spotify?.coverArtUrl ?? tracks[0]?.coverArtUrl;
  useEffect(() => {
    if (!tintFrom) return;
    let alive = true;
    void readCover(tintFrom).then((seen) => {
      if (alive && seen.read && seen.palette) setTint(seen.palette.accent);
    });
    return () => {
      alive = false;
    };
  }, [tintFrom]);

  /**
   * The order shown while a record is held, as indices into `tracks`.
   *
   * Null when nothing is held. The store is only told once the record is let
   * go — one move, not one per slot it passed over on the way.
   */
  const [order, setOrder] = useState<number[] | null>(null);
  /** The record being held, by key, which the settling animation leaves alone. */
  const held = useRef<string | null>(null);
  /** Where each record was laid out last time, by key, for the settling animation. */
  const laidOut = useRef(new Map<string, { x: number; y: number }>());
  const gridInnerRef = useRef<HTMLDivElement | null>(null);

  const keys = useMemo(() => recordKeys(tracks.map((track) => track.id)), [tracks]);

  /**
   * What is on the deck, so its sleeve here can be empty.
   *
   * The id and not the track: this re-renders every record in the crate, and a
   * new object identity for the same song would do it for nothing.
   */
  const onDeck = usePlayerStore((s) => s.currentTrack?.id ?? null);
  const sounding = usePlayerStore((s) => s.playbackState === 'PLAYING');
  const { flyToPlatter, platterEl } = useDiscFlight();
  /**
   * The deck's own carry gesture, borrowed.
   *
   * A record taken out of a sleeve is picked up, held and set down by exactly
   * the code that takes one off the platter — the same shrink into the hand,
   * the same tempo, the same clone in the same layer. There was briefly a
   * second, simpler drag written here, and it looked like a different app.
   */
  const { grab, moveTo, release, cancel } = useDiscHold();
  /** The record in the hand, so its sleeve here is empty while it is out. */
  const inHand = useCarriedTrack();
  /**
   * A record set down on the deck, until the deck admits to having it.
   *
   * The hand lets go the instant the record lands, and a Spotify track is not
   * `currentTrack` until the provider has started it — routinely a second
   * later. In that gap the sleeve believed its record was back, showed it, and
   * hid it again the moment playback began. This holds the
   * sleeve empty across the gap, and lets go if the track never starts, which
   * is the one case where the record really should come back.
   */
  const [handedOver, setHandedOver] = useState<string | null>(null);
  const deliver = useCallback(
    (taken: TrackMetadata) => {
      setHandedOver(taken.id);
      const done = () => setHandedOver((id) => (id === taken.id ? null : id));
      void play(taken, Math.max(0, tracks.indexOf(taken))).then(done, done);
    },
    [play, tracks],
  );

  /**
   * Pick a record up off its sleeve.
   *
   * Nothing happens until the pointer has actually travelled: a press that
   * does not move is a click, and lifting the record on `pointerdown` would
   * make every click look like a fumble.
   *
   * The record lies on top of its sleeve, so it is simply lifted from where it
   * is — the same as on the spotlight shelves — and put back the same way.
   *
   * The listeners go on the window rather than on the card. Pointer capture
   * would do as well for the moving, but where the record is set down is in
   * the other half of the window, and the card is not involved in that.
   */
  const carry = useCallback(
    (track: TrackMetadata, down: React.PointerEvent, sleeve: Sleeve) => {
      const homeEl = sleeve.disc;
      if (down.button !== 0 || !homeEl) return;
      const from = { x: down.clientX, y: down.clientY };
      let holding = false;

      const move = (e: PointerEvent) => {
        const at = { x: e.clientX, y: e.clientY };
        if (holding) {
          moveTo(at.x, at.y);
          return;
        }
        if (Math.hypot(at.x - from.x, at.y - from.y) < DRAG_THRESHOLD) return;
        holding = true;
        // The card that was pressed is told, so the `click` still to come from
        // this same press knows it was a drag and does not also play the track.
        sleeve.lifted();
        grab({
          track,
          homeEl,
          // A record is smaller here than on the deck and the hand draws it at
          // the deck's size, so it starts scaled to the card and grows from
          // there — rather than jumping to full size.
          homeSize: homeEl.getBoundingClientRect().width,
          pointer: at,
          visiting: { deckEl: platterEl(), onDelivered: deliver },
        });
      };

      const drop = (e: PointerEvent) => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', drop);
        window.removeEventListener('pointercancel', drop);
        if (!holding) return;
        if (e.type === 'pointerup') {
          moveTo(e.clientX, e.clientY);
          release();
        } else {
          cancel();
        }
      };

      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', drop);
      window.addEventListener('pointercancel', drop);
    },
    [cancel, deliver, grab, moveTo, platterEl, release],
  );

  const layerRef = useRef<HTMLDivElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const pageRef = useRef<HTMLDivElement | null>(null);
  const coverRef = useRef<HTMLDivElement | null>(null);
  const flyingRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  /** Whether the page has begun to open. */
  const opened = useRef(false);
  /** Latched, so a second Escape or a double click cannot start a second close. */
  const shutting = useRef(false);
  /** How many records have already been played in; the rest are new. */
  const unpacked = useRef(0);
  const [closing, setClosing] = useState(false);

  /**
   * Put the records back in the cover, then let the page go.
   *
   * The records fly back one after another, last row first, and as the last of them
   * gets there the page shrinks into the crate it came from and the cover goes with
   * it. The state is only here to stop anything being pressed while it runs. It never
   * blocks the close: with motion turned down the layer goes immediately.
   */
  const requestClose = useCallback((after?: () => void) => {
    if (shutting.current) return;
    shutting.current = true;
    const finish = () => {
      onClose();
      after?.();
    };

    const grid = gridRef.current;
    const layer = layerRef.current;
    const page = pageRef.current;
    const bubble = bubbleRef.current;
    const cover = coverRef.current;
    const flying = flyingRef.current;
    if (!grid || !layer || !page || !bubble || !cover || !flying || prefersReducedMotion()) {
      finish();
      return;
    }

    // A close straight after opening turns the page round rather than letting its
    // entrance finish on top of the exit.
    for (const running of layer.getAnimations({ subtree: true })) {
      if (!(running instanceof CSSAnimation) && !(running instanceof CSSTransition)) running.cancel();
    }
    flying.replaceChildren();
    setClosing(true);

    // Only what can be seen. Below the fold a record may not have been laid out
    // at all, and animating a hundred of them off screen is work nobody watches.
    const view = grid.getBoundingClientRect();
    const seen = [...grid.querySelectorAll<HTMLElement>('[data-record]')].filter((el) => {
      const box = el.getBoundingClientRect();
      return box.bottom > view.top && box.top < view.bottom;
    });
    const going = seen.slice(0, STAGGERED).reverse();
    const pageBox = page.getBoundingClientRect();
    const mouth = mouthOf(coverPlace(cover));

    for (const el of seen.slice(STAGGERED)) {
      el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, fill: 'forwards' });
    }
    for (const [i, el] of going.entries()) {
      const delay = i * RETURN_STAGGER_MS;
      const sleeve = el.querySelector<HTMLElement>('[data-sleeve]');
      if (sleeve) {
        const box = within(sleeve.getBoundingClientRect(), pageBox);
        // The flight out, slowing down, is gathering speed when it is run backwards.
        flyRecord(el, flying, backwards(flightFrames(mouth, { x: box.left, y: box.top })), {
          duration: RETURN_MS,
          delay,
          easing: 'linear',
        });
      }
      el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, delay, fill: 'forwards' });
    }
    for (const el of page.querySelectorAll<HTMLElement>('[data-crate-rise], [data-crate-tint]')) {
      el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, fill: 'forwards' });
    }

    // The page waits for the last record and then goes. Going any earlier would
    // take the flight with it, and the flight is the whole point.
    const last = going.length * RETURN_STAGGER_MS + RETURN_MS;
    const shrink = { duration: SHRINK_MS, delay: Math.max(0, last - SHRINK_OVERLAP_MS), easing: EASING, fill: 'forwards' } as const;
    const layerBox = layer.getBoundingClientRect();
    const crate = { left: origin.x - layerBox.left, top: origin.y - layerBox.top, width: origin.width, height: origin.height };
    const to = ontoCrate(cover, origin);
    if (to) cover.animate([{ transform: 'none' }, { transform: to }], shrink);
    const out = bubble.animate(backwards(bubbleFrames(crate, within(bubble.getBoundingClientRect(), layerBox))), shrink);
    // Either way — finished or cancelled by an unmount — the crate closes.
    out.finished.then(finish, finish);
  }, [onClose, origin]);

  /**
   * The details sheet's "Change cover": the file dialog, then the crop.
   */
  const chooseCover = useCallback(() => {
    setCoverNotice(null);
    pickCoverImage().then(
      (picked) => {
        if (picked) setCoverImage(picked);
      },
      (failure: CoverPickFailure) => setCoverNotice(t(COVER_FAILURES[failure])),
    );
  }, [t]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Capture phase and the immediate variant, as every other surface here
      // does: the shell listens on `window` too, and only this stops the one
      // press closing two things.
      e.stopImmediatePropagation();
      // The topmost thing, one press at a time: the crop or the removal
      // question, then the details under them, then edit mode, and only then
      // the crate. The sheets do not listen themselves — registered after this
      // one, they would never hear the key.
      if (coverImage) {
        setCoverImage(null);
        return;
      }
      if (surface === 'remove') {
        // Spotify's removal is asked from its details; a Groovium crate's is
        // asked straight from the header.
        setSurface(hasDetails ? 'details' : null);
        return;
      }
      if (surface) {
        setSurface(null);
        setCoverNotice(null);
        return;
      }
      if (editing) {
        void setEditing(false);
        return;
      }
      requestClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [requestClose, surface, coverImage, editing, setEditing, hasDetails]);

  const columnRef = useRef<HTMLDivElement | null>(null);
  const coverInset = useCoverInset(columnRef, coverRef);

  // Opening. A layout effect so the first frame painted is already the start of
  // it, never the finished page followed by a jump back.
  useLayoutEffect(() => {
    // Once. React runs this twice in development, and the second time everything is
    // already sitting on the crate: measured there, the page and the cover were
    // told to go from the crate to the crate, and only jumped into place at the end.
    if (opened.current) return;
    opened.current = true;
    const layer = layerRef.current;
    const page = pageRef.current;
    const bubble = bubbleRef.current;
    const cover = coverRef.current;
    if (!layer || !page || !bubble || !cover || prefersReducedMotion()) return;

    const layerBox = layer.getBoundingClientRect();
    const crate = { left: origin.x - layerBox.left, top: origin.y - layerBox.top, width: origin.width, height: origin.height };
    bubble.animate(bubbleFrames(crate, within(bubble.getBoundingClientRect(), layerBox)), {
      duration: OPEN_MS,
      easing: OPEN_EASING,
    });
    const from = ontoCrate(cover, origin);
    if (from) {
      cover.animate([{ transform: from }, { transform: 'none' }], { duration: OPEN_MS, easing: OPEN_EASING });
    }
    for (const [i, el] of [...page.querySelectorAll<HTMLElement>('[data-crate-rise]')].entries()) {
      el.animate(
        [
          { opacity: 0, transform: 'translateY(8px)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: RISE_MS, delay: RISE_DELAY_MS + i * RISE_STAGGER_MS, easing: EASING, fill: 'backwards' },
      );
    }
    // Once, for the page arriving. The crate it came from does not move while it
    // is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The unpacking. A layout effect so the first frame is never the finished list:
  // by the time anything is painted the rows are hidden, waiting for their records.
  useLayoutEffect(() => {
    const grid = gridRef.current;
    const page = pageRef.current;
    const cover = coverRef.current;
    const flying = flyingRef.current;
    if (!grid || !page || !cover || !flying || prefersReducedMotion() || shutting.current) return;

    const rows = [...grid.querySelectorAll<HTMLElement>('[data-record]')];
    // Only ever the first lot to arrive. A second page appended to the list is
    // below the fold, and must not send the first back into the crate.
    const first = unpacked.current === 0;
    unpacked.current = rows.length;
    // Not while editing. Edit mode reads the rest of the crate at once, and up to
    // three hundred records out of a sleeve together is the window stopping.
    if (editing || !first || rows.length === 0) return;

    const view = grid.getBoundingClientRect();
    const seen = rows.filter((el) => el.getBoundingClientRect().top < view.bottom);
    const pageBox = page.getBoundingClientRect();
    const place = coverPlace(cover);
    const mouth = mouthOf(place);
    // How far on the cover is, from its own animation, as that is what these keep
    // step with. A playlist that took a while to arrive finds it already there.
    const journey = cover.getAnimations()[0];
    const elapsed = journey ? Number(journey.currentTime ?? 0) : Infinity;
    const from = Math.max(0, FLIGHTS_FROM_MS - elapsed);
    const crate = { left: origin.x - pageBox.left, top: origin.y - pageBox.top, width: origin.width, height: origin.height };
    const riding = journey
      ? { frames: coverDriftFrames(crate, place), timing: { duration: OPEN_MS, delay: -elapsed, easing: OPEN_EASING } }
      : undefined;

    for (const [i, el] of seen.slice(0, STAGGERED).entries()) {
      const sleeve = el.querySelector<HTMLElement>('[data-sleeve]');
      if (!sleeve) continue;
      const delay = from + i * STAGGER_MS;
      const box = within(sleeve.getBoundingClientRect(), pageBox);
      flyRecord(
        el,
        flying,
        flightFrames(mouth, { x: box.left, y: box.top }),
        { duration: FLIGHT_MS, delay, easing: 'linear' },
        riding,
      );
      el.animate(
        [
          { opacity: 0, transform: 'translateX(14px)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: ROW_MS, delay: delay + ROW_AFTER_MS, easing: 'ease-out', fill: 'backwards' },
      );
    }
    for (const el of seen.slice(STAGGERED)) {
      el.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: ROW_MS,
        delay: from + STAGGERED * STAGGER_MS,
        easing: 'ease-out',
        fill: 'backwards',
      });
    }
  }, [tracks, editing, origin]);

  /**
   * Records sliding to where they now are, in edit mode.
   *
   * After a move, a removal, or a record held over a new slot, every record
   * whose place changed animates there from where it was. Positions are taken
   * from `offsetLeft`/`offsetTop`, which are the layout and ignore both the
   * animation's own transforms and the crate's scroll.
   */
  useLayoutEffect(() => {
    const inner = gridInnerRef.current;
    if (!inner || !editing) {
      laidOut.current.clear();
      return;
    }
    const reduced = prefersReducedMotion();
    for (const el of inner.querySelectorAll<HTMLElement>('[data-key]')) {
      const key = el.dataset.key ?? '';
      const now = { x: el.offsetLeft, y: el.offsetTop };
      const was = laidOut.current.get(key);
      laidOut.current.set(key, now);
      if (key === held.current || !was || reduced) continue;
      if (was.x === now.x && was.y === now.y) continue;
      el.animate(
        [{ transform: `translate(${was.x - now.x}px, ${was.y - now.y}px)` }, { transform: 'none' }],
        { duration: MAKE_ROOM_MS, easing: EASING },
      );
    }
  });

  /**
   * Hold a record in edit mode and move it to a new place.
   *
   * The card follows the pointer from where it was grabbed, the others make
   * room as it passes over their slots, and letting go sends one move. Near the
   * top or bottom of the crate it scrolls, so a record can be taken past what
   * is on screen. Nothing happens until the pointer has travelled, so a press
   * that does not move is only a press.
   */
  const reorder = useCallback(
    (down: React.PointerEvent, from: number, key: string, card: HTMLElement) => {
      const inner = gridInnerRef.current;
      const scroller = gridRef.current;
      // Not in a crate whose order cannot be changed.
      if (!moveRecord || down.button !== 0 || !inner || !scroller || loading) return;

      const count = tracks.length;
      const start = { x: down.clientX, y: down.clientY };
      const grabbedAt = {
        x: down.clientX - card.getBoundingClientRect().left,
        y: down.clientY - card.getBoundingClientRect().top,
      };
      const geometry = gridGeometry(
        { width: card.offsetWidth, height: card.offsetHeight },
        inner.clientWidth,
        ROW_GAP,
      );
      let pointer = start;
      let dragging = false;
      let to = from;
      let frame = 0;

      /** Where the card is drawn, relative to its slot, and the scroll near the edges. */
      const follow = () => {
        frame = requestAnimationFrame(follow);
        const edges = scroller.getBoundingClientRect();
        if (pointer.y < edges.top + EDGE_PX) scroller.scrollTop -= EDGE_STEP_PX;
        else if (pointer.y > edges.bottom - EDGE_PX) scroller.scrollTop += EDGE_STEP_PX;

        const box = inner.getBoundingClientRect();
        const inGrid = { x: pointer.x - box.left, y: pointer.y - box.top };
        const next = slotAt(inGrid, geometry, count);
        if (next !== to) {
          to = next;
          setOrder(previewOrder(count, from, to));
        }
        const dy = inGrid.y - grabbedAt.y - card.offsetTop;
        card.style.transform = `translate(0px, ${dy}px) scale(1.02)`;
      };

      const move = (e: PointerEvent) => {
        pointer = { x: e.clientX, y: e.clientY };
        if (dragging || Math.hypot(pointer.x - start.x, pointer.y - start.y) < DRAG_THRESHOLD) return;
        dragging = true;
        held.current = key;
        card.classList.add('groove-held');
        frame = requestAnimationFrame(follow);
      };

      const end = (commit: boolean) => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', cancelled);
        cancelAnimationFrame(frame);
        if (!dragging) return;

        // Settle from where it was let go of, not from its old slot: the card
        // is drawn at its slot plus the drag, so that is where it starts from.
        const match = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(card.style.transform);
        const offset = match ? { x: Number(match[1]), y: Number(match[2]) } : { x: 0, y: 0 };
        laidOut.current.set(key, { x: card.offsetLeft + offset.x, y: card.offsetTop + offset.y });
        card.style.transform = '';
        card.classList.remove('groove-held');
        held.current = null;

        setOrder(null);
        if (commit && to !== from) void moveRecord(from, to);
      };
      const up = () => end(true);
      const cancelled = () => end(false);

      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', cancelled);
    },
    [loading, moveRecord, tracks.length],
  );

  /** Take a record out of the playlist: it leaves, then the others close up. */
  const takeOut = useCallback(
    async (track: TrackMetadata, index: number, card: HTMLElement | null) => {
      if (card && !prefersReducedMotion()) {
        await card
          .animate(
            [
              { opacity: 1, transform: 'scale(1)' },
              { opacity: 0, transform: 'scale(0.85)' },
            ],
            { duration: REMOVE_MS, easing: 'ease-in', fill: 'forwards' },
          )
          .finished.catch(() => undefined);
      }
      void takeOutOf(track, index);
    },
    [takeOutOf],
  );

  const sentinel = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const foot = sentinel.current;
    // Nothing more is wanted from Spotify once this is on its way out.
    if (!foot || !cursor || closing) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void moreTracks();
      },
      { rootMargin: '200px' },
    );
    observer.observe(foot);
    return () => observer.disconnect();
  }, [cursor, moreTracks, closing]);

  const coverUrl = source.coverUrl ?? spotify?.coverArtUrl ?? tracks[0]?.coverArtUrl;
  const length = cursor === null && !loading && tracks.length > 0 ? minutesOf(tracks) : null;
  const lengthWords =
    length === null
      ? null
      : length >= 60
        ? t('crate.hours', hoursAndMinutes(length))
        : t('crate.minutes', { minutes: length });

  return (
    <div
      ref={layerRef}
      role="dialog"
      aria-label={source.name}
      // The whole drawer, and only the drawer: rendered as its child, which is the
      // point. The deck beside it stays visible and reachable, because a record is
      // meant to be dragged from here onto it. `z-10` inside the drawer's own stacking
      // context: over everything else in the drawer, under a record in the air.
      className={`absolute inset-0 z-10 ${closing ? 'pointer-events-none' : ''}`}
    >
      {/* The page's ground, on its own, as it is the part that swells. What is on it
          stays where it will end up, and comes up once this has got there. */}
      <div
        ref={bubbleRef}
        aria-hidden="true"
        className="absolute inset-x-2 top-0 bottom-2 rounded-[24px] bg-gradient-to-b from-shell-700 to-shell-900 shadow-[0_10px_30px_rgba(0,0,0,.55),inset_0_1px_0_rgba(255,255,255,.07)]"
      />
      <div ref={pageRef} className="absolute inset-x-2 top-0 bottom-2 flex overflow-hidden rounded-[24px]">
        {/* The cover as far in from the card's left edge as it is from its top — see
            `useCoverInset` — so the two corners sit one inside the other; on its
            right, room for the record to show beside it. Everything under it is
            centred on it. */}
        <div
          ref={columnRef}
          className="relative flex shrink-0 flex-col items-center py-3 pr-[46px]"
          // Centred, unless the window is too short for all of it: then from the
          // top, so it is the foot that runs out of room and never the cover.
          style={{ width: COVER_PX + RECORD_ROOM_PX + coverInset, paddingLeft: coverInset, justifyContent: 'safe center' }}
        >
          {tint && (
            // Wider than its column and fading out across it, so that it has no edge.
            <div
              aria-hidden="true"
              data-crate-tint
              className="groove-crate-tint pointer-events-none absolute inset-y-0 left-0 w-[340px]"
              style={{ background: `linear-gradient(165deg, color-mix(in srgb, ${tint} 42%, transparent), transparent 72%)` }}
            />
          )}
          <div ref={coverRef} className="relative h-[190px] w-[190px] shrink-0">
            <span aria-hidden="true" className="absolute top-[4%] right-0 translate-x-[26%]">
              <VinylDisc size={175} coverArtUrl={coverUrl} />
            </span>
            <span className="absolute inset-0 overflow-hidden rounded-md bg-shell-900 shadow-[0_3px_8px_rgba(0,0,0,.45)]">
              {coverUrl && (
                <img
                  src={coverUrl}
                  crossOrigin="anonymous"
                  alt=""
                  draggable={false}
                  className="h-full w-full object-cover"
                />
              )}
            </span>
          </div>
          <div data-crate-rise className="relative mt-4 flex w-full min-w-0 flex-col items-center text-center">
            <CrateTitle name={source.name} />
            <div className="mt-2 w-full text-meta leading-normal text-cream-400">
              {spotify?.ownerName && <p className="truncate">{spotify.ownerName}</p>}
              <p className="truncate">
                {[t('spotify.trackCount', { count: source.trackCount }), lengthWords].filter(Boolean).join(' · ')}
              </p>
            </div>
            {/* Kept in place while editing, unseen, so that the block stays centred
                where it was and the cover does not jump. */}
            <div className={`mt-5 flex w-[132px] flex-col gap-3 ${editing ? 'invisible' : ''}`}>
              <button
                type="button"
                disabled={tracks.length === 0}
                onClick={() => void source.playAll()}
                className="flex h-9 items-center justify-center gap-1.5 rounded-full bg-brass-500 text-[13px] font-medium text-shell-900 transition-transform hover:scale-[1.03] active:scale-[.98] disabled:opacity-50"
              >
                <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" aria-hidden="true" fill="currentColor">
                  <path d="M4 2.6v10.8c0 .5.5.8.9.5l8.4-5.4c.4-.2.4-.8 0-1L4.9 2.1c-.4-.3-.9 0-.9.5z" />
                </svg>
                {t('transport.play')}
              </button>
              <div className="flex items-center justify-center gap-3">
                {source.albumUri && <SaveAlbum uri={source.albumUri} />}
                <button
                  type="button"
                  aria-label={t('transport.shuffle')}
                  title={t('transport.shuffle')}
                  disabled={tracks.length === 0}
                  onClick={() => void source.playAll(true)}
                  className="flex h-9 w-9 items-center justify-center rounded-full bg-shell-700 text-cream-200 transition-colors hover:bg-shell-600 hover:text-cream-50 disabled:opacity-50"
                >
                  <svg
                    viewBox="0 0 16 16"
                    className="h-3.5 w-3.5"
                    aria-hidden="true"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M2 4.5h2.3c1 0 1.900.5 2.400 1.300l2.600 4.400c.5.800 1.400 1.300 2.400 1.300H14M2 11.500h2.300c1 0 1.900-.5 2.400-1.300M9.300 5.800c.5-.8 1.400-1.300 2.400-1.300H14M12.200 2.700L14 4.500l-1.800 1.800M12.200 9.700l1.800 1.800-1.800 1.800" />
                  </svg>
                </button>
                {hasDetails && (
                  <SideTool label={t('spotify.details')} onPress={() => setSurface('details')}>
                    {/* A pencil: the playlist itself — name, cover, description. */}
                    <path d="M8.6 1.9l1.5 1.5-6 6-2 .5.5-2z" />
                    <path d="M7.5 3l1.5 1.5" />
                  </SideTool>
                )}
                {!source.readOnly && (
                  <SideTool
                    label={t('spotify.editSongs')}
                    onPress={() => {
                      clearWriteError();
                      void setEditing(true);
                    }}
                  >
                    {/* A list with arrows: the songs in it, moved and taken out. */}
                    <path d="M1.5 3h5M1.5 6h5M1.5 9h3.5" />
                    <path d="M9.5 2v7.5M8 8l1.5 1.5L11 8" />
                  </SideTool>
                )}
                {deleteOwn && !hasDetails && (
                  <SideTool label={t('playlists.deleteTitle')} onPress={() => setSurface('remove')}>
                    {/* A bin: the playlist, not the songs in it. */}
                    <path d="M2 3.5h8M4.5 3.5V2.3h3v1.2M3.2 3.5l.6 6.2h4.4l.6-6.2" />
                  </SideTool>
                )}
              </div>
            </div>
          </div>
        </div>

        <div
          className="relative flex min-w-0 flex-1 flex-col"
          style={
            {
              // The same in every mode, so that nothing moves when editing starts.
              '--crate-number': `${
                Math.max(2, String(Math.max(source.trackCount, tracks.length)).length) * NUMBER_DIGIT_PX
              }px`,
            } as React.CSSProperties
          }
        >
          <div data-crate-rise className="flex h-11 shrink-0 items-center justify-end gap-1 pr-3.5 pl-1">
            {editing ? (
              <>
                {/* The note about a long playlist goes under the heading, in the room
                    the header has anyway, rather than as a line pushing the rows down. */}
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-meta text-cream-400">{t('spotify.editSongs')}</span>
                  {editCapped && (
                    <span className="truncate text-label text-cream-400/70" title={t('spotify.editCapped')}>
                      {t('spotify.editCapped')}
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  onClick={() => void setEditing(false)}
                  className="shrink-0 rounded-full bg-brass-600 px-3 py-1 text-label font-medium tracking-wide text-on-accent uppercase transition-colors hover:bg-brass-500"
                >
                  {t('spotify.done')}
                </button>
              </>
            ) : (
              <HeaderIcon label={t('common.close')} onPress={() => requestClose()}>
                <path d="M2 2l8 8M10 2l-8 8" />
              </HeaderIcon>
            )}
          </div>

          {error && (
            <p className="mr-3 mb-1 shrink-0 rounded bg-red-950/70 px-2 py-1.5 text-meta leading-snug text-red-200">
              {error}
            </p>
          )}
          {/* Why the last change did not happen. It has already been undone on
              screen; this says so, and goes when dismissed or when editing starts
              again. */}
          {writeError && (
            <div className="mr-3 mb-1 flex shrink-0 items-start gap-2 rounded bg-red-950/70 px-2 py-1.5">
              <p className="min-w-0 flex-1 text-meta leading-snug text-red-200">{writeError}</p>
              <button
                type="button"
                aria-label={t('common.dismiss')}
                onClick={clearWriteError}
                className="shrink-0 text-red-200/70 transition-colors hover:text-red-100"
              >
                <svg viewBox="0 0 10 10" className="h-2.5 w-2.5" aria-hidden="true">
                  <path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          )}

          {/* Scrolling, with nothing to scroll, to leave room for a scrollbar as the
              list below does: otherwise its columns are further right than the rows'. */}
          <div data-crate-rise className="mr-1 ml-2 shrink-0 overflow-y-scroll">
          <div
            className={`grid ${ROW_COLUMNS} gap-2.5 border-b border-cream-50/[.08] pr-3 pb-1.5 pl-1.5 text-label text-cream-400`}
          >
            <span className="text-right">#</span>
            <span />
            <span>{t('crate.song')}</span>
            <span className="text-right" title={t('crate.length')}>
              <svg
                viewBox="0 0 12 12"
                role="img"
                aria-label={t('crate.length')}
                className="ml-auto h-3 w-3"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.1"
                strokeLinecap="round"
              >
                <circle cx="6" cy="6" r="4.5" />
                <path d="M6 3.5V6l1.6 1" />
              </svg>
            </span>
          </div>
          </div>

          <div ref={gridRef} className="groove-drawer-list min-h-0 flex-1 overflow-x-hidden overflow-y-scroll pt-1 pr-1 pb-5 pl-2">
            <div
              ref={gridInnerRef}
              // Positioned, so each row's `offsetLeft` and `offsetTop` are measured
              // from here — the list's content, which scrolls with the rows.
              className="relative flex flex-col gap-0.5"
            >
              {(order ?? tracks.map((_, at) => at)).map((index, place) => {
                const track = tracks[index];
                const key = keys[index];
                if (!track || !key) return null;
                return (
                  <Record
                    key={key}
                    recordKey={key}
                    track={track}
                    number={place + 1}
                    editing={editing}
                    onReorder={(down, card) => reorder(down, index, key, card)}
                    onTakeOut={(card) => void takeOut(track, index, card)}
                    onDeck={track.id === onDeck}
                    sounding={sounding}
                    absent={track.id === onDeck || track.id === handedOver || track.id === inHand}
                    onCarry={carry}
                    onPlay={(disc) => {
                      flyToPlatter(disc, track);
                      deliver(track);
                    }}
                  />
                );
              })}
            </div>
            <div ref={sentinel} aria-hidden="true" className="h-px" />
            {loading && (
              <p className="py-2 text-center text-meta text-cream-400/70">{t('spotify.loadingPlaylists')}</p>
            )}
          </div>
        </div>

      {/* Under the removal question too, so Cancel there comes back to it
          with nothing lost. */}
      <SheetPresence show={rename !== undefined && !spotify && surface !== null}>
        {rename && !spotify && surface && (
          <ListDetailsSheet
            name={source.name}
            coverUrl={source.coverUrl}
            onRemove={() => setSurface('remove')}
            {...(isTauri() && setCover && { onCover: chooseCover })}
            coverProblem={coverNotice}
            onClose={() => {
              setSurface(null);
              setCoverNotice(null);
            }}
            onSave={(name) => {
              setSurface(null);
              setCoverNotice(null);
              void rename(name);
            }}
          />
        )}
      </SheetPresence>
      <SheetPresence show={spotify !== undefined && surface !== null}>
        {spotify && surface && (
          <DetailsSheet
            playlist={spotify}
            onRemove={() => setSurface('remove')}
            {...(isTauri() && { onCover: chooseCover })}
            coverProblem={coverNotice}
            onClose={() => {
              setSurface(null);
              setCoverNotice(null);
            }}
            onSave={(details) => {
              setSurface(null);
              setCoverNotice(null);
              void setCrateDetails(spotify.id, details);
            }}
          />
        )}
      </SheetPresence>
      {/* Over the details sheet, and back to it: the new cover shows there at
          once, beside whatever else is being changed. */}
      <SheetPresence show={hasDetails && surface === 'details' && coverImage !== null}>
        {hasDetails && surface === 'details' && coverImage && (
          <CoverCrop
            image={coverImage}
            onClose={() => setCoverImage(null)}
            onFailed={(message) => {
              setCoverImage(null);
              setCoverNotice(message);
            }}
            onUpload={(base64, preview) => {
              setCoverImage(null);
              if (spotify) void setCrateCover(spotify.id, base64, preview);
              else void setCover?.(base64);
            }}
          />
        )}
      </SheetPresence>
      <SheetPresence show={surface === 'remove'}>
        {surface === 'remove' && (
          <RemoveSheet
            label={spotify ? t('spotify.removeFromLibrary') : t('playlists.deleteTitle')}
            title={
              spotify
                ? t('spotify.removeConfirmTitle', { name: source.name })
                : t('library.deleteListTitle', { name: source.name })
            }
            body={spotify ? t('spotify.removeConfirmBody') : t('library.deleteListBody')}
            onClose={() => setSurface(hasDetails ? 'details' : null)}
            onRemove={() => {
              setSurface(null);
              // The records go back into the crate first, and only then does the
              // crate leave the shelf. Removing it at once would unmount this
              // layer mid-thought, with nothing to show where it went.
              requestClose(() => {
                if (spotify) void deleteCrate(spotify.id);
                else void deleteOwn?.();
              });
            }}
          />
        )}
      </SheetPresence>
      <div ref={flyingRef} aria-hidden="true" className="pointer-events-none absolute inset-0 z-20" />
      </div>
    </div>
  );
}

/** The cover on the page, and the room beside it for its record to show. */
const COVER_PX = 190;
const RECORD_ROOM_PX = 46;
/** How far in from the card's left edge the cover may go, at the least and the most. */
const COVER_INSET_MIN_PX = 10;
const COVER_INSET_MAX_PX = 24;

/**
 * How far the cover sits in from the card's left edge: as far as it sits down from
 * its top, so that its corner and the card's are one inside the other.
 *
 * The block under the cover is centred in the height, so how far down that is
 * depends on the window; it is measured, and again when the page changes height.
 * From the layout, which the cover's entrance does not move. Within bounds: a
 * cover against the edge, or a long way from it in a tall window, is not aligned
 * with anything.
 */
function useCoverInset(
  columnRef: React.RefObject<HTMLDivElement | null>,
  coverRef: React.RefObject<HTMLDivElement | null>,
): number {
  const [inset, setInset] = useState(COVER_INSET_MAX_PX);
  useLayoutEffect(() => {
    const column = columnRef.current;
    const cover = coverRef.current;
    if (!column || !cover) return;
    const measure = () => {
      const down = cover.offsetTop;
      setInset(Math.round(Math.min(COVER_INSET_MAX_PX, Math.max(COVER_INSET_MIN_PX, down))));
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(column);
    return () => watch.disconnect();
  }, [columnRef, coverRef]);
  return inset;
}

/**
 * The playlist's name, as large as it can be and still fit — see `fitTitle.ts`.
 *
 * Measured before it is painted, so it never shows at a size it does not keep,
 * and again if its column changes width or the font arrives late.
 */
function CrateTitle({ name }: { name: string }) {
  const ref = useRef<HTMLHeadingElement | null>(null);

  useLayoutEffect(() => {
    const title = ref.current;
    if (!title) return;
    let measuredAt = -1;
    const fit = (force = false) => {
      const room = title.clientWidth;
      if (room === 0 || (!force && room === measuredAt)) return;
      measuredAt = room;
      title.dataset.lines = '1';
      title.style.fontSize = `${TITLE_MAX_PX}px`;
      const one = oneLineSize(title.scrollWidth, room);
      if (one !== null) {
        title.style.fontSize = `${one}px`;
        return;
      }
      title.dataset.lines = '2';
      for (const size of twoLineSizes()) {
        title.style.fontSize = `${size}px`;
        const lines = Math.round(title.scrollHeight / (size * TITLE_LEADING));
        if (lines <= 2 && title.scrollWidth <= room) return;
      }
      // A name that will not go into two lines even at the least size is cut short.
      title.dataset.lines = 'cut';
    };
    fit(true);
    // Width only: the fitting changes the height, and answering that would go round.
    const watch = new ResizeObserver(() => fit());
    watch.observe(title);
    void document.fonts?.ready.then(() => fit(true));
    return () => watch.disconnect();
  }, [name]);

  // Always the room two lines take, the name in the middle of it: a long name
  // and a short one leave the cover where it is.
  return (
    <div className="flex w-full items-center" style={{ height: TITLE_ROOM_PX }}>
      <h2
        ref={ref}
        title={name}
        className="groove-crate-title w-full font-medium text-cream-50"
        style={{ lineHeight: TITLE_LEADING, fontSize: TITLE_MAX_PX }}
      >
        {name}
      </h2>
    </div>
  );
}

/** A round button beside Play, for what is done to the playlist itself. */
function SideTool({
  label,
  onPress,
  children,
}: {
  label: string;
  onPress: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onPress}
      className="flex h-9 w-9 items-center justify-center rounded-full bg-shell-700 text-cream-200 transition-colors hover:bg-shell-600 hover:text-cream-50"
    >
      <svg
        viewBox="0 0 12 12"
        className="h-3.5 w-3.5"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {children}
      </svg>
    </button>
  );
}

/** A small round button in the crate's header, drawn with a 12px stroke icon. */
function HeaderIcon({
  label,
  onPress,
  children,
}: {
  label: string;
  onPress: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onPress}
      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-cream-400 transition-colors hover:bg-shell-600 hover:text-cream-50"
    >
      <svg
        viewBox="0 0 12 12"
        className="h-3 w-3"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {children}
      </svg>
    </button>
  );
}

/**
 * One song in the list: its place, its sleeve with the record showing at the side,
 * what it is, and how long.
 *
 * The whole row is what is pressed and carried. The record is behind the sleeve and
 * comes further out when the pointer is on the row, and it is that record which is
 * lifted to the deck, by the same code that takes one off the platter.
 */
function Record({
  track,
  recordKey,
  number,
  editing,
  onReorder,
  onTakeOut,
  onDeck,
  sounding,
  absent,
  onCarry,
  onPlay,
}: {
  track: TrackMetadata;
  /** Stable across moves, so the row is not remounted by one. */
  recordKey: string;
  /** Its place in the list, from one. */
  number: number;
  /** Edit mode: a press moves the record. Taking one out is in its menu, in every mode. */
  editing: boolean;
  onReorder: (down: React.PointerEvent, card: HTMLElement) => void;
  onTakeOut: (card: HTMLElement | null) => void;
  /** This is the song on the deck. */
  onDeck: boolean;
  /** Whether the deck is making a sound, so its bars can move. */
  sounding: boolean;
  /** The record is not on its sleeve — on the deck, or in somebody's hand. */
  absent: boolean;
  onCarry: (track: TrackMetadata, down: React.PointerEvent, sleeve: Sleeve) => void;
  onPlay: (disc: HTMLElement) => void;
}) {
  const t = useT();
  const disc = useRef<HTMLSpanElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  /** Whether the press being finished turned into a lift. */
  const lifted = useRef(false);
  /** Why Spotify will not play it here, if it will not. It can still be moved and taken out. */
  const refused = useUnplayable(track);

  return (
    <button
      ref={button}
      type="button"
      data-record
      // Not `disabled`. An empty sleeve is still worth pressing — pressing it
      // is how you find out it is empty — and a disabled button receives no
      // pointer events at all, so it could not answer.
      data-key={recordKey}
      aria-disabled={(absent || !!refused) && !editing}
      title={
        editing ? undefined : refused ? whyUnplayable(refused) : absent ? t('spotify.onDeck') : undefined
      }
      onPointerDown={(e) => {
        // The right button is for the menu: no lift, no refusal shaken at it.
        if (e.button !== 0) return;
        if (editing) {
          onReorder(e, e.currentTarget);
          return;
        }
        if (refused) {
          refuseUnplayable(e.currentTarget, refused);
          return;
        }
        if (absent) {
          refuse(e.currentTarget);
          return;
        }
        lifted.current = false;
        onCarry(track, e, {
          disc: disc.current,
          lifted: () => {
            lifted.current = true;
          },
        });
      }}
      onDragStart={(e) => e.preventDefault()}
      onContextMenu={(e) => openSongMenu(e, track, { takeOut: () => onTakeOut(button.current) })}
      onClick={() => {
        // Answered on the press already, and once is enough. A press that
        // became a lift has had its say too — the record went where it was
        // dropped, and the `click` that follows it must not send it again.
        // In edit mode a press is for moving, never for playing.
        if (editing || absent || refused || lifted.current) return;
        if (disc.current) onPlay(disc.current);
      }}
      className={`groove-record groove-crate-row group relative grid w-full shrink-0 ${ROW_COLUMNS} items-center gap-2.5 rounded-lg py-[5px] pr-3 pl-1.5 text-left transition-colors hover:bg-shell-600/40 ${
        editing ? 'cursor-grab' : ''
      }`}
    >
      <span className="flex justify-end text-meta text-cream-400 tabular-nums">
        {onDeck ? (
          <span
            aria-hidden="true"
            className={`groove-crate-bars inline-flex h-[11px] items-end gap-[1.5px] ${sounding ? 'is-sounding' : ''}`}
          >
            <i />
            <i />
            <i />
          </span>
        ) : (
          number
        )}
      </span>
      <span data-sleeve className={`relative h-9 w-9 ${refused ? UNPLAYABLE_LOOK : ''}`}>
        {/* Behind the sleeve, showing at its side. `data-disc` is what the flight to
            the platter picks up and scales, so it is the disc alone. */}
        <span
          ref={disc}
          data-disc
          // Out of the sleeve by `left`, in `styles.css`: see `.groove-crate-disc`.
          className={`groove-crate-disc absolute top-0 h-9 w-9 ${absent ? 'groove-sleeve-empty' : ''} ${
            refused ? 'groove-crate-disc-still' : ''
          }`}
        >
          <VinylDisc size={36} coverArtUrl={track.coverArtUrl} />
        </span>
        <span className="absolute inset-0 overflow-hidden rounded bg-shell-900 shadow-[0_2px_5px_rgba(0,0,0,.4)]">
          {track.coverArtUrl && (
            <img
              src={track.coverArtUrl}
              // Asked the way every cover is — see `Sleeve` in VinylDisc.
              crossOrigin="anonymous"
              alt=""
              loading="lazy"
              draggable={false}
              className="h-full w-full object-cover"
            />
          )}
        </span>
      </span>
      <span className={`flex min-w-0 flex-col ${refused ? UNPLAYABLE_LOOK : ''}`}>
        <span
          className={`truncate text-[13px] leading-tight font-medium ${onDeck ? 'text-brass-400' : 'text-cream-50'}`}
          title={track.title}
        >
          {track.title}
        </span>
        <span className="truncate text-label text-cream-400">
          {refused ? t('spotify.unplayable') : <SongArtists track={track} inside />}
        </span>
      </span>
      <span className="text-right text-label text-cream-400 tabular-nums">{formatDuration(track.duration)}</span>
    </button>
  );
}

/**
 * What a card lends out so its record can be taken from it.
 *
 * The crate drives the press — the listeners have to be on the window, because
 * where a record is put down is nowhere near the card — but only the card can
 * draw its own record out of its own sleeve, so it passes down the doing of it.
 */
interface Sleeve {
  /** The record where it sits, for measuring and for the flight to clone. */
  disc: HTMLElement | null;
  /** This press has become a lift; the click that follows is not a play. */
  lifted: () => void;
}

/**
 * An album's save, beside its shuffle: into the library, or back out of it.
 * Filled while it is saved. Asked about as the page opens.
 */
function SaveAlbum({ uri }: { uri: string }) {
  const t = useT();
  const saved = useLikes((s) => s.saved[uri] === true);
  useEffect(() => {
    void learnLiked([uri]);
  }, [uri]);
  return (
    <button
      type="button"
      aria-pressed={saved}
      aria-label={saved ? t('like.unsaveAlbum') : t('like.saveAlbum')}
      title={saved ? t('like.unsaveAlbum') : t('like.saveAlbum')}
      onClick={() => void setLiked(uri, !saved, 'album')}
      className={`flex h-9 w-9 items-center justify-center rounded-full bg-shell-700 transition-colors hover:bg-shell-600 ${
        saved ? 'text-brass-400' : 'text-cream-200 hover:text-cream-50'
      }`}
    >
      <svg viewBox="0 0 24 24" className="h-4 w-4" aria-hidden="true" fill={saved ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
        <path d="M12 20s-7.5-4.6-7.5-10.1A4.3 4.3 0 0 1 12 7.4a4.3 4.3 0 0 1 7.5 2.5C19.5 15.4 12 20 12 20z" />
      </svg>
    </button>
  );
}
