import * as Schema from 'effect/Schema';

// Version 1 of the fork export: flat rows with the fork's exact SQLite column
// names and primitive values. JSON columns stay strings so readback is exact.
export const FORMAT = 't3-project-adoption-v1';

const Id = Schema.String.check(Schema.isNonEmpty());
const Text = Schema.String;
const Nullable = <S extends Schema.Top>(schema: S) => Schema.NullOr(schema);
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Positive = Schema.Int.check(Schema.isGreaterThan(0));

export const FactRow = Schema.Struct({
  id: Id, project_id: Id, status: Schema.Literals(['saved', 'forgotten']), revision: Positive,
  content: Nullable(Text), entities_json: Text, tags_json: Text, kind: Id,
  trust: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  retrieval_count: Count, created_at: Text, updated_at: Text, forgotten_at: Nullable(Text),
  sources_json: Text, origin_json: Text, supersedes_id: Nullable(Id), superseded_by_id: Nullable(Id),
  verdict: Nullable(Schema.Literals(['standing', 'task', 'code'])),
  verdict_by: Nullable(Schema.Literals(['check', 'person', 'agent'])), verdict_at: Nullable(Text),
});
export const HistoryRow = Schema.Struct({
  sequence: Positive, project_id: Id, fact_id: Id, revision: Positive,
  event: Schema.Literals(['baseline', 'created', 'edited', 'confirmed', 'forgotten', 'feedback',
    'superseded', 'curated', 'restored']),
  actor_json: Text, content_digest: Nullable(Text), content: Nullable(Text), sources_json: Text,
  trust_before: Nullable(Schema.Finite), trust_after: Schema.Finite, helpful: Nullable(Schema.Literals([0, 1])),
  related_fact_id: Nullable(Id), created_at: Text, reason: Nullable(Text), reviewed_fact_ids_json: Text,
});
export const CommandRow = Schema.Struct({
  command_id: Id, project_id: Id, fact_id: Nullable(Id), request_digest: Text,
  search_json: Nullable(Text), created_at: Nullable(Text),
});
export const DeliveryRow = Schema.Struct({
  attempt_id: Id, run_id: Id, thread_id: Id, message_id: Id, project_id: Id, provider_instance_id: Id,
  status: Schema.Literals(['prepared', 'sent', 'failed', 'uncertain']), items_json: Text, omissions_json: Text,
  created_at: Text, updated_at: Text, provider_thread_id: Nullable(Text), native_thread_id: Nullable(Text),
  budget_json: Nullable(Text),
});
export const ViewRow = Schema.Struct({ project_id: Id, thread_id: Id, fact_id: Id });
export const SummaryRow = Schema.Struct({
  summary_id: Id, project_id: Id, thread_id: Id, position: Text, created_at: Text, payload_json: Text,
});

export const rows = {
  facts: FactRow, history: HistoryRow, commands: CommandRow,
  deliveries: DeliveryRow, views: ViewRow, summaries: SummaryRow,
} as const;
export type Table = keyof typeof rows;
export const tables = Object.keys(rows) as ReadonlyArray<Table>;

export const Snapshot = Schema.Struct({
  format: Schema.Literal(FORMAT), environmentId: Id, projectId: Id,
  facts: Schema.Array(FactRow), history: Schema.Array(HistoryRow), commands: Schema.Array(CommandRow),
  deliveries: Schema.Array(DeliveryRow), views: Schema.Array(ViewRow), summaries: Schema.Array(SummaryRow),
});
export type Snapshot = typeof Snapshot.Type;

// One manifest and up to 63 parts land in one host commit. The manifest names
// every part, so readback can prove nothing is missing or extra.
export const MANIFEST_KEY = 'manifest';
export const PART_PREFIX = 'part/';
const PartKey = Schema.String.check(Schema.isPattern(/^part\/\d{4}$/));
export const Manifest = Schema.Struct({
  type: Schema.Literal('manifest'), format: Schema.Literal(FORMAT), environmentId: Id, projectId: Id,
  digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  parts: Schema.Array(PartKey).check(Schema.isMaxLength(63)),
  counts: Schema.Struct({
    facts: Count, history: Count, commands: Count, deliveries: Count, views: Count, summaries: Count,
  }),
});
export type Manifest = typeof Manifest.Type;
const part = <T extends Table>(table: T) =>
  Schema.Struct({ type: Schema.Literal('part'), table: Schema.Literal(table), rows: Schema.Array(rows[table]) });
export const Part = Schema.Union(tables.map(part));
export type Part = typeof Part.Type;
export const AdoptionRecord = Schema.Union([Manifest, Part]);

export class AdoptionError extends Schema.TaggedError<AdoptionError>()('AdoptionError', {
  reason: Schema.Literals([
    'unauthorized', 'scope-mismatch', 'invalid-snapshot', 'dangling-reference', 'unscrubbed',
    'oversized', 'different-snapshot', 'occupied', 'corrupt', 'review-changed',
  ]),
  // A row location such as `history[3].reason`, never a stored value.
  path: Schema.optionalKey(Schema.String),
}) {}
