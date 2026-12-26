import { isQueryFailure } from './core/queryFailure.ts';
import { realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { FeatureEvidence, FeatureEvidenceError, type FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import { FeatureDomainReadError, FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import { FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { ProjectCodeQueryResult } from './core/projectCode.ts';
import { activeWorkspace } from './workspaceScope.ts';
import { readCode, readRepositories } from './codeQueryDefinition.ts';

export { readCode, readRepositories };

const decodeResult = Schema.decodeUnknownEffect(ProjectCodeQueryResult, { onExcessProperty: 'error' });

// T3's version 1 result has no `identity`, and PR Lens refuses unknown fields. Only the standalone dashboard reads it.
type CodeSymbol = typeof ProjectCodeQueryResult.Type['nodes'][number];
const hostSymbol = ({ identity: _identity, ...symbol }: CodeSymbol) => symbol;
const unavailable = () => new FeatureDomainReadError({ reason: 'unavailable' });

// T3 gives one reason for every worker failure. A checkout that is gone gets the reason the CLI gives for it.
const workerFailure = Effect.fn('TraceDecay.codeWorkerFailure')(function* (checkout: string) {
  const missing = yield* Effect.promise(() => realpath(checkout).then(() => false,
    error => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)));
  return yield* missing ? new FeatureProjectStorageError({ reason: 'invalid-input' }) : unavailable();
});

export const codeQuery = implementFeatureOperation(readCode, Effect.fn('TraceDecay.codeQuery')(function* ({ repository, ...projectCode }) {
  const { queryProjectWorker, scope } = yield* FeatureInvocation;
  if (!queryProjectWorker) return yield* unavailable();
  const evidence = yield* FeatureEvidence;
  const readWorkspace = repository === undefined ? evidence.readWorkspace :
    evidence.readWorkspaceWithRepositories ?? evidence.readWorkspace;
  const before = yield* readWorkspace;
  if (!activeWorkspace(before, scope) || !isAbsolute(before.cwd))
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  const root = (workspace: FeatureEvidenceWorkspace) => repository === undefined ? workspace.cwd :
    workspace.repositories?.find(row => row.id === repository)?.root;
  const checkout = root(before);
  if (!checkout || !isAbsolute(checkout)) return yield* unavailable();
  const value = yield* queryProjectWorker('project', 'engine', { projectCode }, repository)
    .pipe(Effect.catch(() => workerFailure(checkout)));
  const after = yield* readWorkspace;
  if (!activeWorkspace(after, scope, before) || root(after) !== checkout)
    return yield* new FeatureEvidenceError({ reason: 'stale' });
  if (isQueryFailure(value)) return yield* Effect.fail(value);
  const result = yield* decodeResult(value).pipe(Effect.mapError(unavailable));
  if (result.operation !== projectCode.operation || result.checkoutPath !== resolve(checkout)) return yield* unavailable();
  return {
    ...result,
    matches: result.matches.map(match => ({ ...match, symbol: hostSymbol(match.symbol) })),
    nodes: result.nodes.map(hostSymbol),
    selection: { ...result.selection, candidates: result.selection.candidates.map(hostSymbol) },
  };
}));

export const codeRepositories = implementFeatureOperation(readRepositories, Effect.fn('TraceDecay.repositories')(function* () {
  const { scope } = yield* FeatureInvocation;
  const evidence = yield* FeatureEvidence;
  const workspace = yield* (evidence.readWorkspaceWithRepositories ?? evidence.readWorkspace);
  if (!activeWorkspace(workspace, scope) || !workspace.repositories) return yield* unavailable();
  return {
    repositories: workspace.repositories.slice(0, 64).map(({ id, name }) => ({ id, name: name.slice(0, 256) })),
    partial: workspace.repositories.length > 64,
  };
}));
