import type { TrackMetadata } from '@/core/types';
import { account } from '@/core/security/spotifyAuth';
import { artistCounts, heard, lastHeard, type Heard } from '@/core/listening/history';
import { artistTags, hasToken, tagTracks, type SimilarTrack, type Tag } from '@/core/station/listenbrainz';
import { artistKey, matchKey, trackKey } from '@/core/station';
import { log } from '@/platform/log';
import {
  likedTracks,
  savedAlbums,
  searchTracks,
  topArtists,
  topSongAlbums,
  type SpotifyAlbum,
  type TopAlbum,
} from './spotifyApi';
import { played, type Played } from './spotifySpotlight';

/**
 * The shelves on the Spotify drawer's front page that are built from
 * somebody's listening rather than read off a list of theirs.
 *
 * Three of them. What was listened to lately, from the app's own log and
 * Spotify's laid together. A shelf for each of the few genres somebody plays
 * most, made once a day. And the songs they liked.
 *
 * The genre shelves are the expensive ones. The genres are MusicBrainz tags, read through ListenBrainz,
 * which cost Spotify nothing, and the songs are found on Spotify by name: a
 * few dozen searches on the day a shelf is first made, fewer after, since a
 * song found once is remembered. Once a day, against a quota that runs out in
 * the hundreds.
 */

// --- Lately ------------------------------------------------------------------

/** Where a song on the recent shelf was last heard. */
export type Where = 'here' | 'elsewhere';

export interface Recent {
  track: TrackMetadata;
  where: Where;
  at: number;
}

/** How many records the recent shelf holds. */
export const RECENT_SHOWN = 30;

/**
 * How long after a listen here Spotify may log it and still mean the same one.
 *
 * Spotify logs a song when it stops, and this app when it has played for half
 * a minute, so the same listen is two times a song's length apart. Past that
 * and a few minutes more, Spotify's entry is somebody listening again,
 * somewhere else.
 */
const SAME_LISTEN_MS = 5 * 60_000;

/**
 * The app's own listening and Spotify's, as one shelf, newest first.
 *
 * Each song once, where it was last heard. A song in both logs at about the
 * same time is one listen, here — Spotify logs what this app plays as well.
 * Spotify's track is the one kept when it has one, since it was asked about
 * more recently.
 */
export function blendRecent(ours: readonly Heard[], theirs: readonly Played[], limit = RECENT_SHOWN): Recent[] {
  const byId = new Map<string, Recent>();
  for (const entry of lastHeard(ours, 'spotify')) {
    byId.set(entry.track.id, { track: entry.track, where: 'here', at: entry.at });
  }
  for (const entry of theirs) {
    const at = entry.at ?? 0;
    const known = byId.get(entry.track.id);
    if (!known) {
      byId.set(entry.track.id, { track: entry.track, where: 'elsewhere', at });
      continue;
    }
    const later = at - known.at > entry.track.duration + SAME_LISTEN_MS;
    byId.set(entry.track.id, later ? { track: entry.track, where: 'elsewhere', at } : { ...known, track: entry.track });
  }
  return [...byId.values()].sort((a, b) => b.at - a.at).slice(0, limit);
}

/** The recent shelf, asking Spotify no more often than its own row does. */
export async function recentShelf(): Promise<Recent[]> {
  return blendRecent(heard(), await played('recent'));
}

// --- Genres ------------------------------------------------------------------

/** How many genre shelves. */
export const GENRE_SHELVES = 3;

/** How many songs on each. */
export const GENRE_SHOWN = 12;

/** No more than this many songs by one artist on a genre shelf. */
const PER_ARTIST = 2;

/** How many artists' tags make up somebody's taste. */
const ARTISTS_WEIGHED = 12;

/**
 * Spotify searches one shelf may spend finding its songs.
 *
 * A little over the shelf's length, for the songs Spotify does not have under
 * the name ListenBrainz gives. Each answer is kept (see `FOUND_KEY`), so a second
 * day under the same tag costs less than the first.
 */
const SEARCHES_PER_SHELF = 16;

/** How many of a tag's pages a day may start on. Fifty songs to a page. */
const PAGES = 4;

/** A tag weaker than this on an artist says little about them. Weights run from 0 to 100, the strongest at 100. */
const WEAKEST_TAG = 10;

/**
 * Tags that say how somebody feels about an artist, or where they are from,
 * rather than what the music is. "Daha çok seen live" is not a shelf.
 */
const NOT_A_GENRE = new Set([
  'seen live', 'favorites', 'favourites', 'favorite', 'favourite', 'love', 'loved', 'awesome',
  'beautiful', 'amazing', 'best', 'cool', 'good', 'great', 'my favorite', 'albums i own',
  'female vocalists', 'male vocalists', 'female vocalist', 'male vocalist', 'female', 'male',
  'spotify', 'under 2000 listeners', 'all', 'music', 'british', 'american', 'english', 'uk',
  'usa', 'canadian', 'australian', 'german', 'french', 'swedish', 'norwegian', 'japanese',
  'korean', 'turkish', 'turkey', 'irish', 'scottish', 'italian', 'spanish', 'dutch',
]);

/** Whether a tag names a kind of music rather than an opinion, a place, or the artist. */
export function isGenre(tag: string, artist: string): boolean {
  const name = tag.trim().toLowerCase();
  return name.length > 1 && !NOT_A_GENRE.has(name) && name !== artist.trim().toLowerCase();
}

/**
 * Whose taste this is, as artists with a weight each, heaviest first.
 *
 * Two voices. The app's own log, where an artist counts for how often they
 * were heard against whoever was heard most — weighted double, because it is
 * this app's listening the shelves are meant to be about. And Spotify's top
 * artists, each worth a little less the further down the list it is, which
 * is a few weeks of listening everywhere.
 */
export function weighArtists(
  top: readonly string[],
  counts: ReadonlyMap<string, number>,
  howMany = ARTISTS_WEIGHED,
): [string, number][] {
  const weight = new Map<string, number>();
  const add = (name: string, by: number) => {
    const key = name.trim().toLowerCase();
    if (key) weight.set(key, (weight.get(key) ?? 0) + by);
  };
  const most = Math.max(0, ...counts.values());
  for (const [name, count] of counts) add(name, (2 * count) / most);
  top.forEach((name, rank) => add(name, 1 - rank / (top.length + 1)));
  return [...weight].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, howMany);
}

/**
 * The genres somebody plays most, best first: each artist's tags, by how
 * strongly listeners file them there and how much the artist weighs.
 */
export function pickGenres(
  artists: readonly (readonly [string, number])[],
  tags: ReadonlyMap<string, readonly Tag[]>,
  howMany = GENRE_SHELVES,
): string[] {
  const score = new Map<string, number>();
  for (const [artist, weight] of artists) {
    for (const tag of tags.get(artist) ?? []) {
      if (tag.count < WEAKEST_TAG || !isGenre(tag.name, artist)) continue;
      const name = tag.name.trim().toLowerCase();
      score.set(name, (score.get(name) ?? 0) + (weight * tag.count) / 100);
    }
  }
  return [...score]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, howMany)
    .map(([genre]) => genre);
}

/**
 * A day, as the shelves count them: the local calendar date.
 *
 * Local rather than UTC, so the shelves change overnight where somebody is
 * and not at some hour of the afternoon.
 */
export function dayOf(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/** A number from a string, the same every time. */
function seedOf(text: string): number {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return Math.abs(hash);
}

/**
 * Which page of a tag today's shelf is taken from.
 *
 * The same all day, and different from one day to the next, so the shelf is
 * new each morning without being new each time the drawer opens.
 */
export function pageFor(genre: string, day: string): number {
  return (seedOf(`${genre}|${day}`) % PAGES) + 1;
}

/** The same list in an order that holds for the day and changes with it. */
export function dayOrder<T>(items: readonly T[], seed: string): T[] {
  let state = seedOf(seed) || 1;
  const next = () => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return state / 0x80000000;
  };
  const out = [...items];
  for (let at = out.length - 1; at > 0; at--) {
    const other = Math.floor(next() * (at + 1));
    [out[at], out[other]] = [out[other] as T, out[at] as T];
  }
  return out;
}

/**
 * What to look for on Spotify, in order: nothing already heard here, nothing
 * twice, and no artist more than twice.
 */
export function worthLooking(
  candidates: readonly SimilarTrack[],
  heardKeys: ReadonlySet<string>,
): SimilarTrack[] {
  const perArtist = new Map<string, number>();
  const seen = new Set<string>();
  const kept: SimilarTrack[] = [];
  for (const candidate of candidates) {
    const key = matchKey(candidate.artist, candidate.title);
    if (heardKeys.has(key) || seen.has(key)) continue;
    const artist = artistKey(candidate.artist);
    const already = perArtist.get(artist) ?? 0;
    if (already >= PER_ARTIST) continue;
    perArtist.set(artist, already + 1);
    seen.add(key);
    kept.push(candidate);
  }
  return kept;
}

export interface GenreShelf {
  genre: string;
  tracks: TrackMetadata[];
}

/** Why there are no genre shelves, when there are none. */
export type NoShelves = 'no-key' | 'nothing-yet' | null;

export interface Saved {
  account: string | null;
  day: string;
  shelves: GenreShelf[];
}

const SHELVES_KEY = 'groovium.genreShelves';
const TAGS_KEY = 'groovium.artistTags';
const FOUND_KEY = 'groovium.foundOnSpotify';

/** An artist's tags move over months; a month is plenty. */
const TAGS_KEPT_FOR_MS = 30 * 24 * 60 * 60_000;
/** A song Spotify did not have under a name may arrive; asked again after a week. */
const MISSING_KEPT_FOR_MS = 7 * 24 * 60 * 60_000;
/** Songs found by name, kept. Past this the oldest go. */
const FOUND_KEPT = 400;

function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Refused: asked again tomorrow, which costs a few searches and nothing else.
  }
}

function readSaved(): Saved | null {
  const value = readJson(SHELVES_KEY) as Partial<Saved> | null;
  if (!value || typeof value.day !== 'string' || !Array.isArray(value.shelves)) return null;
  const shelves = value.shelves.filter(
    (shelf): shelf is GenreShelf =>
      typeof shelf?.genre === 'string' && Array.isArray(shelf.tracks) && shelf.tracks.length > 0,
  );
  return { account: typeof value.account === 'string' ? value.account : null, day: value.day, shelves };
}

/** Answers kept between launches, each with when it was had. */
export type Kept<T> = Record<string, { at: number; value: T }>;

function readKept<T>(key: string): Kept<T> {
  const value = readJson(key);
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Kept<T>) : {};
}

/**
 * Whether the shelves saved earlier are the ones to show now.
 *
 * Saved today, whatever is on them: a day is only saved once it has been made
 * whole, so an empty one has been tried and trying again would find the same.
 *
 * An account nobody could name counts as the same one. Signing out removes the
 * saved shelves, so what is here is this person's; and read as a different
 * account, one failed look at who is signed in spent the day's searches again.
 */
export function stillGood(saved: Saved, day: string, who: string | null): boolean {
  return saved.day === day && (who === null || saved.account === null || saved.account === who);
}

/** How many ListenBrainz or Spotify questions go out together while shelves are being made. */
const ASKED_AT_ONCE = 4;

/**
 * The songs of one shelf, in the order given: from what was kept, or searched
 * for on Spotify a few at a time.
 *
 * A batch is never longer than the songs the shelf still needs, so nothing is
 * searched for that one at a time would not have been, and the quota it costs
 * is what it was. What is found goes into `found`. A refusal ends it with what
 * it has, and says the shelf is not whole.
 */
export async function fillShelf(
  candidates: readonly SimilarTrack[],
  found: Kept<TrackMetadata | null>,
  now: number,
  search: (candidate: SimilarTrack, key: string) => Promise<TrackMetadata | null>,
): Promise<{ tracks: TrackMetadata[]; whole: boolean }> {
  const tracks: TrackMetadata[] = [];
  let searches = SEARCHES_PER_SHELF;
  let next = 0;
  while (tracks.length < GENRE_SHOWN && next < candidates.length) {
    const batch: { key: string; answer: Promise<TrackMetadata | null>; searched: boolean }[] = [];
    let asking = 0;
    while (next < candidates.length && batch.length < GENRE_SHOWN - tracks.length && asking < ASKED_AT_ONCE) {
      const candidate = candidates[next++] as SimilarTrack;
      const key = matchKey(candidate.artist, candidate.title);
      const known = found[key];
      if (known && (known.value !== null || now - known.at < MISSING_KEPT_FOR_MS)) {
        batch.push({ key, answer: Promise.resolve(known.value), searched: false });
      } else if (searches > 0) {
        searches -= 1;
        asking += 1;
        batch.push({ key, answer: search(candidate, key), searched: true });
      }
    }

    let whole = true;
    const answers = await Promise.allSettled(batch.map((entry) => entry.answer));
    for (const [place, answer] of answers.entries()) {
      const entry = batch[place] as (typeof batch)[number];
      if (answer.status === 'rejected') {
        log('warn', 'home', 'a search was refused', answer.reason);
        whole = false;
        continue;
      }
      if (entry.searched) found[entry.key] = { at: now, value: answer.value };
      if (answer.value) tracks.push(answer.value);
    }
    if (!whole) return { tracks, whole };
  }
  return { tracks, whole: true };
}

/** A song on Spotify by name. Its field search is fuzzy: only the song asked for will do. */
async function findOnSpotify(candidate: SimilarTrack, key: string): Promise<TrackMetadata | null> {
  const results = await searchTracks(`track:${candidate.title} artist:${candidate.artist}`);
  return results.find((result) => trackKey(result) === key && !result.unplayable) ?? null;
}

/** Counted up by signing out, so an answer in the air for the last person is not kept. */
let era = 0;
let building: Promise<GenreAnswer> | null = null;
/** Last answered that there are no shelves, this run of the app: nothing to wait for on the next opening. */
let answeredNone = false;

export interface GenreAnswer {
  shelves: GenreShelf[];
  none: NoShelves;
}

/**
 * Whether the drawer should show shelves being made.
 *
 * Not for today's, which are kept and arrive at once: empty sleeves for the
 * moment that takes would be a flicker on every opening. Not after being told
 * there are none, for the same reason.
 */
export function shelvesAreComing(now = Date.now()): boolean {
  if (answeredNone) return false;
  const saved = readSaved();
  return !saved || saved.day !== dayOf(now);
}

/**
 * Today's genre shelves: made once a day and kept, or made now.
 *
 * The genres are ListenBrainz's tags for the artists somebody plays most — Spotify
 * still has a field for genres and leaves it empty for most artists — and the
 * songs are the ones most listened to under each tag, found on Spotify by
 * name. Without a ListenBrainz token there are none, and the answer says why.
 *
 * A day on which a search was refused is not saved, so the next opening tries
 * again rather than the drawer being a shelf short until tomorrow.
 */
export function genreShelves(now = Date.now()): Promise<GenreAnswer> {
  const asked = era;
  building ??= make(now, asked)
    .then((answer) => {
      if (asked === era) answeredNone = answer.none !== null;
      return answer;
    })
    .finally(() => {
      building = null;
    });
  return building;
}

async function make(now: number, asked: number): Promise<GenreAnswer> {
  const who = await account()
    .then((found) => found?.id ?? null)
    .catch(() => null);
  const day = dayOf(now);
  const saved = readSaved();
  if (saved && stillGood(saved, day, who)) {
    return { shelves: saved.shelves, none: saved.shelves.length === 0 ? 'nothing-yet' : null };
  }

  const listened = heard();
  const top = await topArtists()
    .then((artists) => artists.map((artist) => artist.name))
    // Spotify's half of the taste is a help, not a need.
    .catch(() => [] as string[]);
  const artists = weighArtists(top, artistCounts(listened, 'spotify'));
  if (artists.length === 0) return { shelves: [], none: 'nothing-yet' };

  // Each artist's tags, from what was kept or from ListenBrainz.
  const keptTags = readKept<Tag[]>(TAGS_KEY);
  const tags = new Map<string, Tag[]>();
  const unknown: string[] = [];
  for (const [artist] of artists) {
    const kept = keptTags[artist];
    if (kept && now - kept.at < TAGS_KEPT_FOR_MS) tags.set(artist, kept.value);
    else unknown.push(artist);
  }
  for (let at = 0; at < unknown.length; at += ASKED_AT_ONCE) {
    const batch = unknown.slice(at, at + ASKED_AT_ONCE);
    const answers = await Promise.allSettled(batch.map((artist) => artistTags(artist)));
    for (const [place, answer] of answers.entries()) {
      const artist = batch[place] as string;
      if (answer.status === 'fulfilled') {
        tags.set(artist, answer.value);
        keptTags[artist] = { at: now, value: answer.value };
        continue;
      }
      // Without a key every artist fails the same way; asking the rest would
      // only fail that many more times.
      if (!(await hasToken().catch(() => false))) return { shelves: [], none: 'no-key' };
      log('warn', 'home', 'could not read an artist’s tags', answer.reason);
    }
  }
  if (asked === era) writeJson(TAGS_KEY, keptTags);

  const genres = pickGenres(artists, tags);
  log('info', 'home', `genres: ${genres.join(', ') || 'none'}, from ${artists.length} artists`);
  if (genres.length === 0) return { shelves: [], none: 'nothing-yet' };

  const found = readKept<TrackMetadata | null>(FOUND_KEY);
  const taken = new Set(listened.map((entry) => trackKey(entry.track)));
  const shelves: GenreShelf[] = [];
  let whole = true;
  for (const genre of genres) {
    let candidates: SimilarTrack[];
    try {
      candidates = await tagTracks(genre, pageFor(genre, day));
      // A small tag may not run to the page today starts on.
      if (candidates.length === 0) candidates = await tagTracks(genre, 1);
    } catch (err) {
      log('warn', 'home', `could not read the songs under ${genre}`, err);
      whole = false;
      continue;
    }

    const filled = await fillShelf(worthLooking(dayOrder(candidates, `${genre}|${day}`), taken), found, now, findOnSpotify);
    for (const track of filled.tracks) taken.add(trackKey(track));
    if (filled.tracks.length > 0) shelves.push({ genre, tracks: filled.tracks });
    if (!filled.whole) {
      // Refused: no more searching today, and the day is not saved.
      whole = false;
      break;
    }
  }

  if (asked === era) {
    const newest = Object.entries(found)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, FOUND_KEPT);
    writeJson(FOUND_KEY, Object.fromEntries(newest));
    if (whole) writeJson(SHELVES_KEY, { account: who, day, shelves } satisfies Saved);
  }
  return { shelves, none: shelves.length === 0 ? 'nothing-yet' : null };
}

/** What is kept changes when somebody likes a song or saves an album, which a few minutes covers. */
const LIKED_KEEPS_FOR = 5 * 60_000;

// --- Saved: the liked songs as one playlist, and the albums kept ----------------

/** How many saved albums go on the shelf after the liked songs. */
export const SAVED_SHOWN = 30;

export interface SavedAnswer {
  /** How many liked songs there are, for the playlist that holds them. */
  likedTotal: number;
  albums: SpotifyAlbum[];
}

let saved: { at: number; answer: SavedAnswer } | null = null;
let saving: Promise<SavedAnswer> | null = null;

/**
 * What somebody keeps on Spotify: how many songs they liked, which the shelf
 * shows as one playlist, and the albums they saved, newest first.
 */
export function savedShelf(): Promise<SavedAnswer> {
  if (saved && Date.now() - saved.at < LIKED_KEEPS_FOR) return Promise.resolve(saved.answer);
  const asked = era;
  saving ??= Promise.all([likedTracks(1), savedAlbums(SAVED_SHOWN)])
    .then(([songs, kept]) => {
      // A single is one song, which the liked songs already hold: only albums here.
      const answer = { likedTotal: songs.total, albums: kept.albums.filter((album) => album.trackCount > 1) };
      if (asked === era) saved = { at: Date.now(), answer };
      return answer;
    })
    .finally(() => {
      saving = null;
    });
  return saving;
}

/** Read what is kept again next time: a song was liked or an album saved from here. */
export function forgetSaved(): void {
  saved = null;
}

// --- Top albums --------------------------------------------------------------

/** How many albums go on the shelf of the most played. */
export const TOP_ALBUMS_SHOWN = 20;

/** Spotify's top songs move over weeks, not minutes. */
const TOP_ALBUMS_KEEP_FOR = 30 * 60_000;

/**
 * Two different songs from it heard here before an album counts. Songs, not
 * plays: one song played twice is a single somebody liked, and a single is
 * not an album.
 */
const OWN_SONGS_TO_COUNT = 2;

let topFromSpotify: { at: number; albums: TopAlbum[] } | null = null;

/** The albums played most here: Spotify songs heard in this app, counted by the album they came from. */
export function ownTopAlbums(entries: readonly Heard[]): { album: SpotifyAlbum; plays: number }[] {
  const counted = new Map<string, { album: SpotifyAlbum; plays: number; songs: Set<string> }>();
  for (const { track } of entries) {
    if (track.source !== 'spotify' || !track.albumId) continue;
    const known = counted.get(track.albumId);
    if (known) {
      known.plays += 1;
      known.songs.add(track.id);
      continue;
    }
    // The first name of the credit as it is written: `firstArtist` is a key, in lower case.
    const artist = (track.artist.split(',')[0] ?? '').trim();
    const album: SpotifyAlbum = { id: track.albumId, name: track.album, artist, trackCount: 0 };
    if (track.coverArtUrl) album.coverArtUrl = track.coverArtUrl;
    counted.set(track.albumId, { album, plays: 1, songs: new Set([track.id]) });
  }
  return [...counted.values()]
    .filter((own) => own.songs.size >= OWN_SONGS_TO_COUNT)
    .map(({ album, plays }) => ({ album, plays }));
}

/**
 * The two lists made one: Spotify's score — three for each song on the last
 * month's list, two on the half year's, one on all time's — and one for each
 * play here. Spotify's description of an album wins where both have it.
 */
export function blendTopAlbums(
  spotify: readonly TopAlbum[],
  own: readonly { album: SpotifyAlbum; plays: number }[],
  limit = TOP_ALBUMS_SHOWN,
): SpotifyAlbum[] {
  const scored = new Map<string, { album: SpotifyAlbum; score: number }>();
  for (const { album, score } of spotify) scored.set(album.id, { album, score });
  for (const { album, plays } of own) {
    const known = scored.get(album.id);
    if (known) known.score += plays;
    else scored.set(album.id, { album, score: plays });
  }
  return [...scored.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.album);
}

/**
 * The albums played most lately: from Spotify's top songs, kept half an hour,
 * and this app's own log, read fresh. Spotify not answering leaves the shelf
 * to the log rather than empty.
 */
export async function topAlbumsShelf(): Promise<SpotifyAlbum[]> {
  const asked = era;
  let fromSpotify = topFromSpotify && Date.now() - topFromSpotify.at < TOP_ALBUMS_KEEP_FOR ? topFromSpotify.albums : null;
  if (!fromSpotify) {
    try {
      fromSpotify = await topSongAlbums();
      if (asked === era) topFromSpotify = { at: Date.now(), albums: fromSpotify };
    } catch (err) {
      log('warn', 'home', 'could not read the top songs for the albums shelf', err);
      fromSpotify = [];
    }
  }
  return blendTopAlbums(fromSpotify, ownTopAlbums(heard()));
}

/** Forget everything here about the account that is signing out, saved and in memory. */
export function forgetHome(): void {
  era += 1;
  building = null;
  answeredNone = false;
  saved = null;
  saving = null;
  topFromSpotify = null;
  try {
    localStorage.removeItem(SHELVES_KEY);
    // The artists looked up as well. Genres are no secret, but which artists
    // were worth looking up says who was being listened to.
    localStorage.removeItem(TAGS_KEY);
    localStorage.removeItem(FOUND_KEY);
  } catch {
    // Nothing to remove, or nowhere to remove it from.
  }
}
