import { createHash } from 'node:crypto';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { sameProject, summaryPosition, type AdoptionExport } from './schema.ts';
import { reviewAdoption } from './store.ts';

export const maxForkExportBytes = 262_144;
const Text = Schema.String;
const Id = Text.check(Schema.isPattern(/^[^\s\p{Cc}]{1,256}$/u));
const Digest = Text.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const SummaryId = Text.check(Schema.isPattern(/^summary:[a-f0-9]{64}$/));
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const Revision = Count.check(Schema.isGreaterThan(0));
const NullableText = Schema.NullOr(Text);
const NullableId = Schema.NullOr(Id);
const Owner = Schema.Struct({ environmentId: Id, projectId: Id });
const binding = { source: Owner, target: Owner, revision: Revision };
const Counts = Schema.Struct({ facts: Count, history: Count, commands: Count, deliveries: Count,
  views: Count, summaries: Count });
const SnapshotBinding = Schema.Struct({ ...binding, sha256: Digest, counts: Counts });
const RetractionBinding = Schema.Struct({ ...binding, previousRevision: Revision });

// The prior exporter returns six SQLite row sets, with JSON columns encoded
// as strings and delivery and summary prose already removed.
const project = { project_id: Id };
const threaded = { ...project, thread_id: Id };
const FactRow = Schema.Struct({ ...project, id: Id, revision: Revision,
  status: Schema.Literals(['saved', 'forgotten']), content: NullableText, sources_json: Text,
  entities_json: Text, tags_json: Text, kind: Text, trust: Schema.Finite, retrieval_count: Count,
  created_at: Text, updated_at: Text, forgotten_at: NullableText, origin_json: Text,
  supersedes_id: NullableId, superseded_by_id: NullableId, verdict: NullableText,
  verdict_by: NullableText, verdict_at: NullableText,
});
const HistoryRow = Schema.Struct({ ...project, sequence: Revision, fact_id: Id, revision: Revision,
  event: Schema.Literals(['baseline', 'created', 'edited', 'confirmed', 'forgotten', 'feedback',
    'superseded', 'curated', 'restored']), actor_json: Text, content_digest: NullableText,
  content: NullableText, sources_json: Text, trust_before: Schema.NullOr(Schema.Finite),
  trust_after: Schema.Finite, helpful: Schema.NullOr(Schema.Literals([0, 1])), related_fact_id: NullableId,
  created_at: Text, reason: NullableText, reviewed_fact_ids_json: Text,
});
const CommandRow = Schema.Struct({ ...project, command_id: Id, fact_id: NullableId,
  request_digest: Text, search_json: NullableText, created_at: NullableText,
});
const DeliveryRow = Schema.Struct({ ...threaded, attempt_id: Id, run_id: Id, message_id: Id,
  provider_instance_id: Id, status: Schema.Literals(['prepared', 'sent', 'failed', 'uncertain']),
  items_json: Text, omissions_json: Text, created_at: Text, updated_at: Text,
  provider_thread_id: NullableText, native_thread_id: NullableText, budget_json: NullableText,
});
const ViewRow = Schema.Struct({ ...threaded, fact_id: Id });
const SummaryRow = Schema.Struct({ ...threaded, summary_id: SummaryId, position: summaryPosition,
  created_at: Text, payload_json: Text });
const Snapshot = Schema.Struct({ format: Schema.Literal('t3-project-adoption-v1'), ...Owner.fields,
  facts: Schema.Array(FactRow), history: Schema.Array(HistoryRow), commands: Schema.Array(CommandRow),
  deliveries: Schema.Array(DeliveryRow), views: Schema.Array(ViewRow), summaries: Schema.Array(SummaryRow),
});

const Message = Schema.Struct({ kind: Schema.Literal('message'), threadId: Id, messageId: Id,
  runId: Schema.optionalKey(Id), digest: Digest });
const FactSources = Schema.Array(Schema.Union([Message, Schema.Struct({ kind: Schema.Literal('user') })]));
const Range = Schema.Struct({ start: Count, end: Revision, total: Revision }).check(
  Schema.makeFilter(({ start, end, total }) => start < end && end <= total),
);
const range = { range: Schema.optionalKey(Range) };
const SummarySource = Schema.Union([
  Schema.Struct({ ...Message.fields, ...range }),
  Schema.Struct({ kind: Schema.Literal('turn_item'), threadId: Id, itemId: Id, digest: Digest, ...range }),
  Schema.Struct({ kind: Schema.Literal('summary'), threadId: Id, summaryId: SummaryId }),
]);
const Statement = Schema.Struct({ citations: Schema.NonEmptyArray(Text).check(Schema.isMaxLength(8)) });
const SummaryPayload = Schema.Struct({ projectId: Id, id: SummaryId, threadId: Id,
  createdAt: Text, scrubbed: Schema.optionalKey(Schema.Boolean),
  sources: Schema.NonEmptyArray(SummarySource).check(Schema.isMaxLength(24)),
  statements: Schema.NonEmptyArray(Statement).check(Schema.isMaxLength(8)),
  modelSelection: Schema.Struct({ model: Text, instanceId: Schema.optionalKey(Schema.Unknown),
    provider: Schema.optionalKey(Schema.Unknown), options: Schema.optionalKey(Schema.Unknown) }),
  _revision: Schema.optionalKey(Text.check(Schema.isPattern(/^[a-f0-9]{32}$/))),
});
const DeliveryItems = Schema.Array(Schema.Struct({ contextId: Id, label: Text,
  context: Schema.Struct({ ...Owner.fields, maxBytes: Revision, includeArchived: Schema.optionalKey(Schema.Boolean),
    selections: Schema.NonEmptyArray(Schema.Union([Message,
      Schema.Struct({ kind: Schema.Literal('fact'), factId: Id, revision: Revision })])),
  }), contentRemoved: Schema.optionalKey(Schema.Boolean),
}));
const Score = Schema.Struct({ holographic: Schema.Finite, lexical: Schema.Finite,
  tokenOverlap: Schema.Finite, temporalDecay: Schema.Finite, reinforcement: Schema.Finite,
  trust: Schema.Finite, combined: Schema.Finite });
const SearchReceipt = Schema.Struct({ rootRequestId: Id, queryDigest: Digest,
  ranking: Schema.NullOr(Schema.Struct({ coverage: Schema.Literals(['complete', 'partial']),
    matches: Schema.Array(Schema.Struct({ factId: Id, revision: Revision, score: Score })),
  })), positions: Schema.Array(Count), nextOffset: Schema.NullOr(Count),
});
const Labels = Schema.Array(Text);
const FactIds = Schema.Array(Id);
const Origin = Schema.StructWithRest(Schema.Struct({ kind: Text }), [Schema.Record(Text, Schema.Unknown)]);
const DeliveryOmissions = Schema.Array(Schema.Struct({ contextId: Id, label: Text, reason: Text }));
const DeliveryBudget = Schema.Struct({ capacity: Schema.Finite, occupancy: Schema.Finite,
  requestSize: Schema.Finite, headroom: Schema.Finite, knowledgeAllowance: Schema.Finite,
  tokenCap: Schema.Finite, byteCap: Schema.Finite, estimatedTokens: Schema.optionalKey(Count),
});

export class ForkAdoptionError extends Schema.TaggedError<ForkAdoptionError>()('ForkAdoptionError', {
  reason: Schema.Literals(['invalid-export', 'invalid-binding', 'oversized', 'snapshot-changed',
    'scope-mismatch', 'incomplete', 'stale', 'unscrubbed']),
  path: Text,
}) {}
const invalid = (path: string, reason: ForkAdoptionError['reason'] = 'invalid-export') =>
  new ForkAdoptionError({ reason, path });
const sha256 = (input: string) => createHash('sha256').update(input).digest('hex');
const exact = { onExcessProperty: 'error' } as const;
const read = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, input: unknown, path: string,
  reason: ForkAdoptionError['reason'] = 'invalid-export') => Schema.decodeUnknownEffect(schema, exact)(input)
  .pipe(Effect.mapError(() => invalid(path, reason)));

// JSON.parse validates the syntax, but accepts repeated property names. Check
// names before decoding, including escaped aliases in nested JSON columns.
function unambiguousJson(input: string): unknown {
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
const readJson = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, text: string, path: string) =>
  Effect.try({ try: () => unambiguousJson(text), catch: () => invalid(path) }).pipe(
    Effect.flatMap(value => read(schema, value, path)),
  );

const keyOf = (columns: readonly (string | number)[]) => JSON.stringify(columns);
const tables = ['facts', 'history', 'commands', 'deliveries', 'views', 'summaries'] as const;
const rowKeys = {
  facts: (row: typeof FactRow.Type) => [row.id],
  history: (row: typeof HistoryRow.Type) => [row.sequence],
  commands: (row: typeof CommandRow.Type) => [row.command_id],
  deliveries: (row: typeof DeliveryRow.Type) => [row.attempt_id, row.message_id],
  views: (row: typeof ViewRow.Type) => [row.thread_id, row.fact_id],
  summaries: (row: typeof SummaryRow.Type) => [row.summary_id],
} satisfies { [T in typeof tables[number]]: (row: typeof Snapshot.Type[T][number]) => readonly (string | number)[] };

function checkRows<R extends { readonly project_id: string }>(rows: readonly R[], key: (row: R) =>
  readonly (string | number)[], projectId: string, table: string): ForkAdoptionError | undefined {
  const seen = new Set<string>();
  for (const [i, row] of rows.entries()) {
    const path = table + '[' + i + ']';
    if (row.project_id !== projectId) return invalid(path, 'scope-mismatch');
    const identity = keyOf(key(row));
    if (seen.has(identity)) return invalid(path);
    seen.add(identity);
  }
  return undefined;
}

function citationKey(source: typeof SummarySource.Type): string {
  if (source.kind === 'summary') return source.summaryId;
  const id = source.kind === 'message' ? source.messageId : 'turn_item:' + source.itemId;
  return source.range === undefined ? id : 'range:' + keyOf([
    source.kind, id, source.range.start, source.range.end, source.range.total,
  ]);
}

function hasConflictingReferences(sources: readonly (typeof SummarySource.Type)[]): boolean {
  const identities = new Map<string, string>();
  const lengths = new Map<string, number>();
  for (const source of sources) {
    if (source.kind === 'summary') continue;
    const id = keyOf([source.kind, source.kind === 'message' ? source.messageId : source.itemId]);
    const identity = keyOf([source.threadId, source.digest, source.kind === 'message' ? source.runId ?? '' : '']);
    const previous = identities.get(id);
    if (previous !== undefined && previous !== identity) return true;
    identities.set(id, identity);
    if (!('range' in source) || source.range === undefined) continue;
    const length = lengths.get(id);
    if (length !== undefined && length !== source.range.total) return true;
    lengths.set(id, source.range.total);
  }
  return false;
}

function checkSupersession(facts: ReadonlyMap<string, typeof FactRow.Type>): ForkAdoptionError | undefined {
  const checked = new Set<string>();
  for (const fact of facts.values()) {
    if (fact.supersedes_id !== null && facts.get(fact.supersedes_id)?.superseded_by_id !== fact.id)
      return invalid('facts.supersession', 'incomplete');
    const chain = new Set<string>();
    let current: typeof FactRow.Type | undefined = fact;
    while (current && !checked.has(current.id)) {
      if (chain.has(current.id)) return invalid('facts.supersession');
      chain.add(current.id);
      const next = current.superseded_by_id;
      if (next === null) break;
      current = facts.get(next);
      if (!current) return invalid('facts.supersession', 'incomplete');
    }
    for (const id of chain) checked.add(id);
  }
  return undefined;
}

type SnapshotPayload = Extract<AdoptionExport['payload'], { type: 'snapshot' }>;
type CleanFact = SnapshotPayload['facts'][number];
type CleanSummary = SnapshotPayload['summaries'][number];
type SummaryEntry = { row: typeof SummaryRow.Type; sources: typeof SummaryPayload.Type.sources;
  scrubbed: boolean; children: string[]; turnItems: number };

const verifyHistory = Effect.fn('TraceDecay.verifyForkHistory')(function* (snapshot: typeof Snapshot.Type,
  facts: ReadonlyMap<string, typeof FactRow.Type>) {
  const last = new Map<string, number>();
  let sequence = 0;
  for (const [i, row] of snapshot.history.entries()) {
    const path = 'history[' + i + ']';
    const fact = facts.get(row.fact_id);
    const previous = last.get(row.fact_id);
    if (!fact || (row.related_fact_id !== null && !facts.has(row.related_fact_id)))
      return yield* invalid(path, 'incomplete');
    if (row.sequence <= sequence || row.revision > fact.revision ||
      (previous !== undefined && row.revision < previous)) return yield* invalid(path, 'stale');
    if (previous !== undefined && row.revision - previous > 1) return yield* invalid(path, 'incomplete');
    sequence = row.sequence;
    last.set(row.fact_id, row.revision);
    const sources = yield* readJson(FactSources, row.sources_json, path + '.sources_json');
    yield* readJson(Origin, row.actor_json, path + '.actor_json');
    const reviewed = yield* readJson(FactIds, row.reviewed_fact_ids_json, path + '.reviewed_fact_ids_json');
    if (reviewed.some(id => !facts.has(id))) return yield* invalid(path, 'incomplete');
    if ((row.event === 'forgotten' && fact.status !== 'forgotten') ||
      (fact.status === 'forgotten' && (row.content !== null || sources.length !== 0 || row.reason !== null)) ||
      (row.reason !== null && reviewed.some(id => facts.get(id)?.status === 'forgotten')))
      return yield* invalid(path, 'unscrubbed');
  }
  if ([...facts.values()].some(fact => last.get(fact.id) !== fact.revision))
    return yield* invalid('history', 'incomplete');
});

const inspectReceipts = Effect.fn('TraceDecay.inspectForkReceipts')(function* (snapshot: typeof Snapshot.Type,
  facts: ReadonlyMap<string, typeof FactRow.Type>) {
  const commandIds = new Set(snapshot.commands.map(row => row.command_id));
  let searchReceipts = 0;
  for (const [i, row] of snapshot.commands.entries()) {
    const path = 'commands[' + i + ']';
    if (row.fact_id !== null && !facts.has(row.fact_id)) return yield* invalid(path, 'incomplete');
    if (row.search_json === null) continue;
    if (row.fact_id !== null) return yield* invalid(path);
    const search = yield* readJson(SearchReceipt, row.search_json, path + '.search_json');
    if (!commandIds.has(search.rootRequestId)) return yield* invalid(path, 'incomplete');
    for (const match of search.ranking?.matches ?? []) {
      const fact = facts.get(match.factId);
      if (!fact) return yield* invalid(path, 'incomplete');
      if (match.revision > fact.revision) return yield* invalid(path, 'stale');
    }
    searchReceipts++;
  }
  for (const [i, row] of snapshot.deliveries.entries()) {
    const path = 'deliveries[' + i + ']';
    const items = yield* readJson(DeliveryItems, row.items_json, path + '.items_json');
    yield* readJson(DeliveryOmissions, row.omissions_json, path + '.omissions_json');
    if (row.budget_json !== null) yield* readJson(DeliveryBudget, row.budget_json, path + '.budget_json');
    for (const item of items) {
      if (!sameProject(item.context, snapshot)) return yield* invalid(path, 'scope-mismatch');
      for (const selection of item.context.selections) {
        if (selection.kind !== 'fact') continue;
        const fact = facts.get(selection.factId);
        if (!fact) return yield* invalid(path, 'incomplete');
        if (selection.revision > fact.revision) return yield* invalid(path, 'stale');
        if (fact.status === 'forgotten' && item.contentRemoved !== true)
          return yield* invalid(path, 'unscrubbed');
      }
    }
  }
  if (snapshot.views.some(row => !facts.has(row.fact_id))) return yield* invalid('views', 'incomplete');
  return searchReceipts;
});

const convertSummaries = Effect.fn('TraceDecay.convertForkSummaries')(function* (rows: typeof Snapshot.Type.summaries,
  projectId: string) {
  const entries = new Map<string, SummaryEntry>();
  for (const [i, row] of rows.entries()) {
    const path = 'summaries[' + i + ']';
    const payload = yield* readJson(SummaryPayload, row.payload_json, path + '.payload_json');
    if (payload.projectId !== projectId || payload.threadId !== row.thread_id ||
      payload.sources.some(source => source.threadId !== row.thread_id)) return yield* invalid(path, 'scope-mismatch');
    if (payload.id !== row.summary_id || payload.createdAt !== row.created_at) return yield* invalid(path);
    const keys = new Set(payload.sources.map(citationKey));
    if (keys.size !== payload.sources.length || hasConflictingReferences(payload.sources) ||
      payload.statements.some(statement => statement.citations.some(citation => !keys.has(citation))))
      return yield* invalid(path);
    const children = payload.sources.flatMap(source => source.kind === 'summary' ? [source.summaryId] : []);
    if (children.length !== 0 && children.length !== payload.sources.length) return yield* invalid(path);
    entries.set(payload.id, { row, sources: payload.sources, children, scrubbed: payload.scrubbed ?? false,
      turnItems: payload.sources.filter(source => source.kind === 'turn_item').length });
  }

  // Visit each child before its parents. A missing child or cycle invalidates
  // the input even if a turn-item omission would remove that branch.
  const parents = new Map<string, SummaryEntry[]>();
  const remaining = new Map<string, number>();
  const pending: SummaryEntry[] = [];
  for (const entry of entries.values()) {
    const id = entry.row.summary_id;
    remaining.set(id, entry.children.length);
    if (entry.children.length === 0) pending.push(entry);
    for (const childId of entry.children) {
      const child = entries.get(childId);
      if (!child) return yield* invalid('summaries', 'incomplete');
      if (child.row.thread_id !== entry.row.thread_id) return yield* invalid('summaries', 'scope-mismatch');
      const dependants = parents.get(childId);
      if (dependants) dependants.push(entry);
      else parents.set(childId, [entry]);
    }
  }
  const kept: CleanSummary[] = [];
  const omitted = new Set<string>();
  const losses: Array<{ id: string; turnItemReferences: number; messageReferences: number;
    summaryReferences: number; omittedChildren: string[] }> = [];
  for (const entry of pending) {
    const { summary_id: id, thread_id: threadId, position } = entry.row;
    const omittedChildren = entry.children.filter(childId => omitted.has(childId));
    if (entry.turnItems !== 0 || omittedChildren.length !== 0) {
      omitted.add(id);
      losses.push({ id, turnItemReferences: entry.turnItems, omittedChildren,
        summaryReferences: entry.children.length,
        messageReferences: entry.sources.length - entry.children.length - entry.turnItems });
    } else {
      const sources = entry.sources.flatMap((source): CleanSummary['sources'][number][] => {
        if (source.kind === 'turn_item') return [];
        if (source.kind === 'summary') return [{ kind: 'summary', summaryId: source.summaryId }];
        return [{ ...source, projectId }];
      });
      const [first, ...rest] = sources;
      if (!first) return yield* invalid('summaries');
      kept.push({ id, threadId, position, scrubbed: entry.scrubbed, sources: [first, ...rest] });
    }
    for (const parent of parents.get(id) ?? []) {
      const parentId = parent.row.summary_id;
      const left = (remaining.get(parentId) ?? 0) - 1;
      remaining.set(parentId, left);
      if (left === 0) pending.push(parent);
    }
  }
  if (pending.length !== entries.size) return yield* invalid('summaries');
  return { kept, losses };
});

const makeExport = (source: typeof Owner.Type, target: typeof Owner.Type, revision: number,
  payload: AdoptionExport['payload']) => JSON.stringify({ format: 'tracedecay-project-adoption-v1',
  source, target, revision, payload });

export const convertForkAdoption = Effect.fn('TraceDecay.convertForkAdoption')(function* (
  input: string, attestation: typeof SnapshotBinding.Type,
) {
  const { source, target, revision, sha256: expectedHash, counts } = yield* read(
    SnapshotBinding, attestation, 'attestation', 'invalid-binding',
  );
  if (source.projectId !== target.projectId) return yield* invalid('attestation', 'scope-mismatch');
  if (typeof input !== 'string') return yield* invalid('snapshot');
  if (input.length > maxForkExportBytes || Buffer.byteLength(input) > maxForkExportBytes)
    return yield* invalid('snapshot', 'oversized');
  if (sha256(input) !== expectedHash) return yield* invalid('snapshot', 'snapshot-changed');
  const snapshot = yield* readJson(Snapshot, input, 'snapshot');
  if (!sameProject(snapshot, source)) return yield* invalid('snapshot', 'scope-mismatch');
  for (const table of tables) {
    if (snapshot[table].length !== counts[table]) return yield* invalid(table, 'incomplete');
    // The paired table and key extractor share the same row type by construction.
    const error = checkRows(snapshot[table], rowKeys[table] as (row: typeof Snapshot.Type[typeof table][number]) =>
      readonly (string | number)[], source.projectId, table);
    if (error) return yield* error;
  }

  const indexed = new Map(snapshot.facts.map(row => [row.id, row]));
  const supersessionError = checkSupersession(indexed);
  if (supersessionError) return yield* supersessionError;
  const facts: CleanFact[] = [];
  const userSources: Array<{ factId: string; count: number }> = [];
  const supersessionFactIds: string[] = [];
  const verdictFactIds: string[] = [];
  for (const [i, row] of snapshot.facts.entries()) {
    const path = 'facts[' + i + ']';
    const sources = yield* readJson(FactSources, row.sources_json, path + '.sources_json');
    const entities = yield* readJson(Labels, row.entities_json, path + '.entities_json');
    const tags = yield* readJson(Labels, row.tags_json, path + '.tags_json');
    yield* readJson(Origin, row.origin_json, path + '.origin_json');
    if (row.supersedes_id !== null || row.superseded_by_id !== null) supersessionFactIds.push(row.id);
    if (row.verdict !== null || row.verdict_by !== null || row.verdict_at !== null) verdictFactIds.push(row.id);
    if (row.status === 'forgotten') {
      if (row.content !== null || sources.length !== 0 || entities.length !== 0 || tags.length !== 0)
        return yield* invalid(path, 'unscrubbed');
      if (!row.forgotten_at) return yield* invalid(path, 'incomplete');
      facts.push({ id: row.id, revision: row.revision, status: row.status });
      continue;
    }
    if (!row.content?.trim() || row.forgotten_at !== null) return yield* invalid(path, 'incomplete');
    const messageSources = sources.filter(sourceRef => sourceRef.kind === 'message');
    if (hasConflictingReferences(messageSources)) return yield* invalid(path);
    const messages = messageSources.map(sourceRef => {
      const { kind: _kind, ...ref } = sourceRef;
      return { ...ref, projectId: source.projectId };
    });
    if (messages.length !== sources.length) userSources.push({ factId: row.id, count: sources.length - messages.length });
    facts.push({ id: row.id, revision: row.revision, status: row.status, content: row.content, sources: messages });
  }
  yield* verifyHistory(snapshot, indexed);
  const searchReceipts = yield* inspectReceipts(snapshot, indexed);
  const { kept, losses } = yield* convertSummaries(snapshot.summaries, source.projectId);
  const json = makeExport(source, target, revision, { type: 'snapshot',
    counts: { facts: facts.length, summaries: kept.length }, facts, summaries: kept });
  const review = yield* reviewAdoption(json);
  return { json, review, loss: {
    sourceSha256: expectedHash,
    priorRows: counts,
    omittedRows: { history: counts.history, mutationAndOtherCommands: counts.commands - searchReceipts,
      searchReceipts, deliveries: counts.deliveries, views: counts.views },
    factMetadataRows: counts.facts, supersessionFactIds, verdictFactIds, userSources,
    summaryMetadataRows: kept.length, omittedSummaries: losses,
  } };
});

export const convertForkRetraction = Effect.fn('TraceDecay.convertForkRetraction')(function* (
  attestation: typeof RetractionBinding.Type,
) {
  const { source, target, revision, previousRevision } = yield* read(
    RetractionBinding, attestation, 'attestation', 'invalid-binding',
  );
  if (source.projectId !== target.projectId) return yield* invalid('attestation', 'scope-mismatch');
  if (revision <= previousRevision) return yield* invalid('attestation.revision', 'stale');
  const json = makeExport(source, target, revision, { type: 'retraction' });
  return { json, review: yield* reviewAdoption(json) };
});
