import { beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.fn<(command: string, args?: unknown) => Promise<undefined>>(async () => undefined);
vi.mock('@/core/utils/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/core/utils/env')>()),
  isTauri: () => true,
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const { NO_FRAME, setClickArea, setWindowFrame, setWindowSize, WINTER_FRAME } = await import('./window');

const last = (command: string) =>
  invoke.mock.calls.filter(([name]) => name === command).at(-1)?.[1] as Record<string, number> | undefined;

/**
 * Winter's margin round the shell: the window grows by it, the shell stays
 * where it is, and the margin lets clicks through to whatever is behind.
 */
describe("winter's margin round the window", () => {
  beforeEach(async () => {
    await setWindowFrame(NO_FRAME);
    invoke.mockClear();
  });

  it('grows the window by the margin and tells Rust how large it is', async () => {
    await setWindowSize(340, 480, { side: 'right', reach: 0 });
    expect(last('place_window')).toMatchObject({ width: 340, height: 480, margin: 0, top: 0 });
    await setWindowFrame(WINTER_FRAME);
    expect(last('place_window')).toMatchObject({ width: 372, height: 512, margin: 16, top: 32 });
    await setWindowFrame(NO_FRAME);
    expect(last('place_window')).toMatchObject({ width: 340, height: 480, margin: 0, top: 0 });
  });

  it('takes clicks only on the shell while the margin is there', async () => {
    await setWindowSize(340, 480, { side: 'right', reach: 0 });
    await setClickArea(null);
    await setWindowFrame(WINTER_FRAME);
    expect(last('set_click_area')).toEqual({ x: 16, y: 32, width: 340, height: 480 });
  });

  it('moves a part of the shell asked for by the margin, and nothing stays nothing', async () => {
    await setWindowFrame(WINTER_FRAME);
    await setWindowSize(1020, 480, { side: 'left', reach: 680 });
    await setClickArea({ x: 680, y: 0, width: 340, height: 480 });
    expect(last('set_click_area')).toEqual({ x: 16, y: 32, width: 340, height: 480 });
    await setClickArea({ x: 0, y: 0, width: 0, height: 0 });
    expect(last('set_click_area')).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  });
});
