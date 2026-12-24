import { createHash } from 'node:crypto';
import { FeatureContextInvocation, type FeatureContextRequest } from '@t3tools/plugin-api/feature-context';
import { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import {
  FeatureProjectStorageWriter,
  type FeatureProjectCollectionImplementation,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import { handoffPlan, readSnapshot, retractionPlan, snapshotPlan, storageEntry } from './pages.ts';
import {
  AdoptionError,
  type AdoptionRecord,
  decodeAdoptionExport,
  decodeAdoptionHandoff,
  sameProject,
  supportedMapping,
  validExport,
  type AdoptionExport,
  type AdoptionHandoff,
  type AdoptionProject,
} from './schema.ts';

export { AdoptionError } from './schema.ts';

const pagedSnapshots = {
  id: 'paged-snapshots', fromVersion: 1, toVersion: 2,
  checksum: '661869d976e1e055b79850ea956a48f77c9ef640b0d457ec528e622d04108890',
} as const;
export const adoptionCollection = {
  declaration: { localId: 'project-adoption', schemaVersion: 2, minimumReaderVersion: 2, migrations: [pagedSnapshots] },
  schema: storageEntry,
  migrations: [{ ...pagedSnapshots, migrate: value => Result.succeed(value) }],
} satisfies FeatureProjectCollectionImplementation;

const collectionId = adoptionCollection.declaration.localId;
const digestOf = (value: AdoptionExport | AdoptionHandoff) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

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
  const { commits } = yield* snapshotPlan(record);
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
    commitBytes: commits.reduce((bytes, commit) => bytes + Buffer.byteLength(JSON.stringify(commit)), 0),
  };
});

const authorize = Effect.fn('TraceDecay.authorizeAdoption')(function* (target: AdoptionProject) {
  const { scope, principal, pluginId, consumerPluginId } = yield* FeatureServiceInvocation;
  if (scope.type === 'environment' || !('taskId' in principal) || consumerPluginId !== pluginId)
    return yield* new AdoptionError({ reason: 'unauthorized' });
  if (!sameProject(scope, target)) return yield* new AdoptionError({ reason: 'scope-mismatch' });
});

const read = Effect.fn('TraceDecay.readAdoption')(function* (target: AdoptionProject, publishedOnly = false) {
  const current = yield* readSnapshot(collectionId, target, publishedOnly);
  if (!current || current.pending) return current;
  const { record } = current;
  const { handoff } = record;
  if (
    (record.export.payload.type === 'retraction' && handoff !== undefined) ||
    !sameProject(record.export.target, target) ||
    !validExport(record.export) || !validHistoryDigests(record.export) ||
    digestOf(record.export) !== record.digest ||
    (handoff !== undefined && (digestOf(handoff.handoff) !== handoff.digest || !handoffMatches(handoff.handoff, record)))
  ) return yield* new AdoptionError({ reason: 'occupied' });
  return current;
});

const load = Effect.fn('TraceDecay.loadAdoption')(function* (target: AdoptionProject, publishedOnly = false) {
  const current = yield* read(target, publishedOnly);
  if (!current || current.pending) return null;
  return { record: current.record, collectionRevision: current.collectionRevision };
});

function handoffMatches(handoff: AdoptionHandoff, record: AdoptionRecord) {
  return sameProject(handoff.target, record.export.target) && handoff.adoption.digest === record.digest &&
    handoff.adoption.revision === record.export.revision && supportedMapping(handoff, record);
}

// A paged read can race a commit just like the write itself. Restart with
// a fresh revision rather than continuing a cursor into a different snapshot.
const readForWrite = (target: AdoptionProject) => read(target).pipe(
  Effect.retry({ times: 1, while: error => error.reason === 'conflict' }),
);

type Stored = NonNullable<Effect.Success<ReturnType<typeof read>>>;

function refusal(current: Stored, requested: AdoptionRecord): AdoptionError | undefined {
  const previous = current.pending ? current.manifest : current.record.export;
  const next = requested.export;
  if (!sameProject(previous.source, next.source)) return new AdoptionError({ reason: 'conflict' });
  if ('payload' in previous && previous.payload.type === 'retraction') return new AdoptionError({ reason: 'retracted' });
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

  const plan = record.export.payload.type === 'snapshot' ? yield* snapshotPlan(record) : undefined;
  // Each batch is a task-owned CAS. After an interruption only the identical
  // approved artifact can resume the written prefix. Retraction clears it too.
  for (let retries = 2; ; retries--) {
    const current = yield* readForWrite(target);
    const revision = current?.collectionRevision ?? 0;
    if (current) {
      if (!current.pending && current.record.digest === record.digest)
        return { collectionRevision: revision, replayed };
      if (current.pending && plan) {
        const { manifest, parts } = current;
        if (manifest.digest !== record.digest || manifest.parts !== plan.parts.length ||
            !sameProject(manifest.source, record.export.source) || manifest.revision !== record.export.revision ||
            parts.some((part, index) => !part.equals(plan.parts[index]!))) return yield* new AdoptionError({ reason: 'conflict' });
      } else {
        const error = refusal(current, record);
        if (error) return yield* error;
      }
    }
    if (!current && record.export.payload.type === 'retraction' && record.export.payload.previousRevision !== undefined)
      return yield* new AdoptionError({ reason: 'stale-retraction' });
    if (!retries) return yield* new AdoptionError({ reason: 'conflict' });
    const commits = plan ? plan.commits.slice(revision) :
      [yield* retractionPlan(record, revision, current?.manifest !== undefined)];
    for (const commit of commits) {
      const result = yield* writer.commit(collectionId, commit).pipe(
        Effect.catchIf(error => error.reason === 'conflict', () => Effect.succeed(null)),
      );
      if (!result || result.replayed) break;
      replayed = false;
    }
    // Re-read even on success. A receipt can outlive the adopted record.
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
    const current = yield* readForWrite(target);
    if (!current || current.pending) return yield* new AdoptionError({ reason: 'stale-handoff' });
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
    const commit = yield* handoffPlan(record, prepared, current.collectionRevision, current.manifest);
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
  const current = yield* load(scope, true);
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
  const current = yield* load(scope, true);
  if (current === null || current.record.export.payload.type === 'retraction') return current;
  return current.record.handoff ? current : null;
});
