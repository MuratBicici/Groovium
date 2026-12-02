import { isTauri } from '@/core/utils/env';

/**
 * Bridge to the station's sources in `src-tauri/src/`: YouTube Music's radio,
 * NetEase and ListenBrainz for songs like a song, Deezer and ListenBrainz for
 * similar artists, ListenBrainz for tags.
 *
 * They took over from Last.fm on 1 December 2026, when Last.fm began asking
 * for Pro, and answer in the shape Last.fm did: names in, names out, scores
 * 0..1. None of them needs a key. A ListenBrainz token is optional and
 * widens what ListenBrainz can answer.
 *
 * The calls themselves live in Rust rather than here: MusicBrainz requires an
 * identifying `User-Agent`, which browsers refuse to let JavaScript set, and
 * the token, which can act as its owner, never enters the webview.
 */

export interface SimilarTrack {
  title: string;
  artist: string;
  /** How similar, 0..1, the closest at 1. Results arrive most-similar first. */
  matchScore: number;
}

async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke: tauriInvoke } = await import('@tauri-apps/api/core');
  return tauriInvoke<T>(command, args);
}

export async function hasToken(): Promise<boolean> {
  if (!isTauri()) return false;
  return invoke<boolean>('listenbrainz_has_token');
}

/** Keeps the token once ListenBrainz has said it is one; throws with the reason otherwise. */
export async function setToken(token: string): Promise<void> {
  if (!isTauri()) return;
  await invoke('listenbrainz_set_token', { token });
}

export async function clearToken(): Promise<void> {
  if (!isTauri()) return;
  await invoke('listenbrainz_clear_token');
}

/** Opens the ListenBrainz settings page, where the token is. */
export async function openTokenPage(): Promise<void> {
  if (!isTauri()) return;
  await invoke('listenbrainz_open_account');
}

/** Tracks similar to this one, most similar first, from the first source that knows it. */
export async function similarTracks(artist: string, title: string): Promise<SimilarTrack[]> {
  if (!isTauri()) return [];
  return invoke<SimilarTrack[]>('station_similar_tracks', { artist, title });
}

/**
 * Tracks by artists similar to this one.
 *
 * What `similarTracks` falls back to. A song may be unknown — a local file,
 * an album cut nobody has listened to through ListenBrainz — while its artist
 * is almost always known.
 */
export async function artistCandidates(artist: string): Promise<SimilarTrack[]> {
  if (!isTauri()) return [];
  return invoke<SimilarTrack[]>('listenbrainz_artist_candidates', { artist });
}

/** A word an artist's music is filed under, and how strongly (0..100). */
export interface Tag {
  name: string;
  count: number;
}

/** What this artist's music is called, strongest first. */
export async function artistTags(artist: string): Promise<Tag[]> {
  if (!isTauri()) return [];
  return invoke<Tag[]>('listenbrainz_artist_tags', { artist });
}

/** The songs most listened to under a tag, fifty to a page. */
export async function tagTracks(tag: string, page: number): Promise<SimilarTrack[]> {
  if (!isTauri()) return [];
  return invoke<SimilarTrack[]>('listenbrainz_tag_tracks', { tag, page });
}
