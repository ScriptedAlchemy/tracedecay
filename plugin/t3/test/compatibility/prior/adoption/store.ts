import { createHash } from 'node:crypto';
import {
  CommandId, ConversationSummary, ConversationSummaryStatement, KnowledgeDigest, KnowledgeFactSource,
  KnowledgeOrigin, KnowledgeScore, NonNegativeInt, PositiveInt, ProjectFactId,
  ProjectKnowledgeDeliveryBudget, ProjectKnowledgeDeliveryItem, ProjectKnowledgeDeliveryOmission,
  conversationSummarySourceKey,
} from '@t3tools/contracts';
import {
  FeatureProjectStorage, FeatureProjectStorageError, FeatureProjectStorageWriter,
  type FeatureProjectCollectionImplementation, type FeatureProjectStorageCommit,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as Struct from 'effect/Struct';

import {
  AdoptionError, AdoptionRecord, FORMAT, MANIFEST_KEY, Manifest, PART_PREFIX, Part, Snapshot, tables,
  type Table,
} from './schema.ts';

// A dedicated, write-once copy of one fork project for offline migration
// inspection. T3 stays the live writer and the only server of original evidence.
export const adoptionCollection: FeatureProjectCollectionImplementation = {
  declaration: { localId: 'adoption', schemaVersion: 1, minimumReaderVersion: 1, migrations: [] },
  schema: AdoptionRecord as Schema.Codec<unknown, unknown>,
  migrations: [],
};
const ID = adoptionCollection.declaration.localId;
const RECORD_BYTES = 65_536;
const COMMIT_BYTES = 262_144;
const MAX_CHANGES = 64;

type Reason = AdoptionError['reason'];
type Refusal = readonly [Reason, string];
const refuse = ([reason, path]: Refusal) => new AdoptionError({ reason, path });
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const json = (text: string): Option.Option<unknown> => {
  try { return Option.some(JSON.parse(text)); } catch { return Option.none(); }
};
const exact = { onExcessProperty: 'error' } as const;
const parses = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) => {
  const decode = Schema.decodeUnknownOption(Schema.fromJsonString(schema), exact);
  return (text: string) => Option.isSome(decode(text));
};
const strings = Schema.Array(Schema.String);
const labels = parses(strings);
const sources = parses(Schema.Array(KnowledgeFactSource));
const origin = parses(KnowledgeOrigin);
const omissions = parses(Schema.Array(ProjectKnowledgeDeliveryOmission));
const budget = parses(ProjectKnowledgeDeliveryBudget);
const factIds = Schema.decodeUnknownOption(Schema.fromJsonString(strings));
const searchReceipt = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  rootRequestId: CommandId,
  queryDigest: KnowledgeDigest,
  ranking: Schema.NullOr(Schema.Struct({
    matches: Schema.Array(Schema.Struct({ factId: ProjectFactId, revision: PositiveInt, score: KnowledgeScore }))
      .check(Schema.isMaxLength(1000)),
    coverage: Schema.Literals(['complete', 'partial']),
  })),
  positions: Schema.Array(NonNegativeInt).check(Schema.isMaxLength(50)),
  nextOffset: Schema.NullOr(NonNegativeInt),
})), exact);
const items = Schema.decodeUnknownOption(
  Schema.Array(ProjectKnowledgeDeliveryItem.mapFields(Struct.omit(['text']))), exact);
const summary = Schema.decodeUnknownOption(ConversationSummary.mapFields(fields => ({
  ...fields,
  _revision: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/))),
  statements: Schema.Array(ConversationSummaryStatement.mapFields(Struct.omit(['text'])))
    .check(Schema.isMinLength(1), Schema.isMaxLength(8)),
})), exact);
const hasText = (value: unknown) => value !== null && typeof value === 'object' && Object.hasOwn(value, 'text');
const anyText = (list: unknown) => Array.isArray(list) && list.some(hasText);

// SQLite orders TEXT keys by bytes; the exporter must use the same order.
type Key = ReadonlyArray<string | number>;
const keys: { readonly [T in Table]: (row: Snapshot[T][number]) => Key } = {
  facts: row => [row.id], history: row => [row.sequence], commands: row => [row.command_id],
  deliveries: row => [row.attempt_id, row.message_id], views: row => [row.thread_id, row.fact_id],
  summaries: row => [row.summary_id],
};
const compare = (a: Key, b: Key) => {
  for (const [i, left] of a.entries()) {
    const right = b[i]!;
    const order = typeof left === 'number' ? left - (right as number)
      : Buffer.compare(Buffer.from(left), Buffer.from(right as string));
    if (order !== 0) return order;
  }
  return 0;
};

function hasCycle(edges: Map<string, string[]>) {
  const incoming = new Map<string, number>();
  for (const children of edges.values()) for (const child of children)
    if (edges.has(child)) incoming.set(child, (incoming.get(child) ?? 0) + 1);
  const roots = [...edges.keys()].filter(id => !incoming.has(id));
  for (const id of roots) {
    for (const child of edges.get(id)!) {
      const count = incoming.get(child);
      if (count === undefined) continue;
      if (count === 1) roots.push(child);
      else incoming.set(child, count - 1);
    }
  }
  return roots.length !== edges.size;
}

// References and tombstones are checked within the snapshot. Thread, message
// and child-summary sources are T3's: T3 revalidates them, and a cleaned-up child
// summary stays a dangling citation that T3 reports as unavailable.
function inspect(s: Snapshot): Refusal | undefined {
  for (const table of tables) {
    const rows: ReadonlyArray<Snapshot[Table][number]> = s[table];
    const key = keys[table] as (row: Snapshot[Table][number]) => Key;
    for (const [i, row] of rows.entries()) {
      if (row.project_id !== s.projectId) return ['scope-mismatch', `${table}[${i}].project_id`];
      if (i > 0 && compare(key(rows[i - 1]!), key(row)) >= 0) return ['invalid-snapshot', `${table}[${i}]`];
    }
  }
  const facts = new Map(s.facts.map(fact => [fact.id, fact]));
  const forgotten = new Set(s.facts.filter(fact => fact.status === 'forgotten').map(fact => fact.id));
  for (const [i, fact] of s.facts.entries()) {
    const at = `facts[${i}]`;
    for (const column of ['entities_json', 'tags_json'] as const)
      if (!labels(fact[column])) return ['invalid-snapshot', `${at}.${column}`];
    if (!sources(fact.sources_json)) return ['invalid-snapshot', `${at}.sources_json`];
    if (!origin(fact.origin_json)) return ['invalid-snapshot', `${at}.origin_json`];
    if (fact.status === 'forgotten'
      ? fact.content !== null || fact.entities_json !== '[]' || fact.tags_json !== '[]' ||
        fact.sources_json !== '[]' || fact.forgotten_at === null
      : fact.content === null) return [fact.status === 'forgotten' ? 'unscrubbed' : 'invalid-snapshot', at];
    const replaced = fact.supersedes_id === null ? undefined : facts.get(fact.supersedes_id);
    if (fact.supersedes_id !== null && (replaced?.superseded_by_id !== fact.id || replaced.id === fact.id))
      return ['dangling-reference', `${at}.supersedes_id`];
    if (fact.superseded_by_id !== null && (!facts.has(fact.superseded_by_id) || fact.superseded_by_id === fact.id))
      return ['dangling-reference', `${at}.superseded_by_id`];
  }
  if (hasCycle(new Map(s.facts.map(row => [row.id, row.superseded_by_id ? [row.superseded_by_id] : []]))))
    return ['invalid-snapshot', 'facts'];
  const lastRevision = new Map<string, number>();
  for (const [i, entry] of s.history.entries()) {
    const at = `history[${i}]`;
    const fact = facts.get(entry.fact_id);
    if (!fact) return ['dangling-reference', `${at}.fact_id`];
    if (entry.revision > fact.revision || entry.revision < (lastRevision.get(entry.fact_id) ?? 0))
      return ['invalid-snapshot', `${at}.revision`];
    lastRevision.set(entry.fact_id, entry.revision);
    if (entry.event === 'forgotten' && !forgotten.has(entry.fact_id)) return ['unscrubbed', at];
    if (entry.related_fact_id !== null && !facts.has(entry.related_fact_id))
      return ['dangling-reference', `${at}.related_fact_id`];
    const reviewed = factIds(entry.reviewed_fact_ids_json);
    if (Option.isNone(reviewed)) return ['invalid-snapshot', `${at}.reviewed_fact_ids_json`];
    if (reviewed.value.some(id => !facts.has(id))) return ['dangling-reference', `${at}.reviewed_fact_ids_json`];
    if (!origin(entry.actor_json)) return ['invalid-snapshot', `${at}.actor_json`];
    if (!sources(entry.sources_json)) return ['invalid-snapshot', `${at}.sources_json`];
    // Forget erases every revision's body, citations and rationale, and any curator
    // rationale that reviewed the fact. A residual here would resurrect it.
    if (forgotten.has(entry.fact_id) && (entry.content !== null || entry.sources_json !== '[]' || entry.reason !== null))
      return ['unscrubbed', at];
    if (entry.reason !== null && reviewed.value.some(id => forgotten.has(id))) return ['unscrubbed', `${at}.reason`];
  }
  if (s.facts.some(row => lastRevision.get(row.id) !== row.revision)) return ['invalid-snapshot', 'history'];
  for (const [i, command] of s.commands.entries()) {
    if (command.fact_id !== null && !facts.has(command.fact_id)) return ['dangling-reference', `commands[${i}].fact_id`];
    if (command.search_json === null) continue;
    const receipt = searchReceipt(command.search_json);
    if (Option.isNone(receipt) || command.fact_id !== null) return ['invalid-snapshot', `commands[${i}].search_json`];
    for (const match of receipt.value.ranking?.matches ?? []) {
      const fact = facts.get(match.factId);
      if (!fact || match.revision > fact.revision) return ['dangling-reference', `commands[${i}].search_json`];
    }
  }
  for (const [i, delivery] of s.deliveries.entries()) {
    const at = `deliveries[${i}]`;
    const raw = json(delivery.items_json);
    if (Option.isSome(raw) && anyText(raw.value)) return ['unscrubbed', `${at}.items_json`];
    const decoded = Option.flatMap(raw, items);
    if (Option.isNone(decoded)) return ['invalid-snapshot', `${at}.items_json`];
    for (const item of decoded.value) {
      if (item.context.projectId !== s.projectId || item.context.environmentId !== s.environmentId)
        return ['scope-mismatch', `${at}.items_json`];
      for (const selection of item.context.selections) {
        if (selection.kind !== 'fact') continue;
        const fact = facts.get(selection.factId);
        if (!fact || selection.revision > fact.revision) return ['dangling-reference', `${at}.items_json`];
        if (forgotten.has(selection.factId) && item.contentRemoved !== true) return ['unscrubbed', `${at}.items_json`];
      }
    }
    if (!omissions(delivery.omissions_json)) return ['invalid-snapshot', `${at}.omissions_json`];
    if (delivery.budget_json !== null && !budget(delivery.budget_json)) return ['invalid-snapshot', `${at}.budget_json`];
  }
  for (const [i, view] of s.views.entries())
    if (!facts.has(view.fact_id)) return ['dangling-reference', `views[${i}].fact_id`];
  const summaries = new Map(s.summaries.map(row => [row.summary_id, row]));
  const lineage = new Map<string, string[]>();
  for (const [i, row] of s.summaries.entries()) {
    const at = `summaries[${i}].payload_json`;
    const raw = json(row.payload_json);
    if (Option.isSome(raw) && anyText((raw.value as { statements?: unknown } | null)?.statements))
      return ['unscrubbed', at];
    const decoded = Option.flatMap(raw, summary);
    if (Option.isNone(decoded)) return ['invalid-snapshot', at];
    const payload = decoded.value;
    if (payload.id !== row.summary_id || payload.threadId !== row.thread_id || payload.createdAt !== row.created_at)
      return ['invalid-snapshot', at];
    if (payload.projectId !== s.projectId) return ['scope-mismatch', at];
    const cited = new Set(payload.sources.map(conversationSummarySourceKey));
    if (cited.size !== payload.sources.length) return ['invalid-snapshot', at];
    if (payload.statements.some(statement => statement.citations.some(key => !cited.has(key))))
      return ['dangling-reference', at];
    const children: string[] = [];
    for (const source of payload.sources) {
      if (source.threadId !== row.thread_id) return ['invalid-snapshot', at];
      if (source.kind !== 'summary') {
        const range = source.range;
        if (range && (range.start >= range.end || range.end > range.total)) return ['invalid-snapshot', at];
        continue;
      }
      if (source.summaryId === row.summary_id) return ['invalid-snapshot', at];
      const child = summaries.get(source.summaryId);
      if (child && child.thread_id !== row.thread_id) return ['dangling-reference', at];
      children.push(source.summaryId);
    }
    lineage.set(row.summary_id, children);
  }
  if (hasCycle(lineage)) return ['invalid-snapshot', 'summaries'];
  return undefined;
}

const decodeSnapshot = Schema.decodeUnknownEffect(Snapshot, exact);
// Decoding rebuilds rows in declared column order, so the digest is canonical.
type ProjectScope = { readonly environmentId: string; readonly projectId: string };
const validate = Effect.fn('TraceDecay.validateAdoption')(function* (input: unknown, scope: ProjectScope) {
  const snapshot = yield* decodeSnapshot(input).pipe(
    Effect.mapError(() => new AdoptionError({ reason: 'invalid-snapshot', path: 'snapshot' })));
  if (snapshot.environmentId !== scope.environmentId || snapshot.projectId !== scope.projectId)
    return yield* new AdoptionError({ reason: 'scope-mismatch', path: 'snapshot' });
  const refusal = inspect(snapshot);
  if (refusal) return yield* refuse(refusal);
  return snapshot;
});
const digestOf = (snapshot: Snapshot) => createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');

// Everything lands in one host commit, so a crash publishes all of it or none.
function plan(snapshot: Snapshot, digest: string): {
  readonly commit: FeatureProjectStorageCommit; readonly manifest: Manifest;
} | AdoptionError {
  const parts: Array<{ table: Table; rows: unknown[]; size: number }> = [];
  for (const table of tables) {
    let current: (typeof parts)[number] | undefined;
    for (const row of snapshot[table]) {
      const size = bytes(row);
      if (current && current.size + size + 1 <= RECORD_BYTES) {
        current.rows.push(row);
        current.size += size + 1;
        continue;
      }
      current = { table, rows: [row], size: bytes({ type: 'part', table, rows: [] }) + size };
      if (current.size > RECORD_BYTES) return new AdoptionError({ reason: 'oversized', path: table });
      parts.push(current);
    }
  }
  const names = parts.map((_, i) => `${PART_PREFIX}${String(i).padStart(4, '0')}`);
  const manifest: Manifest = {
    type: 'manifest', format: FORMAT, environmentId: snapshot.environmentId, projectId: snapshot.projectId,
    digest, parts: names,
    counts: Object.fromEntries(tables.map(table => [table, snapshot[table].length])) as Manifest['counts'],
  };
  const commit = {
    mutationId: `adoption.${digest}`, expectedRevision: 0,
    changes: [
      { type: 'put', key: MANIFEST_KEY, value: manifest },
      ...parts.map(({ table, rows }, i) => ({ type: 'put', key: names[i]!, value: { type: 'part', table, rows } })),
    ],
  } as FeatureProjectStorageCommit;
  if (commit.changes.length > MAX_CHANGES || bytes(commit) > COMMIT_BYTES)
    return new AdoptionError({ reason: 'oversized', path: 'commit' });
  return { commit, manifest };
}

const authorize = Effect.fn('TraceDecay.authorizeAdoption')(function* () {
  const { scope, principal } = yield* FeatureServiceInvocation;
  if (scope.type === 'environment' || !('taskId' in principal)) return yield* new AdoptionError({ reason: 'unauthorized' });
  return scope;
});

const decodeManifest = Schema.decodeUnknownEffect(Manifest);
const decodePart = Schema.decodeUnknownEffect(Part);
const corrupt = (path: string) => () => new AdoptionError({ reason: 'corrupt', path });
function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const nested of Object.values(value)) freeze(nested);
    Object.freeze(value);
  }
  return value;
}

// Readback re-proves the whole copy: every listed part, nothing extra, the same
// references and tombstones, and the digest recorded at adoption.
const load = Effect.fn('TraceDecay.loadAdoption')(function* (scope: ProjectScope) {
  const storage = yield* FeatureProjectStorage;
  const { revision, record } = yield* storage.read(ID, MANIFEST_KEY);
  if (!record) {
    if (revision !== 0) return yield* new AdoptionError({ reason: 'occupied' });
    return null;
  }
  const manifest = yield* decodeManifest(record.value).pipe(Effect.mapError(corrupt(MANIFEST_KEY)));
  if (manifest.environmentId !== scope.environmentId || manifest.projectId !== scope.projectId)
    return yield* corrupt(MANIFEST_KEY)();
  const stored = new Map<string, Part>();
  let cursor: Parameters<typeof storage.list>[1]['cursor'];
  do {
    const page = yield* storage.list(ID, { limit: 64, ...(cursor ? { cursor } : {}) });
    if (page.revision !== revision) return yield* new FeatureProjectStorageError({ reason: 'conflict' });
    for (const entry of page.records)
      if (entry.key !== MANIFEST_KEY) stored.set(entry.key, yield* decodePart(entry.value).pipe(Effect.mapError(corrupt(entry.key))));
    cursor = page.nextCursor;
  } while (cursor);
  if (stored.size !== manifest.parts.length) return yield* corrupt(PART_PREFIX)();
  const wire: Record<string, unknown> = {
    format: manifest.format, environmentId: manifest.environmentId, projectId: manifest.projectId,
    ...Object.fromEntries(tables.map(table => [table, [] as unknown[]])),
  };
  for (const key of manifest.parts) {
    const part = stored.get(key);
    if (!part) return yield* corrupt(key)();
    (wire[part.table] as unknown[]).push(...part.rows);
  }
  if (tables.some(table => (wire[table] as unknown[]).length !== manifest.counts[table])) return yield* corrupt('counts')();
  const snapshot = yield* validate(wire, scope).pipe(Effect.mapError(error => corrupt(error.path ?? 'snapshot')()));
  if (digestOf(snapshot) !== manifest.digest) return yield* corrupt('digest')();
  return { revision, digest: manifest.digest, snapshot: freeze(snapshot) };
});

const prepare = Effect.fn('TraceDecay.prepareAdoption')(function* (input: unknown) {
  const scope = yield* authorize();
  const snapshot = yield* validate(input, scope);
  const digest = digestOf(snapshot);
  const planned = plan(snapshot, digest);
  if (planned instanceof AdoptionError) return yield* planned;
  return { scope, ...planned };
});

export const reviewAdoption = Effect.fn('TraceDecay.reviewAdoption')(function* (input: unknown) {
  const { manifest: { environmentId, projectId, counts, digest }, commit } = yield* prepare(input);
  return { environmentId, projectId, counts, digest, commitBytes: bytes(commit) };
});

export const adoptProject = Effect.fn('TraceDecay.adoptProject')(function* (input: unknown, reviewedDigest: string) {
  const { scope, manifest: { digest }, commit } = yield* prepare(input);
  if (digest !== reviewedDigest) return yield* new AdoptionError({ reason: 'review-changed' });
  // An exact retry is harmless from any task; a different snapshot never replaces the first.
  const settle = Effect.fn('TraceDecay.settleAdoption')(function* () {
    const existing = yield* load(scope);
    if (!existing) return undefined;
    if (existing.digest !== digest) return yield* new AdoptionError({ reason: 'different-snapshot' });
    return { revision: existing.revision, replayed: true };
  });
  const prior = yield* settle();
  if (prior) return prior;
  const writer = yield* FeatureProjectStorageWriter;
  return yield* writer.commit(ID, commit).pipe(
    Effect.catchIf(error => error.reason === 'conflict', () => settle().pipe(
      Effect.flatMap(result => result ? Effect.succeed(result) : Effect.fail(new AdoptionError({ reason: 'occupied' }))))),
  );
});

export const readAdoption = Effect.fn('TraceDecay.readAdoption')(function* (currentExport: unknown) {
  const scope = yield* authorize();
  const current = yield* validate(currentExport, scope);
  const stored = yield* load(scope);
  if (!stored) return null;
  if (stored.digest !== digestOf(current)) return yield* new AdoptionError({ reason: 'different-snapshot' });
  return stored.snapshot;
});
