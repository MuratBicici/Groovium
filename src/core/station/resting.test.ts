import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TrackMetadata } from '@/core/types';

vi.mock('./listenbrainz', () => ({
  similarTracks: vi.fn(),
  artistCandidates: vi.fn(),
  hasToken: vi.fn(),
  setToken: vi.fn(),
  clearToken: vi.fn(),
  openTokenPage: vi.fn(),
}));

import { artistCandidates, similarTracks } from './listenbrainz';
import { SPOTIFY_SEARCH_BUDGET, forgetStationRest, resolveNextTracks } from './index';
import { SpotifyError } from '@/core/providers/spotifyApi';

/**
 * When the station is allowed to stop asking, and when it is not.
 *
 * The rest exists for a pool with nothing in it: a library ListenBrainz does not
 * know, a taste Spotify's search cannot match. Asking the same nothing twelve
 * times per song is two hundred and forty requests an hour to be told the same
 * thing, so a fill that spends its searches and comes back empty buys a quiet
 * spell, and consecutive ones buy longer spells — five minutes, doubling to
 * thirty.
 *
 * What it must not do is arm on a refusal. Being rate-limited, timing out or
 * losing the network establishes nothing whatever about the pool, and the
 * transport already holds a gate per endpoint family for as long as Spotify
 * asked. A rest stacked on top of that is backing off twice, and it is the one
 * that escalates to half an hour — which from the outside is a feature that has
 * quietly switched itself off.
 */

const seed: TrackMetadata = {
  id: 'seed',
  title: 'A Song',
  artist: 'An Artist',
  album: '',
  duration: 1000,
  source: 'spotify',
};

const asked = vi.mocked(similarTracks);
const askedArtist = vi.mocked(artistCandidates);

/** One fill, with Spotify answering however the test says. */
function fill(searchSpotify: (query: string) => Promise<TrackMetadata[]>) {
  return resolveNextTracks({
    seeds: [seed],
    library: [],
    played: [],
    spotifyAvailable: true,
    searchSpotify,
    tracksLikeArtist: async () => [],
  });
}

beforeEach(() => {
  forgetStationRest();
  asked.mockReset();
  askedArtist.mockReset();
  // ListenBrainz names something Spotify then has to resolve, which is what puts
  // the fill on the path that spends searches.
  asked.mockResolvedValue([{ artist: 'Someone', title: 'Something', matchScore: 1 }]);
  askedArtist.mockResolvedValue([]);
});

describe('a search that is refused part way through', () => {
  it('keeps what was already resolved', async () => {
    // The rejection used to come straight out of the candidate loop, taking
    // everything resolved above it: a rate limit on the third candidate threw
    // away the two songs in front of it and the fill handed back nothing.
    asked.mockResolvedValue([
      { artist: 'A', title: 'One', matchScore: 1 },
      { artist: 'B', title: 'Two', matchScore: 0.9 },
      { artist: 'C', title: 'Three', matchScore: 0.8 },
    ]);

    let asks = 0;
    const searchSpotify = vi.fn(async (query: string) => {
      asks += 1;
      if (asks > 1) throw new Error('Spotify did not answer in time.');
      const match = /track:(.+) artist:(.+)/.exec(query);
      const title = match?.[1] ?? '';
      const artist = match?.[2] ?? '';
      return [{ ...seed, id: `${artist}:${title}`, title, artist }];
    });

    const found = await fill(searchSpotify);
    expect(found).toHaveLength(1);
    expect(asks).toBeGreaterThan(1);
  });

  it('is still bounded by the purse when every search is refused', async () => {
    // A refusal usually costs no request — the transport's gate refuses before
    // the network — so it is tempting to hand the budget back. That is how a
    // shut gate turns one fill into a walk through every candidate ListenBrainz
    // named. The purse is what bounds it, and a refused search spends from it.
    asked.mockResolvedValue(
      Array.from({ length: 30 }, (_, at) => ({
        artist: `Artist${at}`,
        title: `Song${at}`,
        matchScore: 1 - at * 0.01,
      })),
    );
    const searchSpotify = vi.fn(async () => {
      throw new Error('Spotify is asking this app to slow down.');
    });

    await fill(searchSpotify);
    expect(searchSpotify.mock.calls.length).toBeLessThanOrEqual(SPOTIFY_SEARCH_BUDGET);
  });
});

describe('Spotify saying to slow down', () => {
  const many = Array.from({ length: 30 }, (_, at) => ({
    artist: `Artist${at}`,
    title: `Song${at}`,
    matchScore: 1 - at * 0.01,
  }));
  const slowDown = () => new SpotifyError('Spotify is asking this app to slow down.', 429);

  it('ends the searching for the rest of the fill at the first 429', async () => {
    // Every search after it would be refused by the shut gate, one after
    // another, and the first past it when it opens would shut it again.
    asked.mockResolvedValue(many);
    const searchSpotify = vi.fn(async () => {
      throw slowDown();
    });
    await fill(searchSpotify);
    expect(searchSpotify).toHaveBeenCalledTimes(1);
  });

  it('keeps going after a refusal that was not a 429', async () => {
    // A timeout says nothing about the next search.
    asked.mockResolvedValue(many);
    const searchSpotify = vi.fn(async () => {
      throw new SpotifyError('Spotify did not answer in time.', 408);
    });
    await fill(searchSpotify);
    expect(searchSpotify.mock.calls.length).toBeGreaterThan(1);
  });

  it('asks nothing more of Spotify for the other seeds either', async () => {
    // One seed's candidates hit the 429. The other has none, and would go on
    // to the genre lookup — four more searches. Seeds are tried in a weighted
    // random order, so the genre lookup may come first, before any 429; what
    // must never happen is anything reaching Spotify after one.
    const other: TrackMetadata = { ...seed, id: 'other', title: 'Other', artist: 'Else' };
    asked.mockImplementation(async (artist: string) => (artist === seed.artist ? many : []));
    const calls: string[] = [];
    const searchSpotify = vi.fn(async () => {
      calls.push('search');
      throw slowDown();
    });
    const tracksLikeArtist = vi.fn(async () => {
      calls.push('genre');
      return [];
    });
    for (let run = 0; run < 20; run++) {
      calls.length = 0;
      await resolveNextTracks({
        seeds: [seed, other],
        library: [],
        played: [],
        spotifyAvailable: true,
        searchSpotify,
        tracksLikeArtist,
      });
      expect(calls.slice(calls.indexOf('search') + 1)).toEqual([]);
    }
  });
});

describe('resting after a fill that found nothing', () => {
  it('stops asking Spotify once a fill has spent its searches for nothing', async () => {
    // The case the rest is for. Spotify answers, and has nothing to offer.
    const searchSpotify = vi.fn(async () => []);
    expect(await fill(searchSpotify)).toEqual([]);
    const spent = searchSpotify.mock.calls.length;
    expect(spent).toBeGreaterThan(0);

    // The next fill is inside the quiet spell, so it must not reach Spotify.
    expect(await fill(searchSpotify)).toEqual([]);
    expect(searchSpotify).toHaveBeenCalledTimes(spent);
  });

  it('does not rest when Spotify refused rather than answered', async () => {
    // A refusal — 429, a timed-out request, a dead network — says nothing
    // about whether the pool has anything in it. Resting for it is how one
    // moment's trouble silenced the station for half an hour.
    const searchSpotify = vi.fn(async () => {
      throw new Error('Spotify did not answer in time.');
    });
    expect(await fill(searchSpotify)).toEqual([]);
    const spent = searchSpotify.mock.calls.length;
    expect(spent).toBeGreaterThan(0);

    // The trouble has passed, and the very next song gets a real attempt.
    const answers = vi.fn(async () => [
      { ...seed, id: 'found', title: 'Something', artist: 'Someone' },
    ]);
    expect(await fill(answers)).toHaveLength(1);
    expect(answers).toHaveBeenCalled();
  });

  it('does not rest when it was ListenBrainz that refused', async () => {
    // The same reasoning one tier up. A lookup that never produced a name to
    // search for has established nothing about Spotify either.
    asked.mockRejectedValue(new Error('ListenBrainz returned 429'));
    const searchSpotify = vi.fn(async () => []);
    expect(await fill(searchSpotify)).toEqual([]);

    asked.mockResolvedValue([{ artist: 'Someone', title: 'Something', matchScore: 1 }]);
    const answers = vi.fn(async () => [
      { ...seed, id: 'found', title: 'Something', artist: 'Someone' },
    ]);
    expect(await fill(answers)).toHaveLength(1);
    expect(answers).toHaveBeenCalled();
  });

  it('still looks for a new song the similarity source knows', async () => {
    // The first song is one nobody knows, and the fill spends its searches on
    // the artist and genre for nothing: the rest is armed.
    asked.mockResolvedValueOnce([]);
    const nothing = vi.fn(async () => []);
    await fill(nothing);

    // The next song is known, with suggestions the rest never saw. Holding
    // them back left the queue empty for five minutes.
    const next: TrackMetadata = { ...seed, id: 'next', title: 'SCIENTIST', artist: 'TWICE' };
    const answers = vi.fn(async () => [
      { ...seed, id: 'found', title: 'Something', artist: 'Someone' },
    ]);
    const found = await resolveNextTracks({
      seeds: [next],
      library: [],
      played: [],
      spotifyAvailable: true,
      searchSpotify: answers,
      tracksLikeArtist: async () => [],
    });
    expect(found).toHaveLength(1);
    expect(answers).toHaveBeenCalled();
  });

  it('still looks for a new song known only by its artist', async () => {
    // The song after the unknown one is not known either, but its artist is:
    // forty suggestions, and the rest held them all back.
    asked.mockResolvedValue([]);
    const nothing = vi.fn(async () => []);
    await fill(nothing);

    askedArtist.mockResolvedValueOnce([{ artist: 'Someone', title: 'Something', matchScore: 1 }]);
    const next: TrackMetadata = { ...seed, id: 'next', title: 'REBEL HEART', artist: 'IVE' };
    const answers = vi.fn(async () => [
      { ...seed, id: 'found', title: 'Something', artist: 'Someone' },
    ]);
    const found = await resolveNextTracks({
      seeds: [next],
      library: [],
      played: [],
      spotifyAvailable: true,
      searchSpotify: answers,
      tracksLikeArtist: async () => [],
    });
    expect(found).toHaveLength(1);
    expect(answers).toHaveBeenCalled();
  });

  it('lets a song through the rest only once', async () => {
    const nothing = vi.fn(async () => []);
    // Armed on the first song.
    await fill(nothing);
    const spentFirst = nothing.mock.calls.length;

    const other: TrackMetadata = { ...seed, id: 'other', title: 'Another Song' };
    const ask = () =>
      resolveNextTracks({
        seeds: [other],
        library: [],
        played: [],
        spotifyAvailable: true,
        searchSpotify: nothing,
        tracksLikeArtist: async () => [],
      });
    // Let through once, and it finds nothing either...
    await ask();
    const spentSecond = nothing.mock.calls.length;
    expect(spentSecond).toBeGreaterThan(spentFirst);
    // ...so it is one of the songs the rest is about now.
    await ask();
    expect(nothing).toHaveBeenCalledTimes(spentSecond);
  });

  it('forgets the rest as soon as anything is found', async () => {
    const nothing = vi.fn(async () => []);
    await fill(nothing);

    forgetStationRest();
    const answers = vi.fn(async () => [
      { ...seed, id: 'found', title: 'Something', artist: 'Someone' },
    ]);
    expect(await fill(answers)).toHaveLength(1);

    // Whatever was wrong is not wrong now, so the next fill searches again.
    const again = vi.fn(async () => [
      { ...seed, id: 'found2', title: 'Something', artist: 'Someone' },
    ]);
    expect(await fill(again)).toHaveLength(1);
    expect(again).toHaveBeenCalled();
  });
});

describe('after a sung song, by its lyrics', () => {
  const song = (artist: string, title: string): TrackMetadata => ({ ...seed, id: `${artist}:${title}`, title, artist });

  const fillAfterSung = (found: TrackMetadata[], words: Record<string, boolean | null>) =>
    resolveNextTracks(
      {
        seeds: [song('HOYO-MiX', 'ReDreaming Angel')],
        library: [],
        played: [],
        spotifyAvailable: true,
        searchSpotify: async (query) => found.filter((t) => query.includes(t.title)),
        tracksLikeArtist: async () => [],
        hasWords: async (track) => words[track.title] ?? null,
      },
      found.length,
    );

  it('leaves out songs the lyrics call instrumental, and keeps songs nobody knows', async () => {
    const found = [song('Yu-Peng Chen', 'Contemplation in Snow'), song('HOYO-MiX', 'Ravings'), song('Mili', 'Iron Lotus')];
    asked.mockResolvedValueOnce(found.map((t) => ({ artist: t.artist, title: t.title, matchScore: 1 })));
    const picked = await fillAfterSung(found, { 'Contemplation in Snow': false, Ravings: true });
    expect(picked.map((t) => t.title).sort()).toEqual(['Iron Lotus', 'Ravings']);
  });

  it('keeps them when there is nothing else', async () => {
    const found = [song('Yu-Peng Chen', 'Contemplation in Snow')];
    asked.mockResolvedValueOnce(found.map((t) => ({ artist: t.artist, title: t.title, matchScore: 1 })));
    const picked = await fillAfterSung(found, { 'Contemplation in Snow': false });
    expect(picked.map((t) => t.title)).toEqual(['Contemplation in Snow']);
  });
});
