import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from '@rstest/core';
import type { FeatureClient } from '@t3tools/plugin-api/feature-client';
import type { Actor } from '../../../../dashboard/src/workspaces/agents/squad/model.ts';
import * as Schema from 'effect/Schema';
import { readDelegation } from '../../src/delegation/expand.ts';
import { hostedSummaryHistoryDefinition } from '../../src/lcm/hostedDefinition.ts';
import { CodeLineageResult, readCodeLineage } from '../../src/lineage/definition.ts';
import {
  attribute, editedPaths, expandRun, observationId, readResidentLineage, residentSources, runExcerptChars,
  type ResidentSource,
} from '../../src/residentEvidence.ts';
import { identity } from '../../src/schema.ts';

type FileRow = NonNullable<Actor['files']>[number];

const scope = { environmentId: 'env', projectId: 'project', threadId: 'parent' };
const digest = (fill: string) => fill.repeat(64);
// The squad projection's identity for a recorded file item (fileEvidence.ts).
const observed = (threadId: string, itemId: string) => createHash('sha256')
  .update(JSON.stringify([scope.environmentId, scope.projectId, threadId, itemId])).digest('hex');
const thread = (id: string) => JSON.stringify(['thread', id]);
const actor = (id: string, files: FileRow[] = [], parentId: string | null = null): Actor =>
  ({ id, name: 'Resident', provider: 'p', parentId, link: parentId ? 'linked' : 'root', status: null, startedAt: null, endedAt: null, files });
const file = (threadId: string, itemId: string, path: string, extra: Partial<FileRow> = {}): FileRow =>
  ({ id: observed(threadId, itemId), kind: 'file_change', path, status: 'completed', at: '2026-12-01T00:00:00.000Z', checkoutId: null, ...extra });

const symbols = [
  { id: 'sym-load', name: 'load', qualifiedName: 'lib::load', startLine: 1, endLine: 3, startColumn: 0, endColumn: 1 },
  { id: 'sym-run', name: 'run', qualifiedName: 'lib::run', startLine: 5, endLine: 7, startColumn: 0, endColumn: 1 },
];
const edit = (threadId: string, itemId: string, state: string, symbolIds: string[], run = { id: 'run-1', status: 'completed' }) => ({
  itemId, run, action: 'update', previousPath: null, filePath: 'src/lib.rs',
  owner: { threadId, rootNodeId: 'root', toolNodeId: 'tool', providerThreadId: null, providerTurnId: null },
  hunks: [{ state, before: [], after: [{ startLine: 1, endLine: 2 }],
    symbolChanges: symbolIds.length ? [{ line: 1, startColumn: 0, endColumn: 4, symbolIds }] : [] }],
});
const lineage = (edits: object[], overrides: object = {}) => Schema.decodeUnknownSync(CodeLineageResult)({
  filePath: 'src/lib.rs', revision: 'rev', sourceDigest: digest('a'), symbols, edits,
  coverage: { history: 'complete', checkout: 'verified', symbols: 'complete', itemsScanned: edits.length, gaps: [] },
  ...overrides,
});

// A test double supplies only the members the code under test uses.
const double = <Service>(members: Partial<Service>) => members as Service;
type Operation = { localId: string };
type InvokeOptions = { scope: unknown; deadlineMs?: number };
function client(reply: object | (() => unknown), { allow = () => true }: { allow?: () => boolean } = {}) {
  const calls: { id: unknown; operation: string; input: unknown; scope: unknown; deadlineMs: number | undefined }[] = [];
  const members = {
    availability: () => ({ available: allow() }),
    async invoke(id: unknown, operation: Operation, input: unknown, options: InvokeOptions) {
      calls.push({ id, operation: operation.localId, input, scope: options.scope, deadlineMs: options.deadlineMs });
      return typeof reply === 'function' ? reply() : reply;
    },
  };
  return { ...double<FeatureClient>(members as Partial<FeatureClient>), calls };
}
const signal = new AbortController().signal;

test('resident sources follow exact thread identity and never guess', () => {
  assert.deepEqual(residentSources(actor(thread('parent')), scope), [{ threadId: 'parent', via: 'thread' }]);
  // A delegate of the panel thread can have early items in the panel thread.
  assert.deepEqual(residentSources(actor(thread('child'), [], thread('parent')), scope),
    [{ threadId: 'parent', via: 'thread' }, { threadId: 'child', via: 'delegation' }]);
  assert.deepEqual(residentSources(actor(thread('grandchild'), [], thread('child')), scope),
    [{ threadId: 'grandchild', via: 'delegation' }]);
  assert.deepEqual(residentSources(actor(JSON.stringify(['node', 'parent', 'n1'])), scope), [{ threadId: 'parent', via: 'thread' }]);
  assert.deepEqual(residentSources(actor(JSON.stringify(['node', 'child', 'n1'])), scope), [{ threadId: 'child', via: 'delegation' }]);
  for (const id of ['parent', '["thread"]', '["thread",""]', '["peer","x"]', '[1,2]', '{"thread":"x"}'])
    assert.equal(residentSources(actor(id), scope), null, id);
});

test('only file_change observations with traceable paths are listed', () => {
  const { paths, checkpoints, incomplete, unsafe } = editedPaths(actor(thread('parent'), [
    file('parent', 'i1', 'src/lib.rs'),
    file('parent', 'i2', 'src/lib.rs', { at: '2026-12-02T00:00:00.000Z' }),
    file('parent', 'i3', 'src/other.rs'),
    file('parent', 'c1', 'src/lib.rs', { kind: 'checkpoint' }),
    file('parent', 'i4', '../escape.rs'),
    file('parent', 'i5', 'src/lib.rs', { status: 'failed' }),
    file('parent', 'i6', 'other.rs', { status: 'running' }),
  ]));
  assert.deepEqual(paths.map(({ path, edits, latestAt }) => [path, edits, latestAt]),
    [['src/lib.rs', 2, '2026-12-02T00:00:00.000Z'], ['src/other.rs', 1, '2026-12-01T00:00:00.000Z']]);
  assert.deepEqual([...paths[0]?.observationIds ?? []].sort(), [observed('parent', 'i1'), observed('parent', 'i2')].sort());
  assert.equal(checkpoints, 1);
  assert.equal(unsafe, 1);
  assert.equal(incomplete, 2);
});

test('observation identity matches the squad projection', async () => {
  assert.equal(await observationId(scope, 'child', 'item-7'), observed('child', 'item-7'));
});

test('lineage reads require a grant, use the panel scope, and reject foreign replies', async () => {
  const denied = client(() => assert.fail('must not invoke'), { allow: () => false });
  assert.deepEqual(await readResidentLineage(denied, scope, { threadId: 'parent', via: 'thread' }, 'src/lib.rs', signal),
    { ok: false, source: { threadId: 'parent', via: 'thread' }, reason: 'not-authorized' });

  const direct = client({ ok: true, value: lineage([edit('parent', 'i1', 'matched', ['sym-load'])]) });
  const read = await readResidentLineage(direct, scope, { threadId: 'parent', via: 'thread' }, 'src/lib.rs', signal);
  assert.equal(read.ok, true);
  assert.deepEqual(direct.calls, [{ id: identity, operation: readCodeLineage.localId, input: { filePath: 'src/lib.rs' },
    scope, deadlineMs: 20000 }]);

  const delegated = client({ ok: true, value: lineage([edit('child', 'i1', 'matched', [])]) });
  assert.equal((await readResidentLineage(delegated, scope, { threadId: 'child', via: 'delegation' }, 'src/lib.rs', signal)).ok, true);
  assert.deepEqual(delegated.calls.map(({ operation, input, scope }) => [operation, input, scope]),
    [[readDelegation.localId, { threadId: 'child', read: 'lineage', input: { filePath: 'src/lib.rs' } }, scope]]);

  for (const value of [
    lineage([], { filePath: 'src/other.rs' }),
    lineage([edit('other', 'i1', 'matched', [])]),
    lineage([], { repository: 'repo-2' }),
    lineage([{ ...edit('parent', 'i1', 'matched', ['sym-load']), filePath: 'foreign.rs' }]),
  ]) {
    const result = await readResidentLineage(client({ ok: true, value }), scope, { threadId: 'parent', via: 'thread' }, 'src/lib.rs', signal);
    assert.ok(!result.ok);
    assert.equal(result.reason, 'identity-mismatch');
  }
  const malformed = await readResidentLineage(client({ ok: true, value: { filePath: 'src/lib.rs' } }), scope,
    { threadId: 'parent', via: 'thread' }, 'src/lib.rs', signal);
  assert.ok(!malformed.ok);
  assert.equal(malformed.reason, 'unavailable');
  const stale = await readResidentLineage(client({ ok: false, code: 'plugin-error', retryable: true, pluginError: { reason: 'stale' } }),
    scope, { threadId: 'parent', via: 'thread' }, 'src/lib.rs', signal);
  assert.ok(!stale.ok);
  assert.equal(stale.reason, 'stale');
  const thrown = await readResidentLineage(client(() => { throw new Error('transport'); }), scope,
    { threadId: 'parent', via: 'thread' }, 'src/lib.rs', signal);
  assert.ok(!thrown.ok);
  assert.equal(thrown.reason, 'unavailable');
});

test('attribution credits only the resident’s exact items and verified matched hunks', async () => {
  const source: ResidentSource = { threadId: 'parent', via: 'thread' };
  const [path] = editedPaths(actor(thread('parent'), [
    file('parent', 'mine', 'src/lib.rs'), file('parent', 'mine-historical', 'src/lib.rs'), file('parent', 'missing', 'src/lib.rs'),
  ])).paths;
  assert.ok(path);
  const result = await attribute(scope, path, [{ ok: true, source, result: lineage([
    edit('parent', 'mine', 'matched', ['sym-load', 'sym-unlisted']),
    edit('parent', 'mine-historical', 'historical', ['sym-run']),
    edit('parent', 'someone-else', 'matched', ['sym-run']),
  ]) }, { ok: false, source: { threadId: 'child', via: 'delegation' }, reason: 'not-authorized' }]);
  assert.deepEqual(result.edits.map(({ itemId, symbols, hunks }) => [itemId, symbols.map(symbol => symbol.qualifiedName), hunks]), [
    ['mine', ['lib::load'], { matched: 1 }],
    ['mine-historical', [], { historical: 1 }],
  ]);
  assert.equal(result.uncredited, 1);
  assert.equal(result.unmatched, 1);
  assert.equal(result.partial, true);
  assert.equal(result.checkout, 'verified');
  assert.deepEqual(result.gaps, ['symbol-unlisted']);
  assert.deepEqual(result.failures, [{ source: { threadId: 'child', via: 'delegation' }, reason: 'not-authorized' }]);

  // An unverified checkout cannot map any saved change to a current declaration.
  const unverified = await attribute(scope, path, [{ ok: true, source, result: lineage(
    [edit('parent', 'mine', 'matched', ['sym-load'])],
    { sourceDigest: null, coverage: { history: 'complete', checkout: 'missing', symbols: 'unavailable', itemsScanned: 1, gaps: ['file-missing'] } },
  ) }]);
  assert.deepEqual(unverified.edits[0]?.symbols, []);
  assert.equal(unverified.checkout, 'unverified');
  assert.deepEqual(unverified.gaps, ['file-missing']);
});

const history = (overrides: object = {}) => Schema.decodeUnknownSync(hostedSummaryHistoryDefinition.output)({
  state: 'ready', truncated: false, excerpts: [{ key: digest('c'), text: 'Please keep load pure.' }],
  summary: {
    scope, checkout: digest('1'), interval: digest('2'), runId: 'run-1', ordinal: 0, policyVersion: 2,
    modelSelection: { instanceId: 'fixture', model: 'model' },
    coverage: { omittedMessages: 0, clippedMessages: 0, excludedMessages: 0, otherItems: 0 },
    sources: [{ key: digest('c'), messageId: 'm1', itemId: 'i1', runId: 'run-1', nodeId: null, ordinal: 0,
      digest: digest('d'), start: 0, end: 22, role: 'user', provenance: 'web' }],
    statements: [{ text: 'The user asked to keep load pure.', sourceKeys: [digest('c')] }],
    status: 'published', revision: digest('e'),
    ...overrides,
  },
});

test('run expansion is bounded, exact, and never generates', async () => {
  const source: ResidentSource = { threadId: 'parent', via: 'thread' };
  const ready = client({ ok: true, value: history() });
  const expanded = await expandRun(ready, scope, source, 'run-1', signal);
  assert.equal(expanded.state, 'ready');
  assert.ok(expanded.state === 'ready');
  assert.equal(expanded.summary.summary.statements[0]?.text, 'The user asked to keep load pure.');
  assert.deepEqual(ready.calls.map(({ operation, input }) => [operation, input]),
    [[hostedSummaryHistoryDefinition.localId, { runId: 'run-1', maxChars: runExcerptChars }]]);

  assert.equal((await expandRun(client({ ok: true, value: history() }), scope, source, 'run-2', signal)).state, 'unverified');
  assert.equal((await expandRun(client({ ok: true, value: history({ scope: { ...scope, threadId: 'other' } }) }),
    scope, source, 'run-1', signal)).state, 'unverified');
  for (const state of ['disabled', 'stale', 'unavailable'])
    assert.equal((await expandRun(client({ ok: true, value: { state } }), scope, source, 'run-1', signal)).state, state);
  assert.equal((await expandRun(client({ ok: true, value: { state: 'matches', partial: false, summaries: [] } }),
    scope, source, 'run-1', signal)).state, 'unverified');

  const delegated = client({ ok: true, value: history({ scope: { ...scope, threadId: 'child' } }) });
  assert.equal((await expandRun(delegated, scope, { threadId: 'child', via: 'delegation' }, 'run-1', signal)).state, 'ready');
  assert.deepEqual(delegated.calls.map(({ operation, input, scope }) => [operation, input, scope]), [[readDelegation.localId,
    { threadId: 'child', read: 'history', input: { runId: 'run-1', maxChars: runExcerptChars } }, scope]]);

  const denied = client(() => assert.fail('must not invoke'), { allow: () => false });
  assert.equal((await expandRun(denied, scope, source, 'run-1', signal)).state, 'not-authorized');
});
