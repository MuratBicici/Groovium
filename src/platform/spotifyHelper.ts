import type { HelperLink, HelperMessage } from '@/core/providers/spotifyHelper';

/** Must match `EVENT` in `src-tauri/src/spotify/helper.rs`. */
const HELPER_EVENT = 'spotify:helper';

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(command, args);
}

let listening: Promise<unknown> | null = null;
let hear: (run: number, message: HelperMessage) => void = () => {};

/** The way to the process that plays Spotify where the webview cannot. */
export const spotifyHelperLink: HelperLink = {
  start: () => call<number | null>('spotify_helper_start'),
  say: (message) => call('spotify_helper_say', { message }),
  async hear(listener) {
    // One listener for the life of the page: the last to ask is the one told.
    hear = listener;
    listening ??= import('@tauri-apps/api/event').then(({ listen }) =>
      listen<{ run: number; message: HelperMessage }>(HELPER_EVENT, ({ payload }) => hear(payload.run, payload.message)),
    );
    await listening;
  },
};
