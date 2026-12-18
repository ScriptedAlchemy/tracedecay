import { FeatureProjectStorage, FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import { implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import { maxAdoptionEdges, openAdoptionEvidence, verifyHandedOffLineage } from './lineage.ts';
import {
  adoptedPageLimit, readAdoptedDecisions, readAdoptedSummaries, type AdoptedFact, type AdoptedMatch, type AdoptedSummary,
} from './readDefinition.ts';
import type { AdoptionExport } from './schema.ts';
import { readHandedOffAdoption } from './store.ts';

type Snapshot = Extract<AdoptionExport['payload'], { type: 'snapshot' }>;
const pageBytes = 48_000;
const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

// Unauthorized callers and snapshots without a reviewed handoff read as
// unavailable. Unknown stored state is an invalid record, never an empty one.
type Opened =
  | { readonly state: 'unavailable' }
  | { readonly state: 'retracted'; readonly revision: number; readonly digest: string; readonly collectionRevision: number }
  | { readonly state: 'open'; readonly payload: Snapshot; readonly adoption: {
    readonly digest: string; readonly handoffDigest: string; readonly revision: number; readonly collectionRevision: number;
    readonly source: { readonly environmentId: string; readonly projectId: string };
  } };
const open = Effect.gen(function* (): Effect.fn.Return<Opened, FeatureProjectStorageError, FeatureServiceInvocation | FeatureProjectStorage> {
  const current = yield* readHandedOffAdoption().pipe(
    Effect.catchTag('AdoptionError', error => error.reason === 'unauthorized'
      ? Effect.succeed(null)
      : Effect.fail(new FeatureProjectStorageError({ reason: 'invalid-record' }))),
  );
  if (current === null || (current.record.export.payload.type === 'snapshot' && !current.record.handoff))
    return { state: 'unavailable' };
  const { record, collectionRevision } = current;
  const { payload, revision, source } = record.export;
  if (payload.type === 'retraction') return { state: 'retracted', revision, digest: record.digest, collectionRevision };
  return { state: 'open', payload, adoption: {
    digest: record.digest, handoffDigest: record.handoff!.digest, source, revision, collectionRevision,
  } };
});

function paginate<T>(items: readonly T[], offset: number) {
  const page: T[] = [];
  let bytes = 0;
  let index = offset;
  for (; index < items.length && page.length < adoptedPageLimit; index++) {
    const size = byteLength(items[index]);
    if (page.length > 0 && bytes + size > pageBytes) break;
    bytes += size;
    page.push(items[index]!);
  }
  return { page, next: index < items.length ? index : null };
}

const continuation = (input: { offset?: number; digest?: string }, digest: string) =>
  (input.offset ?? 0) === 0 ? input.digest === undefined || input.digest === digest : input.digest === digest;

// References keep their thread and message identity; the project is the caller's.
type MessageSource = Extract<Snapshot['facts'][number], { status: 'saved' }>['sources'][number];
const messageReference = ({ projectId: _projectId, ...source }: MessageSource) => ({ kind: 'message' as const, ...source });

function adoptedFacts(payload: Snapshot): AdoptedFact[] {
  const metadata = new Map(payload.fork?.facts.map(row => [row.factId, row]));
  const history = new Map<string, AdoptedFact['history'][number][]>();
  // Earlier conversions stored the digest of a forgotten fact's erased text.
  const forgotten = new Set(payload.facts.flatMap(fact => fact.status === 'forgotten' ? [fact.id] : []));
  for (const { factId, sources, ...row } of payload.fork?.history ?? []) {
    const rows = history.get(factId) ?? [];
    rows.push({ ...row, ...(forgotten.has(factId) && { contentDigest: null }),
      sources: sources.map(source => 'kind' in source ? source : messageReference(source)) });
    history.set(factId, rows);
  }
  return payload.facts.map(fact => {
    const row = metadata.get(fact.id);
    const lineage = {
      supersedes: row?.supersedes ?? null, supersededBy: row?.supersededBy ?? null,
      verdict: row?.verdict ?? null, history: history.get(fact.id) ?? [],
    };
    if (fact.status === 'forgotten') return { status: 'forgotten', id: fact.id, revision: fact.revision, ...lineage };
    return {
      status: 'saved', id: fact.id, revision: fact.revision, content: fact.content,
      sources: fact.sources.map(messageReference),
      userSourcePositions: row?.userSourcePositions ?? [], ...lineage,
    };
  });
}

type Recall = NonNullable<typeof readAdoptedDecisions.input.Type['recall']>;
type Recalled = Extract<typeof readAdoptedDecisions.output.Type, { state: 'recalled' }>;

// The snapshot digest commits to the ordered fact array, including each ID
// and revision. An index is meaningful only within that exact snapshot.
const recallFacts = Effect.fn('TraceDecay.recallAdoptedFacts')(function* (
  { adoption, payload }: Extract<Opened, { state: 'open' }>, recall: Recall,
) {
  if (recall.digest !== undefined && recall.digest !== adoption.digest) return { state: 'stale' } as const;
  const evidence = yield* openAdoptionEvidence;
  const superseded = new Set(payload.fork?.facts.filter(row => row.supersededBy !== null).map(row => row.factId));
  const query = recall.query?.toLowerCase();
  const matches: AdoptedMatch[] = [];
  let recalled: Recalled | undefined;
  let remaining = maxAdoptionEdges;
  for (const [index, fact] of payload.facts.entries()) {
    if (recall.index !== undefined && index !== recall.index) continue;
    if (fact.status !== 'saved' || superseded.has(fact.id) || !fact.content.trim()) continue;
    if (query && !fact.content.toLowerCase().includes(query) && !fact.id.toLowerCase().includes(query)) continue;
    const [first, ...rest] = fact.sources;
    if (!first || fact.sources.some(source => source.threadId !== evidence.threadId)) continue;
    remaining -= fact.sources.length;
    if (remaining < 0) return { state: 'unavailable' } as const;
    const verified = yield* Effect.forEach(fact.sources,
      source => evidence.verify({ kind: 'message', ...source }), { discard: true }).pipe(
      Effect.as(true),
      Effect.catchIf(error => ['stale', 'not-found', 'invalid-input'].includes(error.reason), () => Effect.succeed(false)),
    );
    if (!verified) continue;
    const match = { index, id: fact.id, revision: fact.revision };
    if (recall.index !== undefined) {
      recalled = { state: 'recalled', adoption, ...match, content: fact.content,
        sources: [messageReference(first), ...rest.map(messageReference)], evidenceRevision: evidence.evidenceRevision };
      break;
    }
    matches.push(match);
    if (matches.length === recall.limit) break;
  }
  const after = yield* open;
  if (after.state !== 'open') return after;
  if (after.adoption.digest !== adoption.digest || after.adoption.handoffDigest !== adoption.handoffDigest ||
    after.adoption.collectionRevision !== adoption.collectionRevision) return { state: 'stale' } as const;
  yield* evidence.check;
  if (recall.index !== undefined) return recalled ?? { state: 'unavailable' } as const;
  return { state: 'matches', adoption, matches } as const;
}, Effect.catchTag('FeatureEvidenceError', () => Effect.succeed({ state: 'unavailable' } as const)));

export const adoptedDecisions = implementFeatureOperation(readAdoptedDecisions,
  Effect.fn('TraceDecay.adoptedDecisions')(function* (input) {
    const current = yield* open;
    if (current.state !== 'open') return current;
    if (input.recall) return yield* recallFacts(current, input.recall);
    if (!continuation(input, current.adoption.digest)) return { state: 'stale' } as const;
    const { page, next } = paginate(adoptedFacts(current.payload), input.offset ?? 0);
    return { state: 'ready', adoption: current.adoption, facts: page, next } as const;
  }));

function threadSummaries(payload: Snapshot, threadId: string): AdoptedSummary[] {
  return payload.summaries.filter(summary => summary.threadId === threadId).map(summary => ({
    id: summary.id, position: summary.position, scrubbed: summary.scrubbed,
    sources: summary.sources.map(source => {
      if (source.kind === 'summary') return source;
      const { projectId: _projectId, threadId: _threadId, ...reference } = source;
      return reference;
    }),
    ...(summary.citations && { citations: summary.citations }),
  }));
}

export const adoptedSummaries = implementFeatureOperation(readAdoptedSummaries,
  Effect.fn('TraceDecay.adoptedSummaries')(function* (input) {
    const current = yield* open;
    if (current.state !== 'open') return current;
    const { scope } = yield* FeatureServiceInvocation;
    if (scope.type !== 'thread') return { state: 'unavailable' } as const;
    if ('summaryId' in input && input.summaryId !== undefined) {
      // Only this thread's own summaries are verifiable; any other ID reads as absent.
      if (!current.payload.summaries.some(summary => summary.id === input.summaryId && summary.threadId === scope.threadId))
        return { state: 'refused', reason: 'not-found' } as const;
      return yield* verifyHandedOffLineage(input.summaryId).pipe(
        Effect.map(verified => ({
          state: 'verified', summaryId: verified.summaryId, revision: verified.revision,
          digest: verified.adoptionDigest, evidenceRevision: verified.evidenceRevision, sources: verified.sources,
        } as const)),
        Effect.catch((error): Effect.Effect<{ readonly state: 'stale' } |
          { readonly state: 'refused'; readonly reason: 'evidence-unavailable' }, FeatureProjectStorageError> => {
          if (error._tag === 'FeatureEvidenceError')
            return Effect.succeed({ state: 'refused', reason: 'evidence-unavailable' } as const);
          if (error._tag === 'AdoptionError' && error.reason !== 'occupied') return Effect.succeed({ state: 'stale' } as const);
          return Effect.fail(error._tag === 'AdoptionError' ? new FeatureProjectStorageError({ reason: 'invalid-record' }) : error);
        }),
      );
    }
    const paging = input as { offset?: number; digest?: string };
    if (!continuation(paging, current.adoption.digest)) return { state: 'stale' } as const;
    const { page, next } = paginate(threadSummaries(current.payload, scope.threadId), paging.offset ?? 0);
    return { state: 'ready', adoption: current.adoption, summaries: page, next } as const;
  }));
