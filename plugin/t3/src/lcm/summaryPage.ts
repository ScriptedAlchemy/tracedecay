// How one page of a project summary search is fenced and continued. A later
// thread can take long enough for an earlier citation to change, so T3's
// project feed fences the whole page. Affected listings are checked again once,
// within the same slice. plugin/t3/tla/summarySearch.tla.ts checks
// projectSummarySearch in projectRead.ts with these rules.
type Change = { readonly subject: string; readonly threadId?: string | null | undefined };

/** The listings that a change in the project feed touches. A change to the whole project touches every one. */
export const touchedBy = <Row extends { readonly threadId: string }>(rows: readonly Row[], changes: readonly Change[]) =>
  rows.filter(row => changes.some(item => item.subject === 'project' || item.threadId === row.threadId));

/** What a page does once it has read the feed since it began. */
export function fenceStep(complete: boolean, affected: number, pass: number): 'conflict' | 'refill' | 'publish' {
  if (!complete) return 'conflict';
  if (!affected) return 'publish';
  return pass > 0 ? 'conflict' : 'refill';
}

/** Whether a page may go on from this cursor. Saved summaries changed since it was given out, so their ranks can have too. */
export const continues = (cursor: { readonly revision: number } | undefined, revision: number) =>
  cursor === undefined || cursor.revision === revision;

/** How many checked candidates the page left out, and the offset of the next page, if any. */
export const continuation = (offset: number, used: number, shown: number, total: number) =>
  ({ hidden: used - shown, next: offset + used < total ? offset + used : null });
