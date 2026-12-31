import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { PluginOperationJson } from '@t3tools/contracts';
import type { FeatureDomainValidationInput } from '@t3tools/plugin-api/feature-domain';
import type { FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { citedRepository } from './core/citedCheckout.ts';
import { citationVerdict } from './core/repositoryRouting.ts';
import { CitedFiles, citationSource, maxCitedFiles, type CitationSource, type Decision, type RememberInput } from './core/impact.ts';
import { isQueryFailure } from './core/queryFailure.ts';
import { Analysis, CodeAnalysis } from './impact.ts';

type Json = typeof PluginOperationJson.Type;
type ProjectWorker = (workerId: string, resourceId: string, input: Json, repository?: string) => Effect.Effect<Json, unknown>;
/** A folder from T3's list. Its root is a physical path. */
interface Repository { readonly id: string; readonly root: string }

const decodeAnalysis = Schema.decodeUnknownEffect(Analysis);
const unavailable = { state: 'unavailable' } as const;
/** The engine names a checkout by its physical root. */
const worktreeOf = (root: string) => createHash('sha256').update(resolve(root)).digest('hex');
const ask = (worker: ProjectWorker, input: Json, repository?: string) =>
  repository === undefined ? worker('project', 'engine', input) : worker('project', 'engine', input, repository);

/** A validator names a repository by ID alone. T3 resolves its root, so only a read knows it to check the answer. */
type Named = Pick<Repository, 'id'> & Partial<Pick<Repository, 'root'>>;

export const codeAnalysis = (worker: ProjectWorker | undefined, repository?: Named) => CodeAnalysis.of({
  read: request => worker
    ? ask(worker, { ...request }, repository?.id).pipe(
      Effect.flatMap(decodeAnalysis),
      Effect.map(value => value.state === 'ready' &&
        (value.path !== request.path || (repository?.root !== undefined && value.worktree !== worktreeOf(repository.root)))
        ? unavailable : value),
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

export const citedSource = (citation: Cited, held: Held | undefined) => citationSource(citation,
  held ? { worktree: held.worktree, digest: citation.digest === held.manifest ? held.manifest : held.digest } : null);

/**
 * The state of each citation, checked in the checkout that it names. One left out was not checked. `repositories` is read
 * only for a citation of another checkout than the thread's own, because T3 looks at every folder to list them.
 */
export const citedStates = Effect.fn('TraceDecay.citedStates')(function* <Citation extends Cited & Pick<Decision, 'path'>, E, R>(
  worker: ProjectWorker | undefined, citations: readonly Citation[],
  { cwd, repositories }: { readonly cwd: string; readonly repositories: Effect.Effect<readonly Repository[], E, R> },
  states = new Map<Citation, typeof CitationSource.Type>(),
) {
  const own = worktreeOf(cwd);
  const others = citations.every(({ worktree }) => worktree === own) ? []
    : (yield* repositories).map(({ id, root }) => ({ repository: id, worktree: worktreeOf(root) }));
  const files = new Map<string | undefined, Map<string, Citation[]>>();
  let paths = 0;
  for (const citation of citations) {
    const repository = citedRepository(citation.worktree, own, others);
    const cited = files.get(repository) ?? new Map<string, Citation[]>();
    const held = cited.get(citation.path);
    if (held) held.push(citation);
    else if (paths++ < maxCitedFiles) files.set(repository, cited.set(citation.path, [citation]));
  }
  for (const [repository, cited] of files) {
    const held = yield* citedFiles(worker, [...cited.keys()], repository);
    if (held) for (const [path, rows] of cited) for (const row of rows) states.set(row, citedSource(row, held.get(path)));
  }
  return states;
});

/** A decision is saved only against the bytes of the checkout it names. A named repository is read through T3. */
export const validateCitation = Effect.fn('TraceDecay.validateCitation')(function* (
  { command, queryProjectWorker }: FeatureDomainValidationInput<typeof RememberInput.Type & { readonly repository?: string }>,
) {
  const repository = command.repository === undefined ? undefined : { id: command.repository };
  const verdict = citationVerdict(yield* codeAnalysis(queryProjectWorker, repository).read({ path: command.path }), command);
  if (verdict !== 'saved') return yield* Effect.fail(verdict);
});

/**
 * The analysis of the checkout a saved citation names. A decision records its checkout by worktree, not by repository,
 * so the registered folder whose root has that worktree answers. The thread's own checkout answers any other citation.
 */
export const citedAnalysis = Effect.fn('TraceDecay.citedAnalysis')(function* (
  worker: ProjectWorker | undefined, workspace: FeatureEvidenceWorkspace, query: { readonly path: string }, worktree: string,
) {
  const repositories = (workspace.repositories ?? []).map(({ id, root }) => ({ repository: id, worktree: worktreeOf(root), root }));
  const repository = citedRepository(worktree, worktreeOf(workspace.cwd), repositories);
  const named = repositories.find(row => row.repository === repository);
  return yield* codeAnalysis(worker, named && { id: named.repository, root: named.root }).read(query);
});
