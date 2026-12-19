import { describe, expect, it } from 'vitest';
import type { TrackMetadata } from '@/core/types';
import type { SpotifyAlbum, SpotifyArtist } from '@/core/providers/spotifyApi';
import { artistsOf, closeArtist, isBy, openArtist, rankedBy, restOf, shelved, songGroups, useArtistPage } from './artist';

const song = (title: string, more: Partial<TrackMetadata> = {}): TrackMetadata => ({
  id: `spotify:track:${title}`,
  title,
  artist: 'Wren',
  album: 'Northbound',
  duration: 1,
  source: 'spotify',
  ...more,
});

const wren: SpotifyArtist = { id: 'w', name: 'Wren', genres: [] };

describe('the popular songs', () => {
  it("follow Deezer's order, then the rest as Spotify gave them", () => {
    const songs = [song('Alpha'), song('Beta'), song('Gamma'), song('Delta')];
    const ranked = rankedBy(songs, ['Gamma', 'Not on Spotify', 'Alpha'], 10);
    expect(ranked.map((s) => s.title)).toEqual(['Gamma', 'Alpha', 'Beta', 'Delta']);
  });

  it('match a name however its version is written, and keep each song once', () => {
    const songs = [song('Dare (Radio Edit)'), song('Dare - Remastered 2011', { id: 'b' }), song('Feel Good Inc.')];
    const ranked = rankedBy(songs, ['DARE', 'Feel Good Inc'], 10);
    expect(ranked.map((s) => s.title)).toEqual(['Dare (Radio Edit)', 'Feel Good Inc.']);
  });

  it('stop at the number asked for', () => {
    const songs = Array.from({ length: 15 }, (_, i) => song(`Song ${i}`));
    expect(rankedBy(songs, [], 10)).toHaveLength(10);
    expect(rankedBy(songs, ['Song 14'], 3).map((s) => s.title)).toEqual(['Song 14', 'Song 0', 'Song 1']);
  });

  it('keep Spotify order when Deezer said nothing', () => {
    const songs = [song('B'), song('A')];
    expect(rankedBy(songs, [], 10).map((s) => s.title)).toEqual(['B', 'A']);
  });
});

describe('the records', () => {
  it('go on a shelf of albums and a shelf of singles, in the order they came', () => {
    const record = (id: string, kind?: 'album' | 'single'): SpotifyAlbum => ({
      id,
      name: id,
      artist: 'Wren',
      trackCount: 1,
      ...(kind && { kind }),
    });
    const { albums, singles } = shelved([record('a1', 'album'), record('s1', 'single'), record('a2'), record('s2', 'single')]);
    expect(albums.map((r) => r.id)).toEqual(['a1', 'a2']);
    expect(singles.map((r) => r.id)).toEqual(['s1', 's2']);
  });
});

describe('whose song is playing', () => {
  it('is told by id where the song carries them', () => {
    expect(isBy(song('A', { artists: [{ id: 'w', name: 'Wren' }] }), wren)).toBe(true);
    expect(isBy(song('A', { artists: [{ id: 'other', name: 'Wren' }] }), wren)).toBe(false);
  });

  it('is told by name for a song kept from before it carried them', () => {
    expect(isBy(song('A', { artist: 'Harbor Lights, Wren' }), wren)).toBe(true);
    expect(isBy(song('A', { artist: 'Wrenfield' }), wren)).toBe(false);
  });

  it('is never a song from the library', () => {
    expect(isBy(song('A', { source: 'local' }), wren)).toBe(false);
    expect(isBy(null, wren)).toBe(false);
  });
});

describe('the artists of a song', () => {
  it('are the ones it carries, ids and all', () => {
    const artists = [
      { id: 'w', name: 'Wren' },
      { id: 'h', name: 'Harbor Lights' },
    ];
    expect(artistsOf(song('A', { artists }))).toEqual(artists);
  });

  it('are its names, to be searched, when it carries none', () => {
    expect(artistsOf(song('A', { artist: 'Wren,  Harbor Lights ' }))).toEqual([{ name: 'Wren' }, { name: 'Harbor Lights' }]);
  });
});

describe('the page', () => {
  it('opens anew each time, even for the same artist', () => {
    openArtist({ id: 'w', name: 'Wren' });
    const first = useArtistPage.getState().shown?.at;
    openArtist({ id: 'w', name: 'Wren' });
    expect(useArtistPage.getState().shown?.at).not.toBe(first);
    closeArtist();
    expect(useArtistPage.getState().shown).toBeNull();
  });
});

describe('every song of theirs', () => {
  const song = (title: string, artistId = 'me') => ({
    id: `spotify:track:${title}`,
    title,
    artist: 'Me',
    album: '',
    duration: 1,
    source: 'spotify' as const,
    artists: [{ id: artistId, name: artistId }],
  });
  const record = (id: string, kind: 'album' | 'single') => ({ id, name: id, artist: 'Me', trackCount: 1, kind });

  it('lists albums first, each song once, then the singles on no album', () => {
    const records = [record('new single', 'single'), record('second', 'album'), record('first', 'album'), record('old single', 'single')];
    const songs = new Map([
      ['new single', [song('Hit')]],
      ['second', [song('Hit (Remastered)'), song('Deep Cut')]],
      ['first', [song('Opener'), song('Guest Spot', 'someone else')]],
      ['old single', [song('B-Side'), song('Opener')]],
    ]);
    const groups = songGroups(records, songs, 'me');
    expect(groups.map((g) => [g.album?.id ?? 'singles', g.tracks.map((t) => t.title)])).toEqual([
      ['second', ['Hit (Remastered)', 'Deep Cut']],
      ['first', ['Opener']],
      ['singles', ['B-Side']],
    ]);
  });

  it('leaves out a record that did not answer, and an album with nothing of theirs', () => {
    const groups = songGroups([record('lost', 'album'), record('theirs', 'album')], new Map([['theirs', [song('One')]]]), 'me');
    expect(groups.map((g) => g.album?.id)).toEqual(['theirs']);
  });

  it('follows their most played with the rest, by name, in a new order', () => {
    const all = ['A', 'B', 'C', 'D', 'E'].map((t) => song(t));
    const rest = restOf([song('B'), song('d')], all, () => 0);
    expect(rest.map((t) => t.title).sort()).toEqual(['A', 'C', 'E']);
    expect(rest.map((t) => t.title)).not.toEqual(['A', 'C', 'E']);
  });
});
