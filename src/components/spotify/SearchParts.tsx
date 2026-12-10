import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { TrackMetadata } from '@/core/types';
import type { SpotifyAlbum, SpotifyArtist } from '@/core/providers/spotifyApi';
import { AddToPlaylist } from '@/components/playlists/AddToPlaylist';
import { useDiscFlight } from '@/components/player/DiscFlight';
import { VinylDisc } from '@/components/player/VinylDisc';
import { useT } from '@/core/i18n';
import { useUnplayable, whyUnplayable } from '@/core/spotify/playable';
import { refuseUnplayable, UNPLAYABLE_LOOK } from './Unplayable';
import { openSongMenu } from '@/components/menu/songMenuStore';
import { SHEET_IN_EASING, SHEET_OUT_EASING } from './CrateSheets';
import { prefersReducedMotion } from '@/core/utils/motion';
import { SongArtists } from './ArtistLinks';

/**
 * The pieces both sides of the library drawer search with.
 *
 * Spotify's search and the local one find different things in different ways —
 * one asks Spotify and waits, the other filters what is already here — but what
 * they show is the same: a box, the best match on its own, and lists of songs,
 * albums and playlists beside it. One set of pieces for both, so a song found on
 * either side looks and plays the same.
 */

/** Where something was on screen, for a crate to grow out of. */
export type Rect = { x: number; y: number; width: number; height: number };

/** How big a record is in a row of results: big enough to tell covers apart. */
const ROW_DISC = 32;
/** And on its own as the best match: as large as its column comfortably holds. */
const BEST_DISC = 112;

/**
 * The box, focused as it appears with the caret at the end — so a search opened
 * by typing a letter carries on from that letter.
 *
 * Round, with the magnifier it grew out of on its left, a way to empty it once
 * something is in it, and a reminder on its right that Escape puts it away.
 */
export function SearchBox({
  value,
  onChange,
  placeholder,
  onEnter,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  /** Enter pressed in the box: the best of what was found is chosen. */
  onEnter?: () => void;
}) {
  const t = useT();
  const box = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    // Without scrolling to it: as the search opens the box is still on its way
    // from the magnifier, outside the window, and bringing it into view moved
    // everything in the window sideways under it.
    el.focus({ preventScroll: true });
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }, []);

  return (
    <div
      data-swap
      // What the search window stretches out of its magnifier around: see `SearchSheet`.
      data-search-box
      className="flex shrink-0 items-center gap-2 rounded-full groove-inset px-3 py-1.5 ring-1 ring-[var(--color-edge)] focus-within:ring-brass-500">
      <svg viewBox="0 0 12 12" className="h-3.5 w-3.5 shrink-0 text-brass-400" aria-hidden="true" fill="none">
        <circle cx="5" cy="5" r="3.4" stroke="currentColor" strokeWidth="1.4" />
        <path d="M7.6 7.6 10.5 10.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
      <input
        ref={box}
        type="text"
        value={value}
        spellCheck={false}
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          // Not while a word is still being composed: that Enter is the
          // input method's, accepting what it offered.
          if (e.key !== 'Enter' || e.nativeEvent.isComposing || !onEnter) return;
          e.preventDefault();
          onEnter();
        }}
        className="min-w-0 flex-1 bg-transparent text-body text-cream-50 outline-none placeholder:text-cream-400/70"
      />
      {value !== '' && (
        <button
          type="button"
          aria-label={t('search.clear')}
          title={t('search.clear')}
          onClick={() => {
            onChange('');
            box.current?.focus();
          }}
          className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-cream-400 transition-colors hover:bg-shell-600 hover:text-cream-50"
        >
          <svg viewBox="0 0 10 10" className="h-2 w-2" aria-hidden="true">
            <path d="M2 2l6 6M8 2 2 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
      )}
      <kbd className="shrink-0 rounded border border-[var(--color-edge)] px-1 font-sans text-label text-cream-400/80">
        Esc
      </kbd>
    </div>
  );
}

/**
 * What opens a drawer's search: a box in the header that says what it is and
 * how to get there from the keyboard.
 *
 * It was a lone magnifier, which said neither. It is lifted off the header
 * while the search is open — the search is what it became, grown out of where
 * it was — and back when the search has gone into it again.
 */
export function SearchButton({
  label,
  onPress,
  lifted = false,
  ref,
}: {
  label: string;
  onPress: () => void;
  lifted?: boolean;
  ref?: React.Ref<HTMLButtonElement>;
}) {
  const t = useT();
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      title={label}
      onClick={onPress}
      tabIndex={lifted ? -1 : undefined}
      className={`flex h-6 w-36 items-center gap-1.5 rounded-full groove-inset px-2.5 text-left text-meta text-cream-400 ring-1 ring-[var(--color-edge)] transition-[opacity,color,box-shadow] duration-200 hover:text-cream-100 hover:ring-brass-500/60 ${
        lifted ? 'pointer-events-none opacity-0' : 'opacity-100'
      }`}
    >
      <svg viewBox="0 0 12 12" className="h-3 w-3 shrink-0 text-brass-400" aria-hidden="true" fill="none">
        <circle cx="5" cy="5" r="3.4" stroke="currentColor" strokeWidth="1.4" />
        <path d="M7.6 7.6 10.5 10.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
      <span className="min-w-0 flex-1 truncate">{t('search.open')}</span>
      <kbd className="shrink-0 rounded px-1 font-sans text-label text-cream-400/80 ring-1 ring-[var(--color-edge)]">
        Ctrl F
      </kbd>
    </button>
  );
}

/** Coming in: from the right, one after another. */
const SWAP_IN_MS = 280;
const SWAP_IN_STEP_MS = 40;
/** Going: to the left, quicker, and close together. */
const SWAP_OUT_MS = 170;
const SWAP_OUT_STEP_MS = 20;
/** Past this many the rest move with the last, or a long list would take seconds to arrive. */
const SWAP_STAGGER = 8;
/** What moves: every row, and whatever else says it is a piece of what is shown. */
const SWAP_PARTS = 'li, [data-swap]';

/**
 * What the search shows, changed by sliding: what was shown goes off to the
 * left, and what replaces it comes in from the right a row at a time — the
 * way a shelf of records is turned over.
 *
 * `id` says which answer this is. A new one plays the change; the same one
 * with new contents — a cover arriving, a row greyed — is simply shown. A
 * change asked for while the last is still going waits for it, and then goes
 * straight to the newest, so typing quickly is never a queue of slides.
 *
 * Not on the first showing: the search has just grown out of the magnifier,
 * and that is the arrival.
 */
export function Swap({ id, children }: { id: string; children: React.ReactNode }) {
  const [shown, setShown] = useState({ id, children });
  if (id === shown.id && shown.children !== children) setShown({ id, children });
  const latest = useRef({ id, children });
  useLayoutEffect(() => {
    latest.current = { id, children };
  });
  const box = useRef<HTMLDivElement | null>(null);
  const leaving = useRef(false);
  /**
   * The answer last brought in, or null before the first. By which it was rather
   * than a flag: React runs this twice on mounting in development, and with a
   * flag the second run slid the first answer in — the search box with it, over
   * the top of its own arrival out of the magnifier.
   */
  const arrived = useRef<string | null>(null);
  /**
   * The slides out, kept so they can be undone once what replaced them is on
   * screen. They hold their last frame — gone — and a row React carries over
   * into the next answer, the same song found again or the heading in the same
   * place, is the same element: left alone, it stayed gone, there to be
   * pressed and not seen.
   */
  const going = useRef<Animation[]>([]);
  const settle = () => {
    for (const move of going.current) move.cancel();
    going.current = [];
  };
  const shownId = useRef(shown.id);
  useLayoutEffect(() => {
    shownId.current = shown.id;
  });

  const parts = () => [...(box.current?.querySelectorAll<HTMLElement>(SWAP_PARTS) ?? [])];

  // The change asked for: what is shown goes first.
  useLayoutEffect(() => {
    if (id === shown.id || leaving.current) return;
    const parting = parts();
    if (prefersReducedMotion() || parting.length === 0) {
      setShown(latest.current);
      return;
    }
    leaving.current = true;
    const moves = parting.map((el, k) =>
      el.animate(
        [
          { opacity: 1, transform: 'none' },
          { opacity: 0, transform: 'translateX(-16px)' },
        ],
        {
          duration: SWAP_OUT_MS,
          delay: Math.min(k, SWAP_STAGGER) * SWAP_OUT_STEP_MS,
          easing: SHEET_OUT_EASING,
          fill: 'forwards',
        },
      ),
    );
    going.current = moves;
    void Promise.allSettled(moves.map((m) => m.finished)).then(() => {
      leaving.current = false;
      const next = latest.current;
      // Typed back to what was already shown before it had gone: nothing new
      // comes in, so it is simply shown again where it is.
      if (next.id === shownId.current) settle();
      setShown(next);
    });
  }, [id, shown.id]);

  // And what replaces it comes in.
  useLayoutEffect(() => {
    settle();
    const first = arrived.current === null || arrived.current === shown.id;
    arrived.current = shown.id;
    if (first) return;
    if (prefersReducedMotion()) return;
    // A page with an entrance of its own (an artist's) is left to it.
    parts().filter((el) => !el.closest('[data-own-entrance]')).forEach((el, k) =>
      el.animate(
        [
          { opacity: 0, transform: 'translateX(22px)' },
          { opacity: 1, transform: 'none' },
        ],
        {
          duration: SWAP_IN_MS,
          delay: 30 + Math.min(k, SWAP_STAGGER) * SWAP_IN_STEP_MS,
          easing: SHEET_IN_EASING,
          fill: 'backwards',
        },
      ),
    );
  }, [shown.id]);

  return (
    <div ref={box} className="flex min-h-0 flex-1 flex-col">
      {shown.children}
    </div>
  );
}

/**
 * Press what Enter chose, where it is on screen — so it plays or opens exactly
 * as pressing it would, record flight and all. False when it is not there to
 * be pressed: the results are still sliding over from the last answer.
 */
export function pressShown(root: HTMLElement | null, attribute: 'data-play' | 'data-open', id: string): boolean {
  const button = root?.querySelector<HTMLButtonElement>(`[${attribute}="${CSS.escape(id)}"]`);
  if (!button) return false;
  button.click();
  return true;
}

/** A heading over one kind of result. */
export function ResultHeading({ children }: { children: React.ReactNode }) {
  return (
    <li className="px-1.5 pt-3 pb-1 text-label font-medium tracking-[0.18em] text-brass-400/80 uppercase first:pt-0">
      {children}
    </li>
  );
}

/** A line of help or of nothing found, where the results would be. */
export function Hint({ children }: { children: React.ReactNode }) {
  return (
    <li className="px-2 py-4 text-center text-meta leading-relaxed text-cream-400/70">
      {children}
    </li>
  );
}

/**
 * The results: the best match on its own on the left when there is one, and
 * the lists beside it.
 */
export function Results({ best, children }: { best: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className={`grid min-h-0 flex-1 gap-3 ${best ? 'grid-cols-[38%_minmax(0,1fr)]' : 'grid-cols-1'}`}>
      {best && <div className="min-h-0">{best}</div>}
      {/* Never sideways: rows sliding in from the right would otherwise put a
          scrollbar under the list for as long as they are on their way. */}
      <ul className="min-h-0 overflow-x-hidden overflow-y-auto">{children}</ul>
    </div>
  );
}

/**
 * Play a found song: its record flies to the deck from wherever it was shown,
 * the way it does from every list in the app — or, for one Spotify will not
 * play here, the reason is said where it was pressed.
 */
function usePlayFound(track: TrackMetadata, onPlay: () => void) {
  const { flyToPlatter } = useDiscFlight();
  const refused = useUnplayable(track);
  const press = (e: React.MouseEvent<HTMLElement>) => {
    if (refused) {
      refuseUnplayable(e.currentTarget, refused);
      return;
    }
    const disc = e.currentTarget.closest('[data-found]')?.querySelector<HTMLElement>('[data-disc]');
    if (disc) flyToPlatter(disc, track);
    onPlay();
  };
  return { refused, press };
}

/** The song that answers the search best, on its own, with a button to play it. */
export function BestMatch({ track, onPlay }: { track: TrackMetadata; onPlay: () => void }) {
  const t = useT();
  const { refused, press } = usePlayFound(track, onPlay);
  return (
    <div
      data-found
      data-swap
      onContextMenu={(e) => openSongMenu(e, track)}
      // The whole height of the results beside it, the record and its name in
      // the middle of it and the way to play it at the foot.
      className="flex h-full flex-col gap-2 rounded-lg bg-shell-700/60 p-3 ring-1 ring-[var(--color-edge)]"
    >
      <p className="text-label font-medium tracking-[0.18em] text-brass-400/80 uppercase">
        {t('search.bestMatch')}
      </p>
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 text-center">
        {/* The flight measures this wrapper, which does not turn: a turning
            square's box grows toward its diagonal. */}
        <span data-disc className={`block w-fit ${refused ? UNPLAYABLE_LOOK : ''}`}>
          <span className="groove-spin block">
            <VinylDisc size={BEST_DISC} coverArtUrl={track.coverArtUrl} />
          </span>
        </span>
        <span className={`w-full min-w-0 ${refused ? UNPLAYABLE_LOOK : ''}`}>
          <span className="block truncate text-title font-semibold text-cream-50">{track.title}</span>
          <span className="block truncate text-meta text-cream-400">
            {t('search.song')} · <SongArtists track={track} />
          </span>
        </span>
      </div>
      <span className="flex items-center justify-center gap-1.5">
        <button
          type="button"
          // What Enter in the box presses, when this is still the best match.
          data-play={track.id}
          aria-disabled={refused ? true : undefined}
          title={refused ? whyUnplayable(refused) : undefined}
          onClick={press}
          className="flex items-center gap-1.5 rounded-full bg-brass-600 px-3 py-1 text-meta font-semibold text-on-accent transition-colors hover:bg-brass-500"
        >
          <svg viewBox="0 0 10 10" className="h-2.5 w-2.5" aria-hidden="true">
            <path d="M2.5 1.5v7l6-3.5z" fill="currentColor" />
          </svg>
          {refused ? t('spotify.unplayable') : t('search.play')}
        </button>
        <AddToPlaylist track={track} />
      </span>
    </div>
  );
}

/**
 * A song found. Pressed, its record flies to the deck from the row, the way it
 * does from every list in the app; what playing it means — on its own, or the
 * library from here — is the caller's.
 */
export function TrackResult({
  track,
  onPlay,
  place,
  playing = false,
}: {
  track: TrackMetadata;
  onPlay: () => void;
  /** Its place in a ranked list, said before it: an artist's most played. */
  place?: number;
  /** It is the song playing: three small bars where its place would be. */
  playing?: boolean;
}) {
  const t = useT();
  /** Why Spotify will not play it here, if it will not: listed, greyed, and saying so when pressed. */
  const { refused, press } = usePlayFound(track, onPlay);
  return (
    <li data-found className="group/row flex items-center gap-1" onContextMenu={(e) => openSongMenu(e, track)}>
      <button
        type="button"
        aria-disabled={refused ? true : undefined}
        title={refused ? whyUnplayable(refused) : undefined}
        onClick={press}
        className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-shell-700/60"
      >
        {(place !== undefined || playing) && (
          <span className="flex w-3.5 shrink-0 justify-end text-label text-cream-400 tabular-nums">
            {playing ? <PlayingBars /> : place}
          </span>
        )}
        <span data-disc className={`shrink-0 ${refused ? UNPLAYABLE_LOOK : ''}`}>
          <VinylDisc size={ROW_DISC} coverArtUrl={track.coverArtUrl} />
        </span>
        <span className={`min-w-0 flex-1 ${refused ? UNPLAYABLE_LOOK : ''}`}>
          <span className={`block truncate text-body ${playing ? 'text-brass-400' : 'text-cream-100'}`}>{track.title}</span>
          <span className="block truncate text-label text-cream-400">{place !== undefined ? track.album : <SongArtists track={track} inside />}</span>
        </span>
        {refused && (
          <span className="shrink-0 rounded-full bg-shell-900/80 px-1.5 py-0.5 text-label font-medium text-brass-400">
            {t('spotify.unplayable')}
          </span>
        )}
      </button>
      <span className="shrink-0 opacity-0 transition-opacity group-hover/row:opacity-100 focus-within:opacity-100">
        <AddToPlaylist track={track} />
      </span>
    </li>
  );
}

/** Three bars rising and falling: this one is playing. Still, for reduced motion. */
function PlayingBars() {
  return (
    <span aria-hidden="true" className="groove-playing-bars">
      <i />
      <i />
      <i />
    </span>
  );
}

/** A square of cover art, or the first letter of the name when there is none. */
function Sleeve({ name, cover }: { name: string; cover: string | undefined }) {
  return (
    <span
      data-art
      className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-sm bg-shell-700 text-meta font-semibold text-brass-400"
    >
      {cover ? (
        <img
          src={cover}
          // Asked the way every cover is — see `Sleeve` in VinylDisc.
          crossOrigin="anonymous"
          alt=""
          draggable={false}
          className="h-full w-full object-cover"
        />
      ) : (
        name.trim().charAt(0).toUpperCase()
      )}
    </span>
  );
}

/** Where a row's cover is on screen, for what it opens to grow out of. */
const artOf = (el: HTMLElement): Rect => {
  const art = el.querySelector<HTMLElement>('[data-art]');
  const box = (art ?? el).getBoundingClientRect();
  return { x: box.left, y: box.top, width: box.width, height: box.height };
};

/**
 * A playlist found. Pressed, the search makes way and the playlist opens, its
 * page growing out of this row's cover the way it grows out of a crate on the
 * shelf.
 */
export function CrateResult({
  id,
  name,
  cover,
  trackCount,
  onOpen,
}: {
  id: string;
  name: string;
  cover: string | undefined;
  trackCount: number;
  onOpen: (from: Rect) => void;
}) {
  const t = useT();
  return (
    <li>
      <button
        type="button"
        data-open={id}
        onClick={(e) => onOpen(artOf(e.currentTarget))}
        className="flex w-full min-w-0 items-center gap-2.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-shell-700/60"
      >
        <Sleeve name={name} cover={cover} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body text-cream-100">{name}</span>
          <span className="block truncate text-label text-cream-400">
            {t('spotify.trackCount', { count: trackCount })}
          </span>
        </span>
      </button>
    </li>
  );
}

/** An album found on Spotify. Pressed, it opens in the search, its songs listed. */
export function AlbumResult({ album, onOpen }: { album: SpotifyAlbum; onOpen: () => void }) {
  const t = useT();
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="flex w-full min-w-0 items-center gap-2.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-shell-700/60"
      >
        <Sleeve name={album.name} cover={album.coverArtUrl} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body text-cream-100">{album.name}</span>
          <span className="block truncate text-label text-cream-400">
            {[t('search.album'), album.artist, album.year].filter(Boolean).join(' · ')}
          </span>
        </span>
      </button>
    </li>
  );
}

/** An artist found on Spotify. Pressed, their page opens in the search. */
export function ArtistResult({ artist, onOpen }: { artist: SpotifyArtist; onOpen: () => void }) {
  const t = useT();
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="flex w-full min-w-0 items-center gap-2.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-shell-700/60"
      >
        <span className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full bg-shell-700 text-meta font-semibold text-brass-400">
          {artist.photo ? (
            <img src={artist.photo} crossOrigin="anonymous" alt="" draggable={false} className="h-full w-full object-cover" />
          ) : (
            artist.name.trim().charAt(0).toUpperCase()
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body text-cream-100">{artist.name}</span>
          <span className="block truncate text-label text-cream-400">{t('artist.label')}</span>
        </span>
      </button>
    </li>
  );
}

/**
 * The searches made lately, for the empty search: pressed, one fills the box
 * again; each can be forgotten. With none yet, a large magnifier and a line
 * saying what can be found.
 */
export function RecentSearches({
  searches,
  hint,
  onPick,
  onForget,
}: {
  searches: readonly string[];
  hint: string;
  onPick: (query: string) => void;
  onForget: (query: string) => void;
}) {
  const t = useT();
  if (searches.length === 0) {
    return (
      <div data-swap className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 text-center">
        <svg viewBox="0 0 12 12" className="h-9 w-9 text-brass-400/50" aria-hidden="true" fill="none">
          <circle cx="5" cy="5" r="3.4" stroke="currentColor" strokeWidth="0.9" />
          <path d="M7.6 7.6 10.5 10.5" stroke="currentColor" strokeWidth="0.9" strokeLinecap="round" />
        </svg>
        <p className="max-w-[260px] text-meta leading-relaxed text-cream-400/80">{hint}</p>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 pt-1">
      <p data-swap className="text-label font-medium tracking-[0.18em] text-brass-400/80 uppercase">
        {t('search.recent')}
      </p>
      <ul className="flex flex-wrap gap-1.5">
        {searches.map((query) => (
          <li key={query} className="group/chip flex items-center rounded-full bg-shell-700/70 ring-1 ring-[var(--color-edge)]">
            <button
              type="button"
              onClick={() => onPick(query)}
              className="max-w-[220px] truncate rounded-full py-1 pr-1.5 pl-3 text-meta text-cream-100 transition-colors hover:text-cream-50"
            >
              {query}
            </button>
            <button
              type="button"
              aria-label={t('search.forgetRecent', { query })}
              title={t('search.forgetRecent', { query })}
              onClick={() => onForget(query)}
              className="mr-1 flex h-4 w-4 items-center justify-center rounded-full text-cream-400 opacity-0 transition-opacity group-hover/chip:opacity-100 hover:bg-shell-600 hover:text-cream-50 focus-visible:opacity-100"
            >
              <svg viewBox="0 0 10 10" className="h-2 w-2" aria-hidden="true">
                <path d="M2 2l6 6M8 2 2 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
