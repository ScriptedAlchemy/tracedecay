import { PLUGIN_OPERATION_MAX_BYTES } from '@t3tools/contracts';
import { defineFeatureService, FeatureServiceError, implementFeatureService } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { planMemory } from './recall/memory.ts';
import { recentGroups, scoreMatches, type SearchStatistics } from './lcm/read.ts';
import { planSummaries, type SummaryPlanInput } from './lcm/plan.ts';

export type BackgroundJobKind =
  | 'fact-extraction'
  | 'reflection'
  | 'skill-proposal'
  | 'history-search'
  | 'summary-rollup'
  | 'curation';

export type BackgroundExecutionMode = 'model-free' | 'host-provider' | 'unsupported';

export interface BackgroundJobInventoryEntry {
  readonly kind: BackgroundJobKind;
  readonly supported: boolean;
  readonly mode: BackgroundExecutionMode;
  readonly consumer: string;
  readonly reason: string;
}

const maxInventory = 32;

export const backgroundJobInventory: readonly BackgroundJobInventoryEntry[] = Object.freeze([
  Object.freeze({
    kind: 'fact-extraction',
    supported: false,
    mode: 'host-provider',
    consumer: 't3.schedule_task + decision context / decision-search',
    reason: 'Extraction prose and durable facts require a selected host model; this lane supplies only bounded planning and citation policy.',
  }),
  Object.freeze({
    kind: 'reflection',
    supported: false,
    mode: 'host-provider',
    consumer: 't3.schedule_task + decision-review domain task',
    reason: 'Reflection proposals require model output and exact citations; the existing review task already runs through a host provider.',
  }),
  Object.freeze({
    kind: 'skill-proposal',
    supported: false,
    mode: 'unsupported',
    consumer: 'No TD plugin/t3 consumer',
    reason: 'Managed skill writes belong to standalone automation and are outside the generic T3 plugin boundary.',
  }),
  Object.freeze({
    kind: 'history-search',
    supported: true,
    mode: 'model-free',
    consumer: 'summary-read search / hostedSummaryHistory',
    reason: 'BM25 statistics and bounded history reads require no model call.',
  }),
  Object.freeze({
    kind: 'summary-rollup',
    supported: true,
    mode: 'model-free',
    consumer: 'summary-plan + hosted summary finalization',
    reason: 'Range, leaf and rollup planning is deterministic; only prose generation needs a host provider.',
  }),
  Object.freeze({
    kind: 'curation',
    supported: true,
    mode: 'model-free',
    consumer: 'memory-plan curation + decision-curation reader',
    reason: 'Eligibility and ranking use feedback and citation counts only; model review remains an explicit task.',
  }),
]);

export const backgroundConsumerInventoryToken = {
  id: 't3/background-consumer-inventory', version: '1', scope: 'project', target: 'node',
} as const;

export const backgroundConsumerWiring = Object.freeze({
  services: Object.freeze(['background-consumer-inventory', 'background-consumer-plan'] as const),
  searchSourceLocalId: 'background-consumers',
  composerCodecLocalId: 'background-context',
  composerSchemaVersion: 1,
  pageId: 'tracedecay/workspace/squad',
} as const);

export const backgroundConsumerPlanToken = {
  id: 't3/background-consumer-plan', version: '1', scope: 'project', target: 'node',
} as const;

export const BackgroundInventoryInput = Schema.Struct({
  kinds: Schema.optionalKey(Schema.Array(Schema.Literals([
    'fact-extraction', 'reflection', 'skill-proposal', 'history-search', 'summary-rollup', 'curation',
  ])).check(Schema.isMaxLength(maxInventory))),
});

export const BackgroundInventoryOutput = Schema.Struct({
  jobs: Schema.Array(Schema.Struct({
    kind: Schema.Literals([
      'fact-extraction', 'reflection', 'skill-proposal', 'history-search', 'summary-rollup', 'curation',
    ]),
    supported: Schema.Boolean,
    mode: Schema.Literals(['model-free', 'host-provider', 'unsupported']),
    consumer: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
    reason: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(512)),
  })).check(Schema.isMaxLength(maxInventory)),
});

export function inventoryBackgroundJobs(input: { readonly kinds?: readonly BackgroundJobKind[] } = {}): BackgroundJobInventoryEntry[] {
  const requested = new Set(input.kinds ?? backgroundJobInventory.map(entry => entry.kind));
  return backgroundJobInventory.filter(entry => requested.has(entry.kind));
}

export const BackgroundPlanInput = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal('summary'),
    plan: Schema.Struct({
      ranges: Schema.Array(Schema.Struct({
        bytes: Schema.Int.check(Schema.isGreaterThan(0)),
        covered: Schema.Boolean,
        endsReply: Schema.Boolean,
        fragment: Schema.Boolean,
      })).check(Schema.isMaxLength(256)),
      rootDepths: Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).check(Schema.isMaxLength(256)),
      maxBytes: Schema.Int.check(Schema.isGreaterThan(0)),
      maxSources: Schema.Int.check(Schema.isGreaterThan(0)),
      fanIn: Schema.Int.check(Schema.isGreaterThan(1)),
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal('search'),
    search: Schema.Struct({
      weights: Schema.Array(Schema.Finite).check(Schema.isMaxLength(256)),
      averageChars: Schema.Int.check(Schema.isGreaterThan(0)),
      documents: Schema.Array(Schema.Struct({
        chars: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        frequencies: Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).check(Schema.isMaxLength(256)),
      })).check(Schema.isMaxLength(256)),
    }),
  }),
  Schema.Struct({
    operation: Schema.Literal('curation'),
    candidates: Schema.Array(Schema.Struct({
      protected: Schema.Boolean,
      verifiedSources: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      citedSources: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      helpful: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      unhelpful: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      irrelevant: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    })).check(Schema.isMaxLength(24)),
  }),
  Schema.Struct({
    operation: Schema.Literal('handoff'),
    groupSizes: Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).check(Schema.isMaxLength(24)),
    limit: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
]);

export type BackgroundPlanInputType = typeof BackgroundPlanInput.Type;
export type BackgroundPlanResult =
  | { readonly operation: 'summary'; readonly leaves: { start: number; end: number }[]; readonly rollups: number[] }
  | { readonly operation: 'search'; readonly scores: number[] }
  | { readonly operation: 'curation'; readonly decisions: { index: number; eligible: boolean }[] }
  | { readonly operation: 'handoff'; readonly groups: number[] };

export function planBackgroundConsumer(input: BackgroundPlanInputType): BackgroundPlanResult | undefined {
  switch (input.operation) {
    case 'summary': {
      const result = planSummaries(input.plan as SummaryPlanInput);
      return result ? { operation: 'summary', ...result } : undefined;
    }
    case 'search': {
      const scores = scoreMatches(input.search as SearchStatistics);
      return scores ? { operation: 'search', scores } : undefined;
    }
    case 'curation':
      return { operation: 'curation', decisions: planMemory({ operation: 'curation', candidates: input.candidates }) };
    case 'handoff':
      return { operation: 'handoff', groups: [...recentGroups(input.groupSizes, input.limit)] };
  }
}


export const backgroundConsumerInventoryService = defineFeatureService({
  ...backgroundConsumerInventoryToken,
  input: BackgroundInventoryInput,
  output: BackgroundInventoryOutput,
  error: FeatureServiceError,
});

export const backgroundConsumerPlanService = defineFeatureService({
  ...backgroundConsumerPlanToken,
  input: BackgroundPlanInput,
  output: Schema.Union([
    Schema.Struct({ operation: Schema.Literal('summary'), leaves: Schema.Array(Schema.Struct({ start: Schema.Int, end: Schema.Int })), rollups: Schema.Array(Schema.Int) }),
    Schema.Struct({ operation: Schema.Literal('search'), scores: Schema.Array(Schema.Finite) }),
    Schema.Struct({ operation: Schema.Literal('curation'), decisions: Schema.Array(Schema.Struct({ index: Schema.Int, eligible: Schema.Boolean })) }),
    Schema.Struct({ operation: Schema.Literal('handoff'), groups: Schema.Array(Schema.Int) }),
  ]),
  error: FeatureServiceError,
});

export const backgroundConsumerInventoryImplementation = implementFeatureService({
  localId: 'background-consumer-inventory',
  definition: backgroundConsumerInventoryService,
  acquire: Effect.succeed(Effect.fn('TraceDecay.inventoryBackgroundJobs')(function* (input: typeof BackgroundInventoryInput.Type) {
    return { jobs: inventoryBackgroundJobs(input) };
  })),
});

export const backgroundConsumerPlanImplementation = implementFeatureService({
  localId: 'background-consumer-plan',
  definition: backgroundConsumerPlanService,
  acquire: Effect.succeed(Effect.fn('TraceDecay.planBackgroundConsumerService')(function* (input: BackgroundPlanInputType) {
    const result = planBackgroundConsumer(input);
    if (!result) return yield* new FeatureServiceError({ reason: 'invalid-input' });
    if (Buffer.byteLength(JSON.stringify(result)) > PLUGIN_OPERATION_MAX_BYTES)
      return yield* new FeatureServiceError({ reason: 'invalid-input' });
    return result;
  })),
});
