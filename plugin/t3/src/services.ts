import { defineFeatureService, FeatureServiceError } from '@t3tools/plugin-api/feature-services';
import * as Schema from 'effect/Schema';

export const summaryPlanToken = {
  id: 't3/conversation-summary-plan',
  version: '1',
  scope: 'thread',
  target: 'node',
} as const;
const offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const positive = Schema.Int.check(Schema.isGreaterThan(0));
export const summaryPlanService = defineFeatureService({
  ...summaryPlanToken,
  input: Schema.Struct({
    ranges: Schema.Array(
      Schema.Struct({
        bytes: positive,
        covered: Schema.Boolean,
        endsReply: Schema.Boolean,
        fragment: Schema.Boolean,
      }),
    ),
    rootDepths: Schema.Array(offset),
    maxBytes: positive,
    maxSources: positive,
    fanIn: Schema.Int.check(Schema.isGreaterThan(1)),
  }),
  output: Schema.Struct({
    leaves: Schema.Array(Schema.Struct({ start: offset, end: positive })),
    rollups: Schema.Array(offset),
  }),
  error: FeatureServiceError,
});

export const memoryPlanToken = {
  id: 't3/project-memory-plan',
  version: '1',
  scope: 'project',
  target: 'node',
} as const;
const fraction = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
export const memoryPlanService = defineFeatureService({
  ...memoryPlanToken,
  input: Schema.Union([
    Schema.Struct({
      operation: Schema.Literal('recall'),
      candidates: Schema.Array(
        Schema.Struct({
          queryCoverage: fraction,
          factCoverage: fraction,
          matches: offset,
          longCjkMatch: Schema.Boolean,
          restated: Schema.Boolean,
        }),
      ).check(Schema.isMaxLength(1000)),
    }),
    Schema.Struct({
      operation: Schema.Literal('curation'),
      candidates: Schema.Array(
        Schema.Struct({
          protected: Schema.Boolean,
          verifiedSources: offset,
          citedSources: offset,
          helpful: offset,
          unhelpful: offset,
          irrelevant: offset,
        }),
      ).check(Schema.isMaxLength(24)),
    }),
  ]),
  output: Schema.Array(Schema.Struct({ index: offset, eligible: Schema.Boolean })).check(
    Schema.isMaxLength(1000),
  ),
  error: FeatureServiceError,
});

export const memorySearchToken = {
  id: 't3/project-memory-search',
  version: '1',
  scope: 'project',
  target: 'node',
} as const;
export const memorySearchService = defineFeatureService({
  ...memorySearchToken,
  input: Schema.Struct({
    candidates: Schema.Array(
      Schema.Struct({
        lexical: fraction,
        holographic: fraction,
        tokenOverlap: fraction,
        trust: fraction,
        temporalDecay: fraction,
        reinforcement: Schema.Number.check(Schema.isBetween({ minimum: 1, maximum: 1.5 })),
      }),
    ).check(Schema.isMaxLength(128)),
  }),
  output: Schema.Struct({
    scores: Schema.Array(
      Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1.5 })),
    ).check(Schema.isMaxLength(128)),
  }),
  error: FeatureServiceError,
});

export const summaryReadToken = {
  id: 't3/conversation-summary-retrieval',
  version: '1',
  scope: 'project',
  target: 'node',
} as const;
const counts = Schema.Array(offset).check(Schema.isMaxLength(256));
export const summaryReadService = defineFeatureService({
  ...summaryReadToken,
  input: Schema.Union([
    Schema.Struct({
      operation: Schema.Literal('search'),
      weights: Schema.Array(Schema.Finite).check(Schema.isMaxLength(256)),
      averageChars: positive,
      documents: Schema.Array(Schema.Struct({ chars: offset, frequencies: counts })).check(
        Schema.isMaxLength(256),
      ),
    }),
    Schema.Struct({
      operation: Schema.Literal('expand'),
      lengths: Schema.Array(Schema.NullOr(offset)).check(Schema.isMaxLength(24)),
      budget: positive,
    }),
    Schema.Struct({
      operation: Schema.Literal('handoff'),
      groupSizes: counts,
      limit: positive,
    }),
  ]),
  output: Schema.Union([
    Schema.Struct({
      operation: Schema.Literal('search'),
      scores: Schema.Array(Schema.Finite).check(Schema.isMaxLength(256)),
    }),
    Schema.Struct({ operation: Schema.Literal('expand'), lengths: counts }),
    Schema.Struct({ operation: Schema.Literal('handoff'), groups: counts }),
  ]),
  error: FeatureServiceError,
});
