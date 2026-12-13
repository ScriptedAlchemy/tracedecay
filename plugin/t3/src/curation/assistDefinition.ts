import { ProviderInstanceId } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import {
  defineFeatureCommand, FeatureDomainIdentifier, type FeatureDomainDeclaration, type FeatureTaskDeclaration,
} from '@t3tools/plugin-api/feature-domain';
import * as Schema from 'effect/Schema';
import { Decision } from '../impact.ts';

function exact<Fields extends Schema.Struct.Fields>(fields: Fields) {
  const shape = Schema.Struct(fields);
  return Schema.StructWithRest(shape, [Schema.Record(Schema.String, Schema.Unknown)]).check(
    Schema.makeFilter(value => Object.keys(value).every(key => Object.hasOwn(fields, key)), {
      toJsonSchema: () => ({ propertyNames: { enum: Object.keys(fields) } }),
    }),
  ).pipe(Schema.decodeTo(shape));
}
const { path, worktree, digest, revision } = Decision.fields;
const selected = revision.check(Schema.isGreaterThan(0));
const binding = {
  path, worktree, digest, decisionRevision: selected, feedbackRevision: selected,
};
export const ReviewBinding = exact(binding);
const Model = exact({
  instanceId: ProviderInstanceId.check(Schema.isMaxLength(256)),
  model: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(256)),
});
const ReviewRequest = exact({ ...binding, modelSelection: Model });

const recommendation = {
  recommendation: Schema.Literals(['keep', 'revise', 'retire']),
  explanation: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(360)),
};
export const ReviewRecommendation = exact(recommendation);
export const ReviewJob = exact({ key: FeatureDomainIdentifier });
const settled = Schema.Literals(['cancelled', 'stale', 'unavailable']);
export const ReviewState = Schema.Union([
  Schema.Struct({ state: Schema.Literal('empty') }),
  Schema.Struct({
    state: Schema.Literal('pending'), binding: ReviewBinding, modelSelection: Model,
    key: FeatureDomainIdentifier, expiresAt: Schema.Int,
  }),
  Schema.Struct({ state: settled, binding: ReviewBinding }),
  Schema.Struct({
    state: Schema.Literal('ready'), binding: ReviewBinding, checkoutBinding: digest, ...recommendation,
  }),
]);

export const requestReview = defineFeatureCommand({
  localId: 'request-review', version: '1', input: ReviewRequest,
  output: Schema.Struct({ state: Schema.Literal('pending') }),
  error: Schema.Literals(['pending', 'unavailable']),
});
export const cancelReview = defineFeatureCommand({
  localId: 'cancel-review', version: '1', input: ReviewBinding,
  output: Schema.Struct({ state: Schema.Literal('cancelled') }), error: Schema.Literal('not-current'),
});

export const decisionReviewTask = {
  localId: 'review-decision', version: 1, lane: 'maintenance', resourceClass: 'generation',
  cancellation: 'thread', recovery: 'process-bound', maxAttempts: 1, timeoutMs: 30_000, retryDelayMs: 0,
} as const satisfies FeatureTaskDeclaration;

export const decisionReviewDomain = {
  localId: 'decision-review', stateVersion: 1, events: [], tasks: [decisionReviewTask],
  commands: [requestReview, cancelReview].map(({ localId, version }) => ({ localId, version })),
} as const satisfies FeatureDomainDeclaration;

export const readModelReview = defineFeatureOperation({
  localId: 'model-review', version: '1', scope: 'thread', access: 'read', input: ReviewBinding,
  output: Schema.Union([
    Schema.Struct({ state: Schema.Literals(['empty', 'pending', ...settled.literals]) }),
    Schema.Struct({ state: Schema.Literal('ready'), ...recommendation }),
  ]),
  error: Schema.Never,
});
