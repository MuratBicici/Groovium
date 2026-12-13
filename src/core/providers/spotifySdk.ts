import { isTauri } from '@/core/utils/env';
import { spotifyHelperLink } from '@/platform/spotifyHelper';
import { helperPlayer } from './spotifyHelper';

/**
 * Spotify's Web Playback SDK, wherever it has to run.
 *
 * In this page where the webview can decrypt what Spotify sends, and in a
 * helper process where it cannot (Linux). The provider gets a player of the
 * same shape either way.
 */

const SDK_SCRIPT = 'https://sdk.scdn.co/spotify-player.js';

/**
 * A script tag that never loads also never errors, so without a deadline a
 * blocked CDN would leave `initialize()` pending forever — and with it every
 * caller awaiting it.
 */
const SDK_LOAD_TIMEOUT_MS = 15_000;

export interface SpotifyPlayerState {
  paused: boolean;
  /** Not in Spotify's reference, but sent — and true while the track is still arriving. */
  loading?: boolean;
  position: number;
  duration: number;
  track_window: { current_track: { uri: string; name: string } | null };
}

export interface SpotifyPlayer {
  connect(): Promise<boolean>;
  disconnect(): void;
  pause(): Promise<void>;
  resume(): Promise<void>;
  seek(positionMs: number): Promise<void>;
  setVolume(volume: number): Promise<void>;
  getCurrentState(): Promise<SpotifyPlayerState | null>;
  addListener(event: string, cb: (payload: never) => void): boolean;
}

export interface SpotifyPlayerOptions {
  name: string;
  getOAuthToken: (cb: (token: string) => void) => void;
  volume?: number;
}

export type SpotifyPlayerClass = new (options: SpotifyPlayerOptions) => SpotifyPlayer;

// The globals the SDK installs.
declare global {
  interface Window {
    onSpotifyWebPlaybackSDKReady?: () => void;
    Spotify?: { Player: SpotifyPlayerClass };
  }
}

let found: Promise<SpotifyPlayerClass> | null = null;

/** The player to use here, ready to be made. Asked for again after a failure. */
export function spotifyPlayerClass(): Promise<SpotifyPlayerClass> {
  found ??= find().catch((err: unknown) => {
    found = null;
    throw err;
  });
  return found;
}

async function find(): Promise<SpotifyPlayerClass> {
  const remote = isTauri() ? await helperPlayer(spotifyHelperLink) : null;
  if (remote) return remote;
  await loadScript();
  return window.Spotify!.Player;
}

/** Load the SDK into this page, once, resolving when it has announced itself. */
let sdkPromise: Promise<void> | null = null;

function loadScript(): Promise<void> {
  if (window.Spotify) return Promise.resolve();
  if (sdkPromise) return sdkPromise;

  sdkPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sdkPromise = null;
      reject(new Error('Timed out loading the Spotify player. Check your connection.'));
    }, SDK_LOAD_TIMEOUT_MS);

    // The SDK calls this global rather than resolving anything itself.
    window.onSpotifyWebPlaybackSDKReady = () => {
      clearTimeout(timer);
      resolve();
    };

    const script = document.createElement('script');
    script.src = SDK_SCRIPT;
    script.async = true;
    script.onerror = () => {
      clearTimeout(timer);
      sdkPromise = null;
      reject(new Error('Could not load the Spotify player. Check your connection.'));
    };
    document.head.appendChild(script);
  });

  return sdkPromise;
}
