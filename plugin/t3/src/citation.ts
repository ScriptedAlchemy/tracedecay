import type { PluginOperationJson } from '@t3tools/contracts';
import type { FeatureDomainValidationInput } from '@t3tools/plugin-api/feature-domain';
import type { FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { CitedFiles, maxCitedFiles, type Decision, type RememberInput } from './core/impact.ts';
import { citedState, type HeldFile } from './core/repositoryRouting.ts';
import { isQueryFailure } from './core/queryFailure.ts';
import { Analysis, CodeAnalysis } from './impact.ts';
import { selectRepository } from './workspaceScope.ts';

type Json = typeof PluginOperationJson.Type;
type ProjectWorker = (workerId: string, resourceId: string, input: Json, repository?: string) => Effect.Effect<Json, unknown>;

const decodeAnalysis = Schema.decodeUnknownEffect(Analysis);
const unavailable = { state: 'unavailable' } as const;
const maxCheckouts = 8;
// Omit an absent repository, so a host that predates repository routing receives the same call.
const ask = (worker: ProjectWorker, input: Json, repository: string | undefined) =>
  repository === undefined ? worker('project', 'engine', input) : worker('project', 'engine', input, repository);

export const codeAnalysis = (worker: ProjectWorker | undefined, repository?: string) => CodeAnalysis.of({
  read: request => worker
    ? ask(worker, { ...request }, repository).pipe(
      Effect.flatMap(decodeAnalysis),
      Effect.map(value => value.state === 'ready' && value.path !== request.path ? unavailable : value),
      Effect.catch(() => Effect.succeed(unavailable)),
    )
    : Effect.succeed(unavailable),
});

const decodeCited = Schema.decodeUnknownOption(CitedFiles);
type Cited = Pick<Decision, 'worktree' | 'digest'>;
type Held = Cited & { readonly manifest?: string };

/** What each cited file holds now. A file without an entry is unavailable. Null means that nobody looked. */
export const citedFiles = Effect.fn('TraceDecay.citedFiles')(function* (
  worker: ProjectWorker | undefined, paths: readonly string[], repository?: string,
) {
  if (!worker) return new Map<string, Held>();
  const answer = yield* ask(worker, { citedFiles: paths }, repository);
  if (isQueryFailure(answer)) return answer.cause === 'timeout' ? null : new Map<string, Held>();
  // A reader from another release can refuse this question. That says nothing about the files.
  return Option.match(decodeCited(answer), { onNone: () => null,
    onSome: ({ worktree, files }) => new Map(files.map(({ path, ...file }): [string, Held] => [path, { worktree, ...file }])) });
}, Effect.orElseSucceed(() => new Map<string, Held>()));

export const validateCitation = Effect.fn('TraceDecay.validateCitation')(function* (
  { command, queryProjectWorker }: FeatureDomainValidationInput<typeof RememberInput.Type>,
) {
  const analysis = yield* codeAnalysis(queryProjectWorker).read({ path: command.path });
  if (analysis.state === 'unavailable' || analysis.state === 'unindexed')
    return yield* Effect.fail('unavailable' as const);
  if (analysis.state !== 'ready' || analysis.worktree !== command.worktree || analysis.digest !== command.digest)
    return yield* Effect.fail('conflict' as const);
});

/** The thread's checkouts a citation may name, its own first. Undefined is the thread checkout without an ID. */
const checkouts = Effect.fn('TraceDecay.citationCheckouts')(function* (workspace: FeatureEvidenceWorkspace) {
  const selection = yield* selectRepository(workspace);
  const own = selection.state === 'selected' ? [selection.repository] : [];
  return [...new Set([...own, ...(workspace.repositories ?? []).map(row => row.id)])].slice(0, maxCheckouts);
});

/**
 * The analysis of the checkout a saved citation names. A decision records its checkout by worktree, not by
 * repository, so in a folder of several repositories each checkout is asked until one holds that worktree.
 */
export const citedAnalysis = Effect.fn('TraceDecay.citedAnalysis')(function* (
  worker: ProjectWorker | undefined, workspace: FeatureEvidenceWorkspace, query: { readonly path: string }, worktree: string,
) {
  let first: typeof Analysis.Type | undefined;
  for (const repository of yield* checkouts(workspace)) {
    const analysis = yield* codeAnalysis(worker, repository).read(query);
    if (analysis.state === 'ready' && analysis.worktree === worktree) return analysis;
    first ??= analysis;
  }
  return first ?? unavailable;
});

type Citation = Cited & { readonly path: string };

/**
 * Compares each citation with the current file of the checkout it names, across the thread's registered
 * checkouts. A file held only by another checkout is `other-worktree`. Null means that nobody looked.
 */
export const checkCitedFiles = Effect.fn('TraceDecay.checkCitedFiles')(function* (
  worker: ProjectWorker | undefined, workspace: FeatureEvidenceWorkspace, citations: readonly Citation[],
) {
  if (!worker || !citations.length) return null;
  const paths = [...new Set(citations.map(citation => citation.path))];
  const held: HeldFile[] = [];
  let looked = false;
  for (const repository of yield* checkouts(workspace)) {
    for (let start = 0; start < paths.length; start += maxCitedFiles) {
      const files = yield* citedFiles(worker, paths.slice(start, start + maxCitedFiles), repository);
      if (!files) continue;
      looked = true;
      for (const [path, file] of files) held.push({ path, ...file });
    }
  }
  if (!looked) return null;
  return (citation: Citation) => citedState(citation, held);
});
