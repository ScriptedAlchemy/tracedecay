import {
  FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter, type FeatureProjectStoragePage,
  type FeatureProjectStorageRecord,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureProjectWorker } from '@t3tools/plugin-api/feature-project-workers';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { decisions } from '../impact.ts';
import { decisionKey } from '../impactHost.ts';
import { ReviewReceipt } from './assistDefinition.ts';
import { DecisionFeedback, decisionFeedbackCollection } from './definition.ts';
import { collectionId, receiptKey, storedReceipt, withoutAnswer } from './reviewReceipt.ts';

const pageSize = 64;
const pause = Effect.sleep('50 millis');
const invalid = () => new FeatureProjectStorageError({ reason: 'invalid-record' });
const decodeVote = Schema.decodeUnknownEffect(DecisionFeedback);
const isConflict = (error: FeatureProjectStorageError) => error.reason === 'conflict';
const isInvalid = (error: FeatureProjectStorageError) => error.reason === 'invalid-record';
const decodeReceipt = Schema.decodeUnknownEffect(ReviewReceipt);

// T3 ends a listing when its collection changes. Continue after the last key read.
const eachPage = Effect.fn('TraceDecay.eachStoredPage')(function* <E, R>(
  id: string, visit: (records: readonly FeatureProjectStorageRecord[]) => Effect.Effect<boolean, E, R>,
) {
  const storage = yield* FeatureProjectStorage;
  let cursor: FeatureProjectStoragePage['nextCursor'];
  while (true) {
    const after = cursor;
    const page: FeatureProjectStoragePage = yield* storage.list(id, { limit: pageSize, ...(after && { cursor: after }) }).pipe(
      Effect.catchIf(error => after !== undefined && isConflict(error), () => storage.read(id, after!.afterKey).pipe(
        Effect.flatMap(({ revision }) => storage.list(id, { limit: pageSize, cursor: { ...after!, revision } })))));
    if (!(yield* visit(page.records)) || page.complete) return;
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
    for (const { key, value } of records)
      if ((yield* decodeReceipt(value).pipe(Effect.catch(() => skip)))?.checkpoint) answers.add(key);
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
    for (const { key, value } of votes) {
      const vote = yield* decodeVote(value).pipe(Effect.catch(() => skip));
      if (!vote) continue;
      const answer = receiptKey(vote);
      if (!answers.has(answer) || key !== decisionKey(vote.path, vote.decisionRevision)) continue;
      // An unreadable decision still exists.
      const decision = yield* storage.read(decisions.localId, key).pipe(Effect.catchIf(isInvalid, () => skip));
      // Saving a decision advances its collection to that revision, and no revision is reused.
      // A missing decision at or below the current revision was therefore saved and retracted.
      if (!decision || decision.record !== null || vote.decisionRevision > decision.revision) continue;
      yield* clear(answer);
      answers.delete(answer);
    }
    return answers.size > 0;
  }));
  return unreadable;
});
