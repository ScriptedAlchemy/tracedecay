import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { jsonDigest } from './core/digest.ts';
import {
  captureCursor, conversationDigest, conversationId, conversationSession, decodeBody,
} from './lcm/standaloneConversation.ts';

const evidenceGap = Schema.Literals(['source-unavailable', 'source-truncated', 'source-withheld']);
const evidenceGapBody = Schema.Struct({ previous: Schema.NullOr(conversationDigest), gap: evidenceGap });
export const captureGapRequest = Schema.Struct({
  ...conversationSession, operation: Schema.Literal('capture-gap'), runId: conversationId,
  revision: Schema.NullOr(conversationDigest), consentRevision: conversationDigest, cursor: captureCursor, gap: evidenceGap,
});

const decodeGap = Schema.decodeUnknownEffect(Schema.fromJsonString(evidenceGapBody), { onExcessProperty: 'error' });
export const decodeHistoryBody = (record: string) => Effect.catch(decodeBody(record), () => decodeGap(record));
export type EvidenceGapBody = typeof evidenceGapBody.Type;

// The archive encodes exchange JSON inside the record string.
export const conversationFrameBytes = 262_144;
export const archiveEntry = Schema.Struct({
  runId: conversationId, revision: conversationDigest,
  record: Schema.NullOr(Schema.String.check(Schema.isMaxLength(conversationFrameBytes))),
});
export const historyArchive = Schema.Struct({
  version: Schema.Literal(1), scope: conversationDigest,
  scopeErased: Schema.optionalKey(Schema.Literal(true)),
  previousPage: Schema.optionalKey(conversationDigest),
  remaining: Schema.optionalKey(conversationDigest),
  entries: Schema.Array(archiveEntry).check(Schema.isMaxLength(1024),
    Schema.makeFilter(rows => new Set(rows.map(row => row.runId)).size === rows.length)),
}).check(Schema.makeFilter(page =>
  (page.remaining === undefined || page.scopeErased === true) &&
  (page.entries.length > 0 || (!page.previousPage && !page.remaining))));
export type HistoryArchive = typeof historyArchive.Type;

// Only revisions and deletion status enter the transfer receipt. Never retain
// serialized evidence or consent as part of a resume checkpoint.
export const pageReceipt = (page: HistoryArchive) => jsonDigest([
  page.scope, page.scopeErased, page.previousPage, page.remaining,
  page.entries.map(entry => [entry.runId, entry.revision, entry.record === null]),
]);

// Walk backwards so a committed page can authorize precisely the remaining
// post-erasure rows without retaining another copy of the history.
export const prependRevision = (runId: string, revision: string, deleted: boolean, tail: string) =>
  jsonDigest([runId, revision, deleted, tail]);
export const remainingReceipt = (page: HistoryArchive) => page.entries.reduceRight(
  (tail, entry) => prependRevision(entry.runId, entry.revision, entry.record === null, tail),
  page.remaining ?? jsonDigest([page.scope, true]),
);
