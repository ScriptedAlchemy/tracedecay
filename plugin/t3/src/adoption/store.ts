import { createHash } from 'node:crypto';
import {
  FeatureProjectStorage,
  FeatureProjectStorageCommit,
  FeatureProjectStorageWriter,
  type FeatureProjectCollectionImplementation,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import {
  AdoptionError,
  AdoptionRecord,
  decodeAdoptionExport,
  decodeRecord,
  sameProject,
  validExport,
  type AdoptionExport,
  type AdoptionProject,
} from './schema.ts';

export { AdoptionError } from './schema.ts';

export const adoptionCollection = {
  declaration: { localId: 'project-adoption', schemaVersion: 1, minimumReaderVersion: 1, migrations: [] },
  schema: AdoptionRecord,
  migrations: [],
} satisfies FeatureProjectCollectionImplementation;

const collectionId = adoptionCollection.declaration.localId;
const recordKey = 'adoption';
const decodeCommit = Schema.decodeUnknownEffect(FeatureProjectStorageCommit);
const digestOf = (value: AdoptionExport) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const plan = (record: AdoptionRecord, expectedRevision: number) => decodeCommit({
  mutationId: `adoption.${record.digest}`,
  expectedRevision,
  changes: [{ type: 'put', key: recordKey, value: record }],
}).pipe(Effect.mapError(() => new AdoptionError({ reason: 'oversized' })));

const prepare = Effect.fn('TraceDecay.prepareAdoption')(function* (input: string) {
  const value = yield* decodeAdoptionExport(input);
  return { digest: digestOf(value), export: value } satisfies AdoptionRecord;
});

export const reviewAdoption = Effect.fn('TraceDecay.reviewAdoption')(function* (input: string) {
  const record = yield* prepare(input);
  const commit = yield* plan(record, 0);
  const { payload, source, target, revision } = record.export;
  return {
    type: payload.type,
    source,
    target,
    revision,
    digest: record.digest,
    counts: payload.type === 'snapshot' ? payload.counts : null,
    ...(payload.type === 'snapshot' && payload.fork && {
      fork: { sourceSha256: payload.fork.sourceSha256, counts: payload.fork.counts },
    }),
    commitBytes: Buffer.byteLength(JSON.stringify(commit)),
  };
});

const authorize = Effect.fn('TraceDecay.authorizeAdoption')(function* (target: AdoptionProject) {
  const { scope, principal, pluginId, consumerPluginId } = yield* FeatureServiceInvocation;
  if (scope.type === 'environment' || !('taskId' in principal) || consumerPluginId !== pluginId)
    return yield* new AdoptionError({ reason: 'unauthorized' });
  if (!sameProject(scope, target)) return yield* new AdoptionError({ reason: 'scope-mismatch' });
});

type Stored = { readonly collectionRevision: number; readonly record: AdoptionRecord };
const load = Effect.fn('TraceDecay.loadAdoption')(function* (target: AdoptionProject) {
  const storage = yield* FeatureProjectStorage;
  const { revision, records, complete } = yield* storage.list(collectionId, { limit: 2 });
  if (revision === 0 && complete && records.length === 0) return null;
  const [entry] = records;
  if (!complete || records.length !== 1 || entry?.key !== recordKey)
    return yield* new AdoptionError({ reason: 'occupied' });

  const record = yield* decodeRecord(entry.value).pipe(
    Effect.mapError(() => new AdoptionError({ reason: 'occupied' })),
  );
  if (
    (revision !== 1 && !(revision === 2 && record.export.payload.type === 'retraction')) ||
    !sameProject(record.export.target, target) ||
    !validExport(record.export) ||
    digestOf(record.export) !== record.digest
  ) return yield* new AdoptionError({ reason: 'occupied' });
  return { collectionRevision: revision, record } satisfies Stored;
});

function refusal(current: Stored, requested: AdoptionRecord): AdoptionError | undefined {
  const previous = current.record.export;
  const next = requested.export;
  if (!sameProject(previous.source, next.source)) return new AdoptionError({ reason: 'conflict' });
  if (previous.payload.type === 'retraction') return new AdoptionError({ reason: 'retracted' });
  if (next.payload.type !== 'retraction') return new AdoptionError({ reason: 'conflict' });
  if (next.revision <= previous.revision ||
      (next.payload.previousRevision !== undefined && next.payload.previousRevision !== previous.revision))
    return new AdoptionError({ reason: 'stale-retraction' });
  return undefined;
}

export const applyAdoption = Effect.fn('TraceDecay.applyAdoption')(function* (input: string, reviewedDigest: string) {
  const record = yield* prepare(input);
  if (record.digest !== reviewedDigest) return yield* new AdoptionError({ reason: 'review-changed' });
  const { target } = record.export;
  yield* authorize(target);
  const writer = yield* FeatureProjectStorageWriter;
  let replayed = true;

  // A retraction can lose its first CAS to the only possible intervening snapshot.
  for (let remaining = 2; ; remaining--) {
    const current = yield* load(target);
    if (current) {
      if (current.record.digest === record.digest)
        return { collectionRevision: current.collectionRevision, replayed };
      const error = refusal(current, record);
      if (error) return yield* error;
    }
    if (!current && record.export.payload.type === 'retraction' && record.export.payload.previousRevision !== undefined)
      return yield* new AdoptionError({ reason: 'stale-retraction' });
    if (remaining === 0) return yield* new AdoptionError({ reason: 'conflict' });
    const commit = yield* plan(record, current?.collectionRevision ?? 0);
    const result = yield* writer.commit(collectionId, commit).pipe(
      Effect.catchIf(error => error.reason === 'conflict', () => Effect.succeed(null)),
    );
    // A host receipt can replay an earlier commit after the record was retracted.
    replayed = result?.replayed ?? true;
  }
});

export const readAdoption = Effect.fn('TraceDecay.readAdoption')(function* (target: AdoptionProject) {
  yield* authorize(target);
  return yield* load(target);
});
