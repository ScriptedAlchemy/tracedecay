import { PLUGIN_OPERATION_MAX_BYTES, PluginOperationScope, ThreadId } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { FeatureEvidence, FeatureEvidenceError, type FeatureEvidenceWorkspace } from '@t3tools/plugin-api/feature-evidence';
import {
  FeatureProjectStorage, FeatureProjectStorageCursor, FeatureProjectStorageError,
  type FeatureProjectStoragePage,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { Decision, decisions } from './impact.ts';
import { decisionKey, prefix } from './impactHost.ts';
import { decisionCandidates, queryTokens } from './recall/rank.ts';
import { identity } from './schema.ts';

const pageSize = 64;
const maxPages = 16;
const maxScan = pageSize * maxPages;
const maxRanked = 128;
const maxResults = 16;
const maxBatch = 32;
const encoder = new TextEncoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
function keyAfter(key: string, previous: string) {
  const left = encoder.encode(key);
  const right = encoder.encode(previous);
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    if (left[index] !== right[index]) return left[index]! > right[index]!;
  }
  return left.length > right.length;
}
const request = Schema.Struct({
  path: Schema.optionalKey(Decision.fields.path),
  revision: Schema.optionalKey(Decision.fields.revision.check(Schema.isGreaterThan(0))),
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096), Schema.makeFilter(value => {
    const count = queryTokens(value).length;
    return count > 0 && count <= 64 && encoder.encode(value).length <= 4096;
  }))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxResults }))),
  page: Schema.optionalKey(Schema.Literal(true)),
  cursor: Schema.optionalKey(Schema.toType(FeatureProjectStorageCursor)),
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
  next: Schema.NullOr(FeatureProjectStorageCursor),
};

export const readDecisions = defineFeatureOperation({
  localId: 'decision-search', version: '1', scope: 'thread', access: 'read',
  input: Schema.StructWithRest(request, [Schema.Record(Schema.String, Schema.Unknown)]).check(
    Schema.makeFilter(value => Object.keys(value).every(key => Object.hasOwn(request.fields, key)) &&
      !(value.cursor && value.path !== undefined && value.revision !== undefined)),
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
  const found = decisionCandidates(tokens, items);
  if (!found) return;
  // Bound native work: rank the strongest lexical matches and report the rest as uncovered.
  const matches = found.length <= maxRanked ? found : [...found]
    .sort((a, b) => b.candidate.fts - a.candidate.fts || b.decision.revision - a.decision.revision)
    .slice(0, maxRanked);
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
  return { mode: 'ranked', decisions: results, complete: matches.length === found.length } as const;
}, Effect.catch(() => Effect.succeed(undefined)));

const sameScope = Schema.toEquivalence(PluginOperationScope);
function active(workspace: FeatureEvidenceWorkspace, scope: PluginOperationScope) {
  return sameScope(workspace.scope, scope) && workspace.cwd === (workspace.worktreePath ?? workspace.workspaceRoot) &&
    !workspace.projectArchived && !workspace.threadArchived && !workspace.projectDeleted && !workspace.threadDeleted;
}

const invalid = () => new FeatureProjectStorageError({ reason: 'invalid-record' });
const decodeDecision = Schema.decodeUnknownEffect(saved, { onExcessProperty: 'error' });
const validRevision = Schema.is(Decision.fields.revision);
const conflict = () => new FeatureProjectStorageError({ reason: 'conflict' });

// Every page belongs to the first page's collection revision; the host refuses a cursor from an older one.
const scan = Effect.fn('TraceDecay.scanDecisions')(function* (path: string | undefined, revision: number | undefined) {
  const storage = yield* FeatureProjectStorage;
  const items: (typeof saved.Type)[] = [];
  const revisions = new Set<number>();
  let cursor: FeatureProjectStoragePage['nextCursor'];
  let scanned = 0;
  let previousKey = '';
  for (let pages = 0; pages < maxPages; pages++) {
    const page: FeatureProjectStoragePage = yield* storage.list(decisions.localId, {
      limit: pageSize, ...(path && { prefix: prefix(path) }), ...(cursor && { cursor }),
    });
    if (!validRevision(page.revision) || page.records.length > pageSize) return yield* invalid();
    if (cursor && page.revision !== cursor.revision) return yield* conflict();
    for (const record of page.records) {
      const item = yield* decodeDecision(record.value).pipe(Effect.mapError(invalid));
      if (record.schemaVersion !== decisions.schemaVersion || (path !== undefined && path !== item.path) ||
        item.revision < 1 || item.revision > page.revision || revisions.has(item.revision) ||
        record.key !== decisionKey(item.path, item.revision) || !keyAfter(record.key, previousKey))
        return yield* invalid();
      revisions.add(item.revision);
      previousKey = record.key;
      if (revision === undefined || item.revision === revision) items.push(item);
    }
    scanned += page.records.length;
    // Revisions are unique, so a reopened revision needs no further pages.
    if (page.complete || (revision !== undefined && items.length))
      return { revision: page.revision, items, scanned, complete: true };
    if (!page.nextCursor || !page.records.length || page.nextCursor.revision !== page.revision ||
      page.nextCursor.afterKey === cursor?.afterKey) return yield* invalid();
    cursor = page.nextCursor;
  }
  return { revision: cursor!.revision, items, scanned, complete: false };
});

export const decisionSearch = implementFeatureOperation(readDecisions, Effect.fn('TraceDecay.decisionSearch')(
  function* ({ path, query, revision, limit = 8, cursor, page: paginate }) {
    const { scope } = yield* FeatureInvocation;
    const service = yield* FeatureServiceInvocation;
    const evidence = yield* FeatureEvidence;
    const before = yield* evidence.readWorkspace;
    if (service.scope.type !== 'thread' || !sameScope(scope, service.scope) || !active(before, scope))
      return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });

    const storage = yield* FeatureProjectStorage;
    const exactKey = path !== undefined && revision !== undefined ? decisionKey(path, revision) : undefined;
    const filter = path === undefined ? {} : { prefix: prefix(path) };
    if (!paginate && !cursor && exactKey === undefined) {
      const page = yield* scan(path, revision);
      const results = query === undefined ? {
        mode: 'list' as const, complete: true,
        decisions: page.items.sort((a, b) => b.revision - a.revision).map(item => ({ ...item, source: 'unavailable' as const })),
      } : yield* rank(query, page.items, before.worktreePath);
      const after = yield* evidence.readWorkspace;
      if (!active(after, scope) || before.workspaceRoot !== after.workspaceRoot || before.worktreePath !== after.worktreePath ||
        before.revision !== after.revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
      const current = yield* storage.list(decisions.localId, { limit: 1, ...filter });
      if (current.revision !== page.revision) return yield* conflict();
      if (!results) return { state: 'unavailable', mode: 'ranked' } as const;
      const { complete, ...found } = results;
      const response = { state: 'ready', projectRevision: page.revision, scanned: page.scanned,
        coverage: 'complete', more: false, next: null, ...found } as const;
      const count = response.decisions.length;
      if (count > limit) response.decisions.length = limit;
      while (bytes(response) > PLUGIN_OPERATION_MAX_BYTES) {
        if (response.decisions.length <= 1) return yield* invalid();
        response.decisions.pop();
      }
      return page.complete && complete && response.decisions.length === count ? response :
        { ...response, coverage: 'partial', more: true } as const;
    }
    // Palette pages preserve storage-key order across requests. Ranking is local to
    // each returned page so earlier candidates cannot strand a later match.
    const page: FeatureProjectStoragePage = exactKey === undefined
      ? yield* storage.list(decisions.localId, { limit: pageSize, ...filter, ...(cursor && { cursor }) })
      : yield* storage.read(decisions.localId, exactKey).pipe(Effect.map(({ revision, record }) => ({
        revision, records: record === null ? [] : [record], complete: true,
      })));
    if (!validRevision(page.revision) || page.records.length > pageSize ||
      (!page.complete && (!page.records.length || !page.nextCursor))) return yield* invalid();
    if (cursor && cursor.revision !== page.revision)
      return yield* new FeatureProjectStorageError({ reason: 'conflict' });
    const after = (afterKey: string): typeof FeatureProjectStorageCursor.Type => ({
      pluginId: identity.pluginId, collectionId: decisions.localId,
      environmentId: scope.environmentId, projectId: scope.projectId,
      revision: page.revision, afterKey, prefix: filter.prefix ?? '',
    });
    const items: (typeof saved.Type)[] = [];
    const revisions = new Set<number>();
    const tokens = new Set(query === undefined ? [] : queryTokens(query));
    let consumed = 0;
    let previousKey = cursor?.afterKey ?? '';
    for (const record of page.records) {
      const item = yield* decodeDecision(record.value).pipe(Effect.mapError(invalid));
      if (record.schemaVersion !== decisions.schemaVersion || (path !== undefined && path !== item.path) ||
        item.revision < 1 || item.revision > page.revision || revisions.has(item.revision) ||
        record.key !== decisionKey(item.path, item.revision) || !keyAfter(record.key, previousKey) ||
        (exactKey !== undefined && record.key !== exactKey))
        return yield* invalid();
      revisions.add(item.revision);
      const matches = (revision === undefined || item.revision === revision) &&
        (query === undefined || queryTokens(item.note + ' ' + item.path).some(token => tokens.has(token)));
      const candidates = matches ? [...items, item] : items;
      // Reserve the entire continuation and more than the maximum JSON size of the two rank fields.
      // Stop before consuming a match that cannot be returned, so the next page cannot skip it.
      const size = bytes({
        state: 'ready', mode: query === undefined ? 'list' : 'ranked', projectRevision: page.revision,
        coverage: 'partial', more: true, scanned: maxScan, next: after(record.key),
        decisions: candidates.map(item => ({ ...item, source: 'unavailable' })),
      }) + (query === undefined ? 0 : candidates.length * 80);
      if ((matches && items.length === limit) || size > PLUGIN_OPERATION_MAX_BYTES) {
        if (!consumed) return yield* invalid();
        break;
      }
      if (matches) items.push(item);
      previousKey = record.key;
      consumed++;
    }
    const next = consumed < page.records.length || !page.complete ? after(previousKey) : null;
    const results = query === undefined ? {
      mode: 'list' as const,
      decisions: items.sort((a, b) => b.revision - a.revision).map(item => ({ ...item, source: 'unavailable' as const })),
    } : yield* rank(query, items, before.worktreePath);
    const current = yield* evidence.readWorkspace;
    if (!active(current, scope) || before.workspaceRoot !== current.workspaceRoot || before.worktreePath !== current.worktreePath ||
      before.revision !== current.revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
    // Workspace revisions do not change when a project collection is edited. Fence the collection
    // after all asynchronous work too, including native ranking and the final workspace observation.
    const observed = exactKey === undefined
      ? yield* storage.list(decisions.localId, { limit: 1, ...filter })
      : yield* storage.read(decisions.localId, exactKey);
    if (observed.revision !== page.revision) return yield* conflict();

    if (!results) return { state: 'unavailable', mode: 'ranked' } as const;
    const { complete: _complete, ...found } = { complete: true, ...results };
    const response = {
      state: 'ready', projectRevision: page.revision, scanned: consumed,
      coverage: cursor || next ? 'partial' : 'complete', more: next !== null, next, ...found,
    } as const;
    if (bytes(response) > PLUGIN_OPERATION_MAX_BYTES) return yield* invalid();
    return response;
  },
));
