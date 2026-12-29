import { expect, it } from 'vitest';
import { clampPlaybackCursor } from './playback.ts';

it('keeps the cursor on a loaded frame', () => {
  expect(clampPlaybackCursor(99, 3)).toBe(2);
  expect(clampPlaybackCursor(-1, 3)).toBe(0);
  expect(clampPlaybackCursor(1, 3)).toBe(1);
  expect(clampPlaybackCursor(4, 0)).toBe(0);
});
