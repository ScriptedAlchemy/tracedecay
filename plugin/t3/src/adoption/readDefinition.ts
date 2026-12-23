import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Schema from 'effect/Schema';
import { evidenceId, forkHistoryEvent, forkVerdict, summaryPosition } from './schema.ts';

const Id = Schema.String.check(Schema.isPattern(/^[^\s\p{Cc}]{1,256}$/u));
const validId = Schema.is(Id);
const recallPrefix = 'tracedecay recall-adopted ';
export const adoptedRecallCommand = (factId: string) => recallPrefix + factId;
export const adoptedRecallId = (text: string) => {
  const id = text.startsWith(recallPrefix) ? text.slice(recallPrefix.length) : '';
  return validId(id) ? id : undefined;
};
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const Revision = Count.check(Schema.isGreaterThan(0));
const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const Range = Schema.Struct({ start: Count, end: Count, total: Count });
const MessageReference = Schema.Struct({ kind: Schema.Literal('message'), threadId: Id, messageId: evidenceId,
  runId: Schema.optionalKey(evidenceId), digest: Digest });
export const adoptedPageLimit = 64;

/** Identity of the reviewed snapshot and handoff a page was read from. */
const Adoption = Schema.Struct({
  digest: Digest,
  handoffDigest: Digest,
  source: Schema.Struct({ environmentId: Id, projectId: Id }),
  revision: Revision,
  collectionRevision: Revision,
});
const closed = [
  Schema.Struct({ state: Schema.Literal('unavailable') }),
  Schema.Struct({ state: Schema.Literal('stale') }),
  Schema.Struct({ state: Schema.Literal('retracted'), revision: Revision, digest: Digest, collectionRevision: Revision }),
] as const;
// A continuation repeats the digest of the page it follows; a changed snapshot reads stale.
const page = { offset: Schema.optionalKey(Count), digest: Schema.optionalKey(Digest) };

const History = Schema.Struct({
  sequence: Revision, revision: Revision, event: forkHistoryEvent, actorKind: Id,
  contentDigest: Schema.NullOr(Digest), content: Schema.NullOr(Schema.String),
  sources: Schema.Array(Schema.Union([MessageReference, Schema.Struct({ kind: Schema.Literal('user') })])),
  trustBefore: Schema.NullOr(Schema.Finite), trustAfter: Schema.Finite, helpful: Schema.NullOr(Schema.Boolean),
  relatedFactId: Schema.NullOr(Id), createdAt: Schema.String, reason: Schema.NullOr(Schema.String),
  reviewedFactIds: Schema.Array(Id),
});
const lineage = {
  supersedes: Schema.NullOr(Id), supersededBy: Schema.NullOr(Id), verdict: Schema.NullOr(forkVerdict),
  history: Schema.Array(History),
};
export const AdoptedFact = Schema.Union([
  Schema.Struct({ status: Schema.Literal('saved'), id: Id, revision: Revision, content: Schema.String,
    sources: Schema.Array(MessageReference), userSourcePositions: Schema.Array(Count), ...lineage }),
  Schema.Struct({ status: Schema.Literal('forgotten'), id: Id, revision: Revision, ...lineage }),
]);
export type AdoptedFact = typeof AdoptedFact.Type;

export const adoptedRecallLimit = 10;
const Recall = Schema.Union([
  Schema.Struct({
    query: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(256)),
    limit: Revision.check(Schema.isLessThanOrEqualTo(adoptedRecallLimit)),
    index: Schema.optionalKey(Schema.Never), digest: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({ index: Count, digest: Digest, query: Schema.optionalKey(Schema.Never), limit: Schema.optionalKey(Schema.Never) }),
]);
const Match = Schema.Struct({ index: Count, id: Id, revision: Revision });
export type AdoptedMatch = typeof Match.Type;

/** History pages are archival. Explicit palette recall verifies the current
 * citations and returns only identifiers until a match is opened. */
export const readAdoptedDecisions = defineFeatureOperation({
  localId: 'adopted-decisions', version: '1', scope: 'thread', access: 'read',
  input: Schema.Struct({ ...page, recall: Schema.optionalKey(Recall) }).check(
    Schema.makeFilter(input => !input.recall || (input.offset === undefined && input.digest === undefined))),
  output: Schema.Union([
    ...closed,
    Schema.Struct({ state: Schema.Literal('matches'), adoption: Adoption,
      matches: Schema.Array(Match).check(Schema.isMaxLength(adoptedRecallLimit)) }),
    Schema.Struct({ state: Schema.Literal('recalled'), adoption: Adoption, evidenceRevision: Schema.String,
      ...Match.fields, content: Schema.String.check(Schema.isNonEmpty()), sources: Schema.NonEmptyArray(MessageReference) }),
    Schema.Struct({ state: Schema.Literal('ready'), adoption: Adoption,
      facts: Schema.Array(AdoptedFact).check(Schema.isMaxLength(adoptedPageLimit)), next: Schema.NullOr(Count) }),
  ]),
  error: FeatureProjectStorageError,
});

const SummarySource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('message'), messageId: evidenceId, runId: Schema.optionalKey(evidenceId), digest: Digest,
    range: Schema.optionalKey(Range) }),
  Schema.Struct({ kind: Schema.Literal('turn_item'), itemId: evidenceId, digest: Digest, range: Schema.optionalKey(Range) }),
  Schema.Struct({ kind: Schema.Literal('summary'), summaryId: Id }),
]);
export const AdoptedSummary = Schema.Struct({
  id: Id, position: summaryPosition, scrubbed: Schema.Boolean,
  sources: Schema.Array(SummarySource),
  citations: Schema.optionalKey(Schema.Array(Schema.Array(Schema.String))),
});
export type AdoptedSummary = typeof AdoptedSummary.Type;

/**
 * Cited summary history owned by the invoking thread. A summary ID verifies
 * its ordered references against this thread's canonical evidence.
 */
export const readAdoptedSummaries = defineFeatureOperation({
  localId: 'adopted-summaries', version: '1', scope: 'thread', access: 'read',
  input: Schema.Union([Schema.Struct({ ...page, summaryId: Schema.optionalKey(Schema.Never) }), Schema.Struct({
    summaryId: Id, offset: Schema.optionalKey(Schema.Never), digest: Schema.optionalKey(Schema.Never),
  })]),
  output: Schema.Union([
    ...closed,
    Schema.Struct({ state: Schema.Literal('ready'), adoption: Adoption,
      summaries: Schema.Array(AdoptedSummary).check(Schema.isMaxLength(adoptedPageLimit)), next: Schema.NullOr(Count) }),
    Schema.Struct({ state: Schema.Literal('verified'), summaryId: Id, revision: Revision, digest: Digest,
      evidenceRevision: Schema.String, sources: Schema.Array(Schema.Struct({
        messageId: Schema.optionalKey(evidenceId), itemId: Schema.optionalKey(evidenceId), digest: Digest,
        range: Schema.optionalKey(Range),
      })) }),
    Schema.Struct({ state: Schema.Literal('refused'), reason: Schema.Literals(['not-found', 'evidence-unavailable']) }),
  ]),
  error: FeatureProjectStorageError,
});
