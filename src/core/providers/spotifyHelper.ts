import { errorText } from '@/core/utils/errorText';
import { log } from '@/platform/log';
import type { SpotifyPlayer, SpotifyPlayerClass, SpotifyPlayerOptions, SpotifyPlayerState } from './spotifySdk';

/**
 * Spotify's player at the far end of a pipe.
 *
 * Where the webview has no Widevine the SDK runs in a process of its own
 * (`src-tauri/spotify-helper`, started by `src-tauri/src/spotify/helper.rs`).
 * `HelperPlayer` has the SDK's own shape, so `SpotifyProvider` — the watchdog,
 * the end of a song, all of it — does not know the difference.
 */

/** What the helper says. */
export type HelperMessage =
  /** Fetching Widevine, which the first time takes a minute or two. */
  | { type: 'preparing' }
  | { type: 'loaded' }
  | { type: 'failed'; message: string }
  | { type: 'reply'; id: number; value?: unknown; error?: string }
  | { type: 'event'; name: string; payload: unknown }
  | { type: 'token'; ask: number }
  /** It ended without being told to. Said by Rust, not by the helper. */
  | { type: 'gone' };

/** The way to the helper. `run` counts the times it has been started. */
export interface HelperLink {
  /** Start it, in place of any running. Null where it is not needed. */
  start(): Promise<number | null>;
  say(message: Record<string, unknown>): Promise<void>;
  hear(listener: (run: number, message: HelperMessage) => void): Promise<void>;
}

/**
 * How long the helper may take to have the SDK ready.
 *
 * Long, for the first start: Widevine is fetched then, and was seen to take a
 * hundred seconds. A start after that takes about two.
 */
const LOAD_PATIENCE_MS = 240_000;

/** How long a call may go unanswered. The SDK answers nearly all of them locally. */
const ANSWER_PATIENCE_MS = 10_000;
/** Connecting is the one that goes to Spotify, and may refresh a token first. */
const CONNECT_PATIENCE_MS = 30_000;

/** Starts after the helper ended by itself, and the time they are counted in. */
const MAX_RESTARTS = 3;
const RESTARTS_WITHIN_MS = 60_000;
const RESTART_AFTER_MS = 1_000;

/** A started helper, and who is listening to it. */
class Helper {
  private run = 0;
  private calls = 0;
  private waiting = new Map<number, { done: (value: unknown) => void; failed: (err: Error) => void }>();
  /** Whether there is one to speak to. */
  alive = false;
  private loading: { done: () => void; failed: (err: Error) => void } | null = null;
  /** The player in use. There is only ever one. */
  player: HelperPlayer | null = null;

  constructor(private readonly link: HelperLink) {}

  async open(): Promise<boolean> {
    await this.link.hear((run, message) => this.heard(run, message));
    return this.start();
  }

  /** Resolves once the SDK is ready; false where no helper is needed. */
  async start(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loaded = new Promise<void>((done, failed) => {
      this.loading = { done, failed };
      timer = setTimeout(
        () => failed(new Error('Timed out starting the Spotify player. Check your connection.')),
        LOAD_PATIENCE_MS,
      );
    });
    // It can fail before anything below waits for it.
    loaded.catch(() => {});
    try {
      const run = await this.link.start();
      if (run === null) return false;
      this.run = Math.max(this.run, run);
      await loaded;
      this.alive = true;
      return true;
    } finally {
      clearTimeout(timer);
      this.loading = null;
    }
  }

  say(message: Record<string, unknown>): Promise<void> {
    return this.link.say(message);
  }

  /** Make one of the SDK's calls, and wait for what it answers. */
  call(call: string, value?: unknown, patience = ANSWER_PATIENCE_MS): Promise<unknown> {
    const id = ++this.calls;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(() => reject(new Error(`The Spotify player did not answer (${call}).`))), patience);
      const finish = (then: () => void) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        then();
      };
      this.waiting.set(id, {
        done: (answer) => finish(() => resolve(answer)),
        failed: (err) => finish(() => reject(err)),
      });
      this.say({ id, call, value }).catch((err: unknown) => finish(() => reject(new Error(errorText(err)))));
    });
  }

  private heard(run: number, message: HelperMessage): void {
    // The last words of one that has been replaced.
    if (run < this.run) return;
    this.run = run;
    switch (message.type) {
      case 'preparing':
        log('info', 'spotify', 'the helper is getting the player ready');
        return;
      case 'loaded':
        this.loading?.done();
        return;
      case 'failed':
        log('warn', 'spotify', 'the helper has no player', message.message);
        this.loading?.failed(new Error(message.message));
        return;
      case 'reply': {
        const call = this.waiting.get(message.id);
        if (message.error === undefined) call?.done(message.value ?? null);
        else call?.failed(new Error(message.error));
        return;
      }
      case 'token':
        this.player?.giveToken(message.ask);
        return;
      case 'event':
        this.player?.dispatch(message.name, message.payload);
        return;
      case 'gone': {
        this.alive = false;
        const ended = new Error('The Spotify player stopped unexpectedly.');
        this.loading?.failed(ended);
        for (const call of [...this.waiting.values()]) call.failed(ended);
        this.player?.lost();
      }
    }
  }
}

class HelperPlayer implements SpotifyPlayer {
  private readonly listeners = new Map<string, ((payload: never) => void)[]>();
  private volume: number;
  private connected = false;
  private restarts: number[] = [];

  constructor(
    private readonly helper: Helper,
    private readonly options: SpotifyPlayerOptions,
  ) {
    this.volume = options.volume ?? 1;
    helper.player = this;
  }

  async connect(): Promise<boolean> {
    // It may have ended while nobody was using it.
    if (!this.helper.alive) await this.helper.start();
    await this.helper.say({ call: 'create', name: this.options.name, volume: this.volume });
    this.connected = true;
    return (await this.helper.call('connect', undefined, CONNECT_PATIENCE_MS)) === true;
  }

  disconnect(): void {
    this.connected = false;
    if (this.helper.player === this) this.helper.player = null;
    this.helper.say({ call: 'disconnect' }).catch(() => {});
  }

  async pause(): Promise<void> {
    await this.helper.call('pause');
  }

  async resume(): Promise<void> {
    await this.helper.call('resume');
  }

  async seek(positionMs: number): Promise<void> {
    await this.helper.call('seek', positionMs);
  }

  async setVolume(volume: number): Promise<void> {
    this.volume = volume;
    await this.helper.call('setVolume', volume);
  }

  async getCurrentState(): Promise<SpotifyPlayerState | null> {
    return (await this.helper.call('getCurrentState')) as SpotifyPlayerState | null;
  }

  addListener(event: string, cb: (payload: never) => void): boolean {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), cb]);
    return true;
  }

  dispatch(event: string, payload: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(payload as never);
  }

  giveToken(ask: number): void {
    this.options.getOAuthToken((token) => {
      this.helper.say({ call: 'token', ask, token }).catch((err: unknown) => {
        log('warn', 'spotify', 'could not hand the helper a token', err);
      });
    });
  }

  /**
   * The helper ended by itself: say the device went, as the SDK does when its
   * link drops, and start another. `ready` follows from that one, and the
   * provider carries on from it as from any lost connection.
   */
  lost(): void {
    if (!this.connected) return;
    this.dispatch('not_ready', null);
    const now = performance.now();
    this.restarts = [...this.restarts.filter((at) => now - at < RESTARTS_WITHIN_MS), now];
    if (this.restarts.length > MAX_RESTARTS) {
      log('warn', 'spotify', `the helper ended ${this.restarts.length} times in a minute; leaving it`);
      this.dispatch('initialization_error', { message: 'The Spotify player keeps stopping.' });
      return;
    }
    setTimeout(() => void this.startAgain(), RESTART_AFTER_MS);
  }

  private async startAgain(): Promise<void> {
    if (!this.connected) return;
    try {
      if (!(await this.connect())) throw new Error('Spotify refused the connection.');
      log('info', 'spotify', 'the helper is back');
    } catch (err) {
      log('warn', 'spotify', 'the helper could not be started again', err);
      this.dispatch('initialization_error', { message: errorText(err) });
    }
  }
}

/** The player behind `link`, or null where the webview can play for itself. */
export async function helperPlayer(link: HelperLink): Promise<SpotifyPlayerClass | null> {
  const helper = new Helper(link);
  if (!(await helper.open())) return null;
  return class extends HelperPlayer {
    constructor(options: SpotifyPlayerOptions) {
      super(helper, options);
    }
  };
}
