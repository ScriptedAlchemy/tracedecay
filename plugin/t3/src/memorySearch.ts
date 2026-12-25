import { FeatureServiceError, implementFeatureService } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { searchScore } from './recall/score.ts';
import { memorySearchService } from './services.ts';

type Input = typeof memorySearchService.input.Type;
const decode = Schema.decodeUnknownEffect(memorySearchService.input);

export const memorySearcher = implementFeatureService({
  localId: 'memory-search', definition: memorySearchService,
  acquire: Effect.succeed(Effect.fn('TraceDecay.scoreFactSearch')(function* (value: Input) {
    const { candidates } = yield* decode(value).pipe(Effect.mapError(() =>
      new FeatureServiceError({ reason: 'invalid-input' })));
    return { scores: candidates.map(searchScore) };
  })),
});
