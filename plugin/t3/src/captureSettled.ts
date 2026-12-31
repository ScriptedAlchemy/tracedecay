// A delivery with text fills the gap saved for its native event. Any other
// saved row settles a later delivery of that event: a gap settles one without
// text, and a text or a redaction settles every one.
// plugin/t3/tla/captureRecovery.tla.ts checks captureHistory() in
// standaloneHistory.ts with this rule.
export type SavedCapture = 'text' | 'gap' | 'redacted';

export const fillsGap = (saved: SavedCapture, hasText: boolean) => saved === 'gap' && hasText;
