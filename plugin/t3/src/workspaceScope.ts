import { PluginOperationScope } from '@t3tools/contracts';
import type { FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import * as Schema from 'effect/Schema';

export const sameScope = Schema.toEquivalence(PluginOperationScope);

export function activeWorkspace(workspace: FeatureEvidenceWorkspace, scope: PluginOperationScope, before?: FeatureEvidenceWorkspace) {
  return sameScope(workspace.scope, scope) && workspace.cwd === (workspace.worktreePath ?? workspace.workspaceRoot) &&
    !workspace.projectArchived && !workspace.threadArchived && !workspace.projectDeleted && !workspace.threadDeleted &&
    (!before || (workspace.workspaceRoot === before.workspaceRoot && workspace.worktreePath === before.worktreePath));
}
