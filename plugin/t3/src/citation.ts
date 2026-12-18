import type { PluginOperationJson } from '@t3tools/contracts';
import type { FeatureDomainValidationInput } from '@t3tools/plugin-api/feature-domain';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import type { RememberInput } from './core/impact.ts';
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

export const validateCitation = Effect.fn('TraceDecay.validateCitation')(function* (
  { command, queryProjectWorker }: FeatureDomainValidationInput<typeof RememberInput.Type>,
) {
  const analysis = yield* codeAnalysis(queryProjectWorker).read({ path: command.path });
  if (analysis.state === 'unavailable' || analysis.state === 'unindexed')
    return yield* Effect.fail('unavailable' as const);
  if (analysis.state !== 'ready' || analysis.worktree !== command.worktree || analysis.digest !== command.digest)
    return yield* Effect.fail('conflict' as const);
});
