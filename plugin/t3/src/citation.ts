import type { PluginOperationJson } from '@t3tools/contracts';
import type { FeatureDomainValidationInput } from '@t3tools/plugin-api/feature-domain';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { CitedFiles, citationSource, type Decision, type RememberInput } from './core/impact.ts';
import { isQueryFailure } from './core/queryFailure.ts';
import { Analysis, CodeAnalysis } from './impact.ts';

type Json = typeof PluginOperationJson.Type;
type ProjectWorker = (workerId: string, resourceId: string, input: Json) => Effect.Effect<Json, unknown>;

const decodeAnalysis = Schema.decodeUnknownEffect(Analysis);
const unavailable = { state: 'unavailable' } as const;

export const codeAnalysis = (worker: ProjectWorker | undefined) => CodeAnalysis.of({
  read: request => worker
    ? worker('project', 'engine', { ...request }).pipe(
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
export const citedFiles = Effect.fn('TraceDecay.citedFiles')(function* (worker: ProjectWorker | undefined, paths: readonly string[]) {
  if (!worker) return new Map<string, Held>();
  const answer = yield* worker('project', 'engine', { citedFiles: paths });
  if (isQueryFailure(answer)) return answer.cause === 'timeout' ? null : new Map<string, Held>();
  // A reader from another release can refuse this question. That says nothing about the files.
  return Option.match(decodeCited(answer), { onNone: () => null,
    onSome: ({ worktree, files }) => new Map(files.map(({ path, ...file }): [string, Held] => [path, { worktree, ...file }])) });
}, Effect.orElseSucceed(() => new Map<string, Held>()));

export const citedSource = (citation: Cited, held: Held | undefined) => citationSource(citation,
  held ? { worktree: held.worktree, digest: citation.digest === held.manifest ? held.manifest : held.digest } : null);

export const validateCitation = Effect.fn('TraceDecay.validateCitation')(function* (
  { command, queryProjectWorker }: FeatureDomainValidationInput<typeof RememberInput.Type>,
) {
  const analysis = yield* codeAnalysis(queryProjectWorker).read({ path: command.path });
  if (analysis.state === 'unavailable' || analysis.state === 'unindexed')
    return yield* Effect.fail('unavailable' as const);
  if (analysis.state !== 'ready' || analysis.worktree !== command.worktree || analysis.digest !== command.digest)
    return yield* Effect.fail('conflict' as const);
});
