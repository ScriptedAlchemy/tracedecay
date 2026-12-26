import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { sha256Hex as Digest } from '../core/hex.ts';
import { maxAdoptionBytes, maxAdoptionRowBytes } from './limits.ts';

export const Id = Schema.String.check(Schema.isPattern(/^[^\s\p{Cc}]{1,256}$/u));
// Provider and delegated turn IDs can be longer than project and fact IDs.
export const evidenceId = Schema.String.check(Schema.isMaxLength(2_048), Schema.isPattern(/^[^\s\p{Cc}]+$/u));
export const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
export const Revision = Count.check(Schema.isGreaterThan(0));
const Project = Schema.Struct({ environmentId: Id, projectId: Id });

const Range = Schema.Struct({ start: Count, end: Count, total: Count }).check(
  Schema.makeFilter(({ start, end, total }) => start < end && end <= total),
);
const Message = Schema.Struct({
  projectId: Id,
  threadId: Id,
  messageId: evidenceId,
  runId: Schema.optionalKey(evidenceId),
  digest: Digest,
});
const TurnItemSource = Schema.Struct({
  kind: Schema.Literal('turn_item'),
  projectId: Id,
  threadId: Id,
  itemId: evidenceId,
  digest: Digest,
  range: Schema.optionalKey(Range),
});
const SummarySource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('message'),
    ...Message.fields,
    range: Schema.optionalKey(Range),
  }),
  Schema.Struct({ kind: Schema.Literal('summary'), summaryId: Id }),
  TurnItemSource,
]);
type SummarySource = typeof SummarySource.Type;
export function adoptionCitationKey(source: Omit<Extract<SummarySource, { kind: 'message' }>, 'projectId'> |
  Omit<Extract<SummarySource, { kind: 'turn_item' }>, 'projectId'> |
  Extract<SummarySource, { kind: 'summary' }>): string {
  if (source.kind === 'summary') return source.summaryId;
  const id = source.kind === 'message' ? source.messageId : 'turn_item:' + source.itemId;
  const { range } = source;
  return range === undefined ? id : 'range:' + JSON.stringify([source.kind, id, range.start, range.end, range.total]);
}
const Fact = Schema.Union([
  Schema.Struct({
    status: Schema.Literal('saved'),
    id: Id,
    revision: Revision,
    content: Schema.String.check(Schema.isNonEmpty()),
    sources: Schema.Array(Message),
  }),
  Schema.Struct({ status: Schema.Literal('forgotten'), id: Id, revision: Revision }),
]);
// Historical T3 positions are sortable keys separated by U+0001.
const ForkPosition = Schema.String.check(Schema.isPattern(
  /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z\x01(?:message|turn_item):[^\s\p{Cc}]{1,2048}\x01\d{12,16}\x01\d{2}$/u,
), Schema.makeFilter(value => {
  const [timestamp = '', , start = ''] = value.split('\x01');
  const offset = Number(start);
  const date = new Date(timestamp);
  if (!Number.isSafeInteger(offset) || String(offset).padStart(12, '0') !== start || Number.isNaN(date.getTime()))
    return false;
  const [seconds, fraction = ''] = timestamp.slice(0, -1).split('.');
  return date.toISOString() === seconds + '.' + fraction.padEnd(3, '0') + 'Z';
}));
export const summaryPosition = Schema.Union([Id, ForkPosition]);
const Summary = Schema.Struct({
  id: Id,
  threadId: Id,
  position: summaryPosition,
  scrubbed: Schema.Boolean,
  sources: Schema.NonEmptyArray(SummarySource),
  citations: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyArray(Schema.String)
    .check(Schema.isMaxLength(8))).check(Schema.isMaxLength(8))),
});
export const forkRowCounts = Schema.Struct({
  facts: Count, history: Count, commands: Count, deliveries: Count, views: Count, summaries: Count,
});
export const forkHistoryEvent = Schema.Literals(['baseline', 'created', 'edited', 'confirmed',
  'forgotten', 'feedback', 'superseded', 'curated', 'restored']);
export const forkVerdict = Schema.Struct({
  value: Schema.Literals(['standing', 'task', 'code']),
  by: Schema.Literals(['check', 'person', 'agent']),
  at: Schema.String,
});
const ForkReconciliation = Schema.Struct({
  sourceSha256: Digest,
  counts: forkRowCounts,
  facts: Schema.Array(Schema.Struct({
    factId: Id, supersedes: Schema.NullOr(Id), supersededBy: Schema.NullOr(Id),
    verdict: Schema.NullOr(forkVerdict), userSourcePositions: Schema.Array(Count),
  })),
  history: Schema.Array(Schema.Struct({
    sequence: Revision, factId: Id, revision: Revision, event: forkHistoryEvent, actorKind: Id,
    contentDigest: Schema.NullOr(Digest), content: Schema.NullOr(Schema.String),
    sources: Schema.Array(Schema.Union([Message, Schema.Struct({ kind: Schema.Literal('user') })])),
    trustBefore: Schema.NullOr(Schema.Finite), trustAfter: Schema.Finite,
    helpful: Schema.NullOr(Schema.Boolean), relatedFactId: Schema.NullOr(Id),
    createdAt: Schema.String, reason: Schema.NullOr(Schema.String), reviewedFactIds: Schema.Array(Id),
  })),
});
export type ForkReconciliation = typeof ForkReconciliation.Type;
const Snapshot = Schema.Struct({
  type: Schema.Literal('snapshot'),
  counts: Schema.Struct({ facts: Count, summaries: Count }),
  facts: Schema.Array(Fact),
  summaries: Schema.Array(Summary),
  fork: Schema.optionalKey(ForkReconciliation),
});
const Retraction = Schema.Struct({ type: Schema.Literal('retraction'), previousRevision: Schema.optionalKey(Revision) });
const fields = {
  format: Schema.Literal('tracedecay-project-adoption-v1'),
  source: Project,
  target: Project,
  revision: Revision,
};
const AdoptionExport = Schema.Union([
  Schema.Struct({ ...fields, payload: Snapshot }),
  Schema.Struct({ ...fields, payload: Retraction }),
]);
export type AdoptionExport = typeof AdoptionExport.Type;
export type AdoptionProject = typeof Project.Type;

// An identity pair names a source identifier and the destination identifier
// that ordinary readers will present. Only preserved identities are supported.
export const maxIdentityPairs = 1024;
const IdentityPair = Schema.Struct({ source: Id, target: Id });
const AdoptionHandoff = Schema.Struct({
  format: Schema.Literal('tracedecay-adoption-handoff-v1'),
  target: Project,
  adoption: Schema.Struct({ digest: Digest, revision: Revision }),
  mapping: Schema.Struct({
    projects: Schema.Array(IdentityPair).check(Schema.isMaxLength(maxIdentityPairs)),
    threads: Schema.Array(IdentityPair).check(Schema.isMaxLength(maxIdentityPairs)),
  }),
});
export type AdoptionHandoff = typeof AdoptionHandoff.Type;
export const AdoptionRecord = Schema.Struct({
  digest: Digest,
  export: AdoptionExport,
  handoff: Schema.optionalKey(Schema.Struct({ digest: Digest, handoff: AdoptionHandoff })),
});
export type AdoptionRecord = typeof AdoptionRecord.Type;

export class AdoptionError extends Schema.TaggedError<AdoptionError>()('AdoptionError', {
  reason: Schema.Literals([
    'unauthorized', 'scope-mismatch', 'invalid-export', 'oversized', 'review-changed',
    'conflict', 'stale-retraction', 'retracted', 'occupied', 'stale-handoff', 'unsupported-mapping',
    'missing-destination', 'stale-destination', 'unadmitted-destination',
  ]),
}) {}

type SnapshotPayload = typeof Snapshot.Type;

/** Every project and thread identifier the snapshot cites, in sorted order. */
export function adoptionIdentities(projectId: string, snapshot: SnapshotPayload) {
  const threads = new Set<string>();
  for (const fact of snapshot.facts) if (fact.status === 'saved') for (const source of fact.sources) threads.add(source.threadId);
  for (const summary of snapshot.summaries) {
    threads.add(summary.threadId);
    for (const source of summary.sources) if (source.kind !== 'summary') threads.add(source.threadId);
  }
  for (const row of snapshot.fork?.history ?? [])
    for (const source of row.sources) if ('threadId' in source) threads.add(source.threadId);
  return { projects: [projectId], threads: [...threads].sort() };
}

/** The preserved-identity handoff for a reviewed snapshot. */
export function preservedHandoff(record: { digest: string; export: AdoptionExport }): AdoptionHandoff | null {
  const { target, revision, payload, source } = record.export;
  if (payload.type !== 'snapshot') return null;
  const identities = adoptionIdentities(source.projectId, payload);
  const pairs = (ids: readonly string[]) => ids.map(id => ({ source: id, target: id }));
  return {
    format: 'tracedecay-adoption-handoff-v1', target,
    adoption: { digest: record.digest, revision },
    mapping: { projects: pairs(identities.projects), threads: pairs(identities.threads) },
  };
}

/**
 * Accept only a mapping that preserves every cited identity exactly. A
 * renamed, missing, extra or reordered identity fails closed.
 */
export function supportedMapping(handoff: AdoptionHandoff, record: { digest: string; export: AdoptionExport }): boolean {
  const expected = preservedHandoff(record);
  return expected !== null && JSON.stringify(handoff.mapping) === JSON.stringify(expected.mapping);
}

export function sameProject(left: AdoptionProject, right: AdoptionProject): boolean {
  return left.projectId === right.projectId && left.environmentId === right.environmentId;
}

function validSnapshot(projectId: string, snapshot: typeof Snapshot.Type): boolean {
  const { counts, facts, summaries, fork } = snapshot;
  if (counts.facts !== facts.length || counts.summaries !== summaries.length) return false;
  const factIds = new Map<string, typeof Fact.Type>();
  for (const fact of facts) {
    if (factIds.has(fact.id)) return false;
    factIds.set(fact.id, fact);
    if (fact.status === 'saved' && fact.sources.some(source => source.projectId !== projectId))
      return false;
  }
  const summaryThreads = new Map<string, string>();
  for (const summary of summaries) {
    if (summaryThreads.has(summary.id)) return false;
    const sourceKeys = new Set<string>();
    for (const source of summary.sources) {
      if (source.kind === 'summary') {
        if (summaryThreads.get(source.summaryId) !== summary.threadId) return false;
      } else if (source.projectId !== projectId || source.threadId !== summary.threadId) {
        return false;
      }
      const key = source.kind === 'summary'
        ? JSON.stringify(['summary', source.summaryId])
        : JSON.stringify([source.kind, source.kind === 'message' ? source.messageId : source.itemId,
          source.range?.start, source.range?.end]);
      if (sourceKeys.has(key)) return false;
      sourceKeys.add(key);
    }
    if (summary.citations) {
      const keys = new Set(summary.sources.map(adoptionCitationKey));
      if (keys.size !== summary.sources.length || summary.citations.some(group => group.some(key => !keys.has(key))))
        return false;
    }
    summaryThreads.set(summary.id, summary.threadId);
  }
  return fork === undefined || validFork(projectId, factIds, summaries, fork);
}

type ForkHistoryRow = ForkReconciliation['history'][number];

// T3 can retire several facts in favor of one existing fact. Only a
// scrubbed final review can stand in for the replacement's backlink.
export function validReplacement(row: ForkHistoryRow | undefined, factId: string, revision: number,
  forgotten: boolean, replacement: string | null, backlink: string | null | undefined) {
  if (row?.event !== 'curated') return replacement === null || backlink === factId;
  return forgotten && row.factId === factId && row.revision === revision && row.actorKind === 'curator' &&
    row.relatedFactId === replacement && row.reviewedFactIds.includes(factId) &&
    (replacement === null || (backlink !== undefined && row.reviewedFactIds.includes(replacement))) &&
    row.content === null && row.sources.length === 0 && row.reason === null;
}

// Migration can start at an existing revision. A scrubbed tombstone can stand alone.
export function completeHistoryBoundary(
  event: typeof forkHistoryEvent.Type, revision: number, first: boolean, forgotten: boolean, latest: number,
) {
  if (first && event !== 'baseline' && event !== 'forgotten' && !(event === 'created' && revision === 1)) return false;
  if (!first && (event === 'baseline' || event === 'created')) return false;
  if (event === 'forgotten' || (event === 'curated' && revision === latest)) return forgotten && revision === latest;
  return !forgotten || revision !== latest || (first && event === 'baseline');
}

function validFork(projectId: string, facts: ReadonlyMap<string, typeof Fact.Type>,
  summaries: typeof Snapshot.Type.summaries, fork: ForkReconciliation): boolean {
  if (fork.counts.facts !== facts.size || fork.facts.length !== facts.size ||
      fork.counts.history !== fork.history.length || fork.counts.summaries !== summaries.length ||
      summaries.some(summary => summary.citations === undefined)) return false;
  const metadata = new Map(fork.facts.map(fact => [fact.factId, fact]));
  if (metadata.size !== facts.size) return false;
  const latest = new Map(fork.history.map(row => [row.factId, row]));
  const visited = new Set<string>();
  for (const { factId, supersedes, supersededBy, userSourcePositions } of metadata.values()) {
    const fact = facts.get(factId);
    if (!fact || (fact.status === 'forgotten' && userSourcePositions.length !== 0) ||
      (supersedes !== null && metadata.get(supersedes)?.supersededBy !== factId) ||
      !validReplacement(latest.get(factId), factId, fact.revision, fact.status === 'forgotten',
        supersededBy, supersededBy === null ? null : metadata.get(supersededBy)?.supersedes)) return false;
    if (fact.status === 'saved' && userSourcePositions.some((position, index) =>
      position >= fact.sources.length + userSourcePositions.length ||
      (index > 0 && position <= (userSourcePositions[index - 1] ?? -1)))) return false;
    const chain = new Set<string>();
    let current: string | null = factId;
    while (current !== null && !visited.has(current)) {
      if (chain.has(current)) return false;
      chain.add(current);
      current = metadata.get(current)?.supersededBy ?? null;
    }
    for (const id of chain) visited.add(id);
  }
  let sequence = 0;
  const revisions = new Map<string, number>();
  for (const row of fork.history) {
    const fact = facts.get(row.factId);
    const previous = revisions.get(row.factId);
    if (!fact || row.sequence <= sequence || row.revision > fact.revision ||
      (previous !== undefined && (row.revision < previous || row.revision > previous + 1)) ||
      (row.relatedFactId !== null && !facts.has(row.relatedFactId)) ||
      row.reviewedFactIds.some(id => !facts.has(id) || (row.reason !== null && facts.get(id)?.status === 'forgotten')) ||
      row.sources.some(source => 'projectId' in source && source.projectId !== projectId) ||
      !completeHistoryBoundary(row.event, row.revision, previous === undefined, fact.status === 'forgotten', fact.revision) ||
      (fact.status === 'forgotten' && (row.content !== null || row.sources.length !== 0 || row.reason !== null))) return false;
    sequence = row.sequence;
    revisions.set(row.factId, row.revision);
  }
  return [...facts.values()].every(fact => revisions.get(fact.id) === fact.revision);
}

const textEncoder = new TextEncoder();
const byteLength = (value: unknown) => textEncoder.encode(JSON.stringify(value)).byteLength;

// Readers return one fact, with its lineage, or one summary per row and never
// split a row, so every row must fit one page on its own.
function oversizedRow(payload: SnapshotPayload): boolean {
  const lineage = new Map<string, number>();
  const add = (factId: string, value: unknown) => lineage.set(factId, (lineage.get(factId) ?? 0) + byteLength(value));
  for (const row of payload.fork?.facts ?? []) add(row.factId, row);
  for (const row of payload.fork?.history ?? []) add(row.factId, row);
  return payload.facts.some(fact => byteLength(fact) + (lineage.get(fact.id) ?? 0) > maxAdoptionRowBytes) ||
    payload.summaries.some(summary => byteLength(summary) > maxAdoptionRowBytes);
}

export function validExport(value: AdoptionExport): boolean {
  return value.source.projectId === value.target.projectId &&
    (value.payload.type === 'retraction'
      ? value.payload.previousRevision === undefined ||
        (value.payload.previousRevision < value.revision && value.source.environmentId !== value.target.environmentId)
      : (value.payload.fork === undefined || value.source.environmentId !== value.target.environmentId) &&
        validSnapshot(value.source.projectId, value.payload));
}

const exact = { onExcessProperty: 'error' } as const;
export const decodeRecord = Schema.decodeUnknownEffect(AdoptionRecord, exact);
const decodeExport = Schema.decodeUnknownEffect(AdoptionExport, exact);

// Reject duplicate keys, including escaped aliases, before the approval digest
// is calculated from decoded values.
export function parseAdoptionJson(input: string): unknown {
  const value: unknown = JSON.parse(input);
  const scopes: Array<Set<string> | null> = [];
  for (const [token, colon] of input.matchAll(/"(?:\\[\s\S]|[^"\\])*"(\s*:)?|[{}\[\]]/g)) {
    if (token === '{' || token === '[') {
      scopes.push(token === '{' ? new Set() : null);
      if (scopes.length > 64) throw new SyntaxError();
    } else if (token === '}' || token === ']') {
      scopes.pop();
    } else if (colon !== undefined) {
      const name: string = JSON.parse(token.slice(0, -colon.length));
      const names = scopes.at(-1);
      if (!names || names.has(name)) throw new SyntaxError();
      names.add(name);
    }
  }
  return value;
}

const parseBounded = Effect.fn('TraceDecay.parseAdoptionInput')(function* (input: string) {
  if (typeof input !== 'string') return yield* new AdoptionError({ reason: 'invalid-export' });
  // UTF-8 needs at most three bytes per UTF-16 unit; encode only when that bound is inconclusive.
  if (input.length > maxAdoptionBytes ||
    (input.length * 3 > maxAdoptionBytes && textEncoder.encode(input).byteLength > maxAdoptionBytes))
    return yield* new AdoptionError({ reason: 'oversized' });
  return yield* Effect.try({ try: () => parseAdoptionJson(input),
    catch: () => new AdoptionError({ reason: 'invalid-export' }) });
});

export const decodeAdoptionExport = Effect.fn('TraceDecay.decodeAdoptionExport')(function* (input: string) {
  const value = yield* decodeExport(yield* parseBounded(input)).pipe(
    Effect.mapError(() => new AdoptionError({ reason: 'invalid-export' })),
  );
  if (!validExport(value)) return yield* new AdoptionError({ reason: 'invalid-export' });
  if (value.payload.type === 'snapshot' && oversizedRow(value.payload)) return yield* new AdoptionError({ reason: 'oversized' });
  return value;
});

const decodeHandoff = Schema.decodeUnknownEffect(AdoptionHandoff, exact);
export const decodeAdoptionHandoff = Effect.fn('TraceDecay.decodeAdoptionHandoff')(function* (input: string) {
  return yield* decodeHandoff(yield* parseBounded(input)).pipe(
    Effect.mapError(() => new AdoptionError({ reason: 'invalid-export' })),
  );
});
