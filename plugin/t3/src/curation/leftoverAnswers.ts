import {
  FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter, type FeatureProjectStorageScanEntry,
  type FeatureProjectStorageScanPage,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureProjectWorker } from '@t3tools/plugin-api/feature-project-workers';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { decisions } from '../impact.ts';
import { decisionKey } from '../impactHost.ts';
import { decisionReviewReceiptCollection, ReviewReceipt } from './assistDefinition.ts';
import { DecisionFeedback, decisionFeedbackCollection } from './definition.ts';
import { collectionId, receiptKey, storedReceipt, withoutAnswer } from './reviewReceipt.ts';

const pageSize = 64;
const pause = Effect.sleep('50 millis');
const invalid = () => new FeatureProjectStorageError({ reason: 'invalid-record' });
const decodeVote = Schema.decodeUnknownEffect(DecisionFeedback);
const isConflict = (error: FeatureProjectStorageError) => error.reason === 'conflict';
const decodeReceipt = Schema.decodeUnknownEffect(ReviewReceipt);

// T3 ends a listing when its collection changes. Continue after the last key read.
const eachPage = Effect.fn('TraceDecay.eachStoredPage')(function* <E, R>(
  id: string, visit: (records: readonly FeatureProjectStorageScanEntry[]) => Effect.Effect<boolean, E, R>,
) {
  const storage = yield* FeatureProjectStorage;
  let cursor: FeatureProjectStorageScanPage['nextCursor'];
  while (true) {
    const after = cursor;
    const page: FeatureProjectStorageScanPage = yield* storage.scan(id, { limit: pageSize, ...(after && { cursor: after }) }).pipe(
      Effect.catchIf(error => after !== undefined && isConflict(error), () => storage.scan(id, { limit: 1 }).pipe(
        Effect.flatMap(({ revision }) => storage.scan(id, { limit: pageSize, cursor: { ...after!, revision } })))));
    if (!(yield* visit(page.entries)) || page.complete) return;
    if (!page.nextCursor || page.nextCursor.afterKey === cursor?.afterKey) return yield* invalid();
    cursor = page.nextCursor;
    yield* pause;
  }
});

/**
 * Releases before the retraction cleanup could leave a review's answer in its receipt after the
 * decision was retracted. A cleared receipt is its own progress record, so this needs no other
 * state: an interrupted run starts again and finds only what is left.
 *
 * A receipt's key is a digest that does not name its decision, but the decision's vote derives it.
 * An answer that no vote of a retracted decision derives is left alone. Returns how many records
 * could not be read and were skipped.
 *
 * A run has no page limit. The pause after each page keeps it in the background: with 20,000 votes
 * it took 20 seconds and a fifth of one core, and project reads stayed at a few milliseconds.
 */
export const clearLeftoverAnswers = Effect.gen(function* () {
  const { generation } = yield* FeatureProjectWorker;
  const storage = yield* FeatureProjectStorage;
  const writer = yield* FeatureProjectStorageWriter;
  let unreadable = 0;
  const skip = Effect.sync(() => { unreadable++; return null; });

  const answers = new Set<string>();
  yield* eachPage(collectionId, Effect.fn('TraceDecay.findSavedAnswers')(function* (records) {
    for (const entry of records) {
      if (entry.type === 'unreadable' || entry.schemaVersion !== decisionReviewReceiptCollection.schemaVersion ||
        !/^[a-f0-9]{64}$/.test(entry.key)) { yield* skip; continue; }
      if ((yield* decodeReceipt(entry.value).pipe(Effect.catch(() => skip)))?.checkpoint) answers.add(entry.key);
    }
    return true;
  }));
  if (!answers.size) return unreadable;

  const clear = (key: string) => Effect.gen(function* () {
    const { revision, receipt } = yield* storedReceipt(
      (id, record) => storage.read(id, record).pipe(Effect.mapError(() => 'unavailable' as const)), key,
    ).pipe(Effect.mapError(() => new FeatureProjectStorageError({ reason: 'unavailable' })));
    if (!receipt?.checkpoint) return;
    yield* writer.commit(collectionId, {
      mutationId: `${generation}.leftover.${revision}`, expectedRevision: revision,
      changes: [{ type: 'put', key, value: withoutAnswer(receipt) }],
    });
  }).pipe(Effect.retry({ times: 3, while: isConflict }));

  yield* eachPage(decisionFeedbackCollection.localId, Effect.fn('TraceDecay.clearRetractedAnswers')(function* (votes) {
    for (const entry of votes) {
      if (entry.type === 'unreadable' || entry.schemaVersion !== decisionFeedbackCollection.schemaVersion) { yield* skip; continue; }
      const vote = yield* decodeVote(entry.value).pipe(Effect.catch(() => skip));
      if (!vote) continue;
      const { key } = entry;
      if (key !== decisionKey(vote.path, vote.decisionRevision)) { yield* skip; continue; }
      const answer = receiptKey(vote);
      if (!answers.has(answer)) continue;
      // The exact key sorts before any longer key with this prefix. An unreadable decision still occupies its key.
      const { revision, entries: [decision] } = yield* storage.scan(decisions.localId, { prefix: key, limit: 1 });
      if (decision?.key === key) {
        if (decision.type === 'unreadable') yield* skip;
        continue;
      }
      // Saving a decision advances its collection to that revision, and no revision is reused.
      if (vote.decisionRevision > revision) continue;
      yield* clear(answer);
      answers.delete(answer);
    }
    return answers.size > 0;
  }));
  return unreadable;
});
