import {
  FeatureEvidenceError, type FeatureEvidence, type FeatureEvidenceKind, type FeatureEvidenceRecord,
} from '@t3tools/plugin-api/feature-evidence';
import * as Effect from 'effect/Effect';

type WholeRecord = {
  readonly id: string; readonly json: string; readonly characters: number; readonly recordRevision?: string;
};
// Delete this type and use FeatureEvidence['Service'] when T3_PIN_SHA includes ScriptedAlchemy/t3code#682.
type EvidenceSource = FeatureEvidence['Service'] & {
  readonly readRecords?: (query: {
    readonly kind: FeatureEvidenceKind; readonly ids: readonly string[]; readonly revision: string;
  }) => Effect.Effect<{
    readonly revision: string;
    readonly records: readonly WholeRecord[];
    readonly omitted: readonly { readonly id: string; readonly reason: 'not-found' | 'too-large' | 'budget' }[];
  }, FeatureEvidenceError>;
};

const maxBatchIds = 100;

export type RecordReader = {
  readonly kind: FeatureEvidenceKind;
  readonly revision: string;
  /** Names records that the caller is about to read. Nothing is read until `read` needs one of them. */
  readonly want: (ids: Iterable<string>) => void;
  /** The slice that the host's `readRecord` returns, whether or not the record came in a batch. */
  readonly read: (id: string, offset: number, limit: number) => Effect.Effect<FeatureEvidenceRecord, FeatureEvidenceError>;
};

/** Reads the records of one kind at one revision, in batches when the host has them. `follow` names the records to read after one. */
export function recordReader(
  source: EvidenceSource, kind: FeatureEvidenceKind, revision: string, follow?: (json: string) => readonly string[],
): RecordReader {
  const wanted = new Set<string>();
  const answers = new Map<string, { record: WholeRecord; points?: string[] } | 'not-found' | 'too-large'>();
  const want = (ids: Iterable<string>) => { for (const id of ids) if (!answers.has(id)) wanted.add(id); };
  const readBatch = Effect.fn('TraceDecay.readBatch')(function* (
    id: string, readRecords: NonNullable<EvidenceSource['readRecords']>,
  ) {
    // The host always answers the first ID. It can leave later ones for another call.
    const ids = [...new Set([id, ...wanted])].slice(0, maxBatchIds);
    const batch = yield* readRecords({ kind, ids, revision });
    if (batch.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
    const missing = new Set(ids);
    if (![...batch.records, ...batch.omitted].every(row => missing.delete(row.id)) || missing.size)
      return yield* new FeatureEvidenceError({ reason: 'internal' });
    for (const record of batch.records) answers.set(record.id, { record });
    for (const { id, reason } of batch.omitted) if (reason !== 'budget') answers.set(id, reason);
    for (const id of ids) if (answers.has(id)) wanted.delete(id);
    if (follow) for (const { json } of batch.records) want(follow(json));
    return answers.get(id) ?? (yield* new FeatureEvidenceError({ reason: 'internal' }));
  });
  return {
    kind, revision, want,
    read: Effect.fn('TraceDecay.readRecord')(function* (id, offset, limit) {
      const answer = source.readRecords ? answers.get(id) ?? (yield* readBatch(id, source.readRecords)) : 'too-large';
      if (answer === 'not-found') return yield* new FeatureEvidenceError({ reason: 'not-found' });
      if (answer === 'too-large') return yield* source.readRecord({ kind, id, revision, offset, limit });
      const { characters, recordRevision } = answer.record;
      answer.points ??= [...answer.record.json];
      const nextOffset = offset + limit < characters ? offset + limit : null;
      return {
        revision, encoding: 'orchestration-v2-json', characters, nextOffset,
        json: answer.points.slice(offset, offset + limit).join(''),
        completeness: nextOffset === null ? 'complete' : 'more',
        ...(recordRevision !== undefined && { recordRevision }),
      };
    }),
  };
}
