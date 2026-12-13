import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Schema from 'effect/Schema';
import { readAdoptedDecisions, readAdoptedSummaries } from '../src/adoption/readDefinition.ts';
import { readCode } from '../src/codeQueryDefinition.ts';
import { identity } from '../src/schema.ts';
import { legacyCatalog, legacyMapping } from '../src/legacyConsumer/catalog.ts';
import { compareUtf8, createLegacyConsumer, legacyMaxPages } from '../src/legacyConsumer/client.ts';

const context = { environmentId: 'env-local', threadId: 'thread-ambient' };
const hex = c => c.repeat(64);
const sid = c => 'summary:' + hex(c);
const adoption = (over = {}) => ({
  digest: hex('a'), handoffDigest: hex('b'), source: { environmentId: 'env-fork', projectId: 'project-1' },
  revision: 1, collectionRevision: 3, ...over,
});
const fact = (id, over = {}) => ({
  status: 'saved', id, revision: 1, content: 'content ' + id,
  sources: [{ kind: 'message', threadId: 'thread-1', messageId: 'm-' + id, digest: hex('c') }],
  userSourcePositions: [], supersedes: null, supersededBy: null, verdict: null, history: [], ...over,
});
const summary = (c, position) => ({ id: sid(c), position, scrubbed: false, sources: [{ kind: 'summary', summaryId: sid('0') }] });
const codeResult = operation => ({
  operation, checkoutPath: '/checkout', matches: [], nodes: [], edges: [], files: [], unresolvedReferences: [],
  selection: { state: 'not-required', candidates: [] }, sourceDigests: [], stats: null,
  coverage: { state: 'partial', catalogRevision: 'r', relationSemantics: 'static-candidates',
    columnEncoding: 'utf16-code-units', languages: [], filesListed: 0, filesIndexed: 0, filesSkipped: 0,
    filesUnsupported: 0, filesFailed: 0, pendingReferences: 0, resultLimitReached: false, limitations: [] },
  index: { state: 'partial', indexedCommit: null, headCommit: null, generation: 1, indexedAt: null,
    changedFiles: 0, changedPaths: [] },
});

/** A host feature client double: records each call and decodes replies with the operation's own codec. */
function host(reply) {
  const calls = [];
  return {
    calls,
    client: {
      invoke: async (id, operation, input, options) => {
        assert.equal(id, identity);
        calls.push({ localId: operation.localId, version: operation.version, input, scope: options.scope, options });
        const value = await reply(operation.localId, input, calls.length, options);
        if (!value.ok) return value;
        return { ok: true, value: Schema.decodeUnknownSync(operation.output)(value.value) };
      },
    },
  };
}
const ready = (facts, next = null, over = {}) => ({ ok: true, value: { state: 'ready', adoption: adoption(over), facts, next } });
const readySummaries = (summaries, next = null) => ({ ok: true, value: { state: 'ready', adoption: adoption(), summaries, next } });

test('every fork project-intelligence RPC method and MCP tool has an explicit mapping', () => {
  const fork = [
    'projectCode.query', 'projectCode.fileHistory', 'projectCode.subscribeIndex',
    'projectKnowledge.search', 'projectKnowledge.list', 'projectKnowledge.mutate', 'projectKnowledge.readSource',
    'projectKnowledge.prepareContext', 'projectKnowledge.readDeliveries', 'projectKnowledge.readFact',
    'projectKnowledge.status', 'conversationSummaries.list', 'conversationSummaries.describe',
    'conversationSummaries.expand',
    't3_knowledge_search', 't3_knowledge_list', 't3_knowledge_read_fact', 't3_knowledge_status',
    't3_knowledge_read_source', 't3_knowledge_prepare_context', 't3_knowledge_mutate',
    't3_conversation_summary_search', 't3_conversation_summary_list', 't3_conversation_summary_describe',
    't3_conversation_summary_expand', 't3_project_code_query', 't3_project_file_history',
  ];
  assert.deepEqual(Object.keys(legacyCatalog).toSorted(), fork.toSorted());
  assert.deepEqual(legacyMapping('projectCode.query'), { kind: 'exact', route: 'code-query' });
  assert.equal(legacyMapping('toString').kind, 'unsupported');
  assert.equal(legacyMapping('__proto__').kind, 'unsupported');
});

test('legacy writers and unsupported callers are refused before any host call', async () => {
  const { calls, client } = host(() => assert.fail('no host call'));
  const call = createLegacyConsumer(client, context);
  const mutation = { action: 'feedback', projectId: 'project-1', commandId: 'c', factId: 'f', expectedRevision: 1, helpful: true };
  for (const name of ['projectKnowledge.mutate', 't3_knowledge_mutate']) {
    const result = await call(name, { mutation });
    assert.equal(result.code, 'legacy-writer');
    assert.equal(result.retryable, false);
  }
  for (const name of ['projectKnowledge.search', 't3_conversation_summary_search', 'projectCode.fileHistory',
    'projectCode.subscribeIndex', 'projectKnowledge.prepareContext', 'projectKnowledge.status', 'no.such'])
    assert.equal((await call(name, { projectId: 'project-1', query: 'x' })).code, 'unsupported');
  assert.equal(calls.length, 0);
});

test('a code query keeps its exact scope, query and fork result', async () => {
  const query = { operation: 'callers', symbol: { name: 'load', filePath: 'src/a.ts' }, depth: 2 };
  const { calls, client } = host((_, input) => ({ ok: true, value: codeResult(input.operation) }));
  const call = createLegacyConsumer(client, context);
  const result = await call('t3_project_code_query', { projectId: 'project-1', threadId: 'thread-1', query });
  assert.deepEqual(result, { ok: true, mapping: 'exact', value: codeResult('callers') });
  assert.deepEqual(calls.map(({ localId, version, input, scope }) => ({ localId, version, input, scope })), [{
    localId: readCode.localId, version: readCode.version, input: query,
    scope: { environmentId: 'env-local', projectId: 'project-1', threadId: 'thread-1' },
  }]);
  // Without a threadId the caller's own thread authorizes the read, exactly as the fork MCP tool did.
  await call('projectCode.query', { projectId: 'project-1', query: { operation: 'status' } });
  assert.equal(calls[1].scope.threadId, 'thread-ambient');
});

test('access is never widened or borrowed', async () => {
  const { calls, client } = host(() => ({ ok: true, value: codeResult('status') }));
  const call = createLegacyConsumer(client, context);
  const status = { operation: 'status' };
  assert.equal((await call('t3_project_code_query', { projectId: 'project-1', environmentId: 'env-peer', query: status })).code,
    'environment-mismatch');
  const noThread = createLegacyConsumer(client, { environmentId: 'env-local' });
  assert.equal((await noThread('projectCode.query', { projectId: 'project-1', query: status })).code, 'thread-required');
  for (const input of [
    { projectId: 'project-1', query: status, workspaceRoot: '/other' },
    { projectId: 'project-1', query: { operation: 'status', workspaceRoot: '/other' } },
    { projectId: 'project-1', query: { operation: 'symbols', filePath: '/etc/passwd' } },
    { projectId: ' project-1', query: status },
    { query: status },
  ]) assert.equal((await call('projectCode.query', input)).code, 'invalid-input');
  assert.equal(calls.length, 0);
  const denied = host(() => ({ ok: false, code: 'forbidden', retryable: false }));
  assert.deepEqual(await createLegacyConsumer(denied.client, context)('projectCode.query', { projectId: 'project-1', query: status }),
    { ok: false, code: 'forbidden', retryable: false });
  const other = host(() => ({ ok: true, value: codeResult('freshness') }));
  assert.equal((await createLegacyConsumer(other.client, context)('projectCode.query', { projectId: 'project-1', query: status })).code,
    'identity-mismatch');
});

test('cancellation stops before the host, forwards the signal and drops late results', async () => {
  const status = { projectId: 'project-1', query: { operation: 'status' } };
  const aborted = AbortSignal.abort();
  const idle = host(() => assert.fail('no host call'));
  assert.equal((await createLegacyConsumer(idle.client, context)('projectCode.query', status, { signal: aborted })).code, 'cancelled');
  assert.equal(idle.calls.length, 0);

  const controller = new AbortController();
  let release;
  const late = host(() => new Promise(resolve => { release = () => resolve({ ok: true, value: codeResult('status') }); }));
  const pending = createLegacyConsumer(late.client, context)('projectCode.query', status, { signal: controller.signal, deadlineMs: 500 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(late.calls[0].options.signal, controller.signal);
  assert.equal(late.calls[0].options.deadlineMs, 500);
  controller.abort();
  release();
  assert.deepEqual(await pending, { ok: false, code: 'cancelled', retryable: true });

  const paging = new AbortController();
  const pages = host((_, input, count) => {
    if (count === 1) { paging.abort(); return ready([fact('f1')], 1); }
    return assert.fail('no page after cancellation');
  });
  const result = await createLegacyConsumer(pages.client, context)('projectKnowledge.readFact',
    { projectId: 'project-1', factId: 'f2' }, { signal: paging.signal });
  assert.equal(result.code, 'cancelled');
  assert.equal(pages.calls.length, 1);
});

test('a fact is read by its exact fork identity across one adopted snapshot', async () => {
  const { calls, client } = host((_, input) => input.offset === undefined
    ? ready([fact('Fact-1')], 1) : ready([fact('fact-1'), fact('fact-2')]));
  const call = createLegacyConsumer(client, context);
  const result = await call('t3_knowledge_read_fact', { projectId: 'project-1', factId: 'fact-1' });
  assert.equal(result.mapping, 'adopted');
  assert.equal(result.value.fact.id, 'fact-1');
  assert.equal(result.value.fact.content, 'content fact-1');
  assert.deepEqual(result.value.adoption, adoption());
  assert.deepEqual(calls.map(row => row.input), [{}, { offset: 1, digest: hex('a') }]);
  assert.ok(calls.every(row => row.localId === readAdoptedDecisions.localId));
  assert.equal((await call('projectKnowledge.readFact', { projectId: 'project-1', factId: 'FACT-1' })).code, 'not-found');
});

test('adopted reads refuse foreign, changed, duplicated, closed and unbounded snapshots', async () => {
  const read = async reply => createLegacyConsumer(host(reply).client, context)('projectKnowledge.readFact',
    { projectId: 'project-1', factId: 'missing' });
  assert.equal((await read(() => ready([fact('f')], null, { source: { environmentId: 'env-fork', projectId: 'project-2' } }))).code,
    'identity-mismatch');
  assert.equal((await read((_, input) => input.offset ? ready([fact('g')], null, { collectionRevision: 4 }) : ready([fact('f')], 1))).code, 'stale');
  assert.equal((await read((_, input) => input.offset ? ready([fact('f')]) : ready([fact('f')], 1))).code, 'identity-mismatch');
  assert.equal((await read(() => ({ ok: true, value: { state: 'unavailable' } }))).code, 'unavailable');
  assert.equal((await read(() => ({ ok: true, value: { state: 'stale' } }))).code, 'stale');
  assert.equal((await read(() => ({ ok: true, value: { state: 'retracted', revision: 2, digest: hex('d'), collectionRevision: 5 } }))).code, 'retracted');
  assert.deepEqual(await read(() => ({ ok: false, code: 'invalid-scope', retryable: false })), { ok: false, code: 'invalid-scope', retryable: false });
  assert.equal((await read((_, input) => ready([], input.offset ?? 0))).code, 'internal');
  assert.equal((await read((_, input) => input.offset ? ready([]) : ready([fact('f')], 2))).code, 'internal');
  const endless = host((_, input) => ready([fact('f' + (input.offset ?? 0))], (input.offset ?? 0) + 1));
  const result = await createLegacyConsumer(endless.client, context)('projectKnowledge.readFact', { projectId: 'project-1', factId: 'x' });
  assert.equal(result.code, 'incomplete');
  assert.equal(endless.calls.length, legacyMaxPages);
});

test('fact listing follows the fork filters, byte order and cursor', async () => {
  assert.ok(compareUtf8('\u{1F600}', '�') > 0 && '\u{1F600}' < '�');
  const verdict = value => ({ value, by: 'check', at: '2026-01-01T00:00:00Z' });
  const facts = [
    fact('\u{1F600}'), fact('�'), fact('b'), fact('a', { supersededBy: 'b' }), fact('c', { verdict: verdict('task') }),
    fact('d', { verdict: verdict('standing') }), { status: 'forgotten', id: 'e', revision: 2, supersedes: null,
      supersededBy: 'b', verdict: verdict('code'), history: [] },
  ];
  const { client } = host(() => ready(facts));
  const call = createLegacyConsumer(client, context);
  const ids = async input => {
    const result = await call('projectKnowledge.list', { projectId: 'project-1', ...input });
    return [result.value.facts.map(row => row.id), result.value.nextCursor];
  };
  assert.deepEqual(await ids({}), [['b', 'd', '�', '\u{1F600}'], null]);
  assert.deepEqual(await ids({ limit: 2 }), [['b', 'd'], 'd']);
  assert.deepEqual(await ids({ limit: 2, afterId: 'd' }), [['�', '\u{1F600}'], null]);
  assert.deepEqual(await ids({ includeSuperseded: true, limit: 1 }), [['a'], 'a']);
  assert.deepEqual(await ids({ verdict: 'set_aside' }), [['c'], null]);
  assert.deepEqual(await ids({ status: 'forgotten' }), [['e'], null]);
  for (const filter of [{ origin: 'assisted' }, { sourceState: 'unavailable' }])
    assert.equal((await call('t3_knowledge_list', { projectId: 'project-1', ...filter })).code, 'unsupported-filter');
});

test('summary list, describe and expand keep fork order, cursors and identities', async () => {
  const wrongPage = host(() => ({ ok: true, value: { state: 'refused', reason: 'not-found' } }));
  assert.deepEqual(await createLegacyConsumer(wrongPage.client, context)('conversationSummaries.list',
    { projectId: 'project-1', threadId: 'thread-1' }), { ok: false, code: 'internal', retryable: false });
  const rows = [summary('3', 'p2'), summary('2', 'p1'), summary('1', 'p2')];
  const verified = { state: 'verified', summaryId: sid('2'), revision: 1, digest: hex('a'), evidenceRevision: '7',
    sources: [{ messageId: 'm1', digest: hex('c') }, { itemId: 'i1', digest: hex('d') }, { messageId: 'm2', digest: hex('e') }] };
  const { calls, client } = host((localId, input) => {
    assert.equal(localId, readAdoptedSummaries.localId);
    if (input.summaryId === sid('2')) return { ok: true, value: verified };
    if (input.summaryId === sid('9')) return { ok: true, value: { state: 'refused', reason: 'not-found' } };
    if (input.summaryId === sid('8')) return { ok: true, value: { ...verified, summaryId: sid('7') } };
    if (input.summaryId === sid('6')) return { ok: true, value: { state: 'refused', reason: 'evidence-unavailable' } };
    return readySummaries(rows);
  });
  const call = createLegacyConsumer(client, context);
  const scope = { projectId: 'project-1', threadId: 'thread-1' };
  const list = await call('conversationSummaries.list', { ...scope, limit: 2 });
  assert.deepEqual(list.value.summaries.map(row => row.id), [sid('2'), sid('1')]);
  assert.equal(list.value.nextCursor, sid('1'));
  const rest = await call('t3_conversation_summary_list', { ...scope, cursor: sid('1') });
  assert.deepEqual([rest.value.summaries.map(row => row.id), rest.value.nextCursor], [[sid('3')], null]);
  assert.equal((await call('conversationSummaries.list', { ...scope, cursor: sid('5') })).code, 'invalid-cursor');
  assert.equal((await call('conversationSummaries.list', { ...scope, query: 'cache' })).code, 'unsupported-filter');
  assert.equal((await call('conversationSummaries.list', { ...scope, query: '  ' })).ok, true);
  assert.equal((await call('conversationSummaries.describe', { ...scope, summaryId: sid('3') })).value.summary.id, sid('3'));
  assert.equal((await call('conversationSummaries.describe', { ...scope, summaryId: sid('5') })).code, 'not-found');
  assert.equal((await call('conversationSummaries.list', { ...scope, summaryId: 'summary:bad' })).code, 'invalid-input');
  assert.ok(calls.every(row => row.scope.threadId === 'thread-1' && row.scope.projectId === 'project-1'));

  const expanded = await call('conversationSummaries.expand', { ...scope, summaryId: sid('2'), offset: 1, limit: 1, maxChars: 100 });
  assert.deepEqual(expanded, { ok: true, mapping: 'adopted', value: {
    state: 'verified', summaryId: sid('2'), revision: 1, digest: hex('a'), evidenceRevision: '7',
    sources: [{ itemId: 'i1', digest: hex('d') }], nextOffset: 2, text: 'not-carried',
  } });
  assert.equal((await call('conversationSummaries.expand', { ...scope, summaryId: sid('2'), offset: 4 })).code, 'invalid-cursor');
  assert.equal((await call('conversationSummaries.expand', { ...scope, summaryId: sid('2'), textOffset: 3 })).code, 'unsupported-filter');
  assert.equal((await call('conversationSummaries.expand', { ...scope, summaryId: sid('9') })).code, 'not-found');
  assert.equal((await call('conversationSummaries.expand', { ...scope, summaryId: sid('8') })).code, 'identity-mismatch');
  assert.deepEqual(await call('t3_conversation_summary_expand', { ...scope, summaryId: sid('6') }),
    { ok: false, code: 'unavailable', retryable: true, reason: 'evidence-unavailable' });
});
