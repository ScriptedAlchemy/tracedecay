import { createHash } from 'node:crypto';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { FeatureProjectStorage, FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import type { FeatureToolDeclaration } from '@t3tools/plugin-api/feature-release';
import { FeatureDomainReadError, FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { codePath } from '../core/path.ts';
import { threadKey } from '../projection.ts';
import { awaitRoster, projectKey } from '../rosterDemand.ts';
import { Checkpoint, ThreadSummary } from '../schema.ts';

// The project worker's roster collection (release.ts `collection`). Importing
// release.ts here would create an import cycle once it registers this tool.
export const rosterCollection = 'execution';
const PREFIX = 'thread/';

export const discoveryMaxRecords = 96;
export const discoveryMaxPaths = 16;
export const discoveryMaxCandidates = 25;
const maxMatches = 8;
const maxUnexplored = 16;
const attempts = 3;
// The host ends a tool call after ten seconds.
const rosterWaitMs = 7000;

// Preserve extra keys until validation because T3's MCP codecs normally strip them.
// Every field is optional, so a property count alone cannot reject unknown keys.
function exactStruct<const Fields extends Schema.Struct.Fields>(fields: Fields) {
  const allowed = new Set(Object.keys(fields));
  return Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)])
    .check(Schema.makeFilter(value => Object.keys(value).every(key => allowed.has(key))));
}

const id = Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(512));
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const nullable = Schema.NullOr(Schema.String);
const rows = <S extends Schema.Constraint>(schema: S, limit: number) =>
  Schema.Array(schema).check(Schema.isMaxLength(limit));

export const DelegationDiscoveryInput = exactStruct({
  paths: Schema.optionalKey(rows(codePath, discoveryMaxPaths).check(Schema.isNonEmpty())),
  underThreadId: Schema.optionalKey(id),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: discoveryMaxCandidates }))),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1024))),
});
export type DelegationDiscoveryInput = typeof DelegationDiscoveryInput.Type;

const Match = Schema.Struct({
  path: Schema.String, previousPath: Schema.optionalKey(Schema.String),
  kind: Schema.Literals(['file_change', 'checkpoint']), action: Schema.optionalKey(Schema.String),
  at: Schema.String, additions: Schema.optionalKey(Schema.Int), deletions: Schema.optionalKey(Schema.Int),
});
const Candidate = Schema.Struct({
  threadId: id, parentThreadId: id,
  depth: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  provider: Schema.String, status: nullable, startedAt: nullable, endedAt: nullable,
  children: Schema.Struct({ threads: count, inline: count }),
  edits: Schema.Struct({
    total: count, matched: count, latestAt: nullable, history: Schema.Literals(['complete', 'partial']),
  }),
  matches: rows(Match, maxMatches),
});
export type DelegationCandidate = typeof Candidate.Type;

export const DelegationDiscovery = Schema.Struct({
  revision: count,
  rootThreadId: id,
  candidates: rows(Candidate, discoveryMaxCandidates),
  // Listed by a verified descendant but not read in this call. Pass one back as underThreadId.
  unexplored: rows(Schema.Struct({ threadId: id, parentThreadId: id, reason: Schema.Literals(['depth-limit', 'record-limit']) }), maxUnexplored),
  coverage: Schema.Struct({
    roster: Schema.Literals(['ready', 'rebuilding', 'unavailable']),
    // The calling thread has no roster record yet, or it was archived or deleted.
    caller: Schema.Literals(['present', 'missing']),
    complete: Schema.Boolean,
    recordsRead: count, threadsVerified: count, threadsMatched: count,
    depthLimitReached: Schema.Boolean, recordLimitReached: Schema.Boolean, unexplored: count,
    // A listed child without a roster record (archived, deleted or not yet synchronized).
    missing: count,
    // A listed child whose own record does not confirm the subagent link, such as a fork.
    unlinked: count,
    // Delegations without their own thread. Their edits are attributed inside the parent record.
    inline: count,
    editHistory: Schema.Literals(['complete', 'partial']),
  }),
  next: Schema.NullOr(Schema.String),
});
export type DelegationDiscovery = typeof DelegationDiscovery.Type;

export const readDelegationDiscovery = defineFeatureOperation({
  localId: 'discover-delegation', version: '1', scope: 'thread', access: 'read',
  input: DelegationDiscoveryInput,
  output: DelegationDiscovery,
  error: FeatureProjectStorageError,
});

export const discoverDelegationTool = {
  localId: readDelegationDiscovery.localId, access: 'read', operationId: readDelegationDiscovery.localId,
  title: 'Find delegates to expand',
  description: "Rank T3's verified subagent threads by recorded edits. Optionally restrict to a delegate and its descendants with underThreadId or filter by repository-relative file or directory paths. Check coverage and follow next even on an empty filtered page. Expand a candidate using its threadId.",
} satisfies FeatureToolDeclaration;

const decodeThread = Schema.decodeUnknownEffect(ThreadSummary);
const decodeCheckpoint = Schema.decodeUnknownEffect(Checkpoint);
const Cursor = Schema.Struct({ v: Schema.Literal(1), r: count, k: Schema.String, o: count,
  window: Schema.optionalKey(count) });
type Links = Effect.Success<NonNullable<FeatureInvocation['Service']['readDelegationLinks']>>;
const decodeCursor = Schema.decodeUnknownEffect(Schema.fromJsonString(Cursor));
const encodeCursor = Schema.encodeSync(Schema.fromJsonString(Cursor));
const failure = (reason: FeatureProjectStorageError['reason']) => new FeatureProjectStorageError({ reason });
type Thread = ThreadSummary;

const parentOf = (key: string) => {
  try {
    const value: unknown = JSON.parse(key);
    return Array.isArray(value) && value.length === 2 && value[0] === 'thread' && typeof value[1] === 'string'
      ? value[1] : null;
  } catch {
    return null;
  }
};
const covers = (filters: readonly string[], path: string | undefined) =>
  path !== undefined && filters.some(filter => path === filter || path.startsWith(filter + '/'));
const partialFiles = (thread: Thread) => thread.gaps.some(gap => /file (history|observations)/i.test(gap));
const activeStatus = (status: string | null) => ['running', 'waiting', 'pending'].includes(status ?? '');

const inlineCount = (thread: Thread) =>
  thread.actors.slice(1).filter(actor => actor.link === 'linked' && parentOf(actor.id) === null).length;

// A request digest pins a cursor to the same root and filters. The limit may change between pages.
const requestKey = (root: string, paths: readonly string[]) =>
  createHash('sha256').update(JSON.stringify([root, [...new Set(paths)].sort()])).digest('hex');

function descendants(family: Links, anchor: string) {
  const subtree = new Set([anchor]);
  return family.links.filter(row => {
    if (row.threadId !== anchor && !subtree.has(row.parentThreadId)) return false;
    subtree.add(row.threadId);
    return true;
  });
}

const traverse = Effect.fn('TraceDecay.discoverDelegation.traverse')(function* (
  caller: string, batch: Links['links'], filters: readonly string[], current: boolean, childCounts: ReadonlyMap<string, number>,
) {
  const storage = yield* FeatureProjectStorage;
  let revision: number | null = null;
  let recordsRead = 0;
  let moved = false;
  const read = Effect.fn('TraceDecay.discoverDelegation.read')(function* (threadId: string) {
    // Longer IDs cannot be roster keys.
    if ((PREFIX + threadId).length > 512) return null;
    const result = yield* storage.read(rosterCollection, PREFIX + threadId);
    recordsRead++;
    if (revision === null) revision = result.revision;
    else if (revision !== result.revision) moved = true;
    if (!result.record) return null;
    const thread = yield* decodeThread(result.record.value).pipe(Effect.mapError(() => failure('invalid-record')));
    if (thread.threadId !== threadId) return yield* failure('invalid-record');
    return thread;
  });

  const checkpoint = yield* storage.read(rosterCollection, 'checkpoint');
  revision = checkpoint.revision;
  if (checkpoint.record) yield* decodeCheckpoint(checkpoint.record.value).pipe(Effect.mapError(() => failure('invalid-record')));
  // Saved rows can be of any age. Only the worker's answer to this request says that they are current.
  const roster = !checkpoint.record ? 'unavailable' as const : current ? 'ready' as const : 'rebuilding' as const;

  const own = yield* read(caller);
  const candidates: (DelegationCandidate & { rank: readonly [number, number, string] })[] = [];
  let missing = 0;
  let unlinked = 0;
  let inline = 0;
  let partial = false;
  if (own) {
    inline = inlineCount(own);
    for (const { threadId, parentThreadId, depth } of batch) {
      const child = yield* read(threadId);
      if (!child) {
        missing++;
        continue;
      }
      const actor = child.actors[0];
      if (!actor || actor.id !== threadKey(threadId) || actor.link !== 'linked' || actor.parentId !== threadKey(parentThreadId)) {
        unlinked++;
        continue;
      }
      const childInline = inlineCount(child);
      inline += childInline;
      const files = child.actors.flatMap(actor => actor.files ?? []);
      const historyPartial = partialFiles(child);
      partial ||= historyPartial;
      const matched = filters.length === 0 ? [] :
        files.filter(file => covers(filters, file.path) || covers(filters, file.previousPath));
      matched.sort((a, b) => b.at.localeCompare(a.at) || a.path.localeCompare(b.path));
      const latestAt = (filters.length ? matched : [...files].sort((a, b) => b.at.localeCompare(a.at)))[0]?.at ?? null;
      const { provider, status, startedAt, endedAt } = actor;
      candidates.push({
        threadId, parentThreadId, depth, provider, status, startedAt, endedAt,
        children: { threads: childCounts.get(threadId) ?? 0, inline: childInline },
        edits: { total: files.length, matched: matched.length, latestAt, history: historyPartial ? 'partial' : 'complete' },
        matches: matched.slice(0, maxMatches).map(file => ({
          path: file.path, ...(file.previousPath !== undefined && { previousPath: file.previousPath }),
          kind: file.kind, ...(file.action !== undefined && { action: file.action }), at: file.at,
          ...(file.additions !== undefined && { additions: file.additions }),
          ...(file.deletions !== undefined && { deletions: file.deletions }),
        })),
        rank: [filters.length ? matched.length : files.length, activeStatus(status) ? 1 : 0, child.threadId],
      });
    }
  }
  return {
    moved, revision: revision!, candidates,
    coverage: {
      roster, caller: own ? 'present' as const : 'missing' as const, recordsRead, threadsVerified: candidates.length,
      threadsMatched: filters.length ? candidates.filter(row => row.edits.matched > 0).length : candidates.length,
      missing, unlinked, inline,
      editHistory: partial ? 'partial' as const : 'complete' as const,
    },
  };
});

export const delegationDiscovery = implementFeatureOperation(readDelegationDiscovery, Effect.fn('TraceDecay.discoverDelegation')(
  function* (input) {
    const { scope, readDelegationLinks } = yield* FeatureInvocation;
    if (!readDelegationLinks) return yield* new FeatureDomainReadError({ reason: 'unavailable' });
    const family = yield* readDelegationLinks;
    const caller = scope.threadId;
    const filters = [...new Set(input.paths ?? [])];
    const root = input.underThreadId ?? caller;
    const key = requestKey(JSON.stringify([caller, root, family]), filters);
    const cursor = input.cursor === undefined ? null : yield* decodeCursor(input.cursor).pipe(
      Effect.mapError(() => failure('invalid-input')));
    if (cursor && cursor.k !== key) return yield* failure('invalid-input');
    const limit = input.limit ?? 10;

    if (root !== caller && !family.links.some(row => row.threadId === root)) return yield* failure('invalid-input');
    const eligible = descendants(family, root);
    const window = cursor?.window ?? 0;
    if (window > eligible.length || window % discoveryMaxRecords !== 0) return yield* failure('invalid-input');
    const batch = eligible.slice(window, window + discoveryMaxRecords);
    const nextWindow = window + batch.length;
    const childCounts = new Map<string, number>();
    for (const { parentThreadId } of family.links)
      childCounts.set(parentThreadId, (childCounts.get(parentThreadId) ?? 0) + 1);
    const current = yield* awaitRoster(projectKey(scope), [caller, ...batch.map(row => row.threadId)], rosterWaitMs);
    const readWindow = traverse(caller, batch, filters, current, childCounts);
    let result = yield* readWindow;
    for (let attempt = 1; result.moved && attempt < attempts; attempt++)
      result = yield* readWindow;
    if (result.moved) return yield* failure('conflict');
    if (cursor && cursor.r !== result.revision) return yield* failure('stale');

    if (JSON.stringify(yield* readDelegationLinks) !== JSON.stringify(family))
      return yield* failure('stale');
    const ranked = [...result.candidates].sort((a, b) =>
      b.rank[0] - a.rank[0] || b.rank[1] - a.rank[1] || a.depth - b.depth ||
      (a.rank[2] < b.rank[2] ? -1 : a.rank[2] > b.rank[2] ? 1 : 0));
    const visible = filters.length ? ranked.filter(row => row.edits.matched > 0) : ranked;
    const offset = cursor?.o ?? 0;
    if (offset > visible.length) return yield* failure('invalid-input');
    const page = visible.slice(offset, offset + limit).map(({ rank: _rank, ...row }) => row);
    const end = offset + page.length;
    const { coverage } = result;
    const recordLimitReached = family.partial || batch.length < eligible.length;
    return {
      revision: result.revision,
      rootThreadId: root,
      candidates: page,
      unexplored: eligible.slice(nextWindow, nextWindow + maxUnexplored).map(({ threadId, parentThreadId }) =>
        ({ threadId, parentThreadId, reason: 'record-limit' as const })),
      coverage: {
        ...coverage, depthLimitReached: false, recordLimitReached, unexplored: eligible.length - batch.length,
        complete: coverage.roster === 'ready' && coverage.caller === 'present' &&
          !recordLimitReached && coverage.missing === 0 && coverage.unlinked === 0 && coverage.editHistory === 'complete',
      },
      next: end < visible.length ? encodeCursor({ v: 1, r: result.revision, k: key, o: end, window }) :
        nextWindow < eligible.length ? encodeCursor({ v: 1, r: result.revision, k: key, o: 0, window: nextWindow }) : null,
    };
  },
));
