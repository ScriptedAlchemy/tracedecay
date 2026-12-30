import { isQueryFailure } from './core/queryFailure.ts';
import { isAbsolute, resolve } from 'node:path';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureDomainReadError, FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { queryResultBytes } from './core/queryFrame.ts';
import { HostedEngineCodeResult } from './core/projectCode.ts';
import { activeWorkspace, registeredWorkspace, repositoryChoice, repositoryRoot } from './workspaceScope.ts';
import { readCode, readRepositories } from './codeQueryDefinition.ts';

export { readCode, readRepositories };

const decodeResult = Schema.decodeUnknownEffect(HostedEngineCodeResult, { onExcessProperty: 'error' });

const unavailable = () => new FeatureDomainReadError({ reason: 'unavailable' });

export const codeQuery = implementFeatureOperation(readCode, Effect.fn('TraceDecay.codeQuery')(function* ({ repository, worktreeId, ...projectCode }) {
  const { queryProjectWorker, scope } = yield* FeatureInvocation;
  if (!queryProjectWorker) return yield* unavailable();
  const evidence = yield* FeatureEvidence;
  const readWorkspace = repository === undefined ? evidence.readWorkspace :
    registeredWorkspace(evidence);
  const before = yield* readWorkspace;
  if (!activeWorkspace(before, scope) || !isAbsolute(before.cwd))
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  const checkout = repositoryRoot(before, repository);
  if (!checkout || !isAbsolute(checkout) || (repository !== undefined && worktreeId !== undefined)) return yield* unavailable();
  // Only T3 knows the linked root. It checks the worker's checkoutPath against the admitted ID before delivery.
  const read = worktreeId === undefined
    ? queryProjectWorker('project', 'engine', { projectCode }, repository).pipe(Effect.mapError(unavailable))
    : (yield* FeatureServiceInvocation).queryProjectWorktree?.('project', 'engine', { projectCode }, worktreeId).pipe(Effect.mapError(unavailable));
  if (!read) return yield* unavailable();
  const value = yield* read;
  const after = yield* readWorkspace;
  if (!activeWorkspace(after, scope, before) || repositoryRoot(after, repository) !== checkout)
    return yield* new FeatureEvidenceError({ reason: 'stale' });
  if (isQueryFailure(value)) return yield* Effect.fail(value);
  const result = yield* decodeResult(value).pipe(Effect.mapError(unavailable));
  if (result.operation !== projectCode.operation || !isAbsolute(result.checkoutPath) ||
      (worktreeId === undefined && result.checkoutPath !== resolve(checkout))) return yield* unavailable();
  return result;
}));

export const codeRepositories = implementFeatureOperation(readRepositories, Effect.fn('TraceDecay.repositories')(function* (input) {
  const { scope } = yield* FeatureInvocation;
  if (input.worktrees === true) {
    const { readProjectWorktrees } = yield* FeatureServiceInvocation;
    if (!readProjectWorktrees) return yield* unavailable();
    const listing = yield* readProjectWorktrees.pipe(Effect.mapError(unavailable));
    const offset = input.offset ?? 0;
    const worktrees = listing.worktrees.slice(offset, offset + 32).map(({ id, name, branch, branchUnknown, repositoryId, head }) => ({
      id, name: repositoryChoice({ id, name }).name, repositoryId, head, branch,
      ...(branchUnknown && { branchUnknown }),
    }));
    // Leave room for paging metadata even when Git reports unusually long ref names.
    while (worktrees.length && Buffer.byteLength(JSON.stringify(worktrees)) > queryResultBytes - 512) worktrees.pop();
    if (!worktrees.length && offset < listing.worktrees.length) return yield* unavailable();
    const next = offset + worktrees.length;
    const { partial, truncated, observedAt } = listing;
    return { partial, truncated, observedAt, repositories: [], worktrees, nextOffset: next < listing.worktrees.length ? next : null };
  }
  const evidence = yield* FeatureEvidence;
  const workspace = yield* registeredWorkspace(evidence);
  if (!activeWorkspace(workspace, scope) || !workspace.repositories) return yield* unavailable();
  return {
    repositories: workspace.repositories.map(repositoryChoice),
    partial: false,
  };
}));
