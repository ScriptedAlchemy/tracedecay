// Which edit Context Scout may cite. Times are epoch milliseconds.
// plugin/t3/tla/scoutSelection.tla.ts checks both rules over ordered pages of edits.
const maxEditAge = 30 * 60 * 1000;

/** The item updated last. Two items updated at that instant leave no latest item. */
export function latestScoutItem<Item>(items: readonly Item[], updatedAt: (item: Item) => number) {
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
  return tied ? undefined : latest;
}

export function recentScoutEdit(completed: number, requested: number, now: number) {
  const elapsed = now - completed;
  return completed <= requested && elapsed >= 0 && elapsed < maxEditAge;
}
