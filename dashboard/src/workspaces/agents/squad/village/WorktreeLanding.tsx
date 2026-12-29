import { useEffect, useMemo, useState } from 'react';
import type { BranchTip, ProjectWork, WorktreeSearch } from '../model.ts';

/** T3 gives no cause for a refused checkout, so this names the two that a retry cannot fix. */
export const repairHint = 'If its folder was moved, run git worktree repair in it. If its Git directory is separate, set core.worktree to the folder.';

const refusals = {
  missing: 'T3 does not offer this worktree from here. It may be gone, or belong to another project.',
  unknown: 'T3 could not read every worktree, so this one is not confirmed. ' + repairHint,
};

/** The way into a linked worktree that has no project of its own. */
export function WorktreeLanding({ tip, find, enter }: {
  tip: BranchTip;
  find: NonNullable<ProjectWork['findWorktree']>;
  enter: (go: () => void) => void;
}) {
  const [attempt, retry] = useState(0);
  const request = useMemo(() => ({ tip, find }), [attempt, find, tip.checkoutId, tip.name, tip.worktree]);
  const [answer, save] = useState<{ request: typeof request; result: WorktreeSearch }>();
  const found = answer?.request === request ? answer.result : undefined;
  useEffect(() => {
    const controller = new AbortController();
    void request.find(request.tip, controller.signal).catch(() => ({ state: 'unknown' } as const)).then(result => {
      if (!controller.signal.aborted) save({ request, result });
    });
    return () => controller.abort();
  }, [request]);
  if (!found) return <small role="status">Checking this worktree…</small>;
  if (found.state === 'unsupported') return null;
  if (found.state === 'found') return <button type="button" onClick={() => enter(found.enter)}>Walk into worktree</button>;
  return <>
    <small role="status">{refusals[found.state]}</small>
    <button type="button" onClick={() => retry(count => count + 1)}>Check again</button>
  </>;
}
