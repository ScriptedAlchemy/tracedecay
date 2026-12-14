import type { WorkspaceActionResult, WorkspacePanelProps, WorkspaceResource } from '@t3tools/plugin-api/ui';
import type { Analysis } from './impact.ts';

type Scope = WorkspacePanelProps['scope'];
type Snapshot = Extract<typeof Analysis.Type, { state: 'ready' }>;
type Location = { path: string; line?: number };
export type SourceTarget = Location | 'current';
type Result = WorkspaceActionResult | { status: 'refused'; reason: 'source-changed' };

export type SourceActions = {
  openSource?: (source: Scope & Location & {
    kind: 'workspace'; checkoutDigest: string; sha256?: string;
  }) => Promise<Result>;
  openResource: (resource: WorkspaceResource) => WorkspaceActionResult | { status: 'pending'; result: Promise<Result> };
};

export async function openImpactSource(
  actions: SourceActions, scope: Scope, analysis: Snapshot, target: SourceTarget,
): Promise<Result> {
  try {
    const { environmentId, projectId, threadId } = scope;
    const { path, line } = target === 'current' ? { path: analysis.path } : target;
    const location = { path, ...(line !== undefined && { line }) };
    if (!actions.openSource) {
      if (target === 'current') return { status: 'failed' };
      const result = actions.openResource({ kind: 'file', environmentId, threadId, ...location });
      return result.status === 'pending' ? await result.result : result;
    }
    return await actions.openSource({
      kind: 'workspace', environmentId, projectId, threadId, checkoutDigest: analysis.worktree,
      ...location,
      ...(target !== 'current' && target.path === analysis.path && { sha256: analysis.digest }),
    });
  } catch {
    return { status: 'failed' };
  }
}
