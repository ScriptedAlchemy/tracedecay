import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

const Id = Schema.String.check(Schema.isPattern(/^[^\s\p{Cc}]{1,256}$/u));
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const Revision = Count.check(Schema.isGreaterThan(0));
const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const Project = Schema.Struct({ environmentId: Id, projectId: Id });

const Range = Schema.Struct({ start: Count, end: Count, total: Count }).check(
  Schema.makeFilter(({ start, end, total }) => start < end && end <= total),
);
const Message = Schema.Struct({
  projectId: Id,
  threadId: Id,
  messageId: Id,
  runId: Schema.optionalKey(Id),
  digest: Digest,
});
const SummarySource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('message'),
    ...Message.fields,
    range: Schema.optionalKey(Range),
  }),
  Schema.Struct({ kind: Schema.Literal('summary'), summaryId: Id }),
]);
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
  /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z\x01(?:message|turn_item):[^\s\p{Cc}]{1,256}\x01\d{12,16}\x01\d{2}$/u,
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
});
const Snapshot = Schema.Struct({
  type: Schema.Literal('snapshot'),
  counts: Schema.Struct({ facts: Count, summaries: Count }),
  facts: Schema.Array(Fact),
  summaries: Schema.Array(Summary),
});
const Retraction = Schema.Struct({ type: Schema.Literal('retraction') });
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
export const AdoptionRecord = Schema.Struct({ digest: Digest, export: AdoptionExport });
export type AdoptionRecord = typeof AdoptionRecord.Type;

export class AdoptionError extends Schema.TaggedError<AdoptionError>()('AdoptionError', {
  reason: Schema.Literals([
    'unauthorized', 'scope-mismatch', 'invalid-export', 'oversized', 'review-changed',
    'conflict', 'stale-retraction', 'retracted', 'occupied',
  ]),
}) {}

export function sameProject(left: AdoptionProject, right: AdoptionProject): boolean {
  return left.projectId === right.projectId && left.environmentId === right.environmentId;
}

function validSnapshot(projectId: string, snapshot: typeof Snapshot.Type): boolean {
  const { counts, facts, summaries } = snapshot;
  if (counts.facts !== facts.length || counts.summaries !== summaries.length) return false;
  const factIds = new Set<string>();
  for (const fact of facts) {
    if (factIds.has(fact.id)) return false;
    factIds.add(fact.id);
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
        : JSON.stringify(['message', source.messageId, source.range?.start, source.range?.end]);
      if (sourceKeys.has(key)) return false;
      sourceKeys.add(key);
    }
    summaryThreads.set(summary.id, summary.threadId);
  }
  return true;
}

export function validExport(value: AdoptionExport): boolean {
  return value.source.projectId === value.target.projectId &&
    (value.payload.type === 'retraction' || validSnapshot(value.source.projectId, value.payload));
}

const exact = { onExcessProperty: 'error' } as const;
export const decodeRecord = Schema.decodeUnknownEffect(AdoptionRecord, exact);
const decodeExport = Schema.decodeUnknownEffect(Schema.fromJsonString(AdoptionExport), exact);
const textEncoder = new TextEncoder();
export const decodeAdoptionExport = Effect.fn('TraceDecay.decodeAdoptionExport')(function* (input: string) {
  if (typeof input !== 'string') return yield* new AdoptionError({ reason: 'invalid-export' });
  if (input.length > 65_536 || textEncoder.encode(input).byteLength > 65_536)
    return yield* new AdoptionError({ reason: 'oversized' });
  const value = yield* decodeExport(input).pipe(
    Effect.mapError(() => new AdoptionError({ reason: 'invalid-export' })),
  );
  if (!validExport(value)) return yield* new AdoptionError({ reason: 'invalid-export' });
  return value;
});
