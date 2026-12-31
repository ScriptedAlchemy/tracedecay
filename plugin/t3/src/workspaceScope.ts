import { lstat, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PluginOperationScope } from '@t3tools/contracts';
import { FeatureEvidenceError, type FeatureEvidence, type FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { chooseRepository, type RegisteredCheckout } from './core/repositoryRouting.ts';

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

/** Prefer the registered workspace, so a read without an ID can still find the thread's own repository. */
export function selectableWorkspace(source: FeatureEvidence['Service'], repository?: string) {
  return repository === undefined ? source.readWorkspaceWithRepositories ?? source.readWorkspace : registeredWorkspace(source);
}

const physical = (path: string) => Effect.promise(() => realpath(path).catch(() => resolve(path)));
const hasGit = (path: string) => Effect.promise(() => lstat(join(path, '.git')).then(() => true, () => false));

/** The checkout a thread read answers for, as chooseRepository decides from the folder's physical paths. */
export const selectRepository = Effect.fn('TraceDecay.selectRepository')(function* (
  workspace: FeatureEvidenceWorkspace, repository?: string,
) {
  const rows: RegisteredCheckout[] = [];
  // Without registered repositories the thread checkout answers, so no path needs resolving.
  if (!workspace.repositories?.length) return chooseRepository({ path: workspace.cwd, physical: workspace.cwd, git: true }, rows, repository);
  for (const { id, root } of workspace.repositories) rows.push({ id, root, physical: yield* physical(root) });
  const folder = { path: workspace.cwd, physical: yield* physical(workspace.cwd), git: yield* hasGit(workspace.cwd) };
  return chooseRepository(folder, rows, repository);
});

// The root and 128 tracked folders must fit in one 64 KiB plugin response.
// Keep opaque IDs intact and avoid path disclosure and six-byte JSON escapes.
export function repositoryChoice({ id, name }: { readonly id: string; readonly name: string }) {
  return { id, name: /[/\\]/.test(name) ? 'Repository' : name.slice(0, 96).replace(/[\u0000-\u001f\ud800-\udfff]/gu, ' ') };
}
