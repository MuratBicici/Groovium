import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { helperPlayer, type HelperLink, type HelperMessage } from './spotifyHelper';

/** A helper that answers as the real one does, without a process behind it. */
function fakeHelper({ needed = true } = {}) {
  let listener: (run: number, message: HelperMessage) => void = () => {};
  let run = 0;
  const said: Record<string, unknown>[] = [];
  const answers: Record<string, unknown> = { connect: true };
  const silent = new Set<string>();
  const link: HelperLink = {
    start: async () => {
      if (!needed) return null;
      run += 1;
      const started = run;
      setTimeout(() => listener(started, { type: 'loaded' }), 10);
      return started;
    },
    say: async (message) => {
      said.push(message);
      if (typeof message.id !== 'number' || silent.has(String(message.call))) return;
      const id = message.id;
      setTimeout(() => listener(run, { type: 'reply', id, value: answers[String(message.call)] ?? null }), 1);
    },
    hear: async (next) => {
      listener = next;
    },
  };
  return {
    link,
    said,
    silent,
    answers,
    calls: () => said.map((message) => message.call),
    tell: (message: HelperMessage, from = run) => listener(from, message),
    runs: () => run,
  };
}

const OPTIONS = { name: 'Groovium', getOAuthToken: (give: (token: string) => void) => give('a-token'), volume: 0.4 };

async function connected(helper: ReturnType<typeof fakeHelper>) {
  const loading = helperPlayer(helper.link);
  await vi.advanceTimersByTimeAsync(20);
  const Player = await loading;
  const player = new Player!(OPTIONS);
  const connecting = player.connect();
  await vi.advanceTimersByTimeAsync(20);
  expect(await connecting).toBe(true);
  return player;
}

describe('the Spotify player in a process of its own', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('is not used where the webview can play for itself', async () => {
    expect(await helperPlayer(fakeHelper({ needed: false }).link)).toBeNull();
  });

  it('is set up with the name and the volume before it connects', async () => {
    const helper = fakeHelper();
    await connected(helper);
    expect(helper.said[0]).toEqual({ call: 'create', name: 'Groovium', volume: 0.4 });
    expect(helper.calls()).toEqual(['create', 'connect']);
  });

  it('hands back what the player answers', async () => {
    const helper = fakeHelper();
    const player = await connected(helper);
    helper.answers.getCurrentState = { paused: false, position: 1200 };
    const asking = player.getCurrentState();
    await vi.advanceTimersByTimeAsync(5);
    expect(await asking).toEqual({ paused: false, position: 1200 });
  });

  it('passes the events on, and answers for the token', async () => {
    const helper = fakeHelper();
    const player = await connected(helper);
    const ready = vi.fn();
    player.addListener('ready', ready as never);
    helper.tell({ type: 'event', name: 'ready', payload: { device_id: 'd1' } });
    expect(ready).toHaveBeenCalledWith({ device_id: 'd1' });
    helper.tell({ type: 'token', ask: 7 });
    expect(helper.said.at(-1)).toEqual({ call: 'token', ask: 7, token: 'a-token' });
  });

  it('does not wait for ever for an answer', async () => {
    const helper = fakeHelper();
    const player = await connected(helper);
    helper.silent.add('pause');
    const pausing = expect(player.pause()).rejects.toThrow('did not answer (pause)');
    await vi.advanceTimersByTimeAsync(11_000);
    await pausing;
  });

  it('starts another when it ends by itself, and connects it', async () => {
    const helper = fakeHelper();
    const player = await connected(helper);
    const lost = vi.fn();
    player.addListener('not_ready', lost as never);
    const asking = expect(
      (helper.silent.add('resume'), player.resume()),
    ).rejects.toThrow('stopped unexpectedly');
    helper.tell({ type: 'gone' });
    await asking;
    expect(lost).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(helper.runs()).toBe(2);
    expect(helper.calls().slice(-2)).toEqual(['create', 'connect']);
  });

  it('gives up on one that keeps ending, and says so', async () => {
    const helper = fakeHelper();
    const player = await connected(helper);
    const failed = vi.fn();
    player.addListener('initialization_error', failed as never);
    for (let i = 0; i < 4; i++) {
      helper.tell({ type: 'gone' });
      await vi.advanceTimersByTimeAsync(1_100);
    }
    expect(helper.runs()).toBe(4);
    expect(failed).toHaveBeenCalledWith({ message: 'The Spotify player keeps stopping.' });
  });

  it('does not take the last words of an old helper for the new one’s', async () => {
    const helper = fakeHelper();
    const player = await connected(helper);
    const changed = vi.fn();
    player.addListener('player_state_changed', changed as never);
    helper.tell({ type: 'gone' });
    await vi.advanceTimersByTimeAsync(1_100);
    helper.tell({ type: 'event', name: 'player_state_changed', payload: null }, 1);
    expect(changed).not.toHaveBeenCalled();
  });

  it('says what went wrong when it has no player to offer', async () => {
    const helper = fakeHelper();
    const loading = expect(helperPlayer({ ...helper.link, start: async () => {
      setTimeout(() => helper.tell({ type: 'failed', message: 'No Widevine.' }, 1), 5);
      return 1;
    } })).rejects.toThrow('No Widevine.');
    await vi.advanceTimersByTimeAsync(10);
    await loading;
  });
});
