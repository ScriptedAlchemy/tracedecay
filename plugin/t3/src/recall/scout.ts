// Which edit Context Scout may cite. Times are epoch milliseconds.
// plugin/t3/tla/scoutSelection.tla.ts checks these rules over ordered pages of edits.
const maxEditAge = 30 * 60 * 1000;

type Page = { readonly completeness: string; readonly nextCursor: string | null; readonly items: readonly unknown[] };
/** Whether a page lists everything. A later page could hold a newer edit. */
export const wholePage = (page: Page) => page.completeness === 'complete' && page.nextCursor === null;
/** Whether a run is known to have delegated nothing. A child's edit could be the newer one. */
export const delegatedNothing = (children: Page) => wholePage(children) && children.items.length === 0;

/**
 * The item updated last. Two items updated at that instant leave no latest item. One updated after the message leaves
 * none either, because an older edit was no longer the latest then. Nor does one that cannot be cited.
 */
export function latestScoutItem<Item, Cited extends Item>(
  items: readonly Item[], updatedAt: (item: Item) => number, requested: number, citable: (item: Item) => item is Cited,
) {
  let latest: Item | undefined;
  let tied = false;
  for (const item of items) {
    if (!latest || updatedAt(item) > updatedAt(latest)) {
      latest = item;
      tied = false;
    } else if (updatedAt(item) === updatedAt(latest)) {
      tied = true;
    }
  }
  return tied || !latest || updatedAt(latest) > requested || !citable(latest) ? undefined : latest;
}

export function recentScoutEdit(completed: number, requested: number, now: number) {
  const elapsed = now - completed;
  return completed <= requested && elapsed >= 0 && elapsed < maxEditAge;
}
