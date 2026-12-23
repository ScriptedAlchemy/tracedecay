import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import type { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import { FeatureProjectStorage, FeatureProjectStorageCommit, type FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { maxAdoptionBytes } from './limits.ts';
import {
  AdoptionError, AdoptionRecord, decodeRecord, maxIdentityPairs, preservedHandoff, sameProject, type AdoptionProject,
} from './schema.ts';

// Four base64 parts plus the manifest fit one 256 KiB host commit. Only the
// manifest changes at handoff, so an interrupted handoff cannot expose a prefix.
const rawPartSize = 44_000;
const partSize = 60_000;
const batch = 4;
const maxParts = Math.ceil(maxAdoptionBytes / rawPartSize);
const digest = AdoptionRecord.fields.digest;
const { source, target, revision } = AdoptionRecord.fields.export.members[0].fields;
const Manifest = Schema.Struct({
  format: Schema.Literal('gzip'), source, target, revision, digest,
  parts: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxParts })),
  handoffDigest: Schema.optionalKey(digest),
});
type Manifest = typeof Manifest.Type;
const Part = Schema.String.check(Schema.isMaxLength(partSize), Schema.isNonEmpty());
const Withdrawn = Schema.Struct({ clearedRevision: revision, record: AdoptionRecord });
export const storageEntry = Schema.Union([AdoptionRecord, Manifest, Part, Withdrawn]);
const decodeEntry = Schema.decodeUnknownEffect(storageEntry, { onExcessProperty: 'error' });
const decodeCommit = Schema.decodeUnknownEffect(FeatureProjectStorageCommit);
const compress = promisify(gzip);
const decompress = promisify(gunzip);
const occupied = () => new AdoptionError({ reason: 'occupied' });
const oversized = () => new AdoptionError({ reason: 'oversized' });
const key = 'adoption';
const partKey = (index: number) => key + '.' + String(index).padStart(5, '0');
const put = (value: typeof storageEntry.Type, name = key) => ({ type: 'put', key: name, value } as const);
const commit = (mutationId: string, expectedRevision: number, changes: readonly unknown[]) =>
  decodeCommit({ mutationId, expectedRevision, changes }).pipe(Effect.mapError(oversized));

export const snapshotPlan = Effect.fn('TraceDecay.adoptionSnapshotPlan')(function* (record: AdoptionRecord) {
  const mutation = 'adoption.' + record.digest;
  const handoff = preservedHandoff(record);
  if (handoff && handoff.mapping.threads.length > maxIdentityPairs) return yield* oversized();
  const size = Buffer.byteLength(JSON.stringify(record));
  if (!handoff || size + Buffer.byteLength(JSON.stringify(handoff)) + 128 <= 65_536)
    return { commits: [yield* commit(mutation, 0, [put(record)])], parts: [] as Buffer[] };

  // Split before compression. Resume compares the approved bytes even if a
  // different zlib build encodes the exact same snapshot differently.
  const json = Buffer.from(JSON.stringify(record.export));
  if (json.length > maxAdoptionBytes) return yield* oversized();
  const parts: Buffer[] = [];
  for (let start = 0; start < json.length; start += rawPartSize)
    parts.push(json.subarray(start, start + rawPartSize));
  const encoded = yield* Effect.forEach(parts, part => Effect.tryPromise({
    try: async () => (await compress(part, { level: 1 })).toString('base64'), catch: oversized,
  }), { concurrency: 4 });
  const { source, target, revision } = record.export;
  const manifest: Manifest = { format: 'gzip', digest: record.digest, source, target, revision, parts: parts.length };
  const commits: FeatureProjectStorageCommit[] = [];
  for (let start = 0; start < parts.length; start += batch) {
    const changes = encoded.slice(start, start + batch).map((part, index) => put(part, partKey(start + index)));
    if (start === 0) changes.unshift(put(manifest));
    commits.push(yield* commit(mutation + '.' + start, commits.length, changes));
  }
  return { commits, parts };
});

export const handoffPlan = (record: AdoptionRecord, approval: NonNullable<AdoptionRecord['handoff']>,
  revision: number, manifest?: Manifest) => commit('adoption-handoff.' + approval.digest, revision, [
    put(manifest ? { ...manifest, handoffDigest: approval.digest } : { ...record, handoff: approval }),
  ]);

export const retractionPlan = (record: AdoptionRecord, revision: number, paged: boolean) =>
  commit('adoption.' + record.digest, revision, paged
    ? [{ type: 'clear' }, put({ clearedRevision: revision, record })]
    : [put(record)]);

type Pending = { readonly pending: true; readonly manifest: Manifest; readonly parts: readonly Buffer[]; readonly collectionRevision: number };
type Complete = { readonly pending: false; readonly manifest?: Manifest; readonly record: AdoptionRecord; readonly collectionRevision: number };

export const readSnapshot = Effect.fn('TraceDecay.readAdoptionPages')(function* (
  collectionId: string, project: AdoptionProject, publishedOnly = false,
): Effect.fn.Return<Pending | Complete | null, AdoptionError | FeatureProjectStorageError,
  FeatureProjectStorage | FeatureServiceInvocation> {
  const storage = yield* FeatureProjectStorage;
  let page = yield* storage.list(collectionId, { limit: publishedOnly ? 1 : 8 });
  const { revision, records } = page;
  if (revision === 0 && page.complete && !records.length) return null;
  const [first] = records;
  if (!first || first.key !== key || revision < 1) return yield* occupied();
  const entry = yield* decodeEntry(first.value).pipe(Effect.mapError(occupied));
  if (typeof entry === 'string') return yield* occupied();
  if (!('format' in entry)) {
    if (!page.complete || records.length !== 1) return yield* occupied();
    if ('clearedRevision' in entry) {
      if (revision !== entry.clearedRevision + 1 || entry.record.export.payload.type !== 'retraction')
        return yield* occupied();
      return { pending: false, record: entry.record, collectionRevision: revision };
    }
    if (entry.export.payload.type === 'retraction' ? revision > 3 : revision !== (entry.handoff ? 2 : 1))
      return yield* occupied();
    return { pending: false, record: entry, collectionRevision: revision };
  }
  if (!sameProject(entry.target, project)) return yield* occupied();
  if (publishedOnly && !entry.handoffDigest) return null;
  const encoded: string[] = [];
  let rows = records.slice(1);
  for (;;) {
    for (const row of rows) {
      if (row.key !== partKey(encoded.length) || typeof row.value !== 'string' ||
          encoded.length >= entry.parts || !row.value.length || row.value.length > partSize)
        return yield* occupied();
      encoded.push(row.value);
    }
    if (page.complete) break;
    if (!page.nextCursor || !page.records.length) return yield* occupied();
    page = yield* storage.list(collectionId, { limit: 32, cursor: page.nextCursor });
    if (page.revision !== revision) return yield* occupied();
    rows = page.records.slice();
  }
  const parts = yield* Effect.forEach(encoded, (text, index) => Effect.tryPromise({
    try: async () => {
      const bytes = Buffer.from(text, 'base64');
      if (bytes.toString('base64') !== text) throw occupied();
      const part = await decompress(bytes, { maxOutputLength: rawPartSize });
      if (!part.length || (index + 1 < entry.parts && part.length !== rawPartSize) ||
          index * rawPartSize + part.length > maxAdoptionBytes) throw occupied();
      return part;
    },
    catch: occupied,
  }), { concurrency: 4 });
  if (parts.length !== entry.parts) {
    if (entry.handoffDigest || parts.length !== batch * revision) return yield* occupied();
    return { pending: true, manifest: entry, parts, collectionRevision: revision };
  }
  if (revision !== Math.ceil(entry.parts / batch) + (entry.handoffDigest ? 1 : 0)) return yield* occupied();
  const value = yield* Effect.try({
    try: () => {
      const json = Buffer.concat(parts);
      if (createHash('sha256').update(json).digest('hex') !== entry.digest) throw occupied();
      return JSON.parse(json.toString('utf8')) as unknown;
    },
    catch: occupied,
  });
  const record = yield* decodeRecord({ digest: entry.digest, export: value }).pipe(Effect.mapError(occupied));
  if (record.export.payload.type !== 'snapshot' || record.export.revision !== entry.revision ||
      !sameProject(entry.source, record.export.source) || !sameProject(entry.target, record.export.target))
    return yield* occupied();
  // Only a complete preserved-identity mapping is admissible. Rebuild it from
  // the approved export and let the caller verify its independent digest.
  const handoff = entry.handoffDigest && preservedHandoff(record);
  return {
    pending: false, manifest: entry, collectionRevision: revision,
    record: handoff && entry.handoffDigest ? { ...record, handoff: { digest: entry.handoffDigest, handoff } } : record,
  };
});
