import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import type { Analysis } from './impact.ts';
import { navigationResult, type SourceActions } from './sourceNavigation.ts';

type Scope = WorkspacePanelProps['scope'];
type Snapshot = Extract<typeof Analysis.Type, { state: 'ready' }>;
type SourceTarget = { path: string; line?: number; sha256?: string; current?: boolean };

type Actions = Pick<WorkspacePanelProps['actions'], 'openResource'> & SourceActions;

export async function openImpactSource(actions: Actions, scope: Scope, analysis: Snapshot, target: SourceTarget) {
  try {
    const { environmentId, projectId, threadId } = scope;
    const { path, line, current } = target;
    if (!actions.openSource) {
      if (current) return { status: 'failed' } as const;
      // A legacy viewer cannot verify a line against the inspected bytes.
      return await navigationResult(actions.openResource({ kind: 'file', environmentId, threadId, path }));
    }
    const digest = target.sha256 ?? (path === analysis.path ? analysis.digest : undefined);
    return await actions.openSource({
      kind: 'workspace', environmentId, projectId, threadId, checkoutDigest: analysis.worktree, path,
      ...(!current && digest && { sha256: digest, ...(line !== undefined && { line }) }),
    });
  } catch {
    return { status: 'failed' } as const;
  }
}
