// A delivery with text fills the gap saved for its native event. Any other
// saved row settles a later delivery of that event: a gap settles one without
// text, and a text or a redaction settles every one.
// plugin/t3/tla/captureRecovery.tla.ts checks captureHistory() in
// standaloneHistory.ts with these rules.
export type SavedCapture = 'text' | 'gap' | 'redacted';

/** Whether a delivery may be recorded over this row. */
export const replaceable = (saved: SavedCapture) => saved === 'gap';

/** Whether what is saved for its event leaves a delivery nothing to add. */
export const settles = (saved: SavedCapture | undefined, hasText: boolean) =>
  saved !== undefined && !(replaceable(saved) && hasText);

type Owner = { readonly project: string; readonly identity: string };
/** Whether the checkout and the history file are still the ones a write was admitted for. */
export const ownerHolds = (admitted: Owner, now: Owner) =>
  now.project === admitted.project && now.identity === admitted.identity;
