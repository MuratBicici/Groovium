import { useEffect, useMemo, useState } from 'react';
import type { ArtistRef, SpotifyAlbum, SpotifyArtist } from '@/core/providers/spotifyApi';
import { allSongsOf, artistFor, isBy, popularSongs, releasesOf, restOf, shelved, type SongGroup } from '@/core/spotify/artist';
import { readCover } from '@/core/theme/readCover';
import type { TrackMetadata } from '@/core/types';
import { useCurrentTrack, useIsPlaying, usePlayerStore } from '@/core/store';
import { errorText } from '@/core/utils/errorText';
import { useT } from '@/core/i18n';
import { log } from '@/platform/log';
import { Hint, TrackResult } from './SearchParts';
import { useArtistPulse } from './artistPulse';

/** How deep the top of the page fades once it is scrolled. */
const TOP_FADE_PX = 48;

/**
 * An artist's page: their picture in the middle in a light of its own colour,
 * their name, the songs of theirs played most, and their records.
 *
 * It arrives as the user chose it to: the light opens out from the middle,
 * two rings go out from the picture, the name comes in a letter at a time,
 * and the songs follow it down. While one of their songs is playing the page
 * moves with it — the light breathes and the picture beats (`useArtistPulse`).
 * All of it is in `styles.css` under `.artist-hero`, and none of it happens
 * for reduced motion.
 *
 * The picture's place is taken by the name known so far the moment the page
 * opens, so the entrance never waits for Spotify; the picture and the rest
 * come in as they are answered.
 */
export function ArtistPage({
  artist: asked,
  back,
  onOpenAlbum,
  onPlayed,
}: {
  artist: ArtistRef;
  /** The way back, and what it says: to the results, an album, another artist. */
  back?: { label: string; go: () => void } | undefined;
  onOpenAlbum: (album: SpotifyAlbum) => void;
  /** Something of theirs was played: whatever holds the page can step aside. */
  onPlayed: () => void;
}) {
  const t = useT();
  const playList = usePlayerStore((s) => s.playList);
  const extendList = usePlayerStore((s) => s.extendList);
  const playSingle = usePlayerStore((s) => s.playSingle);
  const toggleStation = usePlayerStore((s) => s.toggleStation);
  const current = useCurrentTrack();
  const playing = useIsPlaying();

  const key = asked.id ?? `name:${asked.name}`;
  const [artist, setArtist] = useState<{ for: string; found: SpotifyArtist | null } | null>(null);
  const [songs, setSongs] = useState<{ for: string; tracks: TrackMetadata[]; at: number } | null>(null);
  const [records, setRecords] = useState<{ for: string; list: SpotifyAlbum[]; at: number } | null>(null);
  /**
   * When the page opened, so what arrives late joins the entrance where it has
   * got to rather than starting its own part of it from the top: songs that
   * come two seconds in fall into place at once, not most of a second later.
   */
  const [openedAt] = useState(() => performance.now());
  const after = (ms: number, arrived: number) => Math.max(0, Math.round(ms - (arrived - openedAt)));
  const [problem, setProblem] = useState<{ for: string; text: string } | null>(null);
  const [glow, setGlow] = useState<{ for: string; colour: string } | null>(null);
  /** Every song of theirs, once somebody asked for them: the list opened, or their most played put on. */
  const [everything, setEverything] = useState<{ for: string; groups: SongGroup[] | null; failed?: string } | null>(null);
  /** Which artist's list is open: another artist's page opens on their most played. */
  const [allOpenFor, setAllOpenFor] = useState<string | null>(null);
  const allOpen = allOpenFor === key;

  useEffect(() => {
    let live = true;
    const failed = (err: unknown) => {
      if (live) setProblem({ for: key, text: errorText(err) });
    };
    artistFor(asked).then((found) => {
      if (!live) return;
      setArtist({ for: key, found });
      if (!found) return;
      popularSongs(found).then((tracks) => {
        if (live) setSongs({ for: key, tracks, at: performance.now() });
      }, failed);
      releasesOf(found).then((list) => {
        if (live) setRecords({ for: key, list, at: performance.now() });
      }, failed);
    }, failed);
    return () => {
      live = false;
    };
    // `asked` is a new object for the same artist on every render of a parent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const who = artist?.for === key ? artist.found : undefined;
  const photo = who?.photo;
  useEffect(() => {
    if (!photo) return;
    let live = true;
    void readCover(photo).then((seen) => {
      if (!live || !seen.read || !seen.palette) return;
      const colour = seen.palette.hues?.[0] ?? (seen.palette.mono ? undefined : seen.palette.accent);
      if (colour) setGlow({ for: photo, colour });
    });
    return () => {
      live = false;
    };
  }, [photo]);

  const tracks = songs?.for === key ? songs.tracks : null;
  const songsFrom = songs ? after(760, songs.at) : 0;
  const shelvesFrom = records ? after(900, records.at) : 0;
  const shelves = useMemo(() => (records?.for === key ? shelved(records.list) : null), [records, key]);
  const failed = problem?.for === key ? problem.text : null;
  const name = who?.name ?? asked.name;
  const colour = photo && glow?.for === photo ? glow.colour : undefined;

  const hero = useArtistPulse<HTMLDivElement>(!!who && playing && isBy(current, who));

  const context = `spotify:artist:${who?.id ?? key}` as const;
  const groups = everything?.for === key ? everything.groups : null;
  const allTracks = useMemo(() => groups?.flatMap((group) => group.tracks) ?? null, [groups]);

  /** Their songs, gathered once for the page: both the list and their most played ask. */
  const gather = (): Promise<SongGroup[] | null> => {
    if (!who) return Promise.resolve(null);
    if (everything?.for !== key) setEverything({ for: key, groups: null });
    return allSongsOf(who).then(
      (found) => {
        setEverything((was) => (was?.for === key || !was ? { for: key, groups: found } : was));
        return found;
      },
      (err: unknown) => {
        log('warn', 'artist', 'their songs could not be gathered', err);
        setEverything((was) => (was?.for === key || !was ? { for: key, groups: [], failed: errorText(err) } : was));
        return null;
      },
    );
  };

  const playFrom = (index: number) => {
    if (!tracks?.length) return;
    onPlayed();
    void playList(context, tracks, undefined, index);
    // Their most played are only the start: the rest of their songs follow,
    // in a new order, and infinite play only after those.
    const popular = tracks;
    void gather().then((found) => {
      if (found) extendList(context, restOf(popular, found.flatMap((group) => group.tracks)));
    });
  };
  /** Every song of theirs, from `index` on, or shuffled when there is none. */
  const playAll = (index?: number) => {
    if (!allTracks?.length) return;
    onPlayed();
    void playList(`${context}:all`, allTracks, index === undefined, index);
  };
  const toggleAll = () => {
    if (!allOpen && !groups) void gather();
    setAllOpenFor(allOpen ? null : key);
  };
  /** One of their best-known songs, and the station after it. */
  const radio = () => {
    if (!tracks?.length) return;
    const pick = tracks[Math.floor(Math.random() * Math.min(5, tracks.length))] ?? tracks[0];
    if (!pick) return;
    onPlayed();
    void playSingle(pick).then(() => {
      if (!usePlayerStore.getState().station) void toggleStation();
    });
  };

  const counts = shelves
    ? [
        shelves.albums.length > 0 && t('artist.albumCount', { count: shelves.albums.length }),
        shelves.singles.length > 0 && t('artist.singleCount', { count: shelves.singles.length }),
      ]
    : [];
  const meta = [...counts, who?.genres.slice(0, 2).join(', ')].filter(Boolean).join(' · ');

  return (
    // Its own entrance, not the search's slide: see `Swap`.
    <div
      ref={hero}
      data-own-entrance
      className="artist-hero relative -mx-4 -mb-3 flex min-h-0 flex-1 flex-col"
      style={colour ? ({ '--artist-glow': colour } as React.CSSProperties) : undefined}
    >
      {/* Behind the page rather than in it, and up behind the window's heading:
          in the scrolling part it was cut off in a straight line under it. */}
      <span aria-hidden="true" className="artist-glow" />
      {/* Out here too, not round the picture in the scrolling part: grown to
          twice its size they went past the top of it and were cut off flat.
          Behind the picture, so they come out from under it. */}
      <span aria-hidden="true" className="artist-ripples">
        <span className="artist-ripple" />
        <span className="artist-ripple artist-ripple-late" />
      </span>
      {/* The gutter on both sides keeps the picture in the middle with a
          scrollbar or without, where the rings out here expect it. */}
      <div
        className="artist-scroll relative min-h-0 flex-1 overflow-x-hidden overflow-y-auto pb-3 [scrollbar-gutter:stable_both-edges]"
        // How far it is scrolled, up to the fade's depth: what goes up under
        // the heading fades out rather than being cut off in a straight line,
        // and at the top, with nothing gone under, nothing fades.
        onScroll={(e) => {
          const el = e.currentTarget;
          el.style.setProperty('--top-fade', `${Math.min(el.scrollTop, TOP_FADE_PX)}px`);
        }}
      >
        {back && (
          <button
            type="button"
            onClick={back.go}
            className="absolute top-0 left-4 z-10 flex w-fit items-center gap-1.5 text-label font-medium tracking-[0.18em] text-brass-400/80 uppercase transition-colors hover:text-cream-50"
          >
            <svg viewBox="0 0 10 10" className="h-2.5 w-2.5 shrink-0" aria-hidden="true">
              <path d="M6.5 1 2.5 5l4 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" fill="none" />
            </svg>
            <span className="max-w-[180px] truncate">{back.label}</span>
          </button>
        )}

        <div className="relative flex flex-col items-center px-4 pt-7 text-center">
          <span className="relative">
            <span className="artist-photo flex h-28 w-28 items-center justify-center overflow-hidden rounded-full bg-shell-700 text-[40px] font-semibold text-brass-400">
              {photo ? (
                <img src={photo} crossOrigin="anonymous" alt="" draggable={false} className="artist-photo-img h-full w-full object-cover" />
              ) : (
                name.trim().charAt(0).toUpperCase()
              )}
            </span>
          </span>
          <span className="artist-rise relative mt-3 text-label font-medium tracking-[0.18em] text-brass-400/85 uppercase" style={{ animationDelay: '260ms' }}>
            {t('artist.label')}
          </span>
          <h2 className="relative mt-0.5 max-w-full text-[22px] leading-tight font-bold text-cream-50" aria-label={name}>
            <Letters text={name} />
          </h2>
          <span className="artist-rise relative mt-0.5 min-h-[14px] max-w-full truncate text-meta text-cream-400" style={{ animationDelay: '620ms' }}>
            {meta}
          </span>
          <span className="artist-rise relative mt-2.5 flex gap-2" style={{ animationDelay: '700ms' }}>
            <button
              type="button"
              disabled={!tracks?.length}
              onClick={() => playFrom(0)}
              className="flex items-center gap-1.5 rounded-full bg-brass-600 px-3 py-1 text-meta font-semibold text-on-accent transition-colors hover:bg-brass-500 disabled:opacity-50"
            >
              <svg viewBox="0 0 10 10" className="h-2.5 w-2.5" aria-hidden="true">
                <path d="M2.5 1.5v7l6-3.5z" fill="currentColor" />
              </svg>
              {t('artist.playPopular')}
            </button>
            <button
              type="button"
              disabled={!tracks?.length}
              title={t('artist.radioHint')}
              onClick={radio}
              className="flex items-center gap-1.5 rounded-full bg-shell-900/30 px-3 py-1 text-meta font-semibold text-cream-200 ring-1 ring-[var(--color-edge)] transition-colors hover:bg-shell-700 disabled:opacity-50"
            >
              <svg viewBox="0 0 16 10" className="h-2.5 w-4" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M8 5c-1.6-2.4-3-3.5-4.5-3.5a3.5 3.5 0 0 0 0 7C5 8.5 6.4 7.4 8 5s3-3.5 4.5-3.5a3.5 3.5 0 0 1 0 7C11 8.5 9.6 7.4 8 5z" />
              </svg>
              {t('artist.radio')}
            </button>
          </span>
        </div>

        <div className="px-4">
          {failed && <ul><Hint>{failed}</Hint></ul>}
          {!failed && artist?.for === key && !who && <ul><Hint>{t('artist.notFound')}</Hint></ul>}
          {!failed && who && !tracks && <ul><Hint>{t('artist.opening')}</Hint></ul>}

          {tracks && (
            <>
              <h3 className="artist-rise mt-4 mb-1 flex items-baseline justify-between gap-2 px-1.5 text-heading font-semibold text-cream-50" style={{ animationDelay: `${songsFrom}ms` }}>
                <span>{allOpen ? t('artist.allSongs') : t('artist.popular')}</span>
                {tracks.length > 0 && (
                  <button
                    type="button"
                    aria-expanded={allOpen}
                    onClick={toggleAll}
                    className="text-meta font-medium tracking-wide text-brass-400 transition-colors hover:text-cream-50"
                  >
                    {allOpen ? t('artist.collapse') : allTracks?.length ? t('artist.allCount', { count: allTracks.length }) : t('artist.all')}
                  </button>
                )}
              </h3>
              {tracks.length === 0 && <ul><Hint>{t('artist.noSongs')}</Hint></ul>}
              {!allOpen && (
                <ul className="artist-cascade" style={{ '--cascade-from': `${songsFrom + 60}ms` } as React.CSSProperties}>
                  {tracks.map((track, index) => (
                    <TrackResult
                      key={track.id}
                      track={track}
                      place={index + 1}
                      playing={current?.id === track.id && playing}
                      onPlay={() => playFrom(index)}
                    />
                  ))}
                </ul>
              )}
              {allOpen && (
                <AllSongs
                  name={name}
                  groups={groups}
                  failed={everything?.for === key ? everything.failed : undefined}
                  playingId={playing ? current?.id : undefined}
                  onShuffle={() => playAll()}
                  onPlay={(track) => playAll(allTracks?.indexOf(track))}
                />
              )}
            </>
          )}

          {shelves && shelves.albums.length > 0 && (
            <RecordShelf title={t('artist.albums')} records={shelves.albums} onOpen={onOpenAlbum} from={shelvesFrom} />
          )}
          {shelves && shelves.singles.length > 0 && (
            <RecordShelf title={t('artist.singles')} records={shelves.singles} onOpen={onOpenAlbum} from={shelvesFrom + 80} />
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Every song of theirs, under the album it is on and then the singles, opened
 * in place of their most played; the button at the top plays only them,
 * shuffled.
 */
function AllSongs({
  name,
  groups,
  failed,
  playingId,
  onShuffle,
  onPlay,
}: {
  name: string;
  groups: SongGroup[] | null;
  failed: string | undefined;
  playingId: string | undefined;
  onShuffle: () => void;
  onPlay: (track: TrackMetadata) => void;
}) {
  const t = useT();
  if (!groups) return <ul><Hint>{t('artist.gathering')}</Hint></ul>;
  if (failed) return <ul><Hint>{failed}</Hint></ul>;
  if (groups.length === 0) return <ul><Hint>{t('artist.noSongs')}</Hint></ul>;
  return (
    <div className="artist-songs">
      <button
        type="button"
        onClick={onShuffle}
        className="mx-1.5 mt-0.5 mb-1 flex max-w-[calc(100%-12px)] items-center gap-1.5 rounded-full bg-brass-600 px-3 py-1 text-meta font-semibold text-on-accent transition-colors hover:bg-brass-500"
      >
        <svg viewBox="0 0 16 16" className="h-3 w-3 shrink-0" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2 4h2.5c3 0 4 8 7 8H14M12 10l2 2-2 2M2 12h2.5c1.2 0 2-1.2 2.7-2.6M9.3 6.6C10 5.2 10.8 4 12 4h2M12 2l2 2-2 2" />
        </svg>
        <span className="truncate">{t('artist.shuffleOnly', { name })}</span>
      </button>
      {groups.map((group) => (
        <section key={group.album?.id ?? 'singles'}>
          <h4 className="mt-2.5 mb-0.5 truncate px-1.5 text-label font-medium tracking-[0.14em] text-brass-400/85 uppercase">
            {group.album ? [group.album.name, group.album.year].filter(Boolean).join(' · ') : t('artist.singles')}
          </h4>
          <ul>
            {group.tracks.map((track) => (
              <TrackResult key={track.id} track={track} playing={playingId === track.id} onPlay={() => onPlay(track)} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** How far apart the letters of a name arrive, and how much of a long one is spread. */
const LETTER_MS = 35;
const LETTERS_SPREAD = 18;

/**
 * A name a letter at a time, each rising into place a little after the one
 * before. Letters, not code units: a name with an accent written as two
 * characters arrives whole.
 */
function Letters({ text }: { text: string }) {
  const letters = useMemo(() => {
    const segmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
    return segmenter ? [...segmenter.segment(text)].map((s) => s.segment) : [...text];
  }, [text]);
  return (
    <span aria-hidden="true">
      {letters.map((letter, i) => (
        <span
          key={i}
          className="artist-letter"
          style={{ animationDelay: `${300 + Math.min(i, LETTERS_SPREAD) * LETTER_MS}ms` }}
        >
          {letter === ' ' ? ' ' : letter}
        </span>
      ))}
    </span>
  );
}

/** A shelf of their records, side by side; pressed, one opens. */
function RecordShelf({
  title,
  records,
  onOpen,
  from,
}: {
  title: string;
  records: SpotifyAlbum[];
  onOpen: (album: SpotifyAlbum) => void;
  /** When it arrives in the page's entrance, in ms. */
  from: number;
}) {
  return (
    <section className="artist-rise mt-4" style={{ animationDelay: `${from}ms` }}>
      <h3 className="mb-1 px-1.5 text-heading font-semibold text-cream-50">{title}</h3>
      {/* Room above the covers, taken from under the heading: the shelf scrolls
          sideways, which cuts off whatever goes past its top too, and a cover
          lifts 2px under the pointer with its 1px edge round it. */}
      <ul className="flex gap-3 overflow-x-auto px-1.5 pt-1 pb-2">
        {records.map((record) => (
          <li key={record.id} className="w-[84px] shrink-0">
            <button type="button" onClick={() => onOpen(record)} className="group/record block w-full text-left">
              <span className="flex h-[84px] w-[84px] items-center justify-center overflow-hidden rounded bg-shell-700 text-title font-semibold text-brass-400 ring-1 ring-[var(--color-edge)] transition-transform duration-200 group-hover/record:-translate-y-0.5">
                {record.coverArtUrl ? (
                  <img src={record.coverArtUrl} crossOrigin="anonymous" alt="" draggable={false} className="h-full w-full object-cover" />
                ) : (
                  record.name.trim().charAt(0).toUpperCase()
                )}
              </span>
              <span className="mt-1 block truncate text-meta text-cream-100">{record.name}</span>
              <span className="block truncate text-label text-cream-400">{record.year}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
