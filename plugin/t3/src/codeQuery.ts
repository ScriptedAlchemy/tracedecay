import { isQueryFailure } from './core/queryFailure.ts';
import { isAbsolute, resolve } from 'node:path';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureDomainReadError, FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { ProjectCodeQueryResult } from './core/projectCode.ts';
import { activeWorkspace, registeredWorkspace, repositoryChoice, repositoryRoot } from './workspaceScope.ts';
import { readCode, readRepositories } from './codeQueryDefinition.ts';

export { readCode, readRepositories };

const decodeResult = Schema.decodeUnknownEffect(ProjectCodeQueryResult, { onExcessProperty: 'error' });

// T3's version 1 result has no `identity`, and PR Lens refuses unknown fields. Only the standalone dashboard reads it.
type CodeSymbol = typeof ProjectCodeQueryResult.Type['nodes'][number];
const hostSymbol = ({ identity: _identity, ...symbol }: CodeSymbol) => symbol;
const unavailable = () => new FeatureDomainReadError({ reason: 'unavailable' });

export const codeQuery = implementFeatureOperation(readCode, Effect.fn('TraceDecay.codeQuery')(function* ({ repository, ...projectCode }) {
  const { queryProjectWorker, scope } = yield* FeatureInvocation;
  if (!queryProjectWorker) return yield* unavailable();
  const evidence = yield* FeatureEvidence;
  const readWorkspace = repository === undefined ? evidence.readWorkspace :
    registeredWorkspace(evidence);
  const before = yield* readWorkspace;
  if (!activeWorkspace(before, scope) || !isAbsolute(before.cwd))
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  const checkout = repositoryRoot(before, repository);
  if (!checkout || !isAbsolute(checkout)) return yield* unavailable();
  // T3 owns checkout admission. Probing the path after a refusal would disclose its existence.
  const value = yield* queryProjectWorker('project', 'engine', { projectCode }, repository)
    .pipe(Effect.mapError(unavailable));
  const after = yield* readWorkspace;
  if (!activeWorkspace(after, scope, before) || repositoryRoot(after, repository) !== checkout)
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
  const workspace = yield* registeredWorkspace(evidence);
  if (!activeWorkspace(workspace, scope) || !workspace.repositories) return yield* unavailable();
  return {
    repositories: workspace.repositories.map(repositoryChoice),
    partial: false,
  };
}));
