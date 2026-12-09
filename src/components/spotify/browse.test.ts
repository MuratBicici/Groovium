import { describe, expect, it } from 'vitest';
import type { SpotifyAlbum, SpotifyArtist } from '@/core/providers/spotifyApi';
import { pageId, pushed, type Page } from './Browse';
import { artistsFor } from './SpotifySearch';

const album = (id: string): Page => ({ kind: 'album', album: { id, name: id, artist: 'Wren', trackCount: 1 } as SpotifyAlbum });
const artist = (id: string, name = id): Page => ({ kind: 'artist', artist: { id, name } });

describe('pages opened one from another', () => {
  it('pile up, newest last', () => {
    expect(pushed([album('a')], artist('w')).map(pageId)).toEqual(['album:a', 'artist:w']);
  });

  it('go back rather than forward to the page just come from', () => {
    // An album opened from an artist, and that artist pressed on the album.
    expect(pushed([artist('w'), album('a')], artist('w')).map(pageId)).toEqual(['artist:w']);
  });

  it('do not open the page already open a second time', () => {
    expect(pushed([artist('w')], artist('w')).map(pageId)).toEqual(['artist:w']);
  });

  it('forget the oldest past twelve', () => {
    let pages: Page[] = [];
    for (let i = 0; i < 15; i += 1) pages = pushed(pages, i % 2 ? album(`a${i}`) : artist(`w${i}`));
    expect(pages).toHaveLength(12);
    expect(pageId(pages[pages.length - 1] as Page)).toBe('artist:w14');
  });

  it('name an artist without an id by their name, whatever its case', () => {
    expect(pageId({ kind: 'artist', artist: { name: ' Wren ' } })).toBe(pageId({ kind: 'artist', artist: { name: 'wren' } }));
  });
});

describe('artists in the search results', () => {
  const found = (...names: string[]): SpotifyArtist[] => names.map((name, i) => ({ id: `${i}`, name, genres: [] }));

  it('are those whose name was typed, or holds what was typed, or is held in it', () => {
    expect(artistsFor('velvet', found('The Velvet Almanac', 'Wren', 'Velvet')).map((a) => a.name)).toEqual([
      'The Velvet Almanac',
      'Velvet',
    ]);
    expect(artistsFor('wren northbound', found('Wren', 'Harbor Lights')).map((a) => a.name)).toEqual(['Wren']);
  });

  it('leave out those who only share a word with it', () => {
    expect(artistsFor('gece treni', found('Gece', 'Treni Express'))).toEqual(found('Gece'));
  });

  it('are three at most', () => {
    expect(artistsFor('wren', found('Wren', 'Wren II', 'Wren III', 'Wren IV'))).toHaveLength(3);
  });
});
