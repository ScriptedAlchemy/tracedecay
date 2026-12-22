import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Schema from 'effect/Schema';
import { HostedSummaryRecord, SummaryWork, summaryPolicyVersion } from '../src/lcm/hostedDefinition.ts';
import { redactCredentials, redactWithRanges } from '../src/core/credentials.ts';
import { citationKey, digest } from '../src/lcm/hostedEvidence.ts';
import { revalidateSummarySources, selectSummarySources } from '../src/lcm/hostedSelection.ts';
import { workLedger } from '../src/lcm/hostedWork.ts';

const run = { id: 'run', threadId: 'thread' };
const header = (type, change = {}) => ({
  id: 'item', threadId: run.threadId, runId: run.id, parentItemId: null, status: 'completed', type, ...change,
});

test('the ledger counts settled work by kind and outcome and leaves the host checkpoint out', () => {
  const ledger = workLedger(run);
  assert.deepEqual(ledger.result(), {});
  for (const [type, status] of [
    ['command_execution', 'completed'], ['command_execution', 'failed'], ['file_change', 'completed'],
    ['file_search', 'completed'], ['web_search', 'failed'], ['dynamic_tool', 'completed'],
    ['reasoning', 'completed'], ['todo_list', 'completed'],
  ]) assert.equal(ledger.item(header(type, { status }), 'item'), true, type);
  // The checkpoint is the host's record of the run, so the caller does not count it as an item.
  assert.equal(ledger.item(header('checkpoint'), 'item'), false);
  ledger.progress();
  const work = ledger.result();
  assert.deepEqual(work, {
    commands: { completed: 1, failed: 1 }, edits: { completed: 1 }, fileSearches: { completed: 1 },
    webSearches: { failed: 1 }, otherTools: { completed: 1 },
    withheld: { reasoning: 1, taskLists: 1, progressMessages: 1 },
  });
  assert.equal(Schema.is(SummaryWork)(work), true);
});

test('the ledger takes no field from an item beyond its kind and outcome', () => {
  const ledger = workLedger(run);
  ledger.item(header('command_execution', {
    title: 'PRIVATE title', input: 'PRIVATE input', output: 'PRIVATE output', toolName: 'PRIVATE tool', fileName: 'private.ts',
  }), 'item');
  assert.equal(JSON.stringify(ledger.result()), '{"commands":{"completed":1}}');
});

test('one item outside the supported boundary withholds the whole ledger', async t => {
  const cases = {
    'not an object': 'command_execution',
    'no header fields': { type: 'command_execution' },
    'row and record disagree on the id': header('command_execution', { id: 'other' }),
    'another run': header('command_execution', { runId: 'other' }),
    'no run': header('command_execution', { runId: null }),
    'another thread': header('command_execution', { threadId: 'other' }),
    'nested under another item': header('command_execution', { parentItemId: 'parent' }),
    'nesting unknown': (({ parentItemId: _unknown, ...rest }) => rest)(header('command_execution')),
    'collapsed range': header('command_execution', { deferredWork: { cursor: 'c', itemCount: 2, lastOrdinal: 3 } }),
    'declined tool': header('command_execution', { toolNonExecutionKind: 'declined' }),
    'failed reasoning': header('reasoning', { status: 'failed' }),
    'failed task list': header('todo_list', { status: 'failed' }),
    'failed checkpoint': header('checkpoint', { status: 'failed' }),
    'subagent': header('subagent'),
    'approval request': header('approval_request'),
    'compaction': header('compaction'),
    'unknown kind': header('future_kind'),
    ...Object.fromEntries(['idle', 'pending', 'running', 'waiting', 'cancelled', 'interrupted'].map(status =>
      [status + ' tool', header('dynamic_tool', { status })])),
  };
  for (const [name, value] of Object.entries(cases)) {
    await t.test(name, () => {
      const ledger = workLedger(run);
      ledger.item(header('command_execution'), 'item');
      // An item the ledger cannot place still counts toward the summary's coverage.
      assert.equal(ledger.item(value, 'item'), true);
      ledger.item(header('file_change'), 'item');
      assert.equal(ledger.result(), null);
    });
  }
  const refused = workLedger(run);
  refused.refuse();
  assert.equal(refused.result(), null);
});

function source(ordinal, role, text) {
  const fields = {
    messageId: 'message-' + ordinal, itemId: 'item-' + ordinal, runId: run.id, nodeId: null, ordinal, role,
    provenance: role === 'assistant' ? 'provider' : role === 'agent' ? 'delegated-mcp' : 'web',
    ...(role === 'agent' && { senderThreadId: 'parent' }), digest: digest(text), start: 0, end: text.length,
  };
  return { citation: { key: citationKey(fields), ...fields }, text };
}
const work = { commands: { completed: 2 }, withheld: { reasoning: 1 } };
const evidence = (change = {}) => ({
  sources: [source(1, 'user', 'Question'), source(2, 'assistant', 'Answer')],
  excludedMessages: 0, otherItems: 3, work, ...change,
});
function verify(current, budget = 65_536) {
  const selected = selectSummarySources(current, budget);
  assert.ok(selected);
  return revalidateSummarySources(current, selected.sources.map(({ citation }) => citation), selected.coverage);
}

test('a verified publication offers the ledger only when every message is whole and the user is direct', () => {
  assert.deepEqual(verify(evidence()).handoff, work);
  assert.deepEqual(verify(evidence({ otherItems: 0, work: {} })).handoff, {});
  assert.equal(verify(evidence({ work: null })).handoff, null);
  // Commentary is counted with the work that is withheld. It does not make the messages partial.
  assert.deepEqual(verify(evidence({ excludedMessages: 2 })).handoff, work);

  const long = evidence({ sources: [source(1, 'user', 'Question'),
    ...Array.from({ length: 13 }, (_, index) => source(index + 2, 'assistant', 'Answer ' + index))] });
  const omitted = verify(long);
  assert.ok(omitted.sources.length < long.sources.length);
  assert.equal(omitted.handoff, null);

  const clipped = verify(evidence({ sources: [source(1, 'user', 'Question '.repeat(400)), source(2, 'assistant', 'Answer')] }), 600);
  assert.ok(clipped.sources[0].text.length < 3_600);
  assert.equal(clipped.handoff, null);

  const delegated = verify(evidence({ sources: [source(1, 'agent', 'Investigate'), source(2, 'assistant', 'Answer')] }));
  assert.equal(delegated.handoff, null);
});

test('a redacted source keeps offsets into the original message and reports the redaction', () => {
  const secret = 'hunter-2';
  const original = '🌱 Connect to postgres://app:' + secret + '@db.example.test and keep the decision. ' + 'More detail. '.repeat(30);
  const from = original.indexOf('postgres'), to = original.indexOf('db.example');
  const { text, redactions } = redactWithRanges(original);
  assert.deepEqual(redactions.map(({ start, end }) => [start, end]), [[from, to]]);
  const redacted = () => {
    const { key: _key, ...fields } = source(1, 'user', text).citation;
    const cited = { ...fields, end: original.length };
    return { citation: { key: citationKey(cited), ...cited }, text, original: { text: original, redactions } };
  };
  const current = evidence({ sources: [redacted(), source(2, 'assistant', 'Answer')] });
  const whole = verify(current);
  assert.equal(whole.coverage.redactedMessages, 1);
  assert.equal(whole.handoff, null, 'a handoff cannot replace text the model never saw');
  assert.equal(whole.sources[0].citation.end, original.length);
  let clippedBefore = 0, clippedAfter = 0;
  for (let budget = 250; budget < 740; budget++) {
    const selected = selectSummarySources(current, budget);
    if (!selected) continue;
    const [{ citation, text: shown }] = selected.sources;
    assert.ok(citation.end <= from || citation.end >= to, 'an excerpt never ends inside the credential');
    assert.equal(shown, redactCredentials(original.slice(0, citation.end)));
    assert.equal(selected.coverage.redactedMessages, citation.end >= to ? 1 : undefined);
    if (citation.end === from) clippedBefore++;
    else if (citation.end >= to && citation.end < original.length) clippedAfter++;
    const again = revalidateSummarySources(current, selected.sources.map(item => item.citation), selected.coverage);
    assert.equal(again.sources[0].text, shown);
  }
  assert.ok(clippedBefore > 1 && clippedAfter > 1);
});

test('a summary saved before redaction stays valid and shows only redacted excerpts', () => {
  const secret = 'hunter-2';
  const original = 'Connect to postgres://app:' + secret + '@db.example.test and keep the decision.';
  const before = evidence({ sources: [source(1, 'user', original), source(2, 'assistant', 'Answer')] });
  const { text, redactions } = redactWithRanges(original);
  const { key: _key, ...fields } = source(1, 'user', text).citation;
  const cited = { ...fields, end: original.length };
  const now = evidence({ sources: [
    { citation: { key: citationKey(cited), ...cited }, text, original: { text: original, redactions } }, source(2, 'assistant', 'Answer')] });
  for (const budget of [65_536, 500, 520, 540]) {
    const saved = selectSummarySources(before, budget);
    assert.ok(saved);
    const citations = saved.sources.map(({ citation }) => citation);
    const valid = revalidateSummarySources(now, citations, saved.coverage);
    assert.ok(valid, 'budget ' + budget);
    assert.deepEqual(valid.sources.map(({ citation }) => citation), citations);
    assert.deepEqual(valid.coverage, saved.coverage);
    assert.ok(!JSON.stringify(valid).includes(secret));
  }
  const { sources, coverage } = selectSummarySources(before, 65_536);
  const edited = evidence({ sources: [source(1, 'user', original + ' Edited.'), source(2, 'assistant', 'Answer')] });
  assert.equal(revalidateSummarySources(edited, sources.map(({ citation }) => citation), coverage), null);
});

test('the publication boundary rejects missing coverage even for a complete exchange', () => {
  const publication = Schema.is(HostedSummaryRecord);
  for (const otherItems of [0, 3]) {
    const { sources, coverage } = selectSummarySources(evidence({ otherItems }), 65_536);
    const row = {
      status: 'published', scope: { environmentId: 'env', projectId: 'project', threadId: run.threadId },
      checkout: digest('checkout'), interval: digest('interval'), runId: run.id, ordinal: 1,
      revision: digest('revision'), modelSelection: { instanceId: 'fixture', model: 'simulated' },
      sources: sources.map(({ citation }) => citation), policyVersion: summaryPolicyVersion,
      statements: [{ text: 'Answer', sourceKeys: [sources[1].citation.key] }],
    };
    assert.equal(publication({ ...row, coverage }), true);
    assert.equal(publication(row), false);
  }
});

test('a changed count of excluded messages or other items retires the publication', () => {
  const current = evidence();
  const { sources, coverage } = selectSummarySources(current, 65_536);
  const citations = sources.map(({ citation }) => citation);
  assert.ok(revalidateSummarySources(current, citations, coverage));
  assert.equal(revalidateSummarySources(evidence({ otherItems: 4 }), citations, coverage), null);
  assert.equal(revalidateSummarySources(evidence({ excludedMessages: 1 }), citations, coverage), null);
});
