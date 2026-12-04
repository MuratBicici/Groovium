import type { AuthResult, SourceType } from '@/core/types';
import { beginAuth, accessToken, isAuthenticated } from '@/core/security/spotifyAuth';
import { clamp } from '@/core/utils/time';
import { say } from '@/core/i18n';
import {
  CONFIRM_CHECKS,
  clockUnwatched,
  freshWatch,
  giveUpReason,
  heardFrom,
  recordStall,
  hasRecovered,
  hasStalled,
  observe,
  resync,
  stayAlert,
  verifyGap,
  watchingFrom,
  type Watch,
  outOfReach,
  BUFFER_POLL_MS,
  bufferStep,
  freshBufferTrack,
  type BufferTrack,
  freshEars,
  hear,
  type Ears,
  earsGone,
  earsMayJudge,
  finishedHere,
} from './stallWatch';
import { overhearBars } from '@/core/visualizer';
import { noteSlow } from './connectionHealth';
import { log } from '@/platform/log';
import { BaseProvider } from './BaseProvider';
import { currentPlayback, playableVersion, playOnDevice, restricted, SpotifyError } from './spotifyApi';
import {
  askedFor,
  noteRelinked,
  noteUnplayable,
  releaseToPlay,
  unplayable,
  whyUnplayable,
} from '@/core/spotify/playable';
import { errorText } from '@/core/utils/errorText';

/**
 * Spotify playback through the Web Playback SDK.
 *
 * The SDK turns this app into a Spotify device: audio comes out of Groovium
 * rather than out of a separate Spotify client. That needs Premium and Widevine
 * (verified present in WebView2; WKWebView on macOS has none, so this provider
 * will not work there).
 *
 * The interesting part of this file is what it did NOT require: `AudioProvider`
 * in `src/core/types/provider.ts` is unchanged. A streaming source with an
 * entirely different transport, auth model and event shape fits the same
 * contract as an `HTMLAudioElement`, which is the thing Phase 1 was betting on.
 */

const SDK_SCRIPT = 'https://sdk.scdn.co/spotify-player.js';
const PLAYER_NAME = 'Groovium';

/**
 * How often to advance the position clock while playing.
 *
 * The SDK reports state on change, not continuously — unlike the local
 * provider's `timeupdate`. Without a local ticker the progress bar would sit
 * still between tracks. 250ms matches the roughly 4Hz the local provider emits,
 * so the UI behaves the same either way.
 */
const PROGRESS_TICK_MS = 250;

/** How often to ask the SDK, locally, whether a start has made a sound yet. */
const SOUND_LISTEN_MS = 250;

/**
 * How long a start may take to make a sound before the watchdog takes it.
 *
 * A cold start — the SDK loading, the track arriving over the network — is
 * five or ten seconds, and a slow connection more. Past this it is not slow,
 * it is not coming, and that is what the watchdog is for.
 */
const SOUND_PATIENCE_MS = 20_000;

/**
 * Past these, a start or a check is a sign of a slow connection.
 *
 * A start usually makes its sound in about two seconds — the average over
 * every start in the log of early October — and a check comes back well inside
 * one. On the morning starts took nine to seventeen seconds, the songs also
 * stopped in the middle; these are what notice that kind of morning.
 */
const SLOW_START_MS = 6_000;
const SLOW_ANSWER_MS = 3_000;

/** A pull back further than this, mid-song, is the sound having stopped. */
const BACK_JUMP_MS = 1_500;

/**
 * How near the end the clock must be for a reset to zero to mean the track
 * finished.
 *
 * Spotify has no "ended" event, so a track stopping on its own is inferred
 * from it landing paused at position zero. A dropped connection produces
 * exactly the same thing from the middle of a song — and did, skipping to the
 * next track, which could not play either.
 *
 * Where the clock had got to settles it without depending on when anything
 * else is noticed. A track that ended was at its end; five seconds is slack
 * for a clock that is extrapolated between updates.
 */
const ENDING_GRACE_MS = 5000;

/** How long to wait for Spotify to register this app as a playback device. */
const DEVICE_READY_TIMEOUT_MS = 10_000;

/**
 * A script tag that never loads also never errors, so without a deadline a
 * blocked CDN would leave `initialize()` pending forever — and with it every
 * caller awaiting it.
 */
const SDK_LOAD_TIMEOUT_MS = 15_000;

// Minimal shape of the globals the SDK installs.
interface SpotifyPlayerState {
  paused: boolean;
  /** Not in Spotify's reference, but sent — and true while the track is still arriving. */
  loading?: boolean;
  position: number;
  duration: number;
  track_window: { current_track: { uri: string; name: string } | null };
}

interface SpotifyPlayer {
  connect(): Promise<boolean>;
  disconnect(): void;
  pause(): Promise<void>;
  resume(): Promise<void>;
  seek(positionMs: number): Promise<void>;
  setVolume(volume: number): Promise<void>;
  getCurrentState(): Promise<SpotifyPlayerState | null>;
  addListener(event: string, cb: (payload: never) => void): boolean;
}

declare global {
  interface Window {
    onSpotifyWebPlaybackSDKReady?: () => void;
    Spotify?: {
      Player: new (options: {
        name: string;
        getOAuthToken: (cb: (token: string) => void) => void;
        volume?: number;
      }) => SpotifyPlayer;
    };
  }
}

export class SpotifyProvider extends BaseProvider {
  readonly id: SourceType = 'spotify';
  readonly displayName = 'Spotify';

  private player: SpotifyPlayer | null = null;
  /**
   * The last device id Spotify issued, kept until this provider is disposed.
   *
   * It used to be cleared the moment the SDK reported `not_ready`, which is
   * what a dropped connection reports — and the restart that recovers from a
   * dropped connection needs a device id to aim at. So the outage cleared the
   * one thing required to come back from it, and nothing ever restored it
   * short of picking a different track.
   */
  private deviceId: string | null = null;
  /** Whether the SDK's link to Spotify is up, which is a different question. */
  private connected = false;
  private volume = 1;

  /** Local position clock, since the SDK does not stream progress. */
  private ticker: ReturnType<typeof setInterval> | null = null;
  private positionMs = 0;
  private durationMs = 0;
  private lastTickAt = 0;
  /**
   * Where a start was asked for, until Spotify has made a sound from it.
   *
   * Null the rest of the time. See `soundIn`.
   */
  private startingFrom: number | null = null;
  /** When that start was asked for, for how long the sound took. */
  private startedAt = 0;
  /**
   * The track that was on before the one being started, while it is starting.
   *
   * The player can still be describing it after the new one is asked for — a
   * last word about the old song, paused or at its old position — and neither
   * is news about the start. Taken as news, a pause called the wait off and a
   * position far past the top called it heard, and the clock ran through the
   * silence again. Null when there was none, or it is the same track again.
   */
  private leaving: string | null = null;
  /** The local question, asked until the sound comes or the wait runs out. */
  private listening: ReturnType<typeof setInterval> | null = null;

  /**
   * Watchdog over that clock.
   *
   * The clock has no idea whether audio is still coming out. Pull the network
   * and the sound stops while it goes on counting, so the record keeps turning
   * and the bar keeps filling over silence. This asks Spotify what is really
   * happening and stops believing the clock when the answer is "nothing" — see
   * `stallWatch.ts` for why nothing local can answer that.
   */
  private verifier: ReturnType<typeof setTimeout> | null = null;
  /**
   * Whether there is meant to be a watch at all.
   *
   * Apart from the timer handle, because the handle answers a different
   * question. `verifier` is "a check is booked"; this is "somebody should be
   * watching" — and telling a paused player from a watch that has fallen over
   * is the whole difference between reviving it and restarting a loop that was
   * ended on purpose.
   */
  private watching = false;
  /** A check that is out at Spotify now, so the next one is not booked yet. */
  private checking = false;
  /**
   * Whether the watchdog is on its fast cadence.
   *
   * Set by anything that gives reason for concern and cleared by an answer
   * that says everything is fine. The slow cadence is what makes this loop
   * affordable; this is what stops it being slow when it matters.
   */
  private alert = true;
  private watch: Watch = freshWatch;
  /** True between noticing the silence and hearing something again. */
  private stalled = false;
  private lastNote = 'built';
  private lastReported: number | null = null;
  /**
   * Whether Spotify answered the last time it was asked.
   *
   * The difference between a fault and an outage. Everything the SDK reports
   * while the connection is gone is a symptom of the connection being gone —
   * an error, a reset position, a track that looks finished — and reading any
   * of it literally is how a network blip turned into "playback error", a skip
   * to the next song, and a stop.
   */
  private reachable = true;
  /**
   * What was playing, so an outage can be recovered from rather than waited
   * out: the URI Spotify was asked to play, which for a song not sold here as
   * it was named is the release of it that is (`playable.ts`).
   */
  private playing: string | null = null;
  /** One restart attempt at a time. */
  private restarting = false;
  /**
   * When the current silence began, and how many times playing has been asked
   * for since.
   *
   * Both are ceilings on a loop that had none. The watchdog's whole design is
   * to keep asking until the music comes back, which is right for a blip and
   * is, for anything that will not recover, a request every two seconds until
   * the window is closed.
   */
  private stalledSince = 0;
  private restartsTried = 0;
  /**
   * Quick looks still owed to a restart Spotify has accepted.
   *
   * Bounded, because "ask again in half a second" is a fine way to learn
   * whether the music came back and a terrible one to wait out an outage.
   */
  private confirmsLeft = 0;
  /**
   * When playback last fell over, for the last couple of minutes.
   *
   * The ceilings on a stall are per stall, and entering one resets them. That
   * is right for two unrelated outages an hour apart and is a hole for a stall
   * that keeps coming straight back — a loop like any other, going round
   * through a state that looks like success.
   */
  private stalls: number[] = [];
  /** Whether the silence was this provider's doing, and so is its to undo. */
  private pausedByStall = false;
  /** Checks in a row that got no answer at all, and when the last one did. */
  private missed = 0;
  private lastAnsweredAt = 0;
  /** The once-a-second look at the player's own position, while a song plays. */
  private bufferWatch: ReturnType<typeof setInterval> | null = null;
  private bufferTrack: BufferTrack = freshBufferTrack;
  /** When the sound ran dry in the middle of the song, while it is still dry. */
  private dryingSince: number | null = null;
  /**
   * Where the player itself last said it was. Apart from the clock, which
   * stands still while the sound is out; the player's goes on, and near the
   * end of a song that is what says the song is ending.
   */
  private playerAt = 0;
  /**
   * What noticed it. The player's own position can only be trusted to say the
   * sound is back when it was what said it had gone: through a real stall it
   * goes on counting regardless, so a silence heard has to be heard ending.
   */
  private dryBy: 'player' | 'ears' | null = null;
  /** Listening to what actually comes out, while a song plays. */
  private ears: Ears = freshEars(0);
  private stopHearing: (() => void) | null = null;

  /**
   * A fast path, not the mechanism.
   *
   * When the browser does report the network going away this is instant, which
   * beats waiting for the next check. WebView2 was measured not to report it at
   * all, so nothing depends on it.
   */
  // The adapter going is instant and free, and it is most of what the watchdog
  // was polling to find out. Both raise the alert: one because something is
  // wrong, the other because the next few answers decide whether it is over.
  private onOffline = () => {
    this.raiseAlert();
    this.enterStall('offline');
  };
  /**
   * The network is back. That is all it is.
   *
   * This used to end the stall outright — resume the player, start the clock,
   * call it PLAYING — on the strength of a browser event that knows nothing
   * about Spotify. Measured, that is exactly wrong: after twenty seconds off
   * the network the SDK is not playing, `resume()` on it does nothing, and the
   * position it reports has been extrapolating the whole time. So the bar
   * jumped twenty seconds forward and carried on over silence, which is the
   * one fault this entire file exists to prevent.
   *
   * Being told the interface is up is a reason to ask Spotify sooner, and
   * nothing more. Whether there is music is Spotify's to answer.
   */
  private onOnline = () => {
    this.raiseAlert();
  };

  constructor() {
    super();
    window.addEventListener('offline', this.onOffline);
    window.addEventListener('online', this.onOnline);
    // Announced at construction rather than at `initialize()`, which does not
    // run until Spotify is actually used. The handle exists to answer "is this
    // code even loaded", and it cannot do that if it appears only once the
    // thing under test has already started.
    this.report('built');
  }

  async initialize(): Promise<boolean> {
    this.report('connecting');
    if (this.player) return true;
    if (!(await isAuthenticated())) {
      // Say why. Otherwise the store falls back to "Spotify is unavailable",
      // which tells the user nothing about what to do next.
      this.emit({
        type: 'error',
        error: 'Connect your Spotify account first — open the Spotify panel.',
      });
      return false;
    }

    try {
      await loadSdk();
      const player = new window.Spotify!.Player({
        name: PLAYER_NAME,
        // Called on connect and again whenever the token expires. Rust refreshes
        // transparently, so this always hands back a live token.
        getOAuthToken: (cb) => {
          void accessToken().then(cb, (err) => {
            // Not a failure when there is simply no network. Refreshing the
            // token goes through Rust to Spotify, so an outage lands here
            // first — and reporting it as an authentication error told the
            // user their account was broken when their wifi was off, then
            // left the provider in a state it could not come back from.
            if (!navigator.onLine) {
              this.enterStall('token refresh while offline');
              return;
            }
            this.fail(describe(err));
          });
        },
        volume: this.volume,
      });

      this.attachListeners(player);

      if (!(await player.connect())) {
        this.fail('Spotify refused the connection.');
        return false;
      }

      this.player = player;
      this.setState('IDLE');
      return true;
    } catch (err) {
      this.fail(describe(err));
      return false;
    }
  }

  async authenticate(): Promise<AuthResult> {
    try {
      await beginAuth();
      return { success: true };
    } catch (err) {
      return { success: false, error: describe(err) };
    }
  }

  /** `trackId` is a Spotify track URI, as carried in `TrackMetadata.id`. */
  async play(trackId: string, fromMs = 0): Promise<void> {
    if (!this.player) throw new Error('Spotify player is not connected.');

    // Known not to play here: said at once, rather than asked and refused.
    const refused = unplayable({ id: trackId, source: 'spotify' });
    if (refused) {
      const err = new SpotifyError(whyUnplayable(refused), 403);
      this.fail(describe(err));
      throw err;
    }

    this.setState('LOADING');
    const uri = releaseToPlay(trackId);
    this.leaving = this.playing !== uri ? this.playing : null;
    this.playing = uri;
    // Before the command goes out, not after: Spotify can answer with a state
    // before the request that caused it has returned.
    this.expectSound(fromMs);
    this.positionMs = fromMs;
    try {
      // `connect()` resolving does not mean Spotify has registered the device;
      // that arrives later on the `ready` event. Picking a track inside that
      // window is entirely normal, so wait for it rather than failing.
      const deviceId = await this.waitForDevice();
      try {
        await playOnDevice(deviceId, uri, fromMs);
      } catch (err) {
        if (!restricted(err)) throw err;
        await this.playAnotherRelease(deviceId, trackId, err, fromMs);
      }
      // Starting playback through the Web API can hand the device back its own
      // default volume, so the setting is applied again once playback is on.
      await this.player.setVolume(this.volume);
      // State arrives via player_state_changed; PLAYING is not set here.
    } catch (err) {
      // The connection dropped under the request, which says nothing about
      // whether Spotify got it. Usually it had: the log of a "Failed to fetch"
      // here shows the music starting twenty seconds later, by way of the
      // watchdog — after the window had spent those twenty seconds saying
      // "Error" over a song that was on its way. So a request that never got
      // an answer is waited out like any other start, with the window saying
      // it is loading, and the watchdog decides: it asks Spotify, starts the
      // song again if nothing is playing, and in the end says so if it cannot.
      if (err instanceof TypeError) {
        log('warn', 'playback', 'the play request got no answer; waiting for the sound', err);
        this.listenForSound();
        return;
      }
      this.fail(describe(err));
      throw err;
    }
  }

  /**
   * Spotify would not play `trackId` here. Play the release of the same song
   * it will, if there is one; otherwise fail with why, in words, rather than
   * with "Restriction violated".
   */
  private async playAnotherRelease(deviceId: string, trackId: string, refusal: unknown, fromMs: number): Promise<void> {
    const other = await playableVersion(trackId).catch((err: unknown) => {
      log('warn', 'playback', 'could not ask Spotify which release of a refused track plays here', err);
      return null;
    });
    if (other && 'uri' in other) {
      log('info', 'playback', 'Spotify refused a track here; playing the release of it that plays here');
      noteRelinked(trackId, other.uri);
      this.playing = other.uri;
      await playOnDevice(deviceId, other.uri, fromMs);
      return;
    }
    if (other) {
      log('info', 'playback', `Spotify will not play a track here: ${other.refused}`);
      // So the shelves show it as such from now on.
      noteUnplayable(trackId, other.refused);
      throw new SpotifyError(whyUnplayable(other.refused), 403);
    }
    throw refusal;
  }

  async pause(): Promise<void> {
    await this.player?.pause();
  }

  /**
   * Play again.
   *
   * `player.resume()` is a message to the SDK, and after the link has dropped
   * there is nothing at the other end of it: the call resolves, nothing plays,
   * and the only way back used to be picking a different track — which goes
   * through `play` and the Web API, and works. So when the link is down this
   * takes that road itself.
   */
  async resume(): Promise<void> {
    if (this.connected || !this.playing) {
      await this.player?.resume();
      return;
    }

    // The link is down. Wait for the SDK to register a device again — it
    // reconnects on its own, usually within a second or two — and start the
    // track through the Web API at the position the clock stopped at. Failing
    // says why, which beats a play button that quietly does nothing.
    const at = this.positionMs;
    const deviceId = await this.waitForDevice();
    this.expectSound(at);
    await playOnDevice(deviceId, this.playing, at);
    this.positionMs = at;
  }

  async seek(positionMs: number): Promise<void> {
    if (!this.player) return;
    const target = clamp(positionMs, 0, this.durationMs || positionMs);
    await this.player.seek(target);
    // Moved while still waiting for the sound: Spotify's position is now the
    // seek, and it is past that, not past the top, that means it is heard.
    if (this.startingFrom !== null) this.startingFrom = target;
    this.positionMs = target;
    this.emitProgress();
  }

  /** Linear amplitude, matching the contract; the SDK uses the same scale. */
  async setVolume(volume: number): Promise<void> {
    this.volume = clamp(volume, 0, 1);
    await this.player?.setVolume(this.volume);
  }

  override dispose(): void {
    window.removeEventListener('offline', this.onOffline);
    window.removeEventListener('online', this.onOnline);
    this.stopListening();
    this.stopTicker();
    this.stopVerifier();
    this.player?.disconnect();
    this.player = null;
    this.deviceId = null;
    this.connected = false;
    this.currentTrack = null;
    this.state = 'IDLE';
    super.dispose();
  }


  /**
   * Block until Spotify has registered this app as a device.
   *
   * Failing outright would turn an ordinary few-hundred-millisecond startup
   * delay into an error the user has to work around by clicking again.
   */
  private async waitForDevice(): Promise<string> {
    const deadline = Date.now() + DEVICE_READY_TIMEOUT_MS;

    while (Date.now() < deadline) {
      // Both: the id outlives a dropped connection now, and starting a track
      // on a device Spotify has stopped listening to would fail silently.
      if (this.connected && this.deviceId) return this.deviceId;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    throw new Error(
      'Spotify never finished connecting. Check your connection, and that the account is Premium.',
    );
  }

  private attachListeners(player: SpotifyPlayer): void {
    player.addListener('ready', ((payload: { device_id: string }) => {
      this.deviceId = payload.device_id;
      this.connected = true;
      // A device coming back mid-silence is the best news the watchdog gets.
      // Ask Spotify now rather than at the far end of the slow cadence.
      if (this.stalled) this.raiseAlert();
      // The volume the store pushed during `initialize` was set before Spotify
      // had registered the device, so it went nowhere. Re-assert it now that
      // there is something to apply it to — otherwise the first track plays at
      // the SDK's default however low the control says.
      void player.setVolume(this.volume);
    }) as never);

    player.addListener('not_ready', (() => {
      this.connected = false;
      // Not while stalled: this is the connection dropping, and tearing the
      // watchdog down here is what left nothing running to notice it return.
      if (this.stalled) {
        this.report('device went away while stalled');
        return;
      }
      this.stopVerifier();
      // The null-state branch below stops the ticker and this one did not, so
      // handing playback to another device left a 250ms interval reporting
      // progress for a device we no longer drive.
      this.stopTicker();
      this.setState('IDLE');
    }) as never);

    for (const event of ['initialization_error', 'authentication_error', 'account_error', 'playback_error']) {
      player.addListener(event, ((payload: { message: string }) => {
        // `playback_error` says the audio broke, which is what waiting looks
        // like from in here — the watchdog decides whether it comes back. The
        // others are real problems with the account or the setup, unless there
        // is no route to Spotify, in which case they are the outage wearing a
        // different hat.
        if (event === 'playback_error' || !this.reachable) {
          this.raiseAlert();
          this.enterStall(event);
          return;
        }
        // `account_error` is how a non-Premium account surfaces, well after
        // sign-in succeeded.
        this.fail(
          event === 'account_error'
            ? 'Spotify playback requires a Premium subscription.'
            : payload.message,
        );
      }) as never);
    }

    player.addListener('player_state_changed', ((state: SpotifyPlayerState | null) => {
      if (!state) {
        // Null state means playback moved to another device.
        this.stopListening();
        this.startingFrom = null;
        this.stopTicker();
        this.stopVerifier();
        this.setState('IDLE');
        return;
      }
      this.onStateChanged(state);
    }) as never);
  }

  private onStateChanged(state: SpotifyPlayerState): void {
    // While stalled, the SDK is describing a connection it has lost, not
    // anything a listener did. It reports paused, at position zero, and taking
    // that literally is what wrote PAUSED over the waiting state, rewound the
    // bar to the start, and switched off the watchdog that was supposed to
    // notice the music coming back. Only the duration is worth keeping.
    if (this.stalled) {
      if (state.duration > 0) this.durationMs = state.duration;

      // No exception for a state that says playing, which was tried and is
      // wrong in the other direction: the SDK sets that flag when the play
      // command registers, not when audio comes out, so the window said
      // playing the instant the network returned and then sat silent. Nothing
      // local knows whether there is sound. That is the premise of this file.
      this.report('ignored an SDK state while stalled');
      return;
    }

    // The old song's last word, after the new one was asked for. Not news
    // about the start, and not about this track's length or place either —
    // taken in, its pause called the wait off and its position called the
    // start heard. Waited through, with the patience running.
    if (this.startingFrom !== null && this.fromBefore(state)) {
      this.listenForSound();
      return;
    }

    const wasPlaying = this.state === 'PLAYING';
    const wasStarved = this.dryingSince !== null;
    const playerWasAt = this.playerAt;
    this.playerAt = state.position;
    // Read before the incoming state overwrites it. Where the clock had got to
    // is the whole of the evidence for whether a track finished, and this line
    // is the difference between having it and reading back the zero that is
    // being asked about.
    // Brought up to now first. The clock moves on a timer, and a window out of
    // sight has its timers slowed — once a second, once a minute — so the last
    // tick can be that far behind the music, and a song that had played to
    // its end read as one stopped short of it.
    const wasAt = this.ticker ? Math.min(this.positionMs + (performance.now() - this.lastTickAt), this.durationMs) : this.positionMs;
    this.durationMs = state.duration;
    this.positionMs = state.position;
    // While the sound is out, the player's word is only taken when it is
    // further back than the clock: it counts on through the silence.
    if (this.dryingSince !== null) this.positionMs = Math.min(wasAt, state.position);

    // The player pulling the clock back, mid-song and of its own accord, is the
    // sound having stopped without anything here noticing — the bar ran on and
    // is being put right. Said, so it is in the log the next time it happens.
    const sameSong = state.track_window.current_track?.uri === this.playing;
    const back = wasAt - state.position;
    if (
      this.state === 'PLAYING' &&
      this.dryingSince === null &&
      this.startingFrom === null &&
      !state.paused &&
      sameSong &&
      state.position > 0 &&
      back > BACK_JUMP_MS
    ) {
      log('warn', 'playback', `the player put the clock back by ${Math.round(back)} ms`, {
        from: Math.round(wasAt / 1000),
        to: Math.round(state.position / 1000),
        loading: state.loading ?? null,
      });
      noteSlow('sound ran dry', 'the player went back');
    }
    this.lastTickAt = performance.now();

    // What the player says it is on. The store owns the metadata — it came from
    // the Web API when the track was queued, with artwork this state does not
    // carry as well — so nothing is republished here. Only the identity is
    // taken, and only because `ended` has to name what finished.
    const track = state.track_window.current_track;

    if (state.paused) {
      this.stopTicker();
      // Whatever the watchdog was counting, this is an answer from the player
      // itself and it outranks anything inferred from a position not moving.
      this.stopVerifier();
      // Spotify has no "ended" event. A track that stops on its own lands at
      // paused with the position back at zero, which a user-initiated pause
      // never does — that difference is the only signal available.
      //
      // It is also what a dropped connection looks like: the SDK resets to
      // paused at zero, this read it as the song finishing, and the store
      // dutifully moved to the next one, which could not play either. A track
      // does not end because the network did.
      //
      // Two guards, because they fail differently. Whether Spotify is
      // reachable is the honest question but it can be a second out of date,
      // and the reset can arrive first. Where the clock had got to cannot be
      // out of date: a track that ended was at its end.
      const seen = {
        playing: wasPlaying,
        starved: wasStarved,
        position: state.position,
        clockAt: wasAt,
        playerAt: playerWasAt,
        duration: this.durationMs,
        grace: ENDING_GRACE_MS,
        stalled: this.stalled,
        reachable: this.reachable,
      };
      const ended = finishedHere(seen);
      // Paused at zero from playing, and not taken as the end: either the
      // network went, or one of the guards above was wrong about a song that
      // did finish — and the music stopped with nothing in the log to say
      // which. Said with what was weighed, so the next one can be told apart.
      if (!ended && (wasPlaying || wasStarved) && state.position === 0) {
        log('warn', 'playback', 'stopped at the start, not taken as the song ending', {
          ...seen,
          clockAt: Math.round(wasAt),
          playerAt: Math.round(playerWasAt),
          sameSong,
        });
      }
      if (ended) {
        log('info', 'playback', 'the song ended');
        if (wasStarved) log('info', 'playback', 'the song ended while its sound was out');
        this.setState('IDLE');
        // From the player's own state, not from `this.currentTrack` — which
        // this provider never assigns, so the payload was always null and the
        // store's stale-`ended` guard (`trackId !== null && …`) could not fire
        // for Spotify at all.
        // The track the store asked for, which is not the one playing where
        // another release of it was played instead.
        this.emit({ type: 'ended', trackId: askedFor(track?.uri ?? null) });
        return;
      }
      this.stopListening();
      this.startingFrom = null;
      this.setState('PAUSED');
    } else if (this.startingFrom !== null && !this.soundIn(state)) {
      // Taken, not yet heard. Spotify marks a track as playing the moment the
      // command registers, and on a cold start the sound follows five or ten
      // seconds later — while the clock, started here, counted through the
      // silence, and then jumped back to the top when the music really began.
      // So it is loading until Spotify's own position moves, and says so.
      this.stopTicker();
      this.setState('LOADING');
      this.listenForSound();
    } else if (this.dryingSince !== null) {
      // The sound ran dry mid-song. The SDK says playing throughout — it is,
      // in its own view — and the buffer watch is what says when it is back.
      this.setState('LOADING');
    } else {
      this.heard();
      this.setState('PLAYING');
      this.startTicker();
    }

    this.emitProgress();
  }

  /**
   * Whether this state is the sound a start was waiting for.
   *
   * Spotify's own position is what tells: it stays where the start was asked
   * for until audio is coming out, and moves the moment it is. That is the
   * whole evidence for this — a cold start jumped the bar back to the top
   * when the music began, which it could only do if Spotify's position had
   * not moved through the silence while the clock here had. A state that says
   * it is still loading is believed as well, when it says so.
   */
  private soundIn(state: SpotifyPlayerState): boolean {
    if (this.fromBefore(state)) return false;
    return heardFrom(this.startingFrom ?? 0, state.position, state.loading);
  }

  /** Whether a state is about the track that was on before this start. */
  private fromBefore(state: SpotifyPlayerState): boolean {
    const uri = state.track_window.current_track?.uri;
    return this.leaving !== null && uri === this.leaving;
  }

  /** A start is on its way: nothing plays until Spotify is heard to. */
  private expectSound(from: number): void {
    this.startingFrom = from;
    this.startedAt = performance.now();
    // The last song's place says nothing about this one's end.
    this.playerAt = from;
  }

  /**
   * The sound came, or waiting for it is over.
   *
   * Only the first is worth a line saying how long it took. A wait given up
   * on had already said so, and a "sound after 20171 ms" under it read as
   * music that came, when what came next was the watchdog finding none.
   */
  private heard(came = true): void {
    if (this.startingFrom === null) return;
    const took = Math.round(performance.now() - this.startedAt);
    this.startingFrom = null;
    this.leaving = null;
    this.stopListening();
    if (!came) return;
    log('info', 'playback', `sound after ${took} ms`);
    if (took > SLOW_START_MS) noteSlow('slow start', `${took} ms`);
  }

  /**
   * Ask the SDK where it is until the sound comes.
   *
   * Local — the player's own idea of its state, no request to anyone — so it
   * can be asked four times a second. Spotify sends a state of its own when
   * the music starts, and this is not instead of that; it is for a start
   * whose first state was the only one it sent.
   *
   * Not for ever. A start that has made no sound in `SOUND_PATIENCE_MS` is
   * handed to the watchdog, which exists for music that is not coming and is
   * better at it: it asks Spotify itself, tries again, and in the end says so.
   */
  private listenForSound(): void {
    if (this.listening) return;
    this.listening = setInterval(() => {
      if (this.startingFrom === null) {
        this.stopListening();
        return;
      }
      if (performance.now() - this.startedAt > SOUND_PATIENCE_MS) {
        log('warn', 'playback', 'no sound from a start; handing it to the watchdog');
        this.heard(false);
        this.setState('PLAYING');
        this.startTicker();
        this.emitProgress();
        return;
      }
      void this.player
        ?.getCurrentState()
        .then((state) => {
          if (state && !state.paused && this.startingFrom !== null && this.soundIn(state)) {
            this.onStateChanged(state);
          }
        })
        .catch(() => {});
    }, SOUND_LISTEN_MS);
  }

  private stopListening(): void {
    if (!this.listening) return;
    clearInterval(this.listening);
    this.listening = null;
  }

  private startTicker(): void {
    this.startVerifier();
    this.startBufferWatch();
    if (this.ticker) return;
    this.lastTickAt = performance.now();
    this.ticker = setInterval(() => {
      // Monotonic time, not the wall's. The wall clock is moved by whatever
      // sets it — Windows synchronising, somebody changing the time, a zone
      // being corrected — and a count built on it moved with it: seconds
      // gained or lost in one tick, in the middle of a song, for no reason
      // anybody could see.
      const now = performance.now();
      this.positionMs = Math.min(this.positionMs + (now - this.lastTickAt), this.durationMs);
      this.lastTickAt = now;

      // The clock must never run unwatched, and this is the only thing in the
      // app running often enough to notice that it is. The watchdog books its
      // next check from the `finally` of the last one, so any link that does
      // not come back ends the chain in silence — which is what happened, and
      // what left the bar filling over a song nobody could hear until somebody
      // pressed pause. One request with no deadline was the link; that is
      // fixed in `spotifyApi`. This is the answer to the next one.
      if (clockUnwatched({
        clock: true,
        watching: this.watching,
        booked: this.verifier !== null,
        checking: this.checking,
      })) {
        this.report('the clock was running unwatched');
        // The one line in this file that should never be written. If it
        // turns up in somebody's log, a link in the watchdog's chain broke
        // somewhere nobody has found yet.
        log('error', 'playback', 'the clock was running unwatched; watching again');
        this.scheduleVerify();
      }

      this.emitProgress();
    }, PROGRESS_TICK_MS);
  }

  private stopTicker(): void {
    this.stopBufferWatch();
    this.stopClock();
  }

  /** The clock alone, leaving the buffer watch to notice the sound coming back. */
  private stopClock(): void {
    if (!this.ticker) return;
    clearInterval(this.ticker);
    this.ticker = null;
  }

  private startBufferWatch(): void {
    if (this.bufferWatch) return;
    this.bufferTrack = freshBufferTrack;
    this.bufferWatch = setInterval(() => void this.checkBuffer(), BUFFER_POLL_MS);
    this.ears = freshEars(performance.now());
    this.stopHearing = overhearBars((bars) => this.listen(bars));
  }

  private stopBufferWatch(): void {
    if (this.bufferWatch) clearInterval(this.bufferWatch);
    this.bufferWatch = null;
    this.bufferTrack = freshBufferTrack;
    this.dryingSince = null;
    this.dryBy = null;
    this.stopHearing?.();
    this.stopHearing = null;
  }

  /**
   * One frame of what the app is actually playing out.
   *
   * The only evidence there is that sound has stopped: the player's position
   * counts on through a stall. Silence while a song should be playing freezes
   * the clock where the sound was last plainly heard — that is where the song
   * really is — and sound coming back carries on from there. Not while the
   * volume is down, when silence is what was asked for, nor near either end of
   * the song, where quiet is the song.
   */
  private listen(bars: number[]): void {
    const now = performance.now();
    const { ears, loud, silent } = hear(this.ears, bars, now);
    const lastLoudAt = this.ears.lastLoudAt;
    this.ears = ears;
    if (!this.bufferWatch || this.stalled || this.startingFrom !== null) return;

    if (this.dryingSince !== null) {
      if (!loud) return;
      const took = Math.round(now - this.dryingSince);
      this.dryingSince = null;
      this.dryBy = null;
      this.lastTickAt = now;
      this.setState('PLAYING');
      this.startTicker();
      this.emitProgress();
      log('info', 'playback', `sound back after ${took} ms, at ${Math.round(this.positionMs / 1000)} s`);
      return;
    }

    if (!silent || this.state !== 'PLAYING' || this.volume < 0.02) return;
    if (!earsMayJudge(this.positionMs, this.durationMs)) return;

    // Back to where it was last heard: the bar ran on through the second or
    // two it took to be sure, and none of that was played.
    const unheard = Math.max(0, now - lastLoudAt);
    this.positionMs = Math.max(0, this.positionMs - unheard);
    this.dryingSince = now;
    this.dryBy = 'ears';
    this.stopClock();
    this.setState('LOADING');
    this.emitProgress();
    log('warn', 'playback', `no sound coming out at ${Math.round(this.positionMs / 1000)} s; waiting for it`);
    noteSlow('sound ran dry');
  }

  /**
   * Whether the sound has run dry in the middle of the song, or come back.
   *
   * On a slow connection the music streams in bursts and stops whenever the
   * buffer empties. Spotify's servers go on saying it is playing, so the
   * watchdog never hears of it; the bar went on filling over the silence and a
   * later check pulled it two seconds back, with the words ahead of the song
   * all the while. The player's own position does stop, and this is what
   * reads it: the clock and the words wait, the window says it is loading, and
   * both carry on from where the sound is when it comes back. The player is
   * left alone — it is already doing the one thing that helps, which is
   * waiting for more of the song.
   */
  private async checkBuffer(): Promise<void> {
    const player = this.player;
    if (!player || this.stalled || this.startingFrom !== null) return;
    const state = await player.getCurrentState().catch(() => null);
    // Asked again after the wait: any of these can have changed under it.
    if (!state || state.paused || !this.bufferWatch || this.stalled || this.startingFrom !== null) {
      return;
    }
    if (this.fromBefore(state)) return;
    this.playerAt = state.position;

    const now = performance.now();

    // Waiting on the ears for a sound they can no longer hear: the frames have
    // stopped, so the player's word is the only one left, and it says playing.
    if (this.dryBy === 'ears' && this.dryingSince !== null && earsGone(this.ears.lastFrameAt, now)) {
      const took = Math.round(now - this.dryingSince);
      this.dryingSince = null;
      this.dryBy = null;
      this.positionMs = state.position;
      this.lastTickAt = now;
      this.setState('PLAYING');
      this.startTicker();
      this.emitProgress();
      log('info', 'playback', `stopped hearing after ${took} ms; going by the player again`);
      return;
    }

    const { track, dry } = bufferStep(this.bufferTrack, {
      position: state.position,
      loading: state.loading === true,
      at: now,
    });
    this.bufferTrack = track;

    // The last second of a song stands still on its way to the end; that is
    // the song finishing, not the sound running out.
    const ending = state.duration > 0 && state.duration - state.position < ENDING_GRACE_MS;

    if (dry && this.dryingSince === null && this.state === 'PLAYING' && !ending) {
      this.dryingSince = now;
      this.dryBy = 'player';
      this.stopClock();
      this.positionMs = state.position;
      this.setState('LOADING');
      this.emitProgress();
      log('warn', 'playback', `the sound ran dry at ${Math.round(state.position / 1000)} s`, {
        loading: state.loading ?? null,
      });
      noteSlow('sound ran dry');
      return;
    }

    if (!dry && this.dryingSince !== null && this.dryBy === 'player') {
      const took = Math.round(now - this.dryingSince);
      this.dryingSince = null;
      this.dryBy = null;
      this.positionMs = state.position;
      this.lastTickAt = now;
      this.setState('PLAYING');
      this.startTicker();
      this.emitProgress();
      log('info', 'playback', `sound back after ${took} ms`);
    }
  }

  private startVerifier(): void {
    if (this.watching) return;
    this.watching = true;
    this.watch = freshWatch;
    this.stalled = false;
    // Counted from now: a watch that has just begun has not been unanswered
    // for any time at all.
    this.missed = 0;
    this.lastAnsweredAt = performance.now();
    // Fast to begin with: the first answer is the one that establishes there
    // is nothing to worry about, and until it lands there is no ground for
    // being relaxed.
    this.alert = true;
    this.scheduleVerify();
    this.report('watching');
  }

  /**
   * Book the next check, at whichever cadence the last one earned.
   *
   * A timeout that books the next rather than an interval, because the gap
   * between checks is not a constant any more — and because an interval fires
   * on a schedule regardless of whether the previous check has come back,
   * which at twelve seconds a request would be fine and at two is a way to
   * have several in flight at once.
   */
  private scheduleVerify(): void {
    if (this.verifier) clearTimeout(this.verifier);
    const booked = setTimeout(() => {
      // Spent the moment it fires. Left in place, a handle that has already
      // gone off reads as a check that is still to come — which is how one
      // request that never came back became a player that was never watched
      // again: nothing rescheduled, and `startVerifier` saw a live handle and
      // declined to start one.
      if (this.verifier === booked) this.verifier = null;
      this.checking = true;
      void this.verify()
        // A check that throws must not take the chain with it. Nothing in
        // `verify` is meant to — `currentPlayback` swallows everything — but a
        // release build has no console, so an unhandled rejection here would be
        // exactly the kind of silence this whole repair is about.
        .catch((err: unknown) => {
          this.report(`the check itself failed: ${String(err)}`);
          log('error', 'playback', 'the stall check threw', err);
        })
        .finally(() => {
          this.checking = false;
          // On `watching` rather than on the handle. The handle is null here
          // by definition, and a check that came back after somebody paused
          // must not book another.
          if (this.watching) this.scheduleVerify();
        });
    }, verifyGap({
      alert: this.alert,
      stalledSince: this.stalledSince,
      confirming: this.confirmsLeft > 0,
    }));
    this.verifier = booked;
  }

  /** Something looked wrong: check often until it stops looking wrong. */
  private raiseAlert(): void {
    if (this.alert) return;
    this.alert = true;
    // Not while one is out at Spotify: that check books the next one itself
    // when it lands, at the cadence this has just changed.
    if (this.watching && !this.checking) this.scheduleVerify();
  }

  private stopVerifier(): void {
    this.alert = true;
    // First, so a check already out at Spotify does not book another when it
    // lands, and so the ticker does not read this as a watch to revive.
    this.watching = false;
    this.checking = false;
    if (this.verifier) {
      clearTimeout(this.verifier);
      this.verifier = null;
    }
    this.watch = freshWatch;
    this.stalled = false;
    this.stalledSince = 0;
    this.restartsTried = 0;
    this.confirmsLeft = 0;
  }

  /**
   * Stop waiting for music that is not coming back.
   *
   * The watchdog is built to keep asking, which is right up to a point and past
   * it is an app talking to Spotify about a listener who left. Everything stops
   * — the clock, the checking, the asking to play again — and the silence is
   * reported rather than papered over, because a player that says PLAYING over
   * nothing is the fault this whole file exists to prevent.
   *
   * Left paused rather than idle: what was loaded is still loaded, and pressing
   * play starts the whole watch again from the top.
   */
  private giveUp(why: string): void {
    this.report(`gave up: ${why}`);
    log('warn', 'playback', `gave up: ${why}`);
    // Pressing play is a fresh start, not a seventh attempt at this one.
    this.stalls = [];
    this.stopTicker();
    this.stopVerifier();
    this.pausedByStall = false;
    this.setState('PAUSED');
    this.emit({ type: 'error', error: say('spotify.gaveUp') });
  }

  /**
   * Ask the SDK where it actually is, and stop believing the local clock when
   * the answer stops changing.
   *
   * The clock is what makes the record turn and the bar fill, and it knows
   * nothing about whether audio is coming out. Without this, pulling the
   * network leaves both of them running over silence.
   */
  /**
   * What the watchdog last saw, for looking at from the console.
   *
   * Development only. The whole difficulty with a network outage is that
   * everything about it happens where nobody is looking: whether the check
   * ran, what the SDK answered, and whether that answer was moving. This is
   * how those become facts.
   */
  private report(note: string, reported: number | null = null): void {
    if (!import.meta.env.DEV) return;
    this.lastNote = `${new Date().toISOString().slice(11, 19)} ${note}`;
    this.lastReported = reported;
    // A getter, not a snapshot. The frozen object said PLAYING after a pause
    // because nothing had rewritten it since, and reading a stale value as a
    // live one sent a whole round of diagnosis the wrong way.
    Object.defineProperty(window, '__grooviumSpotify', {
      configurable: true,
      get: () => ({
        note: this.lastNote,
        state: this.state,
        reachable: this.reachable,
        connected: this.connected,
        stalled: this.stalled,
        stalledFor: this.stalledSince ? Date.now() - this.stalledSince : 0,
        restartsTried: this.restartsTried,
        spotifySaid: this.lastReported,
        localClock: Math.round(this.positionMs),
        watch: { ...this.watch },
        ticking: this.ticker !== null,
        watching: this.watching,
        booked: this.verifier !== null,
        checking: this.checking,
        navigatorOnLine: navigator.onLine,
      }),
    });
  }

  private async verify(): Promise<void> {
    if (!this.player) return;

    // Spotify is asked, rather than anything local being read. The provider's
    // clock is extrapolated and so is the SDK's — both go on counting through
    // an outage, which is why two earlier versions of this never fired.
    // Before anything is asked of Spotify. Both ceilings live in `stallWatch`
    // with the rest of the rules about a sequence of observations, where they
    // can be tested without an SDK, a subscription and a network cable to pull.
    const done = this.stalled
      ? giveUpReason(this.stalledSince, this.restartsTried, Date.now(), this.stalls)
      : null;
    if (done) {
      this.giveUp(done);
      return;
    }
    if (this.confirmsLeft > 0) this.confirmsLeft -= 1;

    const asked = performance.now();
    const playback = await currentPlayback();
    const trip = performance.now() - asked;

    // No answer is not a verdict on its own. A slow network still streams the
    // song while this separate request misses its deadline, and acting on one
    // miss stopped music that was playing — see `outOfReach`. Spotify refusing
    // to say is not the network at all, and changes nothing.
    // Reachable is about the route, not the answer. A refusal — a 429 while
    // Spotify is rationing requests, a 503 — came back over a working
    // connection, and taking it as no route told the end of the song it was
    // an outage: the track stopped at its end and nothing followed it, for as
    // long as Spotify kept refusing.
    this.reachable = playback.answered || playback.reachable;
    if (!playback.answered) {
      this.alert = true;
      if (playback.reachable) {
        this.report('Spotify answered without a position', null);
        log('info', 'playback', 'a check was answered without a position; carrying on');
        return;
      }
      this.missed += 1;
      const now = performance.now();
      log('warn', 'playback', `a check went unanswered (${this.missed} in a row, ${Math.round(trip)} ms)`);
      if (!outOfReach(this.missed, this.lastAnsweredAt, now)) {
        this.report(`Spotify did not answer (${this.missed})`, null);
        return;
      }
      // The music is not stopped for this: whatever is left in the buffer
      // plays out, and a network that is only slow keeps it coming.
      this.enterStall('no route to Spotify', false);
      return;
    }
    this.missed = 0;
    this.lastAnsweredAt = performance.now();
    if (trip > SLOW_ANSWER_MS) noteSlow('slow answer', `${Math.round(trip)} ms`);

    // Spotify is reachable again but says nothing is playing. It does not
    // resume on its own after an outage — the device it was playing to is gone
    // — so it has to be asked, at the position the clock was frozen at.
    if (this.stalled && !playback.isPlaying) {
      this.alert = true;
      // Asking again is worth a few tries — the end of an outage looks exactly
      // like this — and past that it is a loop rather than a recovery. The
      // count is checked at the top of the next round.
      void this.restartWhereItStopped();
      this.report('asking Spotify to start again', null);
      return;
    }

    const reported = playback.isPlaying ? playback.progressMs : null;
    this.report('asked Spotify', reported);

    if (this.stalled && hasRecovered(this.watch, reported)) {
      this.watch = observe(this.watch, reported);
      this.leaveStall('Spotify is playing again', reported);
      return;
    }

    this.watch = observe(this.watch, reported);

    if (!this.stalled && hasStalled(this.watch)) {
      this.alert = true;
      this.enterStall('Spotify says nothing is playing');
      return;
    }

    // Playing, moving, and reachable — so the answer is also the one reading
    // of where Spotify really is that the clock gets while nothing is wrong.
    // Put right if it has wandered; said out loud when it has, so a song whose
    // words ran ahead can be found in the log rather than guessed at.
    if (reported !== null && this.state === 'PLAYING') {
      const right = resync(this.positionMs, reported, trip);
      if (right !== null) {
        const by = Math.round(right - this.positionMs);
        this.positionMs = Math.min(right, this.durationMs || right);
        this.lastTickAt = performance.now();
        this.emitProgress();
        // With what the player itself said at the same moment, so a drift can
        // be told apart in the log: the sound stopping (the player stood still
        // too) or the clock running fast (the player kept up with Spotify).
        const sdk = await this.player?.getCurrentState().catch(() => null);
        log('info', 'playback', `clock put right by ${by} ms`, {
          spotify: reported,
          player: sdk?.position ?? null,
          loading: sdk?.loading ?? null,
          tripMs: Math.round(trip),
        });
      }
    }

    // The first "not playing" is enough to go back to asking quickly —
    // `STALL_AFTER` wants its second observation soon, not half a minute
    // later — and only a clean answer relaxes it.
    this.alert = stayAlert(this.stalled, reported);
  }

  /**
   * Stop believing the clock.
   *
   * The clock stops, which freezes the bar where it was last known to be true
   * rather than running on into a song nobody can hear; the record stops with
   * it, since both follow whether this is playing. LOADING and not IDLE,
   * because the track has not ended and nobody asked for this — it is waiting,
   * which is what LOADING means everywhere else here.
   */
  /**
   * Start believing it again.
   *
   * The position is reseeded from the SDK rather than resumed from the frozen
   * count: the silence was real, and whatever it cost belongs to the position
   * rather than being quietly given back.
   */
  private leaveStall(why: string, reported: number | null = null): void {
    if (!this.stalled) {
      this.report(why);
      return;
    }
    this.stalled = false;
    this.stalledSince = 0;
    this.restartsTried = 0;
    this.confirmsLeft = 0;
    this.watch = freshWatch;

    // Undo the silence this provider caused. Harmless when the track was
    // restarted instead — resuming something already playing changes nothing.
    if (this.pausedByStall) {
      this.pausedByStall = false;
      void this.player?.resume().catch(() => {});
    }

    if (reported !== null) this.positionMs = reported;
    this.lastTickAt = performance.now();
    this.setState('PLAYING');
    this.startTicker();
    this.emitProgress();
    this.report(`resumed: ${why}`);
    log('info', 'playback', `resumed after a stall: ${why}`);
  }

  /**
   * Put back on what the outage took off.
   *
   * Spotify does not pick up where it left off once the device has gone: the
   * track has to be started again and seeked to where the clock stopped.
   * Failure is not reported — the watchdog is still stalled, the next check
   * comes in two seconds, and an outage that has not finished is not an error.
   */
  private async restartWhereItStopped(): Promise<void> {
    // Nothing to aim at. Asking Spotify to play to a device that is not
    // listening spends a request on a certainty, and the `ready` event is
    // already wired to ask the moment there is one again.
    if (this.restarting || !this.playing || !this.deviceId || !this.connected) return;
    this.restarting = true;
    const at = this.positionMs;
    try {
      // Starting the track again supersedes the pause that the stall applied.
      this.pausedByStall = false;
      // The position goes with the request. Playing and then seeking put the
      // song back to the top: the seek reached the SDK while the track was
      // still loading and went nowhere.
      await playOnDevice(this.deviceId, this.playing, at);
      // Counted here rather than above, so the ceiling measures Spotify
      // declining rather than the network being out. A request that never
      // arrived says nothing about whether Spotify would have played.
      this.restartsTried += 1;
      this.positionMs = at;
      // Spotify has the track and the position. What is not yet known is
      // whether any sound is coming out, and the only thing that can say so is
      // Spotify reporting a position past this one. Ask soon, and ask with
      // something to compare against.
      this.watch = watchingFrom(at);
      this.confirmsLeft = CONFIRM_CHECKS;
    } catch {
      // Still out. The next check will try again.
    } finally {
      this.restarting = false;
    }
  }

  /**
   * `cutSound` stops the SDK as well as the picture. Right when Spotify says
   * nothing is playing, or the machine is plainly offline; wrong when it is
   * only that Spotify could not be asked, which on a slow network it often
   * cannot while the music streams on regardless.
   */
  private enterStall(why: string, cutSound = true): void {
    if (this.stalled || this.state !== 'PLAYING') return;
    this.stalled = true;
    this.stalledSince = Date.now();
    this.stalls = recordStall(this.stalls);
    this.restartsTried = 0;
    this.confirmsLeft = 0;
    // A start still waiting for its sound is the watchdog's now. Left running,
    // its own time limit would call it playing in the middle of an outage.
    this.stopListening();
    this.startingFrom = null;
    this.stopTicker();

    // Stop the sound, not just the picture. The outage is caught inside a
    // second and there are still four or five in the buffer, so without this
    // the window says it is waiting while music is quite audibly playing —
    // and then the music dies anyway a moment later, which is the confusing
    // half of what this was meant to fix. Local to the SDK, so it works with
    // the network already gone.
    if (cutSound) {
      this.pausedByStall = true;
      void this.player?.pause().catch(() => {});
    }

    this.setState('LOADING');
    this.report(`stalled: ${why}`);
    log('warn', 'playback', `stalled: ${why}`);
  }

  private emitProgress(): void {
    this.emit({
      type: 'progress',
      positionMs: this.positionMs,
      durationMs: this.durationMs,
    });
  }
}

/** Load the SDK once, resolving when it has announced itself. */
let sdkPromise: Promise<void> | null = null;

function loadSdk(): Promise<void> {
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

function describe(error: unknown): string {
  return errorText(error);
}
