/** The nearest loaded frame to `cursor`; a page with no frames answers 0. */
export function clampPlaybackCursor(cursor: number, frameCount: number): number {
  return Math.min(Math.max(cursor, 0), Math.max(frameCount - 1, 0));
}
