import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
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
  entries: Schema.Array(archiveEntry).check(Schema.isMaxLength(1024),
    Schema.makeFilter(rows => new Set(rows.map(row => row.runId)).size === rows.length)),
});
export type HistoryArchive = typeof historyArchive.Type;
