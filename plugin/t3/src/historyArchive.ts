import * as Schema from 'effect/Schema';
import { conversationDigest, conversationId } from './lcm/standaloneConversation.ts';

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
