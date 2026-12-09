import { useCallback, useState } from 'react';
import type { ArtistRef, SpotifyAlbum } from '@/core/providers/spotifyApi';
import { useT } from '@/core/i18n';
import { ArtistPage } from './ArtistPage';
import { SearchAlbum } from './SearchAlbum';

/**
 * Albums and artists opened one from another — an album from the search, its
 * artist from the album, another album from the artist — and the way back
 * through each of them in turn.
 *
 * The same in the search and in an artist's page opened on its own (from the
 * deck or a song's menu), so going from one to the other works alike in both.
 */
export type Page = { kind: 'album'; album: SpotifyAlbum } | { kind: 'artist'; artist: ArtistRef };

export const pageId = (page: Page): string =>
  page.kind === 'album' ? `album:${page.album.id}` : `artist:${page.artist.id ?? page.artist.name.trim().toLocaleLowerCase()}`;

/** How far back the way back goes; past this the oldest step is forgotten. */
const DEEPEST = 12;

/**
 * Pages opened one from another, newest last.
 *
 * Opening the page just come from goes back to it instead of piling another
 * on: an album's artist pressed on an album opened from that artist is the
 * way back, not a step further.
 */
export function pushed(pages: readonly Page[], page: Page): Page[] {
  const before = pages.at(-2);
  if (before && pageId(before) === pageId(page)) return pages.slice(0, -1);
  const top = pages.at(-1);
  if (top && pageId(top) === pageId(page)) return [...pages];
  return [...pages, page].slice(-DEEPEST);
}

export function useBrowse(first: Page[] = []) {
  const [pages, setPages] = useState<Page[]>(first);
  const open = useCallback((page: Page) => setPages((now) => pushed(now, page)), []);
  const back = useCallback(() => setPages((now) => now.slice(0, -1)), []);
  return { pages, top: pages.at(-1) ?? null, open, back, set: setPages };
}

/**
 * The page on top, with the way back to the one under it — or, under the
 * first, to wherever the pages were opened from (`outside`).
 */
export function BrowsedPage({
  pages,
  open,
  back,
  outside,
  onPlayed,
}: {
  pages: readonly Page[];
  open: (page: Page) => void;
  back: () => void;
  outside?: { label: string; go: () => void } | undefined;
  onPlayed: () => void;
}) {
  const t = useT();
  const top = pages.at(-1);
  const under = pages.at(-2);
  if (!top) return null;
  const way = under
    ? {
        label: under.kind === 'album' ? t('search.backToAlbum') : t('search.backToArtist', { name: under.artist.name }),
        go: back,
      }
    : outside;

  if (top.kind === 'album') {
    return (
      <SearchAlbum
        album={top.album}
        onBack={way?.go ?? back}
        backLabel={way?.label}
        onOpenArtist={(artist) => open({ kind: 'artist', artist })}
        onPlayed={onPlayed}
      />
    );
  }
  return (
    <ArtistPage
      key={pageId(top)}
      artist={top.artist}
      back={way}
      onOpenAlbum={(album) => open({ kind: 'album', album })}
      onPlayed={onPlayed}
    />
  );
}
