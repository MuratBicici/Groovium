import type { ArtistRef } from '@/core/providers/spotifyApi';
import { artistsOf, openArtist } from '@/core/spotify/artist';
import type { TrackMetadata } from '@/core/types';
import { useT } from '@/core/i18n';

/**
 * Each artist of something, their name a way to their page — underlined
 * faintly so it reads as one without shouting, and brighter under the pointer.
 *
 * `inside` is for a name that sits in something pressed itself — a song's
 * row, a record on a shelf. A button cannot hold a button, so each name is a
 * link-like span there instead, and it keeps the press to itself: the row
 * under it neither plays nor lifts its record. The keyboard reaches the same
 * page through the song's menu.
 */
export function ArtistNames({
  artists,
  onOpen,
  quiet = false,
  inside = false,
}: {
  artists: readonly ArtistRef[];
  onOpen: (artist: ArtistRef) => void;
  /** Underlined only under the pointer. */
  quiet?: boolean;
  /** In something that is pressed itself. */
  inside?: boolean;
}) {
  const t = useT();
  const look = `cursor-pointer underline-offset-2 transition-colors hover:text-cream-50 hover:underline hover:decoration-brass-400 ${
    quiet ? '' : 'underline decoration-brass-600/50'
  }`;
  return (
    <>
      {artists.map((artist, i) => {
        const title = t('artist.open', { name: artist.name });
        return (
          <span key={`${artist.id ?? ''}:${artist.name}`}>
            {i > 0 && ', '}
            {inside ? (
              <span
                role="link"
                title={title}
                // Before the row hears of it: its press lifts the record.
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  onOpen(artist);
                }}
                className={look}
              >
                {artist.name}
              </span>
            ) : (
              <button
                type="button"
                title={title}
                onClick={(e) => {
                  e.stopPropagation();
                  onOpen(artist);
                }}
                className={look}
              >
                {artist.name}
              </button>
            )}
          </span>
        );
      })}
    </>
  );
}

/**
 * Who made a song: for a Spotify song each name a way to that artist's page,
 * underlined only under the pointer, as a song's line is not a page of links.
 * A song from the library has no page to go to and stays words.
 */
export function SongArtists({ track, inside = false }: { track: TrackMetadata; inside?: boolean }) {
  if (track.source !== 'spotify') return <>{track.artist}</>;
  return <ArtistNames artists={artistsOf(track)} onOpen={openArtist} quiet inside={inside} />;
}
