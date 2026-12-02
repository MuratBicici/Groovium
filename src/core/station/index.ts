import type { LibraryTrack } from '@/core/library';
import { libraryTrackToMetadata } from '@/core/library';
import type { TrackMetadata } from '@/core/types';
import { artistCandidates, similarTracks, type SimilarTrack } from './listenbrainz';
import { drawWeighted, orderSeeds, similarityWeight, weightedShuffle } from './sampling';
import { log } from '@/platform/log';
import { SpotifyError } from '@/core/providers/spotifyApi';

export { hasToken, setToken, clearToken, openTokenPage } from './listenbrainz';
export type { SimilarTrack } from './listenbrainz';

/**
 * Picking what plays next when a collection runs out.
 *
 * The whole design turns on one property of ListenBrainz: it is queried by **artist
 * and title**, not by a platform id. That is what lets a station started from a
 * local mp3 continue into a Spotify track and back again — no other similarity
 * API this app can reach works by name.
 *
 * Resolution is two-tier. One lookup returns up to fifty candidates; matching
 * them against the library costs no network at all and plays instantly, so the
 * whole list is checked there first. Only what the library cannot supply is
 * resolved through Spotify search, one request per candidate.
 *
 * Spotify limits on a rolling 30-second window rather than a daily budget, and
 * answers a breach with 429 plus `Retry-After`. Development Mode adds its own
 * quota buckets, whose size Spotify does not publish. So the searches here are
 * bounded and sequential — a small, spread-out number rather than a burst —
 * and the transport layer honours `Retry-After` (`spotifyApi.ts`).
 */

/**
 * Searches one fill may spend, across everything it tries.
 *
 * A budget rather than a bound, and this used to be neither. Eight was checked
 * inside the candidate loop, and that loop ran once per seed — four of them —
 * while the deeper genre lookup below spent four more of its own on each of
 * the two seeds allowed one. Worst case a single fill was forty searches, not
 * eight, and nothing in the code said so.
 *
 * Spotify's quota turns out to be counted by the day and not only by the
 * rolling thirty seconds its documentation describes, so a fill that can cost
 * forty is a fill that can be run a hundred and twenty times before searching
 * stops working for the rest of the day. One purse, passed to everything that
 * spends, and twelve rather than eight because it is now shared between all
 * the seeds instead of being handed out fresh to each.
 */
export const SPOTIFY_SEARCH_BUDGET = 12;

/**
 * What the genre lookup costs when it runs.
 *
 * Two artist searches and one track search per artist it settles on — see
 * `tracksLikeArtist`. Named here because it comes out of the same purse as
 * everything else, and a purse that only knows about the cheap spender is not
 * a budget.
 */
const GENRE_LOOKUP_COST = 4;

/**
 * One fill's allowance, spent by whoever needs it.
 *
 * Mutable and passed around on purpose: the point is that the candidate loop,
 * the second seed and the genre lookup are all spending the same money.
 */
export interface SearchPurse {
  left: number;
  /**
   * Whether a lookup in this fill was refused rather than answered.
   *
   * The difference between "there is nothing similar to this song" and "nobody
   * would tell us". Both used to arrive here as an empty list, and the rest
   * below treated them the same — which is how one refused request could put
   * the station to sleep for half an hour.
   */
  refused?: boolean;
  /**
   * Whether Spotify itself said to slow down — a 429 — in this fill.
   *
   * Once it has, nothing else in the fill asks it anything: not the rest of
   * the candidates, not the genre lookup, not the next seed's top-up. They
   * would only be refused by the transport's shut gate one after another,
   * spending the purse and filling the log to say the same thing, and the
   * first one past the gate when it opens would be refused again and shut it
   * for twice as long. Other refusals — a timeout, a dropped connection — do
   * not set this: the next search may well get through.
   */
  throttled?: boolean;
}

/** A lookup refused rather than answered, noted on the fill's purse. */
function noteRefusal(purse: SearchPurse, err: unknown): void {
  purse.refused = true;
  if (err instanceof SpotifyError && err.status === 429) purse.throttled = true;
}

/**
 * Searches any one artist may consume out of that budget.
 *
 * Without this, one artist can take the whole fill down with it. A narrow pool
 * eventually has a single artist the recent-artist memory has not held back,
 * and its ten tracks are tried first — so if Spotify cannot match the names,
 * all eight searches are spent there and the fill ends with nothing, having
 * never reached the candidates it was going to fall back on. Measured: that is
 * exactly what happened on the fourth return to the same song.
 *
 * Three leaves room for at least four artists to be tried in a fill of twelve.
 */
const SEARCHES_PER_ARTIST = 3;

/**
 * The most songs by one artist the station plays in a row.
 *
 * Its only rule about artists. There used to be several — the last three
 * artists held back, then halved in chance; one song per artist in a fill —
 * and between them a vocal HOYO-MiX song was followed by somebody else's
 * instrumental soundtrack every time, though HOYO-MiX's own next song was the
 * closest thing there was. Four in a row is the limit the listener chose.
 */
export const MAX_ARTIST_RUN = 4;

/** Whose songs a run is, and how many of them in a row, by `artistKey`. */
export interface ArtistRun {
  artist: string;
  length: number;
}

const NO_RUN: ArtistRun = { artist: '', length: 0 };

/** The run these artists end on, newest first. */
export function trailingRun(artistsNewestFirst: readonly string[]): ArtistRun {
  const [newest] = artistsNewestFirst;
  if (newest === undefined) return NO_RUN;
  let length = 0;
  for (const artist of artistsNewestFirst) {
    if (artist !== newest) break;
    length++;
  }
  return { artist: newest, length };
}

/** Whether a song by this artist may come next. */
export function mayFollow(run: ArtistRun, artist: string): boolean {
  return artist !== run.artist || run.length < MAX_ARTIST_RUN;
}

/** The run once a song by this artist has come. */
function extended(run: ArtistRun, artist: string): ArtistRun {
  return artist === run.artist ? { artist, length: run.length + 1 } : { artist, length: 1 };
}

/** The words a title uses to say it is the song without its singing. */
const WORDLESS = /\b(instrumental|inst\.?|off[ -]?vocal|karaoke|backing track|minus one)(?=\W|$)/i;

/**
 * Whether a title says it is the song without its singing.
 *
 * The station's matching cannot tell: "Ravings" and "Ravings - Instrumental"
 * are one song to `matchKey`, which drops a qualifier after a dash. So after a
 * sung song it took whichever Spotify listed first, and the similarity data
 * often names the instrumental outright — "Re: Dreaming Angel" went straight
 * to "Ravings - Instrumental" with the sung "Ravings" right there.
 */
export function isInstrumental(title: string): boolean {
  return WORDLESS.test(title);
}

/** A title with its "- Instrumental" or "(Instrumental)" taken off. */
export function withoutInstrumental(title: string): string {
  const bare = title
    .replace(/\s*[([{][^)\]}]*[)\]}]/g, (part) => (isInstrumental(part) ? '' : part))
    .replace(/\s+[-–]\s+[^-–]*$/, (part) => (isInstrumental(part) ? '' : part))
    .trim();
  return bare || title;
}

/**
 * How many suggestions one lookup tries to bring back.
 *
 * A single ListenBrainz call returns fifty candidates and this used to keep one,
 * discarding the rest — so every press of Next paid for another round trip.
 * Filling a short queue from the same answer makes the following presses
 * instant and costs nothing extra, because the extra depth comes only from
 * library matches.
 */
const SUGGESTION_DEPTH = 5;

/**
 * Written as an escape on purpose.
 *
 * Keys are compared as opaque strings, so any separator works and a wrong one
 * is invisible — a stray control byte sat here for a while doing no harm and
 * leaving no trace. A character that cannot occur in a normalized name, spelled
 * so it is visible in the source, removes both problems.
 */
const KEY_SEPARATOR = '\u0001';

/**
 * A comparable form of "artist — title".
 *
 * Exported because it is the part most likely to be wrong, and being able to
 * call it directly is how it gets checked.
 */
export function matchKey(artist: string, title: string): string {
  return `${normalize(artist)}${KEY_SEPARATOR}${normalize(title)}`;
}

/**
 * Strip the things that differ between a file's tags and a database entry
 * without meaning a different song.
 *
 * Exported so it can be pinned directly: it is the half that actually decides
 * whether two names are the same song, and every judgement call in it is a
 * trade rather than an obvious rule.
 *
 * Tags carry "(Remastered 2011)", " - Live at Wembley", "feat. Someone" and
 * stray punctuation; ListenBrainz mostly does not. Leaving them in means a track
 * sitting in the library never matches and a Spotify search gets spent instead.
 */
export function normalize(value: string): string {
  return (
    value
      .toLowerCase()
      // Decompose accents, then drop the combining marks.
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      // Parenthesised and bracketed qualifiers: (Remastered), [Live], etc.
      .replace(/\s*[([{][^)\]}]*[)\]}]/g, '')
      // A trailing " - Something" qualifier, the unbracketed form of the above.
      .replace(/\s+-\s+.*$/, '')
      // Collaboration markers, up to the end of the string.
      .replace(/\s+(feat|ft|featuring|with|w\/)\.?\s+.*$/, '')
      .replace(/&/g, ' and ')
      // Everything that is not a letter, digit or space.
      .replace(/[^\p{L}\p{N}\s]/gu, '')
      // Spacing goes last, and goes entirely. Dropping punctuation without it
      // makes "T.N.T." match "TNT" but leaves "Rock'n'Roll" apart from
      // "Rock n Roll"; substituting a space instead reverses which of the two
      // works. Removing both settles it, and two different songs whose letters
      // run together identically under the same artist is not a real risk.
      .replace(/\s+/g, '')
  );
}

/**
 * A track's own key, for excluding what has already played.
 *
 * Name-based on purpose: the same song reached once from the library and once
 * from Spotify has two different ids but should still count as already played.
 */
export function trackKey(track: TrackMetadata): string {
  return matchKey(track.artist, track.title);
}

/** An artist's comparable form, for keeping the same band off the next slot. */
export function artistKey(artist: string): string {
  return normalize(artist);
}

/** One library track that a candidate matched, with the score it matched at. */
interface Match {
  track: TrackMetadata;
  artistKey: string;
  score: number;
}

/**
 * Candidates that are already in the library, drawn by similarity.
 *
 * At random with similarity as a weight, so the closest leads most often
 * without the order being fixed. The only rule about artists is the run: see
 * `MAX_ARTIST_RUN`. `run` is the one the playing songs end on.
 */
export function findInLibrary(
  candidates: SimilarTrack[],
  library: LibraryTrack[],
  exclude: ReadonlySet<string>,
  limit = 1,
  run: ArtistRun = NO_RUN,
  /** The playing song is sung: instrumentals only if nothing sung matched. */
  sung = false,
): TrackMetadata[] {
  if (library.length === 0 || limit <= 0) return [];

  const byKey = new Map<string, LibraryTrack>();
  for (const track of library) {
    const key = matchKey(track.artist, track.title);
    // First wins, so a duplicate import does not shadow the original.
    if (!byKey.has(key)) byKey.set(key, track);
  }

  let matches: Match[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = matchKey(candidate.artist, candidate.title);
    // `seen` stops one library entry appearing twice when ListenBrainz lists the
    // same song under different spellings.
    if (exclude.has(key) || seen.has(key)) continue;

    const match = byKey.get(key);
    if (!match) continue;
    seen.add(key);
    matches.push({ track: libraryTrackToMetadata(match), artistKey: normalize(match.artist), score: candidate.matchScore });
  }

  // After a sung song, instrumentals are what is left when nothing sung matched.
  if (sung && matches.some((m) => !isInstrumental(m.track.title))) {
    matches = matches.filter((m) => !isInstrumental(m.track.title));
  }

  const picked: TrackMetadata[] = [];
  while (picked.length < limit) {
    const allowed = matches.filter((m) => mayFollow(run, m.artistKey));
    const chosen = drawWeighted(allowed, (m) => similarityWeight(m.score));
    if (!chosen) break;
    matches.splice(matches.indexOf(chosen), 1);
    picked.push(chosen.track);
    run = extended(run, chosen.artistKey);
  }
  return picked;
}

export interface ResolveOptions {
  /**
   * The tracks this run is made of, newest first.
   *
   * A run rather than a track, so one song ListenBrainz has never heard of cannot
   * end fifty that were going fine. The caller is responsible for the boundary:
   * choosing a song by hand starts a new run, and the pool must not reach back
   * across that — otherwise picking a Turkish song after two K-pop songs
   * answers with K-pop.
   */
  seeds: TrackMetadata[];
  library: LibraryTrack[];
  /**
   * Keys of tracks already played in this station run, **oldest first**.
   *
   * An order rather than a set. A set answers "has this been played", which is
   * all that was needed while every pool was wide; a narrow pool eventually
   * needs "how long ago", so the least stale thing can come round again rather
   * than the station falling quiet with songs still on the list.
   */
  played: readonly string[];
  /** Only true when Spotify is actually connected and able to play. */
  spotifyAvailable: boolean;
  /** Injected so this module does not depend on the Spotify client. */
  searchSpotify: (query: string) => Promise<TrackMetadata[]>;
  /** Injected for the same reason: the last tier's source of similarity. */
  tracksLikeArtist: (artist: string) => Promise<TrackMetadata[]>;
  /**
   * Whether a song has words, from its lyrics: false only when the lyrics say
   * it is instrumental, null when nobody knows. Injected like the rest; see
   * `keepSung`.
   */
  hasWords?: (track: TrackMetadata) => Promise<boolean | null>;
}

/**
 * The next few tracks for the station.
 *
 * Not in similarity order. Both paths below draw from the candidates at random
 * with similarity as a weight, because ordering by it made the station play the
 * same sequence after the same song every time — see `sampling.ts`.
 *
 * An empty list is an ordinary outcome, not a failure: ListenBrainz knows nothing
 * about a great deal of music, and the station should fall quiet rather than
 * raise an error. Only an actual fault — an unreachable API, a rejected key —
 * throws.
 *
 * Library matches all come from the one candidate list already in hand, so
 * finding five costs exactly what finding one did. Anything the library cannot
 * supply is resolved through Spotify, one bounded search per candidate, spread
 * across artists the same way.
 */
/**
 * How long ago each of these was played, oldest first.
 *
 * A set answers "has this been played"; a run that has heard everything needs
 * "how long ago", so the least stale thing can come round again instead of the
 * station going quiet. The caller already keeps its history in this order, so
 * the answer costs one walk of an array of sixty strings.
 */
function playedAt(played: readonly string[]): Map<string, number> {
  const at = new Map<string, number>();
  played.forEach((key, index) => {
    if (!at.has(key)) at.set(key, index);
  });
  return at;
}

/**
 * Resolve candidates the library could not supply through Spotify search.
 *
 * Exported for the same reason `matchKey` is: it decides how wide the pool
 * gets, it costs real requests, and calling it directly is the only way to
 * check either without a live ListenBrainz token.
 *
 * It never goes quiet because of its own rules. What it finds is sorted
 * rather than dropped: what passes outright, what is the song without its
 * singing after a sung one, and what has been heard before. The last two are
 * drawn on only when the first found nothing, and within what was heard the
 * least recently played leads. The run limit (`MAX_ARTIST_RUN`) holds
 * throughout: it is the one thing a fill does not give up to avoid silence.
 *
 * One walk and one budget, unheard candidates first, shuffled with similarity
 * as the weight.
 */
export async function resolveViaSpotify(
  candidates: SimilarTrack[],
  options: {
    /** Keys of what has played, oldest first. */
    played: readonly string[];
    /** The run the playing songs end on; see `MAX_ARTIST_RUN`. */
    run?: ArtistRun;
    /**
     * The playing song is sung. A song without its singing then comes only
     * when nothing sung was found; see `isInstrumental`.
     */
    sung?: boolean;
    searchSpotify: (query: string) => Promise<TrackMetadata[]>;
  },
  limit: number,
  /** The fill's purse. A fresh full one when nobody is sharing. */
  purse: SearchPurse = { left: SPOTIFY_SEARCH_BUDGET },
): Promise<TrackMetadata[]> {
  const { played, searchSpotify } = options;
  const sung = options.sung ?? false;
  let run = options.run ?? NO_RUN;

  const heardAt = playedAt(played);
  const takenKeys = new Set<string>();

  const weight = (c: SimilarTrack) => similarityWeight(c.matchScore);
  const unheard = (c: SimilarTrack) => !heardAt.has(matchKey(c.artist, c.title));

  // Shuffled rather than sorted, which was an earlier repair: ordering by
  // similarity and walking down the list meant one song led to the same five
  // songs in the same order, on every launch.
  const fresh = candidates.filter(unheard);
  const heard = candidates
    .filter((c) => !unheard(c))
    // Least recently played first, so a run that has heard everything comes
    // back round in the order it heard them.
    .sort(
      (a, b) =>
        (heardAt.get(matchKey(a.artist, a.title)) ?? 0) -
        (heardAt.get(matchKey(b.artist, b.title)) ?? 0),
    );

  const attempts = [...weightedShuffle(fresh, weight), ...heard];

  const picked: TrackMetadata[] = [];
  /** Resolved, but heard before. Already in least-recently-played order. */
  const heardBefore: TrackMetadata[] = [];
  /** Resolved, but the song without its singing, after a sung one. */
  const wordless: TrackMetadata[] = [];

  /** Searches already spent on each artist, so none of them can take the lot. */
  const spentOn = new Map<string, number>();

  for (const candidate of attempts) {
    if (picked.length >= limit || purse.left <= 0 || purse.throttled) break;

    const wanted = matchKey(candidate.artist, candidate.title);
    if (takenKeys.has(wanted)) continue;

    const artist = artistKey(candidate.artist);
    // Not worth a search: whatever it finds could not come next.
    if (picked.length === 0 && !mayFollow(run, artist)) continue;
    if ((spentOn.get(artist) ?? 0) >= SEARCHES_PER_ARTIST) continue;
    spentOn.set(artist, (spentOn.get(artist) ?? 0) + 1);

    purse.left--;
    // One refused search does not end the tier. It used to: the rejection came
    // straight out of this loop, and everything already resolved above went
    // with it, because the caller's only way of hearing about a failure was an
    // empty list. A rate limit or a timed-out request arriving on the eleventh
    // candidate threw away the ten songs in front of it.
    //
    // The budget is spent either way. A refusal usually costs no request — the
    // transport's gate refuses before the network — but treating it as free is
    // how a shut gate turns one fill into a spin through every candidate there
    // is, and the purse is what bounds that.
    let results: TrackMetadata[];
    try {
      // After a sung song, the instrumental a suggestion names is asked for as
      // the song itself; the sung version is preferred below.
      const title = sung ? withoutInstrumental(candidate.title) : candidate.title;
      results = await searchSpotify(`track:${title} artist:${candidate.artist}`);
    } catch (err) {
      log('warn', 'station', 'a search was refused', err);
      noteRefusal(purse, err);
      continue;
    }

    // Spotify's field search is fuzzy; take a result only if it really is the
    // song asked for, otherwise the station drifts somewhere unrelated.
    // Both versions of a song share a key, so which one is taken is chosen.
    const matches = results.filter((track) => trackKey(track) === wanted);
    const exact = (sung ? matches.find((track) => !isInstrumental(track.title)) : undefined) ?? matches[0];
    if (!exact || takenKeys.has(trackKey(exact))) continue;
    takenKeys.add(trackKey(exact));

    if (heardAt.has(trackKey(exact))) {
      heardBefore.push(exact);
    } else if (sung && isInstrumental(exact.title)) {
      wordless.push(exact);
    } else if (mayFollow(run, artistKey(exact.artist))) {
      picked.push(exact);
      run = extended(run, artistKey(exact.artist));
    }
  }

  // Only when the first pass found **nothing at all**: the song without its
  // singing, then a song heard before. Either beats handing back nothing; a
  // fifth song in a row by one artist does not.
  if (picked.length > 0) return picked;

  for (const spare of [wordless, heardBefore]) {
    for (const track of spare) {
      if (picked.length >= limit) return picked;
      if (!mayFollow(run, artistKey(track.artist))) continue;
      picked.push(track);
      run = extended(run, artistKey(track.artist));
    }
    if (picked.length > 0) return picked;
  }
  return picked;
}

/**
 * Candidates from whichever source can supply them.
 *
 * Either names to be resolved, or tracks that are already playable — the last
 * tier searches Spotify to find them, so making it hand back names would only
 * mean searching for them twice.
 */
type Candidates =
  | { kind: 'names'; names: SimilarTrack[] }
  | { kind: 'tracks'; tracks: TrackMetadata[] };

const NOTHING: Candidates = { kind: 'names', names: [] };

/**
 * Run a lookup, treating a failure as an empty answer.
 *
 * Every tier here is one of several, so a tier that throws should cost its own
 * suggestions and nothing else: a ListenBrainz outage must still be able to fall
 * through to Spotify. The tier is named in the warning, because "the station
 * found nothing" and "ListenBrainz rejected the key" look identical from outside.
 */
/**
 * Run a lookup, and let the fill carry on without it if it fails.
 *
 * Falling quiet is right: a station is a background thing, and an error banner
 * over a lookup nobody asked for would be worse than the silence. What was
 * wrong is that falling quiet was *all* it did. The caller got an empty list,
 * which is also what ListenBrainz says about a song it has never heard of, so a
 * refusal and an unknown song were the same event — and the rest below, which
 * exists to stop the station hammering a pool that has nothing in it, was being
 * armed by refusals that said nothing about the pool at all.
 *
 * The failure goes to the log file as well, since a release build has no
 * console. The purse is what carries it out to where it is acted on.
 */
async function quietly<T>(
  tier: string,
  lookup: () => Promise<T[]>,
  purse: SearchPurse,
): Promise<T[]> {
  try {
    return await lookup();
  } catch (err) {
    log('warn', 'station', `the ${tier} lookup failed`, err);
    noteRefusal(purse, err);
    return [];
  }
}

/**
 * How many seeds in one fill may go past the track lookup.
 *
 * The deeper tiers cost about nine requests between them, and a pool of four
 * seeds that were all dead ends would otherwise spend forty on a single fill —
 * enough for Spotify's rolling window to start answering 429 and for ListenBrainz to
 * take an interest. Two is enough for the case this is all for, which is one
 * unknown track among several known ones.
 */
const DEEP_LOOKUPS_PER_FILL = 2;

/**
 * The sources below the track lookup, asked in turn.
 *
 * Reached only when `track.getSimilar` came back empty, which is what keeps the
 * ordinary case at the single request it always was.
 */
async function deeperCandidatesFor(
  seed: TrackMetadata,
  options: ResolveOptions,
  purse: SearchPurse,
): Promise<Candidates> {
  // ListenBrainz knows far more artists than it knows tracks.
  const byArtist = await quietly('artist', () => artistCandidates(seed.artist), purse);
  if (byArtist.length > 0) return { kind: 'names', names: byArtist };

  if (!options.spotifyAvailable || purse.throttled) return NOTHING;
  // Four searches in one go, so it is only worth starting if there are four to
  // spend. Charged before rather than after: the requests happen whatever the
  // answer, and a purse that only pays for successes is not one.
  if (purse.left < GENRE_LOOKUP_COST) return NOTHING;
  purse.left -= GENRE_LOOKUP_COST;

  const byGenre = await quietly('genre', () => options.tracksLikeArtist(seed.artist), purse);
  // Said either way: an empty answer here is the station's last one, and it
  // was silent, which made "no genre on Spotify" look like nothing had run.
  log('info', 'station', `the genre tier found ${byGenre.length} tracks`);
  return byGenre.length > 0 ? { kind: 'tracks', tracks: byGenre } : NOTHING;
}

/**
 * Take tracks that are already playable.
 *
 * The short version of what `findInLibrary` and `resolveViaSpotify` each do,
 * for candidates that need no resolving: unheard first, in no particular
 * order, then the least recently heard, the run limit holding throughout.
 */
function takePlayable(
  tracks: TrackMetadata[],
  played: readonly string[],
  run: ArtistRun,
  limit: number,
): TrackMetadata[] {
  const heardAt = playedAt(played);
  const takenKeys = new Set<string>();
  const picked: TrackMetadata[] = [];

  // Uniform: these carry no similarity score of their own, only Spotify's idea
  // of how well known they are, which is not what the station is asking about.
  const unheard = weightedShuffle(
    tracks.filter((t) => !heardAt.has(trackKey(t))),
    () => 1,
  );
  // Least recently played first, for the pass that has to reach for them.
  const heard = tracks
    .filter((t) => heardAt.has(trackKey(t)))
    .sort((a, b) => (heardAt.get(trackKey(a)) ?? 0) - (heardAt.get(trackKey(b)) ?? 0));

  for (const source of [unheard, heard]) {
    for (const track of source) {
      if (picked.length >= limit) return picked;
      const key = trackKey(track);
      const artist = artistKey(track.artist);
      if (takenKeys.has(key) || !mayFollow(run, artist)) continue;

      picked.push(track);
      takenKeys.add(key);
      run = extended(run, artist);
    }
    if (picked.length > 0) return picked;
  }
  return picked;
}

/** Turn one source's answer into tracks that can be played. */
async function pickFrom(
  candidates: Candidates,
  options: ResolveOptions,
  limit: number,
  purse: SearchPurse,
): Promise<TrackMetadata[]> {
  const { library, played, spotifyAvailable, searchSpotify } = options;
  // Whether the song playing now is sung; the newest seed is that song.
  const sung = !isInstrumental(options.seeds[0]?.title ?? '');
  // The run the playing songs end on. The seeds are the run, newest first.
  const run = trailingRun(options.seeds.map((seed) => artistKey(seed.artist)));

  if (candidates.kind === 'tracks') {
    return takePlayable(candidates.tracks, played, run, limit);
  }

  const picked = findInLibrary(candidates.names, library, new Set(played), limit, run, sung);
  if (picked.length >= limit || !spotifyAvailable) return keepSung(picked, sung, run, options.hasWords);

  // Top up whatever the library could not supply. This used to stop at a single
  // track, on the belief that each search came out of a hundred a day — a limit
  // Spotify does not actually impose. Stopping at one made the pool feel like a
  // choice between two songs, which is the real cost of the mistake.
  const fromSpotify = await quietly('spotify search', () =>
    resolveViaSpotify(
      candidates.names,
      {
        // What this fill has already taken counts as played for the rest of
        // it, and counts as the most recent thing there is.
        played: [...played, ...picked.map(trackKey)],
        // The run carries on through what the library gave: those play first.
        run: picked.reduce((sofar, t) => extended(sofar, artistKey(t.artist)), run),
        sung,
        searchSpotify,
      },
      limit - picked.length,
      purse,
    ),
    purse,
  );
  return keepSung([...picked, ...fromSpotify], sung, run, options.hasWords);
}

/**
 * After a sung song, the songs without words go, unless that leaves nothing.
 *
 * A title says "Instrumental" only sometimes. A game's soundtrack is called
 * "Contemplation in Snow", and after a vocal HOYO-MiX song the station played
 * a string of those. The lyrics know better: the lookup the player makes for
 * every song anyway answers "Instrumental" for a song without words, and the
 * answer is kept for when the song plays. A song nobody has lyrics for stays,
 * since not knowing is not knowing it has none.
 *
 * Asked about all at once. What goes can join two runs of one artist into a
 * longer one, so the run limit is held again over what is left.
 */
async function keepSung(
  tracks: TrackMetadata[],
  sung: boolean,
  run: ArtistRun,
  hasWords?: (track: TrackMetadata) => Promise<boolean | null>,
): Promise<TrackMetadata[]> {
  if (!sung || !hasWords || tracks.length === 0) return tracks;
  const words = await Promise.all(tracks.map((track) => hasWords(track).catch(() => null)));
  const withWords = tracks.filter((_, at) => words[at] !== false);
  if (withWords.length === 0) return tracks;
  if (withWords.length < tracks.length) {
    log('info', 'station', `left out ${tracks.length - withWords.length} without words after a sung song`);
  }
  const kept: TrackMetadata[] = [];
  for (const track of withWords) {
    const artist = artistKey(track.artist);
    if (!mayFollow(run, artist)) continue;
    kept.push(track);
    run = extended(run, artist);
  }
  return kept;
}

/**
 * How long the station leaves Spotify alone after spending searches for nothing.
 *
 * The budget bounds one fill. It does not bound the next one, and a station
 * that cannot find anything is not a rare case — a library ListenBrainz does not
 * know, a taste Spotify's search does not match. Every song was a fresh seed,
 * a fresh twelve searches, and the same nothing: about two hundred and forty an
 * hour, all of them spent to say "still nothing".
 *
 * So a fill that spends searches and comes back empty buys a quiet spell, and
 * consecutive ones buy longer spells. The library tier still runs throughout —
 * it costs no requests, and it is the tier most likely to have an answer anyway.
 *
 * A song the rest was not armed on is let through, once. Its suggestions are
 * new, not the same nothing asked again, and holding them back is how the
 * first song the source did not know left the next ones with an empty queue
 * for five minutes — "SCIENTIST" with eighty-two suggestions from its own
 * lookup, then "REBEL HEART" with forty from its artist's. If it finds nothing
 * too, it joins the songs the rest is about, and the rest grows as before.
 */
const BARREN_REST_MS = 5 * 60_000;
const BARREN_REST_CAP_MS = 30 * 60_000;

let restUntil = 0;
let restLength = BARREN_REST_MS;
/** The songs whose fills armed the rest, by `trackKey`. */
let restSeeds = new Set<string>();

/**
 * Ask Spotify again from now on.
 *
 * For the tests, and for the moments when the situation has genuinely changed
 * rather than merely moved on: a station being switched on is somebody saying
 * they want it now.
 */
export function forgetStationRest(): void {
  restUntil = 0;
  restLength = BARREN_REST_MS;
  restSeeds = new Set();
}

export async function resolveNextTracks(
  options: ResolveOptions,
  limit = SUGGESTION_DEPTH,
): Promise<TrackMetadata[]> {
  // How long a fill took is what a listener feels as the queue being late,
  // and nothing else in the log says it.
  const started = Date.now();
  const found = await fill(options, limit);
  log('info', 'station', `found ${found.length} in ${Date.now() - started} ms`);
  return found;
}

async function fill(options: ResolveOptions, limit: number): Promise<TrackMetadata[]> {
  // Seeds are tried in a weighted order rather than one being chosen, so a
  // dead end costs a request instead of the run. In the ordinary case the
  // first seed answers and the rest are never asked about.
  let deepBudget = DEEP_LOOKUPS_PER_FILL;
  // One purse for the whole fill. It used to be one per seed, which is how a
  // fill that reads as "eight searches" cost forty.
  const purse: SearchPurse = { left: SPOTIFY_SEARCH_BUDGET };

  // Resting rather than unavailable. The difference matters to nothing below
  // — both mean "do not search" — but it does mean this cannot be read as the
  // account having gone away.
  const resting = Date.now() < restUntil;
  const asGiven = options;
  if (resting) options = { ...options, spotifyAvailable: false };

  for (const seed of orderSeeds(options.seeds)) {
    const bySong = await quietly('track', () => similarTracks(seed.artist, seed.title), purse);

    // A song the rest was not about gets its one full try. See `BARREN_REST_MS`.
    const fresh = resting && !restSeeds.has(trackKey(seed));
    const seedOptions = fresh ? asGiven : options;

    let candidates: Candidates = { kind: 'names', names: bySong };
    if (bySong.length === 0) {
      // Every seed gets the cheap look. Only the first couple are worth the
      // expensive one, or a pool of dead ends turns one fill into a burst.
      if (deepBudget <= 0) continue;
      deepBudget--;
      candidates = await deeperCandidatesFor(seed, seedOptions, purse);
    }

    const picked = await pickFrom(candidates, seedOptions, limit, purse);
    if (picked.length > 0) {
      // Anything at all clears the rest: whatever was wrong is not wrong now.
      forgetStationRest();
      return picked;
    }
  }

  // Only when searching is what came up empty. A fill that never reached
  // Spotify — no key, no budget spent, or already resting — has established
  // nothing about Spotify and must not put it out of reach.
  //
  // Nor has a fill that was refused. Being rate-limited, timing out, or losing
  // the network says nothing whatever about whether the pool has anything in
  // it, and backing off for it is backing off twice: the transport already
  // holds a gate per endpoint family for exactly as long as Spotify asked for.
  // Stacking a five-minute rest on top of that — doubling to thirty — is how a
  // moment's trouble became a feature that looked switched off, with nothing
  // anywhere to say why.
  //
  // Resting already and searching anyway, for a song that was let through, is
  // the same evidence a fresh fill gives, and extends the rest the same way.
  if (purse.left < SPOTIFY_SEARCH_BUDGET && !purse.refused) {
    restUntil = Date.now() + restLength;
    restLength = Math.min(restLength * 2, BARREN_REST_CAP_MS);
    for (const seed of options.seeds) restSeeds.add(trackKey(seed));
  }
  return [];
}
