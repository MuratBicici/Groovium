import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LocalAudioProvider } from './LocalAudioProvider';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: (path: string) => `asset://localhost/${path}`, invoke }));
vi.mock('@/platform/log', () => ({ log: vi.fn() }));
const env = vi.hoisted(() => ({ linux: true }));
vi.mock('@/core/utils/env', () => ({ isTauri: () => true, isLinuxApp: () => env.linux }));

class FakeAudio extends EventTarget {
  src = '';
  currentTime = 0;
  paused = true;
  seeking = false;
  load() {}
  async play() {
    this.paused = false;
  }
}
let audio: FakeAudio;
let local: LocalAudioProvider;

async function playing(): Promise<string> {
  local = new LocalAudioProvider();
  await local.initialize();
  const song = { id: 'a', storedFile: 'a b.mp3', sourcePath: '', title: 'a', artist: '', album: '', durationMs: 1, hasCoverArt: false };
  await local.useLibrary([song], '/store');
  await local.play('library:a');
  return audio.src;
}

beforeEach(() => {
  env.linux = true;
  invoke.mockReset();
  vi.stubGlobal('Audio', function () {
    audio = new FakeAudio();
    return audio;
  });
});
afterEach(() => vi.unstubAllGlobals());

it('plays songs on Linux from where they are served', async () => {
  invoke.mockResolvedValue('http://127.0.0.1:5000/secret');
  expect(await playing()).toBe(`http://127.0.0.1:5000/secret/${encodeURIComponent('/store/a b.mp3')}`);
});

it('still lists them when they cannot be served', async () => {
  invoke.mockRejectedValue(new Error('no port'));
  expect(await playing()).toContain('asset://localhost/');
});

it('plays straight from the file everywhere else', async () => {
  env.linux = false;
  expect(await playing()).toContain('asset://localhost/');
  expect(invoke).not.toHaveBeenCalled();
});

it('knows a song plays again after a seek, told so or not', async () => {
  env.linux = false;
  await playing();
  audio.seeking = true;
  audio.currentTime = 131;
  audio.dispatchEvent(new Event('seeking'));
  audio.dispatchEvent(new Event('waiting'));
  audio.dispatchEvent(new Event('timeupdate'));
  audio.seeking = false;
  audio.dispatchEvent(new Event('timeupdate'));
  expect(local.getState()).toBe('LOADING');
  audio.currentTime = 131.3;
  audio.dispatchEvent(new Event('timeupdate'));
  expect(local.getState()).toBe('PLAYING');
});
