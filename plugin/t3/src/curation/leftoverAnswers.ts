import {
  FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter, type FeatureProjectStoragePage,
  type FeatureProjectStorageRecord,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureProjectWorker } from '@t3tools/plugin-api/feature-project-workers';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { decisions } from '../impact.ts';
import { decisionKey } from '../impactHost.ts';
import { DecisionFeedback, decisionFeedbackCollection } from './definition.ts';
import { blankAnswer, collectionId, receiptKey, storedReceipt } from './reviewReceipt.ts';

const pageSize = 64;
const pause = Effect.sleep('50 millis');
const invalid = () => new FeatureProjectStorageError({ reason: 'invalid-record' });
const decodeVote = Schema.decodeUnknownEffect(DecisionFeedback);
const isConflict = (error: FeatureProjectStorageError) => error.reason === 'conflict';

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
 * An answer that no vote of a retracted decision derives is left alone.
 */
export const clearLeftoverAnswers = Effect.gen(function* () {
  const { generation } = yield* FeatureProjectWorker;
  const storage = yield* FeatureProjectStorage;
  const writer = yield* FeatureProjectStorageWriter;
  const receiptAt = (key: string) => storedReceipt(
    (id, record) => storage.read(id, record).pipe(Effect.mapError(() => 'unavailable' as const)), key,
  ).pipe(Effect.mapError(() => new FeatureProjectStorageError({ reason: 'unavailable' })));

  const answers = new Set<string>();
  yield* eachPage(collectionId, records => Effect.sync(() => {
    for (const { key, value } of records)
      if (value !== null && typeof value === 'object' && 'checkpoint' in value) answers.add(key);
    return true;
  }));
  if (!answers.size) return;

  // T3 keeps replaced bytes in its database file. Overwrite the answer at its own
  // length first, so shortening the record afterwards frees only filler.
  const clear = (key: string) => Effect.gen(function* () {
    while (true) {
      const { revision, receipt } = yield* receiptAt(key);
      if (receipt?.outcome !== 'completed' || !receipt.checkpoint) return;
      const { attempt } = receipt;
      const checkpoint = blankAnswer(receipt.checkpoint);
      const blank = JSON.stringify(checkpoint) === JSON.stringify(receipt.checkpoint);
      yield* writer.commit(collectionId, {
        mutationId: `${generation}.leftover.${revision}`, expectedRevision: revision,
        changes: [{ type: 'put', key, value: { attempt, outcome: 'completed', ...(!blank && { checkpoint }) } }],
      });
    }
  }).pipe(Effect.retry({ times: 3, while: isConflict }));

  yield* eachPage(decisionFeedbackCollection.localId, Effect.fn('TraceDecay.clearRetractedAnswers')(function* (votes) {
    for (const { key, value } of votes) {
      const vote = yield* decodeVote(value).pipe(Effect.mapError(invalid));
      const answer = receiptKey(vote);
      if (!answers.has(answer) || key !== decisionKey(vote.path, vote.decisionRevision)) continue;
      const decision = yield* storage.read(decisions.localId, key);
      // Saving a decision advances its collection to that revision, and no revision is reused.
      // A missing decision at or below the current revision was therefore saved and retracted.
      if (decision.record !== null || vote.decisionRevision > decision.revision) continue;
      yield* clear(answer);
      answers.delete(answer);
    }
    return answers.size > 0;
  }));
});
