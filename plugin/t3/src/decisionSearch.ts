import { PLUGIN_OPERATION_MAX_BYTES, type PluginOperationScope } from '@t3tools/contracts';
import { maxPages, maxScan, pageSize, ranked, readDecisions, saved, score } from './decisionSearchDefinition.ts';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import {
  FeatureProjectStorage, FeatureProjectStorageCursor, FeatureProjectStorageError,
  type FeatureProjectStoragePage, type FeatureProjectStorageScanPage,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import * as Option from 'effect/Option';
import { citedStates } from './citation.ts';
import { Decision, decisions } from './impact.ts';
import { decisionKey, prefix } from './impactHost.ts';
import { decisionCandidates, queryTokens } from './recall/rank.ts';
import { identity } from './schema.ts';
import { activeWorkspace, sameScope } from './workspaceScope.ts';

const maxRanked = 128;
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

export { readDecisions };
const decodeScores = Schema.decodeUnknownEffect(Schema.Array(score).check(Schema.isMaxLength(maxBatch)));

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

/**
 * Compare each returned citation with its checkout's current file, as impact does. A read without checkout
 * access, or one the reader does not answer in time, leaves every source unavailable.
 */
const withSources = Effect.fn('TraceDecay.decisionSources')(function* <Found extends { readonly decisions: readonly (typeof saved.Type)[] }>(
  found: Found | undefined,
) {
  const { queryProjectWorker } = yield* FeatureInvocation;
  const { readWorkspaceWithRepositories } = yield* FeatureEvidence;
  if (!found?.decisions.length || !readWorkspaceWithRepositories) return found;
  const states = yield* readWorkspaceWithRepositories.pipe(
    Effect.flatMap(({ cwd, repositories = [] }) =>
      citedStates(queryProjectWorker, found.decisions, { cwd, repositories: Effect.succeed(repositories) })),
    Effect.timeoutOption('5 seconds'), Effect.map(Option.getOrNull), Effect.orElseSucceed(() => null),
  );
  // Only the source changes, so each decision keeps the shape of its list or ranked reply.
  return states
    ? { ...found, decisions: found.decisions.map(item => ({ ...item, source: states.get(item) ?? 'unavailable' })) } as Found
    : found;
});

const invalid = () => new FeatureProjectStorageError({ reason: 'invalid-record' });
const decodeScannedDecision = Schema.decodeUnknownOption(saved, { onExcessProperty: 'error' });
const decodeDecision = Schema.decodeUnknownEffect(saved, { onExcessProperty: 'error' });
const validRevision = Schema.is(Decision.fields.revision);
const conflict = () => new FeatureProjectStorageError({ reason: 'conflict' });

// Every page belongs to the first page's collection revision; the host refuses a cursor from an older one.
export const scan = Effect.fn('TraceDecay.scanDecisions')(function* (
  path: string | undefined, revision: number | undefined, allowUnreadable = false,
) {
  const storage = yield* FeatureProjectStorage;
  const items: (typeof saved.Type)[] = [];
  const revisions = new Set<number>();
  let cursor: FeatureProjectStorageScanPage['nextCursor'];
  let scanned = 0;
  let unreadable = 0;
  let previousKey = '';
  for (let pages = 0; pages < maxPages; pages++) {
    const query = { limit: pageSize, ...(path && { prefix: prefix(path) }), ...(cursor && { cursor }) };
    const page: FeatureProjectStorageScanPage = yield* (allowUnreadable ? storage.scan(decisions.localId, query)
      : storage.list(decisions.localId, query).pipe(Effect.map(({ records, ...page }) => ({
        ...page, entries: records.map(record => ({ ...record, type: 'record' as const })),
      }))));
    if (!validRevision(page.revision) || page.entries.length > pageSize) return yield* invalid();
    if (cursor && page.revision !== cursor.revision) return yield* conflict();
    for (const record of page.entries) {
      if (!keyAfter(record.key, previousKey)) return yield* invalid();
      previousKey = record.key;
      const item = record.type === 'record' && record.schemaVersion === decisions.schemaVersion
        ? Option.getOrUndefined(decodeScannedDecision(record.value)) : undefined;
      if (!item || (path !== undefined && path !== item.path) || item.revision < 1 || item.revision > page.revision ||
        revisions.has(item.revision) || record.key !== decisionKey(item.path, item.revision)) {
        if (!allowUnreadable) return yield* invalid();
        unreadable++;
        continue;
      }
      revisions.add(item.revision);
      if (revision === undefined || item.revision === revision) items.push(item);
    }
    scanned += page.entries.length;
    // Revisions are unique, so a reopened revision needs no further pages.
    if (page.complete || (revision !== undefined && items.length))
      return { revision: page.revision, items, scanned, unreadable, complete: true };
    if (!page.nextCursor || !page.entries.length || page.nextCursor.revision !== page.revision ||
      page.nextCursor.afterKey !== previousKey) return yield* invalid();
    cursor = page.nextCursor;
  }
  return { revision: cursor!.revision, items, scanned, unreadable, complete: false };
});

// Sparse matches can span several storage pages. Stop before a result cannot
// fit, so the canonical collection cursor never skips an unreturned decision.
// Ranking orders the returned batch; it does not claim a global ordering.
const scanPage = Effect.fn('TraceDecay.scanDecisionPage')(function* (
  { path, revision, query, limit = 8, cursor }: typeof readDecisions.input.Type,
  scope: typeof PluginOperationScope.Type,
) {
  const storage = yield* FeatureProjectStorage;
  const exactKey = path !== undefined && revision !== undefined ? decisionKey(path, revision) : undefined;
  const filter = path === undefined ? {} : { prefix: prefix(path) };
  const items: (typeof saved.Type)[] = [];
  const revisions = new Set<number>();
  const tokens = new Set(query === undefined ? [] : queryTokens(query));
  let scanned = 0;
  let current = cursor;
  for (let pages = 0; pages < maxPages; pages++) {
    const page: FeatureProjectStoragePage = exactKey === undefined
      ? yield* storage.list(decisions.localId, { limit: pageSize, ...filter, ...(current && { cursor: current }) })
      : yield* storage.read(decisions.localId, exactKey).pipe(Effect.map(({ revision, record }) => ({
        revision, records: record === null ? [] : [record], complete: true,
      })));
    if (!validRevision(page.revision) || page.records.length > pageSize ||
      (!page.complete && (!page.records.length || !page.nextCursor))) return yield* invalid();
    if (current && page.revision !== current.revision) return yield* conflict();
    const after = (afterKey: string): typeof FeatureProjectStorageCursor.Type => ({
      pluginId: identity.pluginId, collectionId: decisions.localId,
      environmentId: scope.environmentId, projectId: scope.projectId,
      revision: page.revision, afterKey, prefix: filter.prefix ?? '',
    });
    let previousKey = current?.afterKey ?? '';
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
      const size = bytes({
        state: 'ready', mode: query === undefined ? 'list' : 'ranked', projectRevision: page.revision,
        coverage: 'partial', more: true, scanned: maxScan, next: after(record.key),
        // Reserve the longest citation state; sources are checked after the page is chosen.
        decisions: candidates.map(item => ({ ...item, source: 'other-worktree' })),
      }) + (query === undefined ? 0 : candidates.length * 80);
      if ((matches && items.length === limit) || size > PLUGIN_OPERATION_MAX_BYTES) {
        if (!scanned) return yield* invalid();
        return { revision: page.revision, items, scanned, next: after(previousKey) };
      }
      if (matches) items.push(item);
      previousKey = record.key;
      scanned++;
      // Collection revisions identify one decision globally.
      if (revision !== undefined && matches) return { revision: page.revision, items, scanned, next: null };
    }
    if (page.complete) return { revision: page.revision, items, scanned, next: null };
    if (page.nextCursor?.revision !== page.revision || page.nextCursor.afterKey !== previousKey)
      return yield* invalid();
    current = after(previousKey);
  }
  return { revision: current!.revision, items, scanned, next: current! };
});

export const decisionSearch = implementFeatureOperation(readDecisions, Effect.fn('TraceDecay.decisionSearch')(
  function* (input) {
    const { path, query, revision, limit = 8, cursor, page: paginate } = input;
    const { scope } = yield* FeatureInvocation;
    const service = yield* FeatureServiceInvocation;
    const evidence = yield* FeatureEvidence;
    const before = yield* evidence.readWorkspace;
    if (service.scope.type !== 'thread' || !sameScope(scope, service.scope) || !activeWorkspace(before, scope))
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
      const sourced = yield* withSources(results);
      const after = yield* evidence.readWorkspace;
      if (!activeWorkspace(after, scope, before) ||
        before.revision !== after.revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
      const current = yield* storage.list(decisions.localId, { limit: 1, ...filter });
      if (current.revision !== page.revision) return yield* conflict();
      if (!sourced) return { state: 'unavailable', mode: 'ranked' } as const;
      const { complete, ...found } = sourced;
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
    const page = yield* scanPage(input, scope);
    const results = query === undefined ? {
      mode: 'list' as const,
      decisions: page.items.sort((a, b) => b.revision - a.revision).map(item => ({ ...item, source: 'unavailable' as const })),
    } : yield* rank(query, page.items, before.worktreePath);
    const sourced = yield* withSources(results);
    const current = yield* evidence.readWorkspace;
    if (!activeWorkspace(current, scope, before) ||
      before.revision !== current.revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
    // Workspace revisions do not change when a project collection is edited. Fence the collection
    // after all asynchronous work too, including native ranking and the final workspace observation.
    const observed = exactKey === undefined
      ? yield* storage.list(decisions.localId, { limit: 1, ...filter })
      : yield* storage.read(decisions.localId, exactKey);
    if (observed.revision !== page.revision) return yield* conflict();

    if (!sourced) return { state: 'unavailable', mode: 'ranked' } as const;
    const { complete: _complete, ...found } = { complete: true, ...sourced };
    const response = {
      state: 'ready', projectRevision: page.revision, scanned: page.scanned,
      coverage: cursor || page.next ? 'partial' : 'complete', more: page.next !== null, next: page.next, ...found,
    } as const;
    if (bytes(response) > PLUGIN_OPERATION_MAX_BYTES) return yield* invalid();
    return response;
  },
));
