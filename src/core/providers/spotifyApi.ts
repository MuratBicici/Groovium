import { accessToken } from '@/core/security/spotifyAuth';
import { say } from '@/core/i18n';
import { log } from '@/platform/log';
import { noteRelinked } from '@/core/spotify/playable';
import type { Restriction, TrackMetadata } from '@/core/types';

/**
 * The slice of Spotify's Web API this app touches.
 *
 * Searching, playing, and the request machinery the rest of this folder is
 * built on. Playlists live next door in `spotifyPlaylists.ts`, which imports
 * `request` and `toTrackMetadata` from here.
 *
 * This file used to say that listing someone's playlists never worked, because
 * `/me/playlists` needs `playlist-read-private` and the scope set deliberately
 * excluded it. That was true and is not any more: the drawer asks for the
 * playlist scopes now, and the note stays here as the reason the grant is
 * wider than it was rather than as a warning.
 */

const API_BASE = 'https://api.spotify.com/v1';

/**
 * How long one leg of a request may take before Spotify counts as unanswered.
 *
 * `fetch` has no deadline of its own. A refused connection rejects and a dead
 * route eventually does, but the case in between does not: a socket that is
 * open and will never deliver — a laptop that changed network, a VPN that went
 * away, a WiFi roam — leaves the promise pending for as long as the operating
 * system keeps the connection, which on Windows is minutes and can be forever.
 *
 * `stallWatch` already says the watchdog's whole premise is that "an unanswered
 * request stalls on its own". It did not. The watchdog books its next check
 * from the `finally` of the last one, so one request that never came back was
 * one watchdog that never ran again — and the clock, which is a separate timer
 * and knows nothing about audio, went on filling the bar over silence until
 * somebody pressed pause. That is the fault this deadline closes, and
 * `SpotifyProvider` closes the other half of it.
 *
 * Ten seconds. Longer than any answer this app waits on in practice, and short
 * enough to land inside the watchdog's own patience rather than outside it.
 * Per leg rather than per call, so the honest wait a 429 asks for does not
 * spend somebody else's deadline.
 */
export const REQUEST_DEADLINE_MS = 10_000;

/**
 * Run one network leg under the deadline.
 *
 * A leg is a thing that can hang on its own: the exchange that ends when the
 * headers arrive, and then the reading of the body, which is a second wait over
 * the same socket and can stall by itself.
 *
 * The abort is what makes the promise settle; the error is rewritten because
 * "The user aborted a request" is a sentence about a user who did nothing of
 * the kind, and it would be shown to them.
 */
async function within<T>(control: AbortController, leg: () => Promise<T>): Promise<T> {
  const bell = setTimeout(() => control.abort(), REQUEST_DEADLINE_MS);
  try {
    return await leg();
  } catch (err) {
    if (control.signal.aborted) {
      log('warn', 'spotify', `no answer within ${REQUEST_DEADLINE_MS / 1000}s`);
      throw new SpotifyError(say('spotify.tookTooLong'), 408);
    }
    throw err;
  } finally {
    clearTimeout(bell);
  }
}

/** Spotify caps this at 10 for Development Mode apps; it was 50 until Feb 2026. */
export const SEARCH_LIMIT = 10;

/**
 * Longest `Retry-After` worth honouring before giving up.
 *
 * Spotify limits on a rolling 30-second window, so a wait it asks for is
 * normally seconds. Anything much longer means the app is being told to stop
 * rather than to slow down, and blocking a caller on it would be worse than
 * failing.
 */
const MAX_RETRY_AFTER_MS = 10_000;

/**
 * When Spotify will take another request, per endpoint family.
 *
 * Kept per family rather than for the app as a whole, because that is how the
 * quota is spent. Measured on a real registration that had been searching too
 * much: `/search` answered 429 with `QUOTA_EXCEEDED` while `/me` and
 * `/me/playlists` both answered 200 in the same second. One gate for
 * everything would have taken the shelf and the transport down with the search
 * box, which is a worse app than the one Spotify was refusing.
 *
 * Still shared between callers within a family, because within one the limit
 * really is per registration: the search box and the station's background
 * lookups are the same `/search` quota, and a gate each of them kept
 * separately would be no gate at all.
 *
 * This exists because being throttled used to make it worse. Every keystroke
 * ran a search, every search was refused, and every refusal was politely
 * retried once — so the app answered "you are sending too many requests" by
 * sending twice as many, and stayed refused for as long as anyone kept typing.
 */
const gates = new Map<string, { until: number; blindWait: number }>();

/**
 * How long to wait when Spotify refuses without saying how long.
 *
 * It usually names a number and then this is never used. When it does not, a
 * fixed guess is barely a back-off at all: a second passes, the next request is
 * refused exactly as before, and the wait resets to a second — which is what
 * "always one second, never opens" looks like from the outside, and which keeps
 * the app in the window it is trying to get out of.
 *
 * So each refusal in a row doubles it, and anything that gets through resets
 * it. An app being told to stop rather than to slow down backs off to a minute
 * and stays there quietly, instead of asking sixty times.
 */
const BLIND_WAIT_MS = 1_000;
const BLIND_WAIT_CAP_MS = 60_000;

/**
 * Longest a gate stays shut, however long Spotify asked for.
 *
 * `MAX_RETRY_AFTER_MS` above bounds the retry *inside* one call. This bounds
 * the refusal that outlives it, which had no bound at all: whatever number
 * arrived in `Retry-After` became the length of the shut gate, so a single
 * answer naming an hour put searching out of reach for an hour, and one naming
 * a day put it out of reach for a day. Nothing cleared it and nothing could —
 * restarting the app clears the gate and the next request re-arms it, which
 * from the outside is a feature that has simply stopped.
 *
 * Five minutes. Long enough to be a real back-off rather than a token one, and
 * short enough that a refusal which has since lapsed costs one request to find
 * out rather than a day of silence. Overrunning what Spotify asked for is the
 * point: the alternative is trusting a number this app cannot verify with the
 * whole of a feature.
 */
export const GATE_CAP_MS = 5 * 60_000;

/**
 * Which quota a path spends, as its first segment.
 *
 * `/search` is its own; everything under `/me` or `/playlists` is that one.
 * Coarse on purpose — Spotify does not publish the shape of this, and the only
 * thing the measurement established is that search is metered apart from the
 * rest.
 *
 * Except the player. Playing, pausing and skipping are under `/me` too, and a
 * gate shut by asking whether songs were liked held up the music for a minute.
 * If Spotify meters them together the player finds out with one request of its
 * own, which is a better trade than the music waiting on a heart.
 */
function family(path: string): string {
  const [first = '', second = ''] = path.replace(/^\//, '').split(/[/?]/);
  return first === 'me' && second === 'player' ? 'me/player' : first;
}

function gateFor(path: string): { until: number; blindWait: number } {
  const key = family(path);
  const gate = gates.get(key) ?? { until: 0, blindWait: BLIND_WAIT_MS };
  gates.set(key, gate);
  return gate;
}

/** Seconds until Spotify will listen again, rounded up, at least one. */
function waitLeft(until: number): number {
  return Math.max(1, Math.ceil((until - Date.now()) / 1000));
}

/**
 * A refusal, with the number Spotify refused by.
 *
 * The status is the part callers act on. "Route not found" and "you may not
 * read this" both arrive as an exception, and treating them the same is how a
 * permission problem turns into a second doomed request whose error is the one
 * that gets shown.
 */
export class SpotifyError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'SpotifyError';
  }
}

/**
 * How long Spotify asked for, in milliseconds.
 *
 * A second when it did not say. Spotify limits on a rolling thirty-second
 * window and usually names a number; a missing header is not permission to
 * carry straight on.
 *
 * Two numbers come out of this and they are not the same one. What is returned
 * is how long to hold the gate shut, which is capped — see `GATE_CAP_MS`. What
 * the caller compares against `MAX_RETRY_AFTER_MS` to decide whether to retry
 * inline is the same number, and capping it there is harmless: a wait long
 * enough to be capped is far longer than the few seconds an inline retry is
 * ever worth.
 */
function retryAfterMs(response: Response, gate: { until: number; blindWait: number }): number {
  const after = Number(response.headers.get('Retry-After'));
  if (Number.isFinite(after) && after > 0) {
    gate.blindWait = BLIND_WAIT_MS;
    return Math.min(after * 1000, GATE_CAP_MS);
  }
  // Already shut by another answer from the same moment: the same refusal,
  // not a second one. Requests in flight together each came back 429 and each
  // doubled the wait, so one refused moment shut the gate for 1, 2, 4… and
  // finally 60 seconds within the same second — and with it the player.
  const left = gate.until - Date.now();
  if (left > 0) return left;
  const wait = gate.blindWait;
  gate.blindWait = Math.min(gate.blindWait * 2, BLIND_WAIT_CAP_MS);
  return wait;
}

async function send(
  path: string,
  token: string,
  init: RequestInit | undefined,
  signal: AbortSignal,
): Promise<Response> {
  return fetch(`${API_BASE}${path}`, {
    ...init,
    signal,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...init?.headers,
    },
  });
}

/**
 * Answers already given, and answers still being fetched.
 *
 * Only searches, and only ones that were asked for with GET. Searching is the
 * quota this app runs out of, and a great deal of what it spends is the same
 * question twice: typing a word and backspacing asks for every prefix on the
 * way down as well as on the way up, and the station looks up the same artist
 * again a few tracks later. None of those answers change in the minutes
 * between.
 *
 * Kept here, around the request, rather than around any one of the functions
 * that make it. There are three of them — `searchTracks`, `searchArtists` and
 * `tracksByArtist` — and a cache on the first is a cache the station walks
 * straight past, which is exactly what it was doing: four fresh searches every
 * time `tracksLikeArtist` was called, for an artist it may well have asked
 * about a minute ago.
 *
 * The second map is the same idea for requests that have not landed yet, so
 * two callers wanting the same thing at the same moment make one request
 * rather than two — the search box and the station overlap easily.
 */
const answered = new Map<string, { at: number; body: unknown }>();
const asking = new Map<string, Promise<unknown>>();

/** Long enough to cover typing and a station's run, short enough to stay true. */
const SEARCH_CACHE_MS = 10 * 60_000;

/** Beyond this the oldest go. A few hundred answers is nothing; unbounded is. */
const SEARCH_CACHE_MAX = 120;

/** Whether this is a question worth remembering the answer to. */
function repeatable(path: string, init?: RequestInit): boolean {
  return (init?.method ?? 'GET') === 'GET' && path.startsWith('/search?');
}

function keep(key: string, body: unknown): void {
  answered.set(key, { at: Date.now(), body });
  if (answered.size <= SEARCH_CACHE_MAX) return;
  // Insertion order, so the first key is the oldest.
  const oldest = answered.keys().next().value;
  if (oldest !== undefined) answered.delete(oldest);
}

/**
 * Ask Spotify, or hand back what it said last time.
 *
 * Not an optimisation. `/search` is the endpoint whose quota runs out — a day
 * of it, on a real registration, and every search is refused until the
 * following day — and the cheapest request is the one that is not made.
 */
export async function request<T>(path: string, init?: RequestInit): Promise<T | null> {
  if (!repeatable(path, init)) return perform<T>(path, init);

  // Lower-cased: Spotify's search does not care about case, so two spellings
  // of the same word are one question.
  const key = path.toLowerCase();
  const known = answered.get(key);
  if (known && Date.now() - known.at < SEARCH_CACHE_MS) return known.body as T | null;

  const already = asking.get(key);
  if (already) return (await already) as T | null;

  const pending = perform<T>(path, init).then(
    (body) => {
      asking.delete(key);
      keep(key, body);
      return body;
    },
    (err: unknown) => {
      // Not remembered. A refusal is about this moment rather than about the
      // question, and caching one would keep answering with it long after the
      // quota came back.
      asking.delete(key);
      throw err;
    },
  );
  asking.set(key, pending);
  return pending;
}

/**
 * How many requests of one family are in the air at once.
 *
 * Opening the app asked for the front page's shelves, the liked songs, the
 * playlists and whether the playing song was liked all in the same moment:
 * ten requests under `/me` in one second, which Spotify answered by refusing
 * all of them, and the app by refusing everything under `/me` for a while.
 * Two at a time, the rest waiting their turn, is the same requests spread over
 * a second or two. The player's family has its own two, so pressing play
 * never waits behind a shelf.
 */
const IN_FLIGHT_PER_FAMILY = 2;

const flights = new Map<string, { running: number; waiting: (() => void)[] }>();

/** Wait for a turn in this family; the answer frees it for the next. */
function turnIn(key: string): Promise<() => void> {
  const flight = flights.get(key) ?? { running: 0, waiting: [] };
  flights.set(key, flight);
  // Handed straight to the next in line rather than given back and taken
  // again, so a request arriving in between cannot slip in over the limit.
  const done = () => {
    const next = flight.waiting.shift();
    if (next) next();
    else flight.running -= 1;
  };
  if (flight.running < IN_FLIGHT_PER_FAMILY) {
    flight.running += 1;
    return Promise.resolve(done);
  }
  return new Promise((resolve) => flight.waiting.push(() => resolve(done)));
}

async function perform<T>(path: string, init?: RequestInit): Promise<T | null> {
  const done = await turnIn(family(path));
  try {
    return await performNow<T>(path, init);
  } finally {
    done();
  }
}

async function performNow<T>(path: string, init?: RequestInit): Promise<T | null> {
  // Refused here rather than on the network. Also after a wait for a turn,
  // since a refusal may have come in the meantime. Sending anyway would be asking a
  // question this app has already been told the answer to, and every one of
  // them counts against the window that has to empty before it can ask again.
  const gate = gateFor(path);
  if (Date.now() < gate.until) {
    throw new SpotifyError(say('spotify.throttled', { seconds: waitLeft(gate.until) }), 429);
  }

  const token = await accessToken();

  // One controller for the whole call, armed a leg at a time. Aborting it once
  // is enough to end whichever leg is outstanding, and there is never more
  // than one.
  const control = new AbortController();
  let response = await within(control, () => send(path, token, init, control.signal));

  // Spotify's documented contract for 429 is to wait the number of seconds in
  // `Retry-After` and try again, so one honest retry beats surfacing an error
  // the user can do nothing with. Only once: a second 429 means the window is
  // genuinely full, and stacking retries is how an app gets itself throttled
  // harder.
  if (response.status === 429) {
    const waitMs = retryAfterMs(response, gate);
    gate.until = Date.now() + waitMs;
    // What Spotify said, as well as that it refused: "slow down" for a moment
    // and a quota spent for the day are both 429, and without a Retry-After
    // only the body tells them apart. A copy, since the error path below may
    // read the answer itself.
    const said = spotifyMessage(await within(control, () => response.clone().text()).catch(() => ''));
    // The family rather than the path. The path of a search is what somebody
    // searched for, and the family is all that says which gate shut.
    log(
      'warn',
      'spotify',
      `429 on ${family(path)}; Retry-After ${response.headers.get('Retry-After') ?? 'absent'}, gate shut for ${Math.round(waitMs / 1000)}s${said ? ` — ${said}` : ''}`,
    );
    if (waitMs <= MAX_RETRY_AFTER_MS) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      response = await within(control, () => send(path, token, init, control.signal));
      // The retry decides how long the gate stays shut: refused again and the
      // window is genuinely full, answered and there was never a queue.
      gate.until = response.status === 429 ? Date.now() + retryAfterMs(response, gate) : 0;
      if (response.ok) gate.blindWait = BLIND_WAIT_MS;
    }
  } else if (response.ok) {
    gate.until = 0;
    gate.blindWait = BLIND_WAIT_MS;
  }

  // Transport commands answer 204 with no body.
  if (response.status === 204) return null;

  if (!response.ok) {
    log('warn', 'spotify', `${response.status} on ${family(path)}`);
    // Under the deadline as well. The headers arriving says the socket is
    // alive, not that the rest of the answer is coming.
    const body = await within(control, () => response.text());

    if (response.status === 401) {
      throw new SpotifyError('Spotify rejected the session. Sign out and connect again.', 401);
    }
    // 403 covers a missing scope, a playlist belonging to somebody else, and
    // an account Spotify will not let this registration act for. Guessing which
    // sent debugging the wrong way once already — and the guess it used to make
    // named Premium, which this app stopped being able to detect at all.
    //
    // Spotify says which in the body. Passed through rather than replaced: a
    // sentence from the people who refused beats a sentence from the people who
    // asked.
    if (response.status === 403) {
      throw new SpotifyError(
        `Spotify refused this request. ${spotifyMessage(body) ?? ''}`.trim(),
        403,
      );
    }
    if (response.status === 404) {
      throw new SpotifyError('Spotify has no active device for this app yet.', 404);
    }
    if (response.status === 429) {
      // Already waited once for whatever `Retry-After` asked, and the gate
      // above is now shut for however long the second refusal named.
      throw new SpotifyError(say('spotify.throttled', { seconds: waitLeft(gate.until) }), 429);
    }
    throw new SpotifyError(
      `Spotify API ${response.status}: ${body.slice(0, 160)}`,
      response.status,
    );
  }

  // Read as text first. Most answers are JSON, but a write can succeed with
  // nothing to say: changing a playlist's details answers 200 with an empty
  // body, and uploading its cover answers 202 with one. `response.json()` on
  // those throws, which reported a change Spotify had made as a failure.
  const text = await within(control, () => response.text());
  return text ? (JSON.parse(text) as T) : null;
}

/**
 * The human-readable half of a Spotify error body, if there is one.
 *
 * Shaped `{ error: { status, message } }`, and occasionally not JSON at all —
 * so this never throws, and answers null rather than handing back a slice of
 * an HTML error page.
 */
function spotifyMessage(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } };
    const message = parsed.error?.message;
    return typeof message === 'string' && message.trim() ? message.trim() : null;
  } catch {
    return null;
  }
}

// --- API shapes -------------------------------------------------------------

export interface ApiImage {
  url: string;
  width: number | null;
}

export interface ApiTrack {
  uri: string;
  name: string;
  duration_ms: number;
  /** `id` is what tells two artists with the same name apart. */
  artists: { id: string; name: string }[];
  album?: {
    id?: string;
    name: string;
    images: ApiImage[];
    /** `album`, `single` or `compilation`: what keeps a single off a shelf of albums. */
    album_type?: string;
    total_tracks?: number;
  };
  /**
   * Only when asked with a country (`market=from_token`): whether it plays
   * there, why not, and — where the release that does is another one than
   * was asked for — the one asked for.
   */
  is_playable?: boolean;
  restrictions?: { reason?: string };
  linked_from?: { uri?: string };
}

/**
 * Asked with the account's own country, so Spotify answers with the release
 * of each song that plays there, and says which do not (`playable.ts`).
 */
export const HERE = 'from_token';

/**
 * Pick artwork big enough to stay sharp on the 56px platter label without
 * hauling a 640px image around for a list row.
 */
export function pickCover(images: ApiImage[] | null | undefined): string | undefined {
  if (!images?.length) return undefined;
  const sorted = [...images].sort((a, b) => (a.width ?? 0) - (b.width ?? 0));
  return (sorted.find((i) => (i.width ?? 0) >= 300) ?? sorted[sorted.length - 1])?.url;
}

/**
 * Map a Spotify track onto the shared metadata shape.
 *
 * A song relinked to the release that plays here keeps the URI it was asked
 * by as its id — the one its playlist holds, which taking it out or moving it
 * has to name — and the release to play is remembered for when it is played.
 */
export function toTrackMetadata(track: ApiTrack): TrackMetadata {
  const cover = pickCover(track.album?.images);
  const asked = track.linked_from?.uri ?? track.uri;
  noteRelinked(asked, track.uri);
  const metadata: TrackMetadata = {
    // The URI is what `play()` needs, so it doubles as the id.
    id: asked,
    title: track.name,
    artist: track.artists.map((a) => a.name).join(', ') || 'Unknown Artist',
    album: track.album?.name ?? 'Spotify',
    duration: track.duration_ms,
    source: 'spotify',
  };
  if (cover) metadata.coverArtUrl = cover;
  if (track.album?.id) metadata.albumId = track.album.id;
  const artists = byId(track.artists);
  if (artists.length > 0) metadata.artists = artists;
  if (track.is_playable === false) metadata.unplayable = restriction(track);
  return metadata;
}

// --- Search -----------------------------------------------------------------

interface SearchResponse {
  tracks?: { items: (ApiTrack | null)[] };
}

/**
 * Find tracks. Results come back as ordinary `TrackMetadata`, so they can be
 * played or added to a playlist without any Spotify-shaped type leaking further
 * into the app.
 *
 * Repeats are answered from memory — see `request`, which does that for every
 * search this file makes rather than only for this one.
 */
export async function searchTracks(query: string): Promise<TrackMetadata[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const params = new URLSearchParams({
    q: trimmed,
    type: 'track',
    limit: String(SEARCH_LIMIT),
    market: HERE,
  });
  const data = await request<SearchResponse>(`/search?${params}`);

  // Spotify occasionally returns nulls among search results.
  return (data?.tracks?.items ?? [])
    .filter((track): track is ApiTrack => track !== null && !!track.uri)
    .map(toTrackMetadata);
}

/** An album found on Spotify, as the search shows it and opens it. */
export interface SpotifyAlbum {
  id: string;
  name: string;
  artist: string;
  /** The year it came out, when Spotify says. */
  year?: string;
  coverArtUrl?: string;
  trackCount: number;
  /** Who made it, each with the id their page is opened by. */
  artists?: ArtistRef[];
  /** On an artist's page: which of their shelves it goes on. */
  kind?: 'album' | 'single';
}

export interface ApiAlbum {
  id: string;
  name: string;
  artists: { id?: string; name: string }[];
  images?: ApiImage[];
  release_date?: string;
  total_tracks?: number;
  /** `album`, `single` or `compilation`. */
  album_type?: string;
  /** Asked from an artist: how the album stands to them — their own, or one they appear on. */
  album_group?: string;
}

/** An artist as a song or an album names them: enough to open their page by. */
export interface ArtistRef {
  /** Spotify's id. Absent where only the name is known, and then the name is searched. */
  id?: string;
  name: string;
}

/** The artists of something, those with an id. */
function byId(artists: readonly { id?: string; name: string }[]): { id: string; name: string }[] {
  return artists.filter((a): a is { id: string; name: string } => !!a.id && !!a.name).map((a) => ({ id: a.id, name: a.name }));
}

/** Map a Spotify album onto what the search shows. */
export function toAlbum(album: ApiAlbum): SpotifyAlbum {
  const found: SpotifyAlbum = {
    id: album.id,
    name: album.name,
    artist: album.artists.map((a) => a.name).join(', ') || 'Unknown Artist',
    trackCount: album.total_tracks ?? 0,
  };
  const year = /^\d{4}/.exec(album.release_date ?? '')?.[0];
  if (year) found.year = year;
  const cover = pickCover(album.images);
  if (cover) found.coverArtUrl = cover;
  const artists = byId(album.artists);
  if (artists.length > 0) found.artists = artists;
  return found;
}

interface CatalogueResponse extends SearchResponse {
  albums?: { items: (ApiAlbum | null)[] };
  artists?: { items: (ApiArtist | null)[] };
}

/** What a search finds. */
export interface Catalogue {
  tracks: TrackMetadata[];
  albums: SpotifyAlbum[];
  artists: SpotifyArtist[];
}

/**
 * Songs, albums and artists for the search box, in one request.
 *
 * One rather than three because `/search` is the quota this app runs out of:
 * asking for every kind at once costs what asking for songs alone did. The
 * station keeps using `searchTracks`, whose answers are a different request
 * and remembered apart.
 */
export async function searchCatalogue(query: string): Promise<Catalogue> {
  const trimmed = query.trim();
  if (!trimmed) return { tracks: [], albums: [], artists: [] };

  const params = new URLSearchParams({
    q: trimmed,
    type: 'track,album,artist',
    limit: String(SEARCH_LIMIT),
    market: HERE,
  });
  const data = await request<CatalogueResponse>(`/search?${params}`);
  return {
    tracks: (data?.tracks?.items ?? [])
      .filter((track): track is ApiTrack => track !== null && !!track.uri)
      .map(toTrackMetadata),
    albums: (data?.albums?.items ?? [])
      .filter((album): album is ApiAlbum => album !== null && !!album.id)
      .map(toAlbum),
    artists: (data?.artists?.items ?? [])
      .filter((artist): artist is ApiArtist => artist !== null && !!artist.id)
      .map(toArtist),
  };
}

/** As many of an album's songs as one page holds, which is every song on nearly every album. */
const ALBUM_PAGE = 50;

/**
 * An album's songs, ready to play.
 *
 * Spotify sends an album's songs without the album on them, so it is put back
 * from what the search already showed — the cover each record is drawn with,
 * and the name the deck says. Asked with the account's country, so what will
 * not play here says so, as a song found by searching does.
 */
export async function albumTracks(album: SpotifyAlbum): Promise<TrackMetadata[]> {
  const params = new URLSearchParams({ limit: String(ALBUM_PAGE), market: HERE });
  const data = await request<{ items?: (ApiTrack | null)[] }>(
    `/albums/${encodeURIComponent(album.id)}/tracks?${params}`,
  );
  const images = album.coverArtUrl ? [{ url: album.coverArtUrl, width: null }] : [];
  return (data?.items ?? [])
    .filter((track): track is ApiTrack => track !== null && !!track.uri)
    .map((track) => toTrackMetadata({ ...track, album: { name: album.name, images } }));
}

// --- Finding music like other music -----------------------------------------

/**
 * How many artists from a genre get their top tracks fetched.
 *
 * Two, because each is a request and this runs only when ListenBrainz has come up
 * empty twice. Two artists is twenty candidates, which is more than enough for
 * the station to draw a handful from.
 */
const GENRE_ARTISTS = 2;

interface ApiArtist {
  id: string;
  name: string;
  /** Spotify's own labels. Plenty of artists carry none. */
  genres?: string[];
  images?: ApiImage[];
}

// --- Artists ----------------------------------------------------------------

/** An artist, as their page shows them. */
export interface SpotifyArtist {
  id: string;
  name: string;
  /** Their picture, big enough for the middle of their page. */
  photo?: string;
  /** Spotify's labels for them, which for most artists it no longer gives. */
  genres: string[];
}

export function toArtist(artist: ApiArtist): SpotifyArtist {
  const found: SpotifyArtist = { id: artist.id, name: artist.name, genres: artist.genres ?? [] };
  const photo = pickCover(artist.images);
  if (photo) found.photo = photo;
  return found;
}

/** One artist, by their id. */
export async function artistById(id: string): Promise<SpotifyArtist | null> {
  const data = await request<ApiArtist>(`/artists/${encodeURIComponent(id)}`);
  return data?.id ? toArtist(data) : null;
}

/**
 * The artist of this name, for a song that names them without an id — one
 * kept from before songs carried them.
 *
 * The one whose name is this name, rather than the first Spotify offers: a
 * search for a name finds people with longer names that begin with it.
 */
export async function artistNamed(name: string): Promise<SpotifyArtist | null> {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const found = await searchArtists(trimmed, SEARCH_LIMIT);
  const same = (a: ApiArtist) => a.name.trim().toLocaleLowerCase() === trimmed.toLocaleLowerCase();
  const artist = found.find(same) ?? found[0];
  return artist ? toArtist(artist) : null;
}

/** How many pages of an artist's records are asked for, at most. */
const RELEASE_PAGES = 3;

/**
 * An artist's own records — albums and singles, newest first — and not the
 * ones they only appear on.
 *
 * A page at a time, at most `RELEASE_PAGES` of them, because Spotify gives a
 * Development Mode app ten to a page. That is thirty records, which is the
 * whole of nearly everyone; somebody with more has their most recent thirty.
 */
export async function artistReleases(id: string): Promise<SpotifyAlbum[]> {
  const found: ApiAlbum[] = [];
  for (let page = 0; page < RELEASE_PAGES; page += 1) {
    const params = new URLSearchParams({
      include_groups: 'album,single',
      market: HERE,
      limit: String(SEARCH_LIMIT),
      offset: String(page * SEARCH_LIMIT),
    });
    const data = await request<{ items?: (ApiAlbum | null)[]; next?: string | null }>(
      `/artists/${encodeURIComponent(id)}/albums?${params}`,
    );
    found.push(...(data?.items ?? []).filter((album): album is ApiAlbum => album !== null && !!album.id));
    if (!data?.next) break;
  }
  return found.map((album) => ({ ...toAlbum(album), kind: releaseKind(album) }));
}

/** Whether a record is an album or a single, as its artist's page shelves it. */
export function releaseKind(album: Pick<ApiAlbum, 'album_type' | 'album_group'>): 'album' | 'single' {
  return (album.album_group ?? album.album_type) === 'single' ? 'single' : 'album';
}

/** How many pages of an artist's songs their page searches. */
const SONG_PAGES = 2;

/**
 * An artist's songs, as many as two searches find.
 *
 * Their page's list of popular songs is built from these: Spotify no longer
 * says which of an artist's songs are played most (see `tracksByArtist`), so
 * the songs come from here and the order from elsewhere. Two pages, because
 * one is ten songs and the most played of them are not always among the ten
 * the search thinks most relevant.
 *
 * Kept whether or not they play here: the page says which do not, as the
 * search does.
 */
export async function songsByArtist(artist: { id: string; name: string }): Promise<TrackMetadata[]> {
  const songs: TrackMetadata[] = [];
  for (let page = 0; page < SONG_PAGES; page += 1) {
    const params = new URLSearchParams({
      q: `artist:"${artist.name.replace(/"/g, '')}"`,
      type: 'track',
      limit: String(SEARCH_LIMIT),
      offset: String(page * SEARCH_LIMIT),
      market: HERE,
    });
    const data = await request<SearchResponse>(`/search?${params}`);
    const items = (data?.tracks?.items ?? []).filter((track): track is ApiTrack => track !== null && !!track.uri);
    songs.push(...items.filter((track) => track.artists.some((a) => a.id === artist.id)).map(toTrackMetadata));
    if (items.length < SEARCH_LIMIT) break;
  }
  return songs;
}

interface ArtistSearchResponse {
  artists?: { items: (ApiArtist | null)[] };
}

/** Artists by name or by `genre:`. Repeats are answered from memory; see `request`. */
async function searchArtists(query: string, limit: number): Promise<ApiArtist[]> {
  const params = new URLSearchParams({ q: query, type: 'artist', limit: String(limit) });
  const data = await request<ArtistSearchResponse>(`/search?${params}`);
  return (data?.artists?.items ?? []).filter((a): a is ApiArtist => a !== null && !!a.id);
}

/**
 * One artist's tracks, found by searching rather than by asking for them.
 *
 * `/artists/{id}/top-tracks` did this until February 2026, when Spotify removed
 * it with nothing in its place. Search survives, so the question changes from
 * "what is this artist known for" to "what does Spotify return for this
 * artist" — relevance order rather than popularity order. The station does not
 * depend on the difference: it does its own picking and deliberately ignores
 * any ordering this file might suggest.
 *
 * The `artist:` filter matches on the *name*, not the id, so a common name
 * returns somebody else's music. Hence the check against the id we already
 * hold: without it the tier would quietly recommend the wrong artist, which is
 * worse than recommending nothing. The name is stripped of quotes because one
 * inside the term would close the filter early.
 */
async function tracksByArtist(artist: ApiArtist): Promise<TrackMetadata[]> {
  const params = new URLSearchParams({
    q: `artist:"${artist.name.replace(/"/g, '')}"`,
    type: 'track',
    limit: String(SEARCH_LIMIT),
    market: HERE,
  });
  const data = await request<SearchResponse>(`/search?${params}`);
  return (data?.tracks?.items ?? [])
    .filter((track): track is ApiTrack => track !== null && !!track.uri)
    .filter((track) => track.artists.some((a) => a.id === artist.id))
    .map(toTrackMetadata)
    // The station is never handed a song that will not play.
    .filter((track) => !track.unplayable);
}

/**
 * Playable tracks by artists Spotify files under the same genre as this one.
 *
 * The station's last source of similarity, for a track ListenBrainz knows nothing
 * about under an artist it knows nothing about either.
 *
 * Spotify withdrew `/recommendations` and `related-artists` from new apps in
 * November 2024, which is why the station is built on ListenBrainz at all. This tier
 * reconstructs enough of the idea out of what is left: the seed artist's genre,
 * then who else is in it, then what those artists have.
 *
 * February 2026 took another piece — `/artists/{id}/top-tracks`, the last step
 * — so that step is a search now (see `tracksByArtist`). Only the last step
 * changed: everything above it was always `/search`, which is still here.
 *
 * Three or four requests. Returns tracks rather than names because it has
 * already done the searching the caller would otherwise have to repeat.
 * Deliberately not shuffled here — the station does its own picking, and a
 * second opinion about ordering in this file would only fight it.
 */
export async function tracksLikeArtist(name: string): Promise<TrackMetadata[]> {
  const trimmed = name.trim();
  if (!trimmed) return [];

  const [seed] = await searchArtists(trimmed, 1);
  if (!seed) return [];

  const genre = seed.genres?.[0];
  if (!genre) return [];

  const peers = await searchArtists(`genre:"${genre}"`, SEARCH_LIMIT);
  const found: TrackMetadata[] = [];
  for (const peer of peers.filter((p) => p.id !== seed.id).slice(0, GENRE_ARTISTS)) {
    found.push(...(await tracksByArtist(peer)));
  }
  return found;
}

// --- What somebody's taste is made of ---------------------------------------

/** An artist and the genres Spotify files them under, which may be none. */
export interface FiledArtist {
  name: string;
  genres: string[];
}

const filed = (artist: ApiArtist): FiledArtist => ({ name: artist.name, genres: artist.genres ?? [] });

/**
 * The artists somebody has listened to most over the last few weeks, most first.
 *
 * Not a search, so not the quota that runs out: `/me/top` answered while
 * `/search` was refusing. The genres come along, though for most artists
 * Spotify leaves them empty now — the front page asks ListenBrainz instead.
 */
export async function topArtists(): Promise<FiledArtist[]> {
  const data = await request<{ items?: (ApiArtist | null)[] }>(
    '/me/top/artists?limit=50&time_range=short_term',
    { cache: 'no-store' },
  );
  return (data?.items ?? []).filter((a): a is ApiArtist => a !== null && !!a.id).map(filed);
}

/** The scope that reading somebody's liked songs needs. Asked for on its own; see `SpotifyDrawer`. */
export const LIKED_SCOPE = 'user-library-read';

/** The scope that liking a song or saving an album needs. Asked for when first used; see `likes`. */
export const LIKE_SCOPE = 'user-library-modify';

/** Spotify's library answers for up to this many at once. */
const LIBRARY_BATCH = 40;

/**
 * Whether each of these songs or albums is in somebody's library: liked, or
 * saved. By URI, `spotify:track:…` or `spotify:album:…`, in the order given.
 *
 * The library's own address since February 2026, or the old one per kind
 * where that address is not there.
 */
export async function inLibrary(uris: readonly string[]): Promise<boolean[]> {
  const asked = uris.slice(0, LIBRARY_BATCH);
  if (asked.length === 0) return [];
  try {
    const answer = await request<boolean[]>(`/me/library/contains?uris=${encodeURIComponent(asked.join(','))}`, {
      cache: 'no-store',
    });
    return asked.map((_, at) => answer?.[at] === true);
  } catch (err) {
    if (!(err instanceof SpotifyError) || err.status !== 404) throw err;
  }
  // One kind at a time at the old addresses, put back in the order asked.
  const answers = new Map<string, boolean>();
  for (const kind of ['track', 'album'] as const) {
    const ofKind = asked.filter((uri) => uri.startsWith(`spotify:${kind}:`));
    if (ofKind.length === 0) continue;
    const ids = ofKind.map((uri) => uri.slice(`spotify:${kind}:`.length));
    const answer = await request<boolean[]>(`/me/${kind}s/contains?ids=${encodeURIComponent(ids.join(','))}`, {
      cache: 'no-store',
    });
    ofKind.forEach((uri, at) => answers.set(uri, answer?.[at] === true));
  }
  return asked.map((uri) => answers.get(uri) ?? false);
}

/** Like these songs, or save these albums. */
export async function addToLibrary(uris: readonly string[]): Promise<void> {
  await request(`/me/library?uris=${encodeURIComponent(uris.join(','))}`, { method: 'PUT' });
}

/** Take these songs or albums back out of the library. */
export async function takeFromLibrary(uris: readonly string[]): Promise<void> {
  await request(`/me/library?uris=${encodeURIComponent(uris.join(','))}`, { method: 'DELETE' });
}

/**
 * The songs somebody has liked, newest first, as far as one page goes, and
 * how many there are altogether.
 */
export async function likedTracks(limit: number): Promise<{ tracks: TrackMetadata[]; total: number }> {
  const params = new URLSearchParams({ limit: String(limit), market: HERE });
  const data = await request<{ items?: ({ track?: ApiTrack | null } | null)[]; total?: number }>(
    `/me/tracks?${params}`,
    { cache: 'no-store' },
  );
  const tracks = (data?.items ?? [])
    .map((item) => item?.track)
    .filter((track): track is ApiTrack => !!track && !!track.uri)
    .map(toTrackMetadata);
  return { tracks, total: data?.total ?? tracks.length };
}

/**
 * The albums somebody saved, newest first, as far as one page goes, and how
 * many there are. The same permission as the liked songs.
 */
export async function savedAlbums(limit: number): Promise<{ albums: SpotifyAlbum[]; total: number }> {
  const params = new URLSearchParams({ limit: String(Math.min(limit, 50)), market: HERE });
  const data = await request<{ items?: ({ album?: ApiAlbum | null } | null)[]; total?: number }>(
    `/me/albums?${params}`,
    { cache: 'no-store' },
  );
  const albums = (data?.items ?? [])
    .map((item) => item?.album)
    .filter((album): album is ApiAlbum => !!album && !!album.id)
    .map(toAlbum);
  return { albums, total: data?.total ?? albums.length };
}

/** An album somebody's top songs came from: how many different ones, and how much they weigh. */
export interface TopAlbum {
  album: SpotifyAlbum;
  /** Different songs from it among the top songs, over every stretch of time asked about. */
  songs: number;
  /** Each of those songs counted by how recent the list it was on: the last month most. */
  score: number;
}

/** Spotify's three stretches of somebody's listening, the nearest weighing most. */
export const TOP_RANGES = [
  { range: 'short_term', weight: 3 },
  { range: 'medium_term', weight: 2 },
  { range: 'long_term', weight: 1 },
] as const;

/** An album with one of the top songs on it counts this much less than one with several. */
const ONE_SONG_SHARE = 0.4;

/**
 * Albums out of lists of top songs, each list with the weight of its stretch.
 *
 * An album two or more different songs came from comes first. After those, so
 * that a shelf of a few becomes a shelf, real albums one of the songs came
 * from, at less than half the weight. A single never: one song is a song, not
 * an album, however high it is.
 */
export function albumsFromTopSongs(lists: readonly { weight: number; tracks: readonly (ApiTrack | null)[] }[]): TopAlbum[] {
  const found = new Map<string, { album: SpotifyAlbum; songs: Set<string>; score: number; anAlbum: boolean }>();
  for (const { weight, tracks } of lists) {
    for (const track of tracks) {
      const album = track?.album;
      if (!track || !album?.id) continue;
      let known = found.get(album.id);
      if (!known) {
        const entry: SpotifyAlbum = {
          id: album.id,
          name: album.name,
          artist: track.artists[0]?.name ?? '',
          trackCount: album.total_tracks ?? 0,
        };
        const cover = pickCover(album.images);
        if (cover) entry.coverArtUrl = cover;
        known = {
          album: entry,
          songs: new Set(),
          score: 0,
          anAlbum: album.album_type !== 'single' && (album.total_tracks ?? 0) > 1,
        };
        found.set(album.id, known);
      }
      known.songs.add(track.uri);
      known.score += weight;
    }
  }
  return [...found.values()]
    .filter((top) => top.songs.size >= 2 || top.anAlbum)
    .map((top) => ({
      album: top.album,
      songs: top.songs.size,
      score: top.songs.size >= 2 ? top.score : top.score * ONE_SONG_SHARE,
    }))
    .sort((a, b) => b.score - a.score);
}

/**
 * The albums behind somebody's top songs: the last month's, the last half
 * year's and all time's, fifty each. Spotify has no list of top albums; an
 * album that keeps turning up among the top songs is the nearest thing to
 * one. A stretch Spotify does not answer for is left out rather than losing
 * the others.
 */
export async function topSongAlbums(): Promise<TopAlbum[]> {
  const answers = await Promise.allSettled(
    TOP_RANGES.map(({ range }) =>
      request<{ items?: (ApiTrack | null)[] }>(`/me/top/tracks?limit=50&time_range=${range}`, { cache: 'no-store' }),
    ),
  );
  if (answers.every((answer) => answer.status === 'rejected')) throw (answers[0] as PromiseRejectedResult).reason;
  return albumsFromTopSongs(
    answers.map((answer, at) => ({
      weight: TOP_RANGES[at]?.weight ?? 1,
      tracks: answer.status === 'fulfilled' ? (answer.value?.items ?? []) : [],
    })),
  );
}

/** Start playback of a track URI on this app's own device. */
/**
 * What Spotify itself says is happening right now.
 *
 * The one source of truth about whether audio is coming out. Everything local
 * is guesswork: the provider's own clock is extrapolated, and so — measured,
 * after two attempts built on the opposite assumption — is the position the
 * Web Playback SDK reports. Both go on counting through a network outage.
 *
 * `answered: false` is Spotify not answering at all, kept apart from its
 * answering "nothing is playing". They are different facts and they deserve
 * different patience: no route to Spotify means the music has already stopped
 * or is about to, while a "not playing" can be a moment between tracks.
 */
/**
 * What Spotify said is playing, or why it said nothing.
 *
 * `reachable` is the difference that matters to the watchdog. A request that
 * never arrived or never came back is the network; a refusal — slow down, a
 * fault on Spotify's side, this app's own gate holding the request back — is
 * Spotify there and answering, only not with a position. The second says
 * nothing about whether music is coming out, and stopping it for one was the
 * watchdog cutting songs that were playing.
 */
export type Playback =
  | { answered: false; reachable: boolean }
  | { answered: true; isPlaying: boolean; progressMs: number };

export async function currentPlayback(): Promise<Playback> {
  try {
    const state = await request<{ is_playing: boolean; progress_ms: number | null }>('/me/player');
    // 204 means nothing is playing anywhere, and `request` returns null for it.
    if (!state) return { answered: true, isPlaying: false, progressMs: 0 };
    return { answered: true, isPlaying: state.is_playing, progressMs: state.progress_ms ?? 0 };
  } catch (err) {
    return { answered: false, reachable: !unreachable(err) };
  }
}

/**
 * Whether a failure is the network rather than Spotify.
 *
 * `fetch` rejects with a TypeError when nothing came back at all, and the
 * deadline above turns a request that hung into a 408 of this app's own.
 * Everything else is an answer of some kind.
 */
export function unreachable(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  return err instanceof SpotifyError && err.status === 408;
}

/**
 * Start a track on a device, optionally partway in.
 *
 * The offset goes in the request rather than being seeked to afterwards.
 * Playing and then seeking was two operations racing: the seek reached the SDK
 * while the track it names was still loading, went nowhere, and the listener
 * got the song from the top. Which is no way to come back from an outage —
 * everything else recovered correctly and the song still started again.
 */
export async function playOnDevice(
  deviceId: string,
  trackUri: string,
  positionMs = 0,
): Promise<void> {
  await request(`/me/player/play?device_id=${encodeURIComponent(deviceId)}`, {
    method: 'PUT',
    body: JSON.stringify({
      uris: [trackUri],
      position_ms: Math.max(0, Math.round(positionMs)),
    }),
  });
}

/**
 * Whether Spotify refused to play a track because of a restriction on it,
 * rather than on this app: "Player command failed: Restriction violated".
 */
export function restricted(err: unknown): boolean {
  return err instanceof SpotifyError && err.status === 403 && /restriction/i.test(err.message);
}

/**
 * The version of a track this account can play, or why there is none.
 *
 * A song is often on Spotify more than once — a single and the album, a
 * release for one country and another for the rest — and a track's id names
 * one of them. Most of what Groovium is given says nothing of where it is
 * played: the top-tracks shelf cannot be asked with a country at all, and a
 * song played on Spotify a hundred times came back as the one release of it
 * that is not sold here, refused as "Restriction violated". Asked again with
 * the account's own country, Spotify answers with the release that plays
 * there ("track relinking"), or says why none does.
 *
 * Null when the answer says nothing either way: the track playable as it
 * was, or nothing found.
 */
export async function playableVersion(trackUri: string): Promise<{ uri: string } | { refused: Restriction } | null> {
  const id = trackUri.split(':')[2];
  if (!id) return null;
  const track = await request<{
    uri?: string;
    is_playable?: boolean;
    restrictions?: { reason?: string };
  }>(`/tracks/${encodeURIComponent(id)}?market=from_token`);
  if (!track) return null;
  if (track.is_playable === false || track.restrictions?.reason) return { refused: restriction(track) };
  return track.uri && track.uri !== trackUri ? { uri: track.uri } : null;
}

/** Spotify's reason, as one this app has words for. */
function restriction(track: { restrictions?: { reason?: string } }): Restriction {
  const reason = track.restrictions?.reason;
  return reason === 'market' || reason === 'explicit' || reason === 'product' ? reason : 'unknown';
}
