import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { ThreadId } from '@t3tools/contracts';
import { FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureProjectStorage } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureDomainReadError, FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import {
  DelegationDiscovery, delegationDiscovery, discoverDelegationTool, discoveryMaxRecords,
  readDelegationDiscovery, rosterCollection,
} from '../../src/delegation/discover.ts';
import { collection } from '../../src/release.ts';
import { demandFor, projectKey, settleWants } from '../../src/rosterDemand.ts';
import { ThreadSummary } from '../../src/schema.ts';

const scope = { environmentId: 'local', projectId: 'project', threadId: 'caller' };
const key = (id: string) => JSON.stringify(['thread', id]);
const decodeInput = Schema.decodeUnknownSync(readDelegationDiscovery.input);
const decodeOutput = Schema.decodeUnknownSync(DelegationDiscovery, { onExcessProperty: 'error' });
const encodeThread = Schema.encodeSync(ThreadSummary);
const SECRET = 'PROMPT: rewrite the payment flow';

type Observation = NonNullable<ThreadSummary['actors'][number]['files']>[number];
const file = (path: string, at: string, extra: Partial<Observation> = {}): Observation => ({
  id: `${path}@${at}`, kind: 'file_change', path, status: 'completed', at, checkoutId: null, ...extra,
});
// One synthetic roster record. `parent` sets the host subagent link on the root actor;
// `fork` keeps the parent but marks the relationship as a fork (root link).
interface ThreadOptions {
  parent?: string | null;
  fork?: boolean;
  children?: string[];
  inline?: number;
  files?: Observation[];
  gaps?: string[];
  status?: string | null;
}
function thread(threadId: string, { parent = null, fork = false, children = [], inline = 0, files = [], gaps = [], status = null }: ThreadOptions = {}) {
  const actors: ThreadSummary['actors'][number][] = [{
    id: key(threadId), name: SECRET, provider: 'codex', parentId: parent === null ? null : key(parent),
    link: parent === null || fork ? 'root' : 'linked', status, startedAt: null, endedAt: null,
    ...(files.length && { files }),
  }];
  for (const child of children) actors.push({
    id: key(child), name: SECRET, provider: 'claude', parentId: key(threadId), link: 'linked',
    status: 'completed', startedAt: '2026-12-01T00:00:00.000Z', endedAt: '2026-12-01T01:00:00.000Z',
  });
  for (let index = 0; index < inline; index++) actors.push({
    id: JSON.stringify(['node', threadId, `n${index}`]), name: SECRET, provider: 'claude', parentId: key(threadId),
    link: 'linked', status: 'running', startedAt: null, endedAt: null,
    files: [file('src/inline.ts', '2026-12-02T00:00:00.000Z')],
  });
  return encodeThread({ type: 'thread', threadId, revision: 'core:1:1', actors, operations: [], requests: [], gaps });
}

interface RosterState {
  revision: number;
  reads: string[];
  listed: number;
  asked: (string | null)[];
  records: Map<string, unknown>;
  bump: ((state: RosterState) => void) | null;
}
const link = (id: string, parent = 'caller', depth = 1) =>
  ({ threadId: ThreadId.make(id), parentThreadId: ThreadId.make(parent), depth });
const hostLinks = (...links: ReturnType<typeof link>[]) => Effect.succeed({ links, partial: false });
const treeLinks = hostLinks(link('A'), link('B'), link('M'), link('X'), link('A1', 'A', 2));

interface RosterOptions {
  cursor?: string;
  revision?: number;
  readDelegationLinks?: NonNullable<FeatureInvocation['Service']['readDelegationLinks']>;
  answers?: boolean;
}
function roster(records: readonly ReturnType<typeof thread>[],
  { cursor = 'c1', revision = 7, readDelegationLinks, answers = true }: RosterOptions = {}) {
  const state: RosterState = { revision, reads: [], listed: 0, asked: [], records: new Map(), bump: null };
  if (cursor !== 'none') state.records.set('checkpoint', { type: 'checkpoint', cache: 'x', cursor });
  for (const record of records) state.records.set('thread/' + record.threadId, record);
  const storage = {
    read: (collectionId: string, recordKey: string) => Effect.sync(() => {
      assert.equal(collectionId, rosterCollection);
      state.reads.push(recordKey);
      const revisionAt = state.revision;
      state.bump?.(state);
      const value = state.records.get(recordKey);
      return { revision: revisionAt, record: value === undefined ? null : { key: recordKey, schemaVersion: 1, value } };
    }),
    list: () => Effect.sync(() => {
      state.listed++;
      throw new Error('discovery must not list the project roster');
    }),
  };
  // Stands in for the project's worker, which reads whatever is asked for at once.
  const demand = demandFor(projectKey(scope));
  const worker = Effect.gen(function* () {
    while (true) {
      state.asked.push(...[...demand.wants].map(want => want.threadId));
      if (answers) settleWants(demand, Infinity, () => true);
      yield* Effect.sleep('5 millis');
    }
  });
  // Discovery reads only these members of the two host services.
  const services = (threadId: string) => Context.makeUnsafe<unknown>(new Map<string, unknown>([
    [FeatureInvocation.key, { scope: { ...scope, threadId }, readDelegationLinks }],
    [FeatureProjectStorage.key, storage],
  ]));
  const run = (input: unknown = {}, threadId = scope.threadId) => Effect.runPromiseWith(services(threadId))(
    delegationDiscovery.handle(decodeInput(input)).pipe(Effect.map(decodeOutput), Effect.raceFirst(worker)));
  const fail = async (input: unknown, reason: FeatureProjectStorageError['reason'], threadId?: string) => {
    const error = await run(input, threadId).then(() => null, (error: unknown) => error);
    assert.ok(error instanceof FeatureProjectStorageError, `expected ${reason}, got ${error}`);
    assert.equal(error.reason, reason);
  };
  return { state, run, fail };
}

// caller's parent P also delegated sibling S; U is an unrelated project thread.
const tree = () => [
  thread('P', { children: ['caller', 'S'] }),
  thread('caller', { parent: 'P', children: ['A', 'B', 'F', 'M', 'X', 'archived', 'side-chat'], inline: 1,
    files: [file('src/lib/own.ts', '2026-12-03T00:00:00.000Z')] }),
  thread('archived', { parent: 'caller' }),
  thread('side-chat', { parent: 'caller' }),
  thread('S', { parent: 'P', files: [file('src/lib/x.ts', '2026-12-09T00:00:00.000Z')] }),
  thread('U', { files: [file('src/lib/x.ts', '2026-12-09T00:00:00.000Z')] }),
  thread('A', { parent: 'caller', children: ['A1'], status: 'running',
    files: [file('src/a.ts', '2026-12-04T00:00:00.000Z'), file('docs/readme.md', '2026-12-04T00:00:01.000Z')] }),
  thread('A1', { parent: 'A', children: ['A'], files: [
    file('src/lib/x.ts', '2026-12-05T00:00:00.000Z', { action: 'update', additions: 3, deletions: 1 }),
    file('src/lib/y.ts', '2026-12-06T00:00:00.000Z', { previousPath: 'src/old/y.ts', action: 'rename' }),
  ] }),
  thread('B', { parent: 'caller', files: [file('src/lib-other/z.ts', '2026-12-07T00:00:00.000Z')] }),
  // A fork records the caller as parent but not as a subagent relationship.
  thread('F', { parent: 'caller', fork: true, files: [file('src/lib/x.ts', '2026-12-08T00:00:00.000Z')] }),
  // X claims another parent, so the caller's listing alone does not establish it.
  thread('X', { parent: 'U', files: [file('src/lib/x.ts', '2026-12-08T00:00:00.000Z')] }),
  // Forged: claims the caller as parent, but the caller never listed it.
  thread('G', { parent: 'caller', files: [file('src/lib/x.ts', '2026-12-08T00:00:00.000Z')] }),
  // M is listed but has no record (archived, deleted or not yet synchronized).
];

test('the operation reads the project worker roster and declares a read-only thread tool', () => {
  assert.equal(rosterCollection, collection.localId);
  assert.deepEqual([readDelegationDiscovery.scope, readDelegationDiscovery.access], ['thread', 'read']);
  assert.equal(discoverDelegationTool.operationId, readDelegationDiscovery.localId);
  assert.equal(discoverDelegationTool.access, 'read');
  assert.ok(!('linkedEnvironments' in discoverDelegationTool) && !('descendantRead' in discoverDelegationTool));
  assert.ok(discoverDelegationTool.localId.length <= 32 && discoverDelegationTool.description.length <= 1024);
});

test('input is bounded, exact and repository-relative', () => {
  for (const input of [
    { extra: 1 }, { paths: [] }, { paths: ['/abs/x.ts'] }, { paths: ['../x.ts'] }, { paths: ['a\\b'] },
    { paths: ['.git/config'] }, { paths: Array(17).fill('a') }, { limit: 0 }, { limit: 26 },
    { underThreadId: ' A' }, { underThreadId: 'x'.repeat(513) }, { cursor: '' },
  ]) assert.throws(() => decodeInput(input), Schema.isSchemaError, JSON.stringify(input));
  assert.deepEqual(decodeInput({ paths: ['src/lib'], limit: 25, underThreadId: 'A' }),
    { paths: ['src/lib'], limit: 25, underThreadId: 'A' });
});

test('missing or refused host authority never falls back to matching cached rows', async () => {
  for (const options of [{}, { readDelegationLinks: Effect.fail(new FeatureDomainReadError({ reason: 'unavailable' })) }]) {
    const fixture = roster(tree(), options);
    await assert.rejects(fixture.run({ underThreadId: 'A' }),
      error => error instanceof FeatureDomainReadError && error.reason === 'unavailable');
    assert.deepEqual(fixture.state.reads, []);
    assert.deepEqual(fixture.state.asked, []);
  }
});

test('lists only verified subagent descendants with honest coverage', async () => {
  const fixture = roster(tree(), { readDelegationLinks: treeLinks });
  const result = await fixture.run();
  assert.deepEqual(result.candidates.map(row => [row.threadId, row.parentThreadId, row.depth]),
    [['A', 'caller', 1], ['A1', 'A', 2], ['B', 'caller', 1]], 'equal edit counts rank the running delegate first');
  assert.equal(result.rootThreadId, 'caller');
  assert.equal(result.revision, 7);
  assert.deepEqual(result.coverage, {
    roster: 'ready', caller: 'present', complete: false, recordsRead: 6, threadsVerified: 3, threadsMatched: 3,
    depthLimitReached: false, recordLimitReached: false, unexplored: 0, missing: 1, unlinked: 1, inline: 1,
    editHistory: 'complete',
  });
  assert.deepEqual(result.unexplored, []);
  assert.equal(result.next, null);
  const a = result.candidates.find(row => row.threadId === 'A');
  assert.ok(a);
  assert.deepEqual(a.children, { threads: 1, inline: 0 });
  assert.equal(a.status, 'running', 'use the current child status');
  assert.equal(result.candidates.find(row => row.threadId === 'A1')?.children.threads, 0, 'ignore cached cycles');
  assert.deepEqual(a.edits, { total: 2, matched: 0, latestAt: '2026-12-04T00:00:01.000Z', history: 'complete' });
  assert.deepEqual(a.matches, []);
  // Only the caller's own subtree is read: never the parent, sibling, unrelated or forged record.
  assert.deepEqual(new Set(fixture.state.reads),
    new Set(['checkpoint', 'thread/caller', 'thread/A', 'thread/B', 'thread/M', 'thread/X', 'thread/A1']));
  assert.equal(fixture.state.listed, 0);
  const text = JSON.stringify(result);
  for (const hidden of ['"S"', '"U"', '"P"', '"G"', '"F"', '"X"', SECRET, 'own.ts', 'inline.ts'])
    assert.ok(!text.includes(hidden), `leaked ${hidden}`);
});

test('path filters rank recorded edits, including renames, and omit unmatched delegates', async () => {
  const { run } = roster(tree(), { readDelegationLinks: treeLinks });
  const result = await run({ paths: ['src/lib', 'src/old/y.ts', 'src/lib'] });
  assert.deepEqual(result.candidates.map(row => row.threadId), ['A1']);
  const [a1] = result.candidates;
  assert.ok(a1);
  assert.deepEqual(a1.edits, { total: 2, matched: 2, latestAt: '2026-12-06T00:00:00.000Z', history: 'complete' });
  assert.deepEqual(a1.matches, [
    { path: 'src/lib/y.ts', previousPath: 'src/old/y.ts', kind: 'file_change', action: 'rename', at: '2026-12-06T00:00:00.000Z' },
    { path: 'src/lib/x.ts', kind: 'file_change', action: 'update', at: '2026-12-05T00:00:00.000Z', additions: 3, deletions: 1 },
  ]);
  assert.equal(result.coverage.threadsMatched, 1);
  assert.equal(result.coverage.threadsVerified, 3, 'src/lib does not match the src/lib-other prefix');
});

test('a subtree continuation is accepted only through verified links to the caller', async () => {
  const fixture = roster(tree(), { readDelegationLinks: treeLinks });
  const sub = await fixture.run({ underThreadId: 'A' });
  assert.equal(sub.rootThreadId, 'A');
  assert.deepEqual(sub.candidates.map(row => [row.threadId, row.depth]), [['A', 1], ['A1', 2]]);
  assert.deepEqual((await fixture.run({ underThreadId: 'caller' })).candidates.length, 3);
  // Only the scoped host index establishes subtree membership.
  for (const underThreadId of ['S', 'P', 'U', 'F', 'G', 'archived', 'side-chat', 'nope'])
    await fixture.fail({ underThreadId }, 'invalid-input');
  // A delegate sees its own subtree, not its parent's.
  const childScope = roster(tree(), { readDelegationLinks: hostLinks(link('A1', 'A')) });
  const child = await childScope.run({}, 'A');
  assert.deepEqual(child.candidates.map(row => row.threadId), ['A1']);
  await childScope.fail({ underThreadId: 'B' }, 'invalid-input', 'A');
});

test('pages are stable for one roster revision and reject changed requests or revisions', async () => {
  const fixture = roster(tree(), { readDelegationLinks: treeLinks });
  const first = await fixture.run({ limit: 2 });
  assert.deepEqual(first.candidates.map(row => row.threadId), ['A', 'A1']);
  assert.equal(typeof first.next, 'string');
  const second = await fixture.run({ limit: 2, cursor: first.next });
  assert.deepEqual(second.candidates.map(row => row.threadId), ['B']);
  assert.equal(second.next, null);
  await fixture.fail({ limit: 2, cursor: first.next, paths: ['src'] }, 'invalid-input');
  await fixture.fail({ cursor: first.next, underThreadId: 'A' }, 'invalid-input');
  await fixture.fail({ cursor: 'not-a-cursor' }, 'invalid-input');
  const changed = roster(tree(), { readDelegationLinks: hostLinks(link('A')) });
  await changed.fail({ cursor: first.next }, 'invalid-input');
  assert.deepEqual(changed.state.reads, []);
  fixture.state.revision = 8;
  await fixture.fail({ limit: 2, cursor: first.next }, 'stale');
});

test('a roster that changes during a read retries, then reports a conflict', async () => {
  const fixture = roster(tree(), { readDelegationLinks: treeLinks });
  let bumps = 1;
  fixture.state.bump = state => {
    if (state.reads.at(-1) === 'thread/A' && bumps-- > 0) state.revision++;
  };
  const retried = await fixture.run();
  assert.equal(retried.revision, 8);
  assert.equal(retried.candidates.length, 3);
  fixture.state.bump = state => {
    if (state.reads.at(-1) === 'thread/A') state.revision++;
  };
  await fixture.fail({}, 'conflict');
});

test('saved rows never pass as complete without an answer from the worker', { timeout: 30_000 }, async () => {
  const records = [thread('caller', { children: ['A'] }), thread('A', { parent: 'caller' })];
  const links = { links: [{ threadId: ThreadId.make('A'), parentThreadId: ThreadId.make('caller'), depth: 1 }], partial: false };
  const readDelegationLinks = Effect.succeed(links);
  const current = roster(records, { readDelegationLinks });
  const { coverage } = await current.run();
  assert.deepEqual([coverage.roster, coverage.complete], ['ready', true]);
  assert.deepEqual([...new Set(current.state.asked)].sort(), ['A', 'caller'], 'it waits only for the threads it reads');
  // A paused or busy worker. Its saved cursor says nothing about now.
  const paused = await roster(records, { readDelegationLinks, answers: false }).run();
  assert.deepEqual([paused.coverage.roster, paused.coverage.complete], ['rebuilding', false]);
  assert.equal(paused.candidates.length, 1, 'the saved rows are still shown');
  assert.equal(demandFor(projectKey(scope)).wants.size, 0, 'nobody waits any more');
});

test('roster state, missing caller and truncated edit history are reported as incomplete', async () => {
  const records = tree();
  const absent = await roster(records, { cursor: 'none', readDelegationLinks: treeLinks }).run();
  assert.equal(absent.coverage.roster, 'unavailable');
  const missing = await roster(records, { readDelegationLinks: hostLinks() }).run({}, 'gone');
  assert.deepEqual([missing.candidates, missing.coverage.caller, missing.coverage.complete], [[], 'missing', false]);

  const clean = [
    thread('caller', { children: ['A'] }),
    thread('A', { parent: 'caller', gaps: ['Some file history exceeded the thread display budget.'],
      files: [file('src/a.ts', '2026-12-04T00:00:00.000Z')] }),
  ];
  const truncated = await roster(clean, { readDelegationLinks: hostLinks(link('A')) }).run();
  assert.equal(truncated.candidates[0]?.edits.history, 'partial');
  assert.equal(truncated.coverage.editHistory, 'partial');
  assert.equal(truncated.coverage.complete, false);
  clean[1] = thread('A', { parent: 'caller', files: [file('src/a.ts', '2026-12-04T00:00:00.000Z')] });
  assert.equal((await roster(clean, { readDelegationLinks: hostLinks(link('A')) }).run()).coverage.complete, true);
});

test('partial host links bound discovery even when the roster lists deeper descendants', async () => {
  const fixture = roster(tree(), { readDelegationLinks: Effect.succeed({ links: [link('A')], partial: true }) });
  const result = await fixture.run();
  assert.deepEqual(result.candidates.map(row => row.threadId), ['A']);
  assert.equal(result.candidates[0]?.children.threads, 0);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.recordLimitReached, true);
  assert.equal(result.next, null);
  await fixture.fail({ underThreadId: 'A1' }, 'invalid-input');
  assert.deepEqual(fixture.state.reads, ['checkpoint', 'thread/caller', 'thread/A']);
});

test('wide trees stop at the record budget and report what remains', async () => {
  const children = Array.from({ length: discoveryMaxRecords + 10 }, (_, index) => `w${String(index).padStart(3, '0')}`);
  const records = [thread('caller', { children }), ...children.map(id => thread(id, { parent: 'caller' }))];
  const fixture = roster(records, { readDelegationLinks: hostLinks(...children.map(id => link(id))) });
  const result = await fixture.run({ limit: 25 });
  assert.equal(result.coverage.recordLimitReached, true);
  assert.equal(result.coverage.recordsRead, discoveryMaxRecords + 1);
  assert.equal(result.coverage.threadsVerified, discoveryMaxRecords);
  assert.equal(result.coverage.unexplored, 10);
  assert.equal(result.unexplored.length, 10);
  assert.ok(result.unexplored.every(row => row.reason === 'record-limit' && row.parentThreadId === 'caller'));
  assert.equal(result.candidates.length, 25);
  assert.equal(typeof result.next, 'string');
  assert.ok(fixture.state.reads.length <= discoveryMaxRecords + 2);
});

test('a corrupt or mismatched descendant record fails instead of guessing', async () => {
  const records = tree();
  const fixture = roster(records, { readDelegationLinks: treeLinks });
  fixture.state.records.set('thread/A', { ...records.find(row => row.threadId === 'A1') });
  await fixture.fail({}, 'invalid-record');
  fixture.state.records.set('thread/A', { type: 'thread' });
  await fixture.fail({}, 'invalid-record');
});

test('scoped host links continue past empty filtered windows and reject a revoked family', async () => {
  const links = Array.from({ length: discoveryMaxRecords + 1 }, (_, i) =>
    ({ threadId: ThreadId.make('worker-' + i), parentThreadId: ThreadId.make('caller'), depth: 1 }));
  const records = [thread('caller'), ...links.map(({ threadId }, i) => thread(threadId, {
    parent: 'caller', files: i === discoveryMaxRecords ? [file('src/owner.ts', '2026-12-02T00:00:00.000Z')] : [],
  }))];
  const family = { links, partial: false };
  const { run, fail } = roster(records, { readDelegationLinks: Effect.succeed(family) });
  const filter = { paths: ['src/owner.ts'] };
  const first = await run(filter);
  assert.deepEqual(first.candidates, []);
  assert.ok(first.next);
  const last = await run({ ...filter, cursor: first.next });
  assert.deepEqual(last.candidates.map(row => row.threadId), [links.at(-1)?.threadId]);
  assert.equal(last.next, null);
  await fail({ underThreadId: 'unrelated' }, 'invalid-input');
  let calls = 0;
  const revoked = roster(records, { readDelegationLinks: Effect.sync(() =>
    ++calls === 1 ? family : { links: [], partial: false }) });
  await revoked.fail({}, 'stale');
});
