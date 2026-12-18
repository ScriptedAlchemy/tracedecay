import { isAbsolute, resolve } from 'node:path';
import { PluginOperationScope } from '@t3tools/contracts';
import { FeatureEvidence, FeatureEvidenceError, type FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import { FeatureDomainReadError, FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { ProjectCodeQueryResult } from './core/projectCode.ts';
import { readCode, readRepositories } from './codeQueryDefinition.ts';

export { readCode, readRepositories };

const decodeResult = Schema.decodeUnknownEffect(ProjectCodeQueryResult, { onExcessProperty: 'error' });
const sameScope = Schema.toEquivalence(PluginOperationScope);
const active = (workspace: FeatureEvidenceWorkspace, scope: PluginOperationScope) =>
  sameScope(workspace.scope, scope) && workspace.cwd === (workspace.worktreePath ?? workspace.workspaceRoot) &&
  !workspace.projectArchived && !workspace.projectDeleted && !workspace.threadArchived && !workspace.threadDeleted;
const unavailable = () => new FeatureDomainReadError({ reason: 'unavailable' });

export const codeQuery = implementFeatureOperation(readCode, Effect.fn('TraceDecay.codeQuery')(function* ({ repository, ...projectCode }) {
  const { queryProjectWorker, scope } = yield* FeatureInvocation;
  if (!queryProjectWorker) return yield* unavailable();
  const evidence = yield* FeatureEvidence;
  const readWorkspace = repository === undefined ? evidence.readWorkspace :
    evidence.readWorkspaceWithRepositories ?? evidence.readWorkspace;
  const before = yield* readWorkspace;
  if (!active(before, scope) || !isAbsolute(before.cwd))
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  const root = (workspace: FeatureEvidenceWorkspace) => repository === undefined ? workspace.cwd :
    workspace.repositories?.find(row => row.id === repository)?.root;
  const checkout = root(before);
  if (!checkout || !isAbsolute(checkout)) return yield* unavailable();
  const value = yield* queryProjectWorker('project', 'engine', { projectCode }, repository);
  const result = yield* decodeResult(value).pipe(Effect.mapError(unavailable));
  if (result.operation !== projectCode.operation || result.checkoutPath !== resolve(checkout)) return yield* unavailable();
  const after = yield* readWorkspace;
  if (!active(after, scope) || after.workspaceRoot !== before.workspaceRoot || after.worktreePath !== before.worktreePath ||
      root(after) !== checkout)
    return yield* new FeatureEvidenceError({ reason: 'stale' });
  return result;
}));

export const codeRepositories = implementFeatureOperation(readRepositories, Effect.fn('TraceDecay.repositories')(function* () {
  const { scope } = yield* FeatureInvocation;
  const evidence = yield* FeatureEvidence;
  const workspace = yield* (evidence.readWorkspaceWithRepositories ?? evidence.readWorkspace);
  if (!active(workspace, scope) || !workspace.repositories) return yield* unavailable();
  return {
    repositories: workspace.repositories.slice(0, 64).map(({ id, name }) => ({ id, name: name.slice(0, 256) })),
    partial: workspace.repositories.length > 64,
  };
}));
