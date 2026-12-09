import { useRef } from 'react';
import type { ArtistRef } from '@/core/providers/spotifyApi';
import { closeArtist, useArtistPage } from '@/core/spotify/artist';
import { useT } from '@/core/i18n';
import { BrowsedPage, pageId, useBrowse } from './Browse';
import { SearchSheet, useSearchBack } from './SearchLayer';
import { Swap } from './SearchParts';

/**
 * An artist's page opened from outside the search — their name under the
 * record on the deck, or a song's menu — in the same window over the app that
 * the search opens in, so it looks and goes back the same way.
 *
 * Its records open in it as they do in the search, and their artists from
 * those; the window's close button and the backdrop put the whole of it away.
 */
export function ArtistSheet() {
  const t = useT();
  const shown = useArtistPage((s) => s.shown);
  // Nothing to grow out of: it fades in, and the page brings its own entrance.
  const nowhere = useRef<HTMLElement | null>(null);
  return (
    <SearchSheet open={shown !== null} label={t('artist.label')} magnifier={nowhere} onClose={closeArtist}>
      {shown && <ArtistPages key={shown.at} first={shown.artist} />}
    </SearchSheet>
  );
}

function ArtistPages({ first }: { first: ArtistRef }) {
  const browse = useBrowse([{ kind: 'artist', artist: first }]);
  // Escape steps back through what was opened from the page before it closes.
  useSearchBack(browse.pages.length > 1 ? browse.back : null);
  if (!browse.top) return null;
  return (
    <Swap id={pageId(browse.top)}>
      <BrowsedPage pages={browse.pages} open={browse.open} back={browse.back} onPlayed={closeArtist} />
    </Swap>
  );
}
