import * as DateTime from 'effect/DateTime';

const maxEditAge = 30 * 60 * 1000;

export function latestScoutItem<Item extends { readonly updatedAt: DateTime.Utc }>(items: readonly Item[]) {
  let latest: Item | undefined;
  let tied = false;
  for (const item of items) {
    if (!latest || DateTime.isGreaterThan(item.updatedAt, latest.updatedAt)) {
      latest = item;
      tied = false;
    } else if (DateTime.toEpochMillis(item.updatedAt) === DateTime.toEpochMillis(latest.updatedAt)) {
      tied = true;
    }
  }
  return tied ? undefined : latest;
}

export function recentScoutEdit(completedAt: DateTime.Utc, requestedAt: DateTime.Utc, now: DateTime.Utc) {
  const completed = DateTime.toEpochMillis(completedAt);
  const elapsed = DateTime.toEpochMillis(now) - completed;
  return completed <= DateTime.toEpochMillis(requestedAt) && elapsed >= 0 && elapsed < maxEditAge;
}
