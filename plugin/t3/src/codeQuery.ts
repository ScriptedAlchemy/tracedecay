import { isAbsolute, resolve } from 'node:path';
import { PluginOperationScope } from '@t3tools/contracts';
import { FeatureEvidence, FeatureEvidenceError, type FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import { FeatureDomainReadError, FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { ProjectCodeQueryResult } from './core/projectCode.ts';
import { readCode } from './codeQueryDefinition.ts';

export { readCode };

const decodeResult = Schema.decodeUnknownEffect(ProjectCodeQueryResult, { onExcessProperty: 'error' });
const sameScope = Schema.toEquivalence(PluginOperationScope);
const active = (workspace: FeatureEvidenceWorkspace, scope: PluginOperationScope) =>
  sameScope(workspace.scope, scope) && workspace.cwd === (workspace.worktreePath ?? workspace.workspaceRoot) &&
  !workspace.projectArchived && !workspace.projectDeleted && !workspace.threadArchived && !workspace.threadDeleted;
const unavailable = () => new FeatureDomainReadError({ reason: 'unavailable' });

export const codeQuery = implementFeatureOperation(readCode, Effect.fn('TraceDecay.codeQuery')(function* (projectCode) {
  const { queryProjectWorker, scope } = yield* FeatureInvocation;
  if (!queryProjectWorker) return yield* unavailable();
  const { readWorkspace } = yield* FeatureEvidence;
  const before = yield* readWorkspace;
  if (!active(before, scope) || !isAbsolute(before.cwd))
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  const value = yield* queryProjectWorker('project', 'engine', { projectCode });
  const result = yield* decodeResult(value).pipe(Effect.mapError(unavailable));
  if (result.operation !== projectCode.operation || result.checkoutPath !== resolve(before.cwd)) return yield* unavailable();
  const after = yield* readWorkspace;
  if (!active(after, scope) || after.workspaceRoot !== before.workspaceRoot || after.worktreePath !== before.worktreePath)
    return yield* new FeatureEvidenceError({ reason: 'stale' });
  return result;
}));
