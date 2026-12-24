import type { StackGap } from '../../../dashboard/src/workspaces/agents/squad/model.ts';

/** Sorts gaps and joins neighbors. `mixed` also joins neighbors with different reasons, at the cost of the reason. */
export function joinGaps(gaps: readonly StackGap[], mixed = false): StackGap[] {
  const joined: StackGap[] = [];
  for (const gap of [...gaps].sort((a, b) => a.first - b.first)) {
    const last = joined.at(-1);
    if (last && last.last + 1 === gap.first && (mixed || last.reason === gap.reason))
      joined[joined.length - 1] = { first: last.first, last: gap.last, reason: last.reason === gap.reason ? gap.reason : 'mixed' };
    else joined.push(gap);
  }
  return joined;
}

/** Accounts for every position that is not a layer. At most one more gap than `limit` layers can separate. */
export function stackGaps(gaps: readonly StackGap[], limit: number) {
  const exact = joinGaps(gaps);
  return exact.length <= limit + 1 ? exact : joinGaps(exact, true);
}
