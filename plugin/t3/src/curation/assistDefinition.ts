import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import {
  defineFeatureCommand, FeatureDomainIdentifier, type FeatureDomainDeclaration, type FeatureTaskDeclaration,
} from '@t3tools/plugin-api/feature-domain';
import type { FeatureProjectCollectionDeclaration } from '@t3tools/plugin-api/feature-project-storage';
import * as Schema from 'effect/Schema';
import { generationRefusals, generatorFields, Model, providerFields } from '../generationModel.ts';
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
const confirmation = { confirmUncertainAttempt: Schema.optionalKey(FeatureDomainIdentifier) };
const ReviewRequest = exact({ ...binding, ...confirmation, modelSelection: Model });

const recommendation = {
  recommendation: Schema.Literals(['keep', 'revise', 'retire']),
  explanation: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(360)),
};
export const ReviewRecommendation = exact(recommendation);
export const ReviewProviderOutput = Schema.Struct(recommendation);
// Filler that keeps a receipt at the length it had with its answer. Earlier releases ignore it.
const cleared = Schema.optionalKey(Schema.String);
export const ReviewReceipt = Schema.Union([
  Schema.Struct({
    attempt: FeatureDomainIdentifier, outcome: Schema.Literals(['dispatched', 'not-dispatched']),
    checkpoint: Schema.optionalKey(Schema.Never), cleared,
  }),
  Schema.Struct({
    attempt: FeatureDomainIdentifier, outcome: Schema.Literal('completed'), cleared,
    checkpoint: Schema.optionalKey(Schema.Struct({ binding: digest, output: ReviewRecommendation })),
  }),
]);
const reviewCheckpoints = {
  id: 'review-checkpoints', fromVersion: 1, toVersion: 2,
  checksum: '359e2cfaa1b1f94ed928fa1d14024ab7ae078e8dcbce16b2b18ec61838d90459',
} as const;
export const decisionReviewReceiptCollection = {
  localId: 'decision-review-receipts', schemaVersion: 2, minimumReaderVersion: 2, migrations: [reviewCheckpoints],
} as const satisfies FeatureProjectCollectionDeclaration;
// Each job names its attempt's receipt. Stop, a later request or a retraction can replace the binding first.
export const ReviewJob = exact({ key: FeatureDomainIdentifier, receipt: Schema.optionalKey(digest) });
const settled = Schema.Literals(['cancelled', 'stale', 'unavailable']);
const pending = {
  state: Schema.Literal('pending'), binding: ReviewBinding, key: FeatureDomainIdentifier, expiresAt: Schema.Int,
  ...confirmation,
  recordsDispatch: Schema.optionalKey(Schema.Literal(true)),
};
export const ReviewState = Schema.Union([
  Schema.Struct({ state: Schema.Literal('empty') }),
  Schema.Struct({ ...pending, ...providerFields }),
  Schema.Struct({ ...pending, ...generatorFields }),
  Schema.Struct({
    state: settled, binding: ReviewBinding, key: Schema.optionalKey(FeatureDomainIdentifier),
    selectionUnavailable: Schema.optionalKey(Schema.Literal(true)),
    refusal: Schema.optionalKey(Schema.Literals(generationRefusals)),
  }),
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
  localId: 'review-decision', version: 2, lane: 'maintenance', resourceClass: 'generation',
  cancellation: 'thread', recovery: 'replay-safe', maxAttempts: 3, timeoutMs: 30_000, retryDelayMs: 0,
} as const satisfies FeatureTaskDeclaration;

export const decisionReviewDomain = {
  localId: 'decision-review', stateVersion: 1, events: [], tasks: [decisionReviewTask],
  commands: [requestReview, cancelReview].map(({ localId, version }) => ({ localId, version })),
} as const satisfies FeatureDomainDeclaration;

export const readModelReview = defineFeatureOperation({
  localId: 'model-review', version: '1', scope: 'thread', access: 'read', input: ReviewBinding,
  output: Schema.Union([
    Schema.Struct({ state: Schema.Literals(['empty', 'pending', 'no-recommendation', 'selection-unavailable', 'stale', 'unavailable']) }),
    Schema.Struct({ state: Schema.Literal('cancelled'), beforeDispatch: Schema.optionalKey(Schema.Literal(true)) }),
    Schema.Struct({ state: Schema.Literal('refused'), reason: Schema.Literals(generationRefusals) }),
    Schema.Struct({ state: Schema.Literal('uncertain'), attempt: FeatureDomainIdentifier }),
    Schema.Struct({ state: Schema.Literal('ready'), ...recommendation }),
  ]),
  error: Schema.Never,
});
