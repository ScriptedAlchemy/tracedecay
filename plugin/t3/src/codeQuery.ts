import { isAbsolute, resolve } from 'node:path';
import { PluginOperationScope } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { FeatureEvidence, FeatureEvidenceError, type FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import { FeatureDomainReadError, FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaTransformation from 'effect/SchemaTransformation';
import { ProjectCodeQuery, ProjectCodeQueryResult } from './core/projectCode.ts';

const strict = { onExcessProperty: 'error' } as const;
const decodeQuery = Schema.decodeUnknownResult(ProjectCodeQuery, strict);
const decodeResult = Schema.decodeUnknownEffect(ProjectCodeQueryResult, strict);
type Query = typeof ProjectCodeQuery.Type;

export const readCode = defineFeatureOperation({
  localId: 'code-query', version: '1', scope: 'thread', access: 'read',
  // The host decoder normally drops excess keys. Refuse caller-supplied scope overrides.
  input: Schema.declare((value): value is Query => Result.isSuccess(decodeQuery(value)), {
    toCodecJson: () => Schema.link<Query>()(ProjectCodeQuery, SchemaTransformation.passthrough()),
  }),
  output: ProjectCodeQueryResult, error: Schema.Never,
});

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
