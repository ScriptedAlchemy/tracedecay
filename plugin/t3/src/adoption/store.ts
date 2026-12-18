import { createHash } from 'node:crypto';
import { FeatureContextInvocation, type FeatureContextRequest } from '@t3tools/plugin-api/feature-context';
import { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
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
  decodeAdoptionHandoff,
  decodeRecord,
  sameProject,
  supportedMapping,
  validExport,
  type AdoptionExport,
  type AdoptionHandoff,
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
const digestOf = (value: AdoptionExport | AdoptionHandoff) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

const plan = (record: AdoptionRecord, expectedRevision: number) => decodeCommit({
  mutationId: record.handoff ? `adoption-handoff.${record.handoff.digest}` : `adoption.${record.digest}`,
  expectedRevision,
  changes: [{ type: 'put', key: recordKey, value: record }],
}).pipe(Effect.mapError(() => new AdoptionError({ reason: 'oversized' })));

// Browser readers share the structural schema. Check row digests here at the Node trust boundary.
function validHistoryDigests(value: AdoptionExport) {
  return value.payload.type !== 'snapshot' || !value.payload.fork || value.payload.fork.history.every(row =>
    row.content === null || row.contentDigest === null ||
    createHash('sha256').update(row.content).digest('hex') === row.contentDigest);
}

// A content digest fingerprints erased text. New reviews refuse it; readers
// withhold it from records stored before this check.
function scrubbedTombstones(value: AdoptionExport) {
  if (value.payload.type !== 'snapshot' || !value.payload.fork) return true;
  const forgotten = new Set(value.payload.facts.flatMap(fact => fact.status === 'forgotten' ? [fact.id] : []));
  return value.payload.fork.history.every(row => row.contentDigest === null || !forgotten.has(row.factId));
}

const prepare = Effect.fn('TraceDecay.prepareAdoption')(function* (input: string) {
  const value = yield* decodeAdoptionExport(input);
  if (!validHistoryDigests(value) || !scrubbedTombstones(value)) return yield* new AdoptionError({ reason: 'invalid-export' });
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
  // Apply publishes revision 1, a handoff revision 2, and a retraction replaces
  // either with a metadata-only record that never carries a handoff.
  const retracted = record.export.payload.type === 'retraction';
  const { handoff } = record;
  if (
    (retracted ? handoff !== undefined || revision > 3 : revision !== (handoff ? 2 : 1)) ||
    !sameProject(record.export.target, target) ||
    !validExport(record.export) || !validHistoryDigests(record.export) ||
    digestOf(record.export) !== record.digest ||
    (handoff !== undefined && (digestOf(handoff.handoff) !== handoff.digest || !handoffMatches(handoff.handoff, record)))
  ) return yield* new AdoptionError({ reason: 'occupied' });
  return { collectionRevision: revision, record } satisfies Stored;
});

function handoffMatches(handoff: AdoptionHandoff, record: AdoptionRecord) {
  return sameProject(handoff.target, record.export.target) && handoff.adoption.digest === record.digest &&
    handoff.adoption.revision === record.export.revision && supportedMapping(handoff, record);
}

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

const prepareHandoff = Effect.fn('TraceDecay.prepareAdoptionHandoff')(function* (input: string) {
  const handoff = yield* decodeAdoptionHandoff(input);
  return { digest: digestOf(handoff), handoff };
});

export const reviewAdoptionHandoff = Effect.fn('TraceDecay.reviewAdoptionHandoff')(function* (input: string) {
  const { digest, handoff } = yield* prepareHandoff(input);
  return {
    type: 'handoff' as const, target: handoff.target, adoption: handoff.adoption, digest,
    identities: { projects: handoff.mapping.projects.length, threads: handoff.mapping.threads.length },
    preserved: [...handoff.mapping.projects, ...handoff.mapping.threads].every(pair => pair.source === pair.target),
  };
});

/**
 * Admit the invoking destination thread from the host's canonical workspace.
 * A task can only observe its own thread, so a handoff that cites threads must
 * run from one of them. A missing or deleted destination refuses as missing,
 * and an archived one as stale. Returns the observed evidence revision.
 */
const admitDestination = Effect.fn('TraceDecay.admitAdoptionDestination')(function* (handoff: AdoptionHandoff) {
  const { scope } = yield* FeatureServiceInvocation;
  if (scope.type !== 'thread') return yield* new AdoptionError({ reason: 'unauthorized' });
  const { threads } = handoff.mapping;
  if (threads.length > 0 && !threads.some(pair => pair.target === scope.threadId))
    return yield* new AdoptionError({ reason: 'unadmitted-destination' });
  const workspace = yield* (yield* FeatureEvidence).readWorkspace.pipe(Effect.catchIf(
    error => error.reason === 'invalid-scope', () => Effect.fail(new AdoptionError({ reason: 'missing-destination' })),
  ));
  if (!sameProject(workspace.scope, handoff.target) || workspace.scope.threadId !== scope.threadId ||
      workspace.projectDeleted || workspace.threadDeleted)
    return yield* new AdoptionError({ reason: 'missing-destination' });
  if (workspace.projectArchived || workspace.threadArchived) return yield* new AdoptionError({ reason: 'stale-destination' });
  return workspace.revision;
});

/**
 * Bind the stored reviewed snapshot to the ordinary release. The handoff names
 * the exact snapshot digest and source revision and must preserve every cited
 * identity. The invoking destination thread is admitted before both replay and
 * publication. The workspace revision is checked again immediately before the write.
 */
export const applyAdoptionHandoff = Effect.fn('TraceDecay.applyAdoptionHandoff')(function* (
  input: string, reviewedDigest: string,
) {
  const prepared = yield* prepareHandoff(input);
  if (prepared.digest !== reviewedDigest) return yield* new AdoptionError({ reason: 'review-changed' });
  const { target } = prepared.handoff;
  yield* authorize(target);
  const writer = yield* FeatureProjectStorageWriter;
  let replayed = true;
  // A concurrent identical handoff can win the only CAS; the reload replays it.
  for (let remaining = 1; ; remaining--) {
    const current = yield* load(target);
    if (!current) return yield* new AdoptionError({ reason: 'stale-handoff' });
    const { record } = current;
    if (record.export.payload.type === 'retraction') return yield* new AdoptionError({ reason: 'retracted' });
    if (record.handoff?.digest === prepared.digest) {
      // A replay is admitted afresh; the reload after this invocation's own write is not.
      if (replayed) yield* admitDestination(prepared.handoff);
      return { collectionRevision: current.collectionRevision, replayed };
    }
    if (record.handoff) return yield* new AdoptionError({ reason: 'conflict' });
    if (prepared.handoff.adoption.digest !== record.digest || prepared.handoff.adoption.revision !== record.export.revision)
      return yield* new AdoptionError({ reason: 'stale-handoff' });
    if (!supportedMapping(prepared.handoff, record)) return yield* new AdoptionError({ reason: 'unsupported-mapping' });
    if (remaining === 0) return yield* new AdoptionError({ reason: 'conflict' });
    const admitted = yield* admitDestination(prepared.handoff);
    const commit = yield* plan({ ...record, handoff: prepared }, current.collectionRevision);
    // The destination must not move between admission and the write.
    if ((yield* admitDestination(prepared.handoff)) !== admitted)
      return yield* new AdoptionError({ reason: 'stale-destination' });
    const result = yield* writer.commit(collectionId, commit).pipe(
      Effect.catchIf(error => error.reason === 'conflict', () => Effect.succeed(null)),
    );
    replayed = result?.replayed ?? true;
  }
});

/**
 * Ordinary-release access to a handed-off snapshot. The caller must be an
 * admitted user session in a thread of the stored target project. A snapshot
 * without a reviewed handoff stays invisible.
 */
export const readHandedOffAdoption = Effect.fn('TraceDecay.readHandedOffAdoption')(function* () {
  const { scope, principal, pluginId, consumerPluginId } = yield* FeatureServiceInvocation;
  if (scope.type !== 'thread' || !('sessionId' in principal) || consumerPluginId !== pluginId)
    return yield* new AdoptionError({ reason: 'unauthorized' });
  const current = yield* load(scope);
  if (current === null) return null;
  if (current.record.export.payload.type === 'retraction') return current;
  return current.record.handoff ? current : null;
});

/** The direct-user context caller separately verifies the exact persisted request. */
export const readContextAdoption = Effect.fn('TraceDecay.readContextAdoption')(function* (request: FeatureContextRequest) {
  const { scope, principal, pluginId, consumerPluginId } = yield* FeatureServiceInvocation;
  const invocation = yield* FeatureContextInvocation;
  if (scope.type !== 'thread' || !('runId' in principal) || principal.runId !== request.runId ||
      consumerPluginId !== pluginId || !sameProject(scope, request.scope) || scope.threadId !== request.scope.threadId ||
      !sameProject(invocation.scope, scope) || invocation.scope.threadId !== scope.threadId)
    return yield* new AdoptionError({ reason: 'unauthorized' });
  const current = yield* load(scope);
  if (current === null || current.record.export.payload.type === 'retraction') return current;
  return current.record.handoff ? current : null;
});
