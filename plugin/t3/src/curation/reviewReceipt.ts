import { createHash } from 'node:crypto';
import type { FeatureProjectStorageRecord, FeatureProjectStorageWrite } from '@t3tools/plugin-api/feature-project-storage';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { decisionReviewReceiptCollection, ReviewBinding, ReviewReceipt } from './assistDefinition.ts';

export type Receipt = typeof ReviewReceipt.Type;
type Row = { readonly revision: number; readonly record: FeatureProjectStorageRecord | null };

const unavailable = 'unavailable' as const;
const decodeReceipt = Schema.decodeUnknownEffect(ReviewReceipt);
export const collectionId = decisionReviewReceiptCollection.localId;

// One receipt per reviewed decision revision. Its fields come from the decision record.
export const receiptKey = (binding: Pick<typeof ReviewBinding.Type, 'path' | 'worktree' | 'digest' | 'decisionRevision'>) =>
  createHash('sha256').update(JSON.stringify([
    binding.path, binding.worktree, binding.digest, binding.decisionRevision,
  ])).digest('hex');

export const storedReceipt = Effect.fn('TraceDecay.readReviewReceipt')(function* <R>(
  read: (id: string, key: string) => Effect.Effect<Row, typeof unavailable, R>, key: string,
) {
  const row = yield* read(collectionId, key);
  if (row.record === null) return { revision: row.revision, receipt: null };
  if (row.record.key !== key || row.record.schemaVersion !== decisionReviewReceiptCollection.schemaVersion)
    return yield* Effect.fail(unavailable);
  const receipt = yield* decodeReceipt(row.record.value).pipe(Effect.mapError(() => unavailable));
  return { revision: row.revision, receipt };
});

// The recommendation is temporary. Replace exactly this stored receipt with its payload-free outcome.
export const clearCheckpoint = (expectedRevision: number, key: string, receipt: Receipt): FeatureProjectStorageWrite => ({
  collectionId, mutationId: 'settle-review', expectedRevision,
  expectedRecord: { key, schemaVersion: decisionReviewReceiptCollection.schemaVersion, value: receipt },
  changes: [{ type: 'put', key, value: { attempt: receipt.attempt, outcome: 'completed' } }],
});
