import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { defineFeatureCommand } from '@t3tools/plugin-api/feature-domain';
import { FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Schema from 'effect/Schema';
import { Decision, FeedbackVerdict, ImpactResult } from '../core/impact.ts';
import { checkoutRepositoryId } from '../schema.ts';
import { strictStruct } from '../strictStruct.ts';

const { path, worktree, digest, revision } = Decision.fields;
const binding = { path, worktree, digest };
const decisionRevision = revision.check(Schema.isGreaterThan(0));
const feedback = { decisionRevision, verdict: Schema.NullOr(FeedbackVerdict) };
const receipt = Schema.Struct({ ...feedback, feedbackRevision: decisionRevision });
// `repository` is the ID impact read the decision's file from. It routes validation only and is never saved.
const command = Schema.Struct({
  ...binding, ...feedback, feedbackRevision: revision.check(Schema.isLessThan(Number.MAX_SAFE_INTEGER)),
  repository: Schema.optionalKey(checkoutRepositoryId),
});
const review = Schema.Struct({ ...binding, projectRevision: Schema.optionalKey(revision) });
export const maxFeedbackRows = 4;

export const DecisionFeedback = strictStruct({ ...binding, ...receipt.fields });
export const decisionFeedbackCollection = {
  localId: 'decision-feedback', schemaVersion: 1, minimumReaderVersion: 1, migrations: [],
} as const;

export const recordDecisionFeedback = defineFeatureCommand({
  localId: 'decision-feedback', version: '1',
  input: Schema.StructWithRest(command, [Schema.Record(Schema.String, Schema.Unknown)]).check(
    Schema.makeFilter(value => Object.keys(value).every(key => Object.hasOwn(command.fields, key))),
  ),
  output: receipt, error: Schema.Never,
});
export const decisionCurationDomain = {
  localId: 'decision-curation', stateVersion: 1, events: [], tasks: [],
  commands: [{ localId: recordDecisionFeedback.localId, version: recordDecisionFeedback.version }],
} as const;

export const readDecisionCuration = defineFeatureOperation({
  localId: 'decision-curation', version: '1', scope: 'thread', access: 'read',
  input: Schema.StructWithRest(review, [Schema.Record(Schema.String, Schema.Unknown)]).check(
    Schema.makeFilter(value => Object.keys(value).every(key => Object.hasOwn(review.fields, key))),
  ),
  output: Schema.Union([
    Schema.Struct({ state: Schema.Literals(['unavailable', 'stale']) }),
    Schema.Struct({
      state: Schema.Literal('ready'), feedbackRevision: revision, more: Schema.Boolean,
      matches: Schema.optionalKey(ImpactResult.fields.decisions.check(Schema.isMaxLength(maxFeedbackRows))),
      feedback: Schema.Array(Schema.Struct(feedback)).check(Schema.isMaxLength(maxFeedbackRows)),
      review: Schema.Array(Schema.Struct({ decisionRevision, verdict: Schema.Literal('unhelpful') }))
        .check(Schema.isMaxLength(maxFeedbackRows)),
    }),
  ]),
  error: FeatureProjectStorageError,
});
