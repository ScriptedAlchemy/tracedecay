import { PluginOperationScope } from '@t3tools/contracts';
import { FeatureEvidenceError, type FeatureEvidence, type FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

export const sameScope = Schema.toEquivalence(PluginOperationScope);

export function activeWorkspace(workspace: FeatureEvidenceWorkspace, scope: PluginOperationScope, before?: FeatureEvidenceWorkspace) {
  return sameScope(workspace.scope, scope) && workspace.cwd === (workspace.worktreePath ?? workspace.workspaceRoot) &&
    !workspace.projectArchived && !workspace.threadArchived && !workspace.projectDeleted && !workspace.threadDeleted &&
    (!before || (workspace.workspaceRoot === before.workspaceRoot && workspace.worktreePath === before.worktreePath));
}

// T3 attaches repositories only after granting filesystem access. Never use a
// plain workspace snapshot to authorize a selection when that grant is absent.
export function registeredWorkspace(source: FeatureEvidence['Service']) {
  return source.readWorkspaceWithRepositories ?? Effect.fail(new FeatureEvidenceError({ reason: 'unavailable' }));
}

export function repositoryRoot(workspace: FeatureEvidenceWorkspace, repository?: string) {
  if (repository === undefined) return workspace.cwd;
  const matches = workspace.repositories?.filter(folder => folder.id === repository);
  return matches?.length === 1 ? matches[0]?.root : undefined;
}

// The root and 128 tracked folders must fit in one 64 KiB plugin response.
// Keep opaque IDs intact and avoid path disclosure and six-byte JSON escapes.
export function repositoryChoice({ id, name }: { readonly id: string; readonly name: string }) {
  return { id, name: /[/\\]/.test(name) ? 'Repository' : name.slice(0, 96).replace(/[\u0000-\u001f\ud800-\udfff]/gu, ' ') };
}
