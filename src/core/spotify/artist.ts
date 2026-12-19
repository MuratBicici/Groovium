import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import {
  albumTracks,
  artistById,
  artistNamed,
  artistReleases,
  songsByArtist,
  type ArtistRef,
  type SpotifyAlbum,
  type SpotifyArtist,
} from '@/core/providers/spotifyApi';
import { normalize } from '@/core/station';
import type { TrackMetadata } from '@/core/types';
import { isTauri } from '@/core/utils/env';
import { log } from '@/platform/log';

/**
 * An artist's page: who they are, what of theirs is played most, and their
 * records.
 *
 * Opened from wherever an artist is named — the deck, a song's menu, the
 * search, an album — and so held here, for the whole window, rather than by
 * any one of those.
 */

/** Which artist's page is open, if any. A new `at` replays its entrance. */
export const useArtistPage = create<{ shown: { artist: ArtistRef; at: number } | null }>(() => ({ shown: null }));

let opened = 0;

export function openArtist(artist: ArtistRef): void {
  // Said, so a press that seems to do nothing can be told from one never heard.
  log('info', 'artist', 'opening an artist\'s page', { name: artist.name, byId: artist.id !== undefined });
  opened += 1;
  useArtistPage.setState({ shown: { artist, at: opened } });
}

export function closeArtist(): void {
  useArtistPage.setState({ shown: null });
}

/** How many songs the page lists as the artist's most played. */
export const POPULAR = 10;

/** How long a page's answers are kept: a second visit costs Spotify nothing. */
const KEPT_FOR_MS = 30 * 60_000;
/** How many artists' answers are kept. */
const KEEP = 24;

interface Kept<T> {
  at: number;
  value: Promise<T>;
}

function keeper<T>() {
  const kept = new Map<string, Kept<T>>();
  return (key: string, ask: () => Promise<T>): Promise<T> => {
    const known = kept.get(key);
    if (known && Date.now() - known.at < KEPT_FOR_MS) return known.value;
    const value = ask();
    kept.set(key, { at: Date.now(), value });
    // A failure is about the moment, not the artist: not kept.
    value.catch(() => {
      if (kept.get(key)?.value === value) kept.delete(key);
    });
    while (kept.size > KEEP) {
      const oldest = kept.keys().next().value;
      if (oldest !== undefined) kept.delete(oldest);
    }
    return value;
  };
}

const artists = keeper<SpotifyArtist | null>();
const popular = keeper<TrackMetadata[]>();
const releases = keeper<SpotifyAlbum[]>();
const everything = keeper<SongGroup[]>();

/** The artist a page is for, from an id or, failing one, a name. */
export function artistFor(ref: ArtistRef): Promise<SpotifyArtist | null> {
  return ref.id
    ? artists(`id:${ref.id}`, () => artistById(ref.id as string))
    : artists(`name:${ref.name.trim().toLocaleLowerCase()}`, () => artistNamed(ref.name));
}

/** Their most played songs, most played first. */
export function popularSongs(artist: SpotifyArtist): Promise<TrackMetadata[]> {
  return popular(artist.id, async () => {
    const [songs, order] = await Promise.all([songsByArtist(artist), playedMost(artist.name)]);
    return rankedBy(songs, order, POPULAR);
  });
}

/** Their albums and singles, newest first. */
export function releasesOf(artist: SpotifyArtist): Promise<SpotifyAlbum[]> {
  return releases(artist.id, () => artistReleases(artist.id));
}

/** Their songs under one heading on their page: an album's, or the singles'. */
export interface SongGroup {
  /** The album they are on, or nothing for the songs that came out as singles. */
  album: SpotifyAlbum | null;
  tracks: TrackMetadata[];
}

/**
 * Every song of theirs, album by album, then the singles that are on none of
 * the albums.
 *
 * Spotify has no list of an artist's songs; their records' own songs are the
 * nearest thing, so one request for each record, which the request gates
 * spread over a few seconds. A record that does not answer is left out and
 * said so in the log; only when none answers is it a failure.
 */
export function allSongsOf(artist: SpotifyArtist): Promise<SongGroup[]> {
  return everything(artist.id, async () => {
    const records = await releasesOf(artist);
    const answers = await Promise.allSettled(records.map((record) => albumTracks(record)));
    const songs = new Map<string, TrackMetadata[]>();
    answers.forEach((answer, at) => {
      const record = records[at];
      if (!record) return;
      if (answer.status === 'fulfilled') songs.set(record.id, answer.value);
      else log('warn', 'artist', 'a record\'s songs did not come', { record: record.name, error: answer.reason });
    });
    if (records.length > 0 && songs.size === 0) {
      const first = answers.find((answer) => answer.status === 'rejected');
      throw first?.status === 'rejected' ? first.reason : new Error('No record of theirs answered.');
    }
    return songGroups(records, songs, artist.id);
  });
}

/**
 * Records' songs as their page lists them: albums first, each song once —
 * under the first album it is on, or among the singles if it is on none —
 * and only the songs this artist is on, not every song of a compilation.
 */
export function songGroups(
  records: readonly SpotifyAlbum[],
  songs: ReadonlyMap<string, readonly TrackMetadata[]>,
  artistId: string,
): SongGroup[] {
  const seen = new Set<string>();
  const fresh = (record: SpotifyAlbum) =>
    (songs.get(record.id) ?? []).filter((song) => {
      if (song.artists && !song.artists.some((a) => a.id === artistId)) return false;
      const key = normalize(song.title);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const { albums, singles } = shelved(records);
  const groups: SongGroup[] = albums.map((album) => ({ album, tracks: fresh(album) })).filter((g) => g.tracks.length > 0);
  const loose = singles.flatMap(fresh);
  if (loose.length > 0) groups.push({ album: null, tracks: loose });
  return groups;
}

/** Their songs that are not among `played`, by name, in a new order each time. */
export function restOf(played: readonly TrackMetadata[], all: readonly TrackMetadata[], random = Math.random): TrackMetadata[] {
  const known = new Set(played.map((song) => normalize(song.title)));
  const rest = all.filter((song) => !known.has(normalize(song.title)));
  for (let i = rest.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [rest[i], rest[j]] = [rest[j] as TrackMetadata, rest[i] as TrackMetadata];
  }
  return rest;
}

/**
 * The names of an artist's songs in the order they are played, from Deezer;
 * none when it does not know them or does not answer, and then the page keeps
 * Spotify's order rather than failing.
 */
async function playedMost(name: string): Promise<string[]> {
  if (!isTauri()) return [];
  try {
    return await invoke<string[]>('deezer_artist_top', { artist: name });
  } catch (err) {
    log('warn', 'artist', 'Deezer passed over for the order of the popular songs', err);
    return [];
  }
}

/**
 * Songs in the order of `order` — names, the most played first — then the
 * rest as they came, `limit` in all, each song once.
 *
 * A song is matched by its name stripped of versions and features, which is
 * how Deezer gives it; the first of a name's several releases is the one
 * kept, so the list is ten songs rather than one song ten ways.
 */
export function rankedBy(songs: readonly TrackMetadata[], order: readonly string[], limit: number): TrackMetadata[] {
  const byName = new Map<string, TrackMetadata>();
  for (const song of songs) {
    const key = normalize(song.title);
    if (key && !byName.has(key)) byName.set(key, song);
  }
  const ranked: TrackMetadata[] = [];
  const taken = new Set<string>();
  const take = (key: string) => {
    const song = byName.get(key);
    if (!song || taken.has(key) || ranked.length >= limit) return;
    taken.add(key);
    ranked.push(song);
  };
  for (const name of order) take(normalize(name));
  for (const key of byName.keys()) take(key);
  return ranked;
}

/** A shelf of each: albums and singles apart, in the order they came. */
export function shelved(records: readonly SpotifyAlbum[]): { albums: SpotifyAlbum[]; singles: SpotifyAlbum[] } {
  return {
    albums: records.filter((r) => r.kind !== 'single'),
    singles: records.filter((r) => r.kind === 'single'),
  };
}

/** Whether a song is by this artist: by id where the song has them, by name where it does not. */
export function isBy(track: TrackMetadata | null, artist: SpotifyArtist): boolean {
  if (!track || track.source !== 'spotify') return false;
  if (track.artists) return track.artists.some((a) => a.id === artist.id);
  const name = normalize(artist.name);
  return track.artist.split(',').some((part) => normalize(part) === name);
}

/** The artists of a song, to open a page by: with their ids where the song has them. */
export function artistsOf(track: TrackMetadata): ArtistRef[] {
  if (track.artists?.length) return track.artists;
  return track.artist
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => ({ name }));
}
