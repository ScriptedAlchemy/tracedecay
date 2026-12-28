import type { BranchTip, LinkedWorktree, ProjectWork, RepositorySurvey, WorktreeListing } from '../model.ts';
import { useScopedState } from '../scopedState.ts';
import { surveySize } from './coastalDistrict.ts';
import { useHostList, type ListReading } from './hostList.ts';

export interface WorktreeList {
  readonly worktrees: readonly LinkedWorktree[];
  /** `failed` keeps the last list. Only `complete` proves that a missing worktree is gone. */
  readonly state: 'unread' | 'complete' | 'incomplete' | 'failed' | 'unsupported';
}
const reading: ListReading<WorktreeListing, WorktreeList> = {
  unread: { worktrees: [], state: 'unread' },
  next(before, page) {
    if (!page) return { ...before, state: 'failed' };
    if (page.state !== 'listed') return { worktrees: [], state: page.state === 'denied' ? 'failed' : 'unsupported' };
    // An ID names one checkout, so its address stays true when a later read does not reach it.
    const known = new Map(before.worktrees.map(row => [row.id, row]));
    const listed = page.worktrees.map(row => row.checkoutId ? row : { ...known.get(row.id), ...row });
    if (!page.incomplete) return { worktrees: listed, state: 'complete' };
    const ids = new Set(listed.map(row => row.id));
    return { worktrees: [...listed, ...before.worktrees.filter(row => !ids.has(row.id))], state: 'incomplete' };
  },
  // The survey beside it is read as often.
  interval: 2 * 60_000, retryInterval: 10_000,
  // Past twelve addresses, the others are left out on purpose.
  retry: page => page?.state !== 'listed' || page.incomplete ||
    page.worktrees.filter(row => row.checkoutId).length < Math.min(surveySize, page.worktrees.length),
};

/** The worktrees that the host lists for the surveyed repository. Another repository starts a new list. */
export function useLinkedWorktrees(scope: string, survey: RepositorySurvey | undefined, read: ProjectWork['readWorktrees']) {
  // A survey is absent while the walker crosses into a worktree. The repository stays the same.
  const [repository, remember] = useScopedState(scope, () => survey?.repository);
  const current = survey ? survey.repository : repository;
  if (current !== repository) remember(current);
  return useHostList(read && current !== undefined ? signal => read(current, signal) : undefined,
    JSON.stringify([scope, current]), reading);
}

/** Gates for the worktrees beside the surveyed checkout. T3 gives no commit date or distance for them. */
export function worktreeTips(survey: RepositorySurvey, { worktrees }: WorktreeList) {
  const known = new Set(survey.tips.map(tip => tip.checkoutId));
  const tips = worktrees.flatMap(({ name, branch, checkoutId }): BranchTip[] => !checkoutId || known.has(checkoutId) ? [] : [{
    name: branch, checkoutId, worktree: name, current: false, primary: branch !== null && branch === survey.baseline,
    prunable: false, at: null, ahead: null, behind: null,
  }]);
  return tips.slice(0, Math.max(0, surveySize - survey.tips.filter(tip => tip.checkoutId).length));
}

export function worktreeNotice({ state, worktrees }: WorktreeList, shown: number) {
  if (state === 'unread') return 'Reading linked worktrees…';
  if (state === 'failed') return worktrees.length
    ? 'Linked worktrees could not be read again. Showing the last list.' : 'Linked worktrees could not be read.';
  // The surveyed checkout can be one of the listed worktrees.
  if (worktrees.length > shown + 1 && shown >= surveySize - 1) return `Showing ${shown} linked worktrees. This repository has more.`;
  return state === 'incomplete' || worktrees.some(row => !row.checkoutId) ? 'Some linked worktrees could not be listed.' : undefined;
}
