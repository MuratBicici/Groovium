import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalAudioProvider } from './LocalAudioProvider';

vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: (path: string) => `asset://localhost/${path}` }));
vi.mock('@/platform/log', () => ({ log: vi.fn() }));
const env = vi.hoisted(() => ({ linux: true }));
vi.mock('@/core/utils/env', () => ({ isTauri: () => true, isLinuxApp: () => env.linux }));

class FakeAudio extends EventTarget {
  src = '';
  paused = true;
  currentTime = 0;
  duration = NaN;
  volume = 1;
  load = vi.fn();
  play = vi.fn(async () => {
    this.paused = false;
  });
  pause = vi.fn(() => {
    this.paused = true;
  });
  removeAttribute() {
    this.src = '';
  }
}

let audio: FakeAudio;
let answers: Array<(ok: boolean) => void>;
let blobs = 0;
const revoke = vi.fn();

const song = (id: string) => ({
  id,
  storedFile: `${id}.mp3`,
  sourcePath: `/music/${id}.mp3`,
  title: id,
  artist: '',
  album: '',
  durationMs: 1000,
  hasCoverArt: false,
});

async function provider(): Promise<LocalAudioProvider> {
  const made = new LocalAudioProvider();
  await made.initialize();
  await made.useLibrary([song('a'), song('b')], '/store');
  return made;
}

beforeEach(() => {
  env.linux = true;
  answers = [];
  blobs = 0;
  revoke.mockClear();
  vi.stubGlobal(
    'Audio',
    class {
      constructor() {
        audio = new FakeAudio();
        return audio;
      }
    },
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(
      () =>
        new Promise((resolve) => {
          answers.push((ok) => resolve({ ok, status: ok ? 200 : 404, blob: async () => new Blob() }));
        }),
    ),
  );
  vi.stubGlobal('URL', { createObjectURL: () => `blob:${++blobs}`, revokeObjectURL: revoke });
});
afterEach(() => vi.unstubAllGlobals());

describe('local songs on Linux', () => {
  it('plays a song from memory, and lets go of the one before', async () => {
    const local = await provider();
    const first = local.play('library:a', 5000);
    answers[0]?.(true);
    await first;
    expect(audio.src).toBe('blob:1');
    expect(audio.currentTime).toBe(5);
    expect(local.getState()).toBe('PLAYING');

    const second = local.play('library:b');
    answers[1]?.(true);
    await second;
    expect(audio.src).toBe('blob:2');
    expect(revoke).toHaveBeenCalledWith('blob:1');
  });

  it('does not read a song again to start it over', async () => {
    const local = await provider();
    const first = local.play('library:a');
    answers[0]?.(true);
    await first;
    await local.play('library:a');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('gives the deck to the song asked for last, whichever is read first', async () => {
    const local = await provider();
    const first = local.play('library:a');
    const second = local.play('library:b');
    answers[1]?.(true);
    await second;
    answers[0]?.(true);
    await first;
    expect(audio.src).toBe('blob:1');
    expect(revoke).toHaveBeenCalledWith('blob:2');
    expect(audio.play).toHaveBeenCalledTimes(1);
  });

  it('stays quiet when paused while the file is read, and resumes after', async () => {
    const local = await provider();
    const playing = local.play('library:a');
    await local.pause();
    answers[0]?.(true);
    await playing;
    expect(audio.play).not.toHaveBeenCalled();
    expect(local.getState()).toBe('PAUSED');
    await local.resume();
    expect(local.getState()).toBe('PLAYING');
  });

  it('says so when the file cannot be read', async () => {
    const local = await provider();
    const playing = local.play('library:a');
    answers[0]?.(false);
    await expect(playing).rejects.toThrow('could not be read');
    expect(local.getState()).toBe('ERROR');
  });
});

it('plays straight from the file everywhere else', async () => {
  env.linux = false;
  const local = await provider();
  await local.play('library:a');
  expect(audio.src).toContain('asset://localhost/');
  expect(fetch).not.toHaveBeenCalled();
});
