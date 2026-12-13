import { PLUGIN_OPERATION_MAX_BYTES, PluginOperationScope, ThreadId } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { FeatureEvidence, FeatureEvidenceError, type FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectStorage, FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { Decision, decisions } from './impact.ts';
import { decisionKey, prefix } from './impactHost.ts';
import { decisionCandidates, queryTokens } from './recall/rank.ts';

const maxScan = 64;
const maxResults = 16;
const maxBatch = 32;
const encoder = new TextEncoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
const request = Schema.Struct({
  path: Schema.optionalKey(Decision.fields.path),
  revision: Schema.optionalKey(Decision.fields.revision.check(Schema.isGreaterThan(0))),
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096), Schema.makeFilter(value => {
    const count = queryTokens(value).length;
    return count > 0 && count <= 64 && encoder.encode(value).length <= 4096;
  }))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxResults }))),
});
const unit = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const score = Schema.Struct({
  rawCosine: Schema.Number.check(Schema.isBetween({ minimum: -1.0000001, maximum: 1.0000001 })),
  holographic: unit, decay: unit.check(Schema.isGreaterThan(0)), reinforcement: Schema.Literal(1), score: unit,
  scoreMillionths: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 })),
}).check(Schema.makeFilter(row => row.score <= row.decay && Math.round(row.score * 1_000_000) === row.scoreMillionths));
const decodeScores = Schema.decodeUnknownEffect(Schema.Array(score).check(Schema.isMaxLength(maxBatch)));
const saved = Schema.Struct({
  ...Decision.fields, threadId: ThreadId,
  authoredAt: Decision.fields.authoredAt.check(Schema.makeFilter(value => {
    const time = Date.parse(value);
    return time > 0 && new Date(time).toISOString().replace('.000Z', 'Z') === value.replace('.000Z', 'Z');
  })),
});
const cited = { ...saved.fields, source: Schema.Literal('unavailable') };
const ranked = Schema.Struct({ ...cited, scoreMillionths: score.fields.scoreMillionths, decay: score.fields.decay });
const ready = {
  state: Schema.Literal('ready'), projectRevision: Decision.fields.revision,
  coverage: Schema.Literals(['complete', 'partial']), more: Schema.Boolean,
  scanned: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxScan })),
};

export const readDecisions = defineFeatureOperation({
  localId: 'decision-search', version: '1', scope: 'thread', access: 'read',
  input: Schema.StructWithRest(request, [Schema.Record(Schema.String, Schema.Unknown)]).check(
    Schema.makeFilter(value => Object.keys(value).every(key => Object.hasOwn(request.fields, key))),
  ),
  output: Schema.Union([
    Schema.Struct({ ...ready, mode: Schema.Literal('list'),
      decisions: Schema.Array(Schema.Struct(cited)).check(Schema.isMaxLength(maxResults)) }),
    Schema.Struct({ ...ready, mode: Schema.Literal('ranked'),
      decisions: Schema.Array(ranked).check(Schema.isMaxLength(maxResults)) }),
    Schema.Struct({ state: Schema.Literal('unavailable'), mode: Schema.Literal('ranked') }),
  ]),
  error: FeatureProjectStorageError,
});

const rank = Effect.fn('TraceDecay.rankDecisions')(function* (
  query: string, items: (typeof saved.Type)[], worktreePath: string | null,
) {
  const { queryProjectWorker } = yield* FeatureInvocation;
  if (!queryProjectWorker) return;
  const tokens = queryTokens(query);
  const matches = decisionCandidates(tokens, items);
  if (!matches) return;
  const now = yield* Clock.currentTimeMillis;
  const fixed = bytes({
    id: Number.MAX_SAFE_INTEGER, worktreePath, input: { memoryRank: { query, tokens, now, candidates: [] } },
  });
  const results: (typeof ranked.Type)[] = [];
  for (let start = 0; start < matches.length;) {
    let size = fixed;
    let end = start;
    while (end < matches.length && end - start < maxBatch) {
      size += bytes(matches[end]!.candidate) + 1;
      if (size > PLUGIN_OPERATION_MAX_BYTES) break;
      end++;
    }
    if (start === end) return;
    const candidates = matches.slice(start, end).map(match => match.candidate);
    const rows = yield* queryProjectWorker('project', 'engine', { memoryRank: { query, tokens, now, candidates } }).pipe(
      Effect.flatMap(decodeScores),
    );
    if (rows.length !== candidates.length) return;
    for (const [index, { scoreMillionths, decay }] of rows.entries()) {
      results.push({ ...matches[start + index]!.decision, source: 'unavailable', scoreMillionths, decay });
    }
    start = end;
  }
  results.sort((a, b) => b.scoreMillionths - a.scoreMillionths || b.revision - a.revision);
  return { mode: 'ranked', decisions: results } as const;
}, Effect.catch(() => Effect.succeed(undefined)));

const sameScope = Schema.toEquivalence(PluginOperationScope);
function active(workspace: FeatureEvidenceWorkspace, scope: PluginOperationScope) {
  return sameScope(workspace.scope, scope) && workspace.cwd === (workspace.worktreePath ?? workspace.workspaceRoot) &&
    !workspace.projectArchived && !workspace.threadArchived && !workspace.projectDeleted && !workspace.threadDeleted;
}

const invalid = () => new FeatureProjectStorageError({ reason: 'invalid-record' });
const decodeDecision = Schema.decodeUnknownEffect(saved, { onExcessProperty: 'error' });
const validRevision = Schema.is(Decision.fields.revision);

export const decisionSearch = implementFeatureOperation(readDecisions, Effect.fn('TraceDecay.decisionSearch')(
  function* ({ path, query, revision, limit = 8 }) {
    const { scope } = yield* FeatureInvocation;
    const service = yield* FeatureServiceInvocation;
    const evidence = yield* FeatureEvidence;
    const before = yield* evidence.readWorkspace;
    if (service.scope.type !== 'thread' || !sameScope(scope, service.scope) || !active(before, scope))
      return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });

    const storage = yield* FeatureProjectStorage;
    const page = yield* storage.list(decisions.localId, { limit: maxScan, ...(path && { prefix: prefix(path) }) });
    if (!validRevision(page.revision) || page.records.length > maxScan) return yield* invalid();
    const items: (typeof saved.Type)[] = [];
    const revisions = new Set<number>();
    for (const record of page.records) {
      const item = yield* decodeDecision(record.value).pipe(Effect.mapError(invalid));
      if (record.schemaVersion !== decisions.schemaVersion || (path !== undefined && path !== item.path) ||
        item.revision < 1 || item.revision > page.revision || revisions.has(item.revision) ||
        record.key !== decisionKey(item.path, item.revision))
        return yield* invalid();
      revisions.add(item.revision);
      if (revision === undefined || item.revision === revision) items.push(item);
    }
    const results = query === undefined ? {
      mode: 'list' as const,
      decisions: items.sort((a, b) => b.revision - a.revision).map(item => ({ ...item, source: 'unavailable' as const })),
    } : yield* rank(query, items, before.worktreePath);
    const after = yield* evidence.readWorkspace;
    if (!active(after, scope) || before.workspaceRoot !== after.workspaceRoot || before.worktreePath !== after.worktreePath ||
      before.revision !== after.revision) return yield* new FeatureEvidenceError({ reason: 'stale' });

    if (!results) return { state: 'unavailable', mode: 'ranked' } as const;
    const response = {
      state: 'ready', projectRevision: page.revision, scanned: page.records.length,
      coverage: 'complete', more: false, ...results,
    } as const;
    const count = response.decisions.length;
    if (count > limit) response.decisions.length = limit;
    while (bytes(response) > PLUGIN_OPERATION_MAX_BYTES) {
      if (response.decisions.length <= 1) return yield* invalid();
      response.decisions.pop();
    }
    return page.complete && response.decisions.length === count ? response :
      { ...response, coverage: 'partial', more: true } as const;
  },
));
