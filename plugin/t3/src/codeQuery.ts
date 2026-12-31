import { isQueryFailure } from './core/queryFailure.ts';
import { isAbsolute, resolve } from 'node:path';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureDomainReadError, FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { queryResultBytes } from './core/queryFrame.ts';
import { HostedEngineCodeResult } from './core/projectCode.ts';
import {
  activeWorkspace, heldCheckout, registeredWorkspace, repositoryChoice, selectableWorkspace, selectRepository,
} from './workspaceScope.ts';
import { readCodeSource } from './codeSourceDefinition.ts';
import { HostedSourceResult, matchesSource } from './core/hostedSource.ts';
import { readCode, readRepositories } from './codeQueryDefinition.ts';

export { readCode, readRepositories };

const decodeResult = Schema.decodeUnknownEffect(HostedEngineCodeResult, { onExcessProperty: 'error' });

const unavailable = () => new FeatureDomainReadError({ reason: 'unavailable' });

export const codeQuery = implementFeatureOperation(readCode, Effect.fn('TraceDecay.codeQuery')(function* ({ repository, worktreeId, ...projectCode }) {
  const { queryProjectWorker, scope } = yield* FeatureInvocation;
  if (!queryProjectWorker) return yield* unavailable();
  if (repository !== undefined && worktreeId !== undefined) return yield* unavailable();
  const evidence = yield* FeatureEvidence;
  const readWorkspace = worktreeId === undefined ? selectableWorkspace(evidence, repository) : evidence.readWorkspace;
  const before = yield* readWorkspace;
  if (!activeWorkspace(before, scope) || !isAbsolute(before.cwd))
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  // A linked worktree ID names its own checkout. T3 verifies that root itself.
  const selection = worktreeId === undefined ? yield* selectRepository(before, repository)
    : { state: 'selected', repository: undefined, root: before.cwd } as const;
  if (selection.state !== 'selected' || !isAbsolute(selection.root)) return yield* unavailable();
  const { repository: selected, root: checkout } = selection;
  // Only T3 knows the linked root. It checks the worker's checkoutPath against the admitted ID before delivery.
  const read = worktreeId === undefined
    ? queryProjectWorker('project', 'engine', { projectCode }, selected).pipe(Effect.mapError(unavailable))
    : (yield* FeatureServiceInvocation).queryProjectWorktree?.('project', 'engine', { projectCode }, worktreeId).pipe(Effect.mapError(unavailable));
  if (!read) return yield* unavailable();
  const value = yield* read;
  const after = yield* readWorkspace;
  if (!heldCheckout(before, after, scope, selected))
    return yield* new FeatureEvidenceError({ reason: 'stale' });
  if (isQueryFailure(value)) return yield* Effect.fail(value);
  const result = yield* decodeResult(value).pipe(Effect.mapError(unavailable));
  if (result.operation !== projectCode.operation || !isAbsolute(result.checkoutPath) ||
      (worktreeId === undefined && result.checkoutPath !== resolve(checkout))) return yield* unavailable();
  // T3 registers Git's resolved root. A read of the thread's own repository answers with the path the thread knows it by,
  // so a project registered through a symlink keeps its public path.
  const own = repository === undefined && 'reason' in selection && selection.reason === 'own';
  return own ? { ...result, checkoutPath: before.cwd } : result;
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
    return { partial, truncated, observedAt, worktrees, nextOffset: next < listing.worktrees.length ? next : null };
  }
  const evidence = yield* FeatureEvidence;
  const workspace = yield* registeredWorkspace(evidence);
  if (!activeWorkspace(workspace, scope) || !workspace.repositories) return yield* unavailable();
  return {
    repositories: workspace.repositories.map(repositoryChoice),
    partial: false,
  };
}));

const decodeSource = Schema.decodeUnknownEffect(HostedSourceResult, { onExcessProperty: 'error' });

export const codeSource = implementFeatureOperation(readCodeSource, Effect.fn('TraceDecay.codeSource')(function* ({ repository, ...source }) {
  const { queryProjectWorker, scope, checkout: grant } = yield* FeatureInvocation;
  if (!queryProjectWorker || !grant) return yield* unavailable();
  const workspace = registeredWorkspace(yield* FeatureEvidence);
  const before = yield* workspace;
  if (!activeWorkspace(before, scope) || !isAbsolute(before.cwd) || !before.repositories ||
      grant.workspaceRoot !== before.workspaceRoot || grant.worktreePath !== before.worktreePath)
    return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });
  const selection = yield* selectRepository(before, repository);
  if (selection.state !== 'selected' || selection.repository === undefined || !isAbsolute(selection.root))
    return yield* unavailable();
  const { repository: selected, root: checkout } = selection;
  const value = yield* queryProjectWorker('project', 'engine', { codeSource: source }, selected)
    .pipe(Effect.mapError(unavailable));
  const after = yield* workspace;
  if (!heldCheckout(before, after, scope, selected))
    return yield* new FeatureEvidenceError({ reason: 'stale' });
  if (isQueryFailure(value)) return yield* Effect.fail(value);
  const result = yield* decodeSource(value).pipe(Effect.mapError(unavailable));
  if (result.checkoutPath !== resolve(checkout) || !matchesSource(source, result)) return yield* unavailable();
  return result;
}));
