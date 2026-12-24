import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Schema from 'effect/Schema';
import { HostedSummaryRecord, SummaryWork, summaryPolicyVersion } from '../src/lcm/hostedDefinition.ts';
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
const raw = { verbatim: true, citationFormat: 'raw' };
const work = { commands: { completed: 2 }, withheld: { reasoning: 1 } };
const evidence = (change = {}) => ({
  sources: [source(1, 'user', 'Question'), source(2, 'assistant', 'Answer')],
  excludedMessages: 0, otherItems: 3, work, ...change,
});
function verify(current, budget = 65_536) {
  const selected = selectSummarySources(current, budget);
  assert.ok(selected);
  return revalidateSummarySources(current, { sources: selected.sources.map(({ citation }) => citation), coverage: selected.coverage, ...raw });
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

test('a summary that an earlier release redacted stays valid until its messages change', () => {
  const original = 'Connect to postgres://app:hunter-2@db.example.test and keep the decision.';
  const marked = 'Connect to [TraceDecay redacted: exact credential]db.example.test and keep the decision.';
  // That release hashed the redacted text and cited offsets in the original message.
  const { key: _key, ...fields } = source(1, 'user', marked).citation;
  const cited = { ...fields, end: original.length };
  const answer = source(2, 'assistant', 'Answer');
  const citations = [{ key: citationKey(cited), ...cited }, answer.citation];
  const coverage = { omittedMessages: 0, clippedMessages: 0, excludedMessages: 0, otherItems: 3, redactedMessages: 1 };
  const check = (sources, saved = coverage) => revalidateSummarySources(evidence({ sources }), { sources: citations, coverage: saved });
  const valid = check([source(1, 'user', original), answer]);
  assert.deepEqual(valid.sources.map(row => row.citation), citations);
  assert.equal(valid.sources[0].text, original);
  assert.deepEqual(valid.coverage, coverage);
  assert.equal(valid.handoff, null, 'a handoff cannot replace text the model never saw');
  assert.equal(check([source(1, 'user', original + ' Edited.'), answer]), null);
  assert.equal(check([source(1, 'user', original), source(2, 'assistant', 'Edited')]), null, 'only the redacted source may differ');
  const { redactedMessages: _count, ...unmarked } = coverage;
  assert.equal(check([source(1, 'user', original), answer], unmarked), null);
});

test('a clipped citation never tolerates a changed digest, even on a record without verbatim', () => {
  const original = 'Keep the decision. '.repeat(60) + 'postgres://app:hunter-2@db.example.test/main';
  const masked = original.replace('postgres://app:hunter-2@', '[TraceDecay redacted: exact credential]');
  const end = 300, answer = source(2, 'assistant', 'Answer');
  const cite = text => {
    const { key: _key, ...fields } = source(1, 'user', text).citation;
    const cited = { ...fields, end };
    return { key: citationKey(cited), ...cited };
  };
  const coverage = { omittedMessages: 0, clippedMessages: 1, excludedMessages: 0, otherItems: 3 };
  for (const marks of [{}, { verbatim: true }, raw]) {
    const check = (question, reply, saved, counts = coverage) =>
      revalidateSummarySources(evidence({ sources: [source(1, 'user', question), reply] }), { sources: [cite(saved), answer.citation], coverage: counts, ...marks });
    const valid = check(original, answer, original);
    assert.equal(valid.sources[0].text, original.slice(0, end));
    assert.equal(valid.handoff, null);
    assert.equal(check(original, source(2, 'assistant', 'Edited'), original), null);
    assert.equal(check(original + ' Edited.', answer, original), null, 'an edit past the cut');
    assert.equal(check(original.replace('Keep', 'Drop'), answer, original), null, 'an edit inside the span');
    assert.equal(check(original.slice(0, end), answer, original), null, 'the message no longer reaches past the cut');
    // No published release masked text, and a count of masked messages does not excuse a clipped one.
    assert.equal(check(original, answer, masked), null);
    assert.equal(check(original, answer, masked, { ...coverage, redactedMessages: 1 }), null);
  }
});

// Releases 1.0.0-beta.141 to beta.143 hashed, measured and sent the text after its line endings became LF.
// Only beta.143 marked its records verbatim.
const lf = text => text.replace(/\r\n?/g, '\n');
for (const marks of [{}, { verbatim: true }]) {
  const release = marks.verbatim ? 'beta.143' : 'beta.141';
  const answer = source(2, 'assistant', 'Answer');
  const check = (held, savedText, end = lf(savedText).length, format = {}) => {
    const { key: _key, ...fields } = source(1, 'user', lf(savedText)).citation;
    const cited = { ...fields, end };
    const coverage = { omittedMessages: 0, clippedMessages: end < lf(savedText).length ? 1 : 0, excludedMessages: 0, otherItems: 3 };
    return revalidateSummarySources(evidence({ sources: [source(1, 'user', held), answer] }),
      { sources: [{ key: citationKey(cited), ...cited }, answer.citation], coverage, ...marks, ...format });
  };

  test(`a ${release} citation resumes with its LF text and expands to the same held span`, () => {
    for (const [text, end, held] of [
      ['Keep\r\nthe decision 🪴.'], ['Keep\rthe decision 🪴.'], ['Keep the decision 🪴.\r\n'], ['🪴\r\r\n\n🪴'],
      ['Keep the decision 🪴.\nDone.'],
      // The offset counts LF characters. In the held text it would fall inside the emoji.
      ['A\r\n🪴 and more', 4, 'A\r\n🪴'],
      ['A\r\n🪴 and more', 2, 'A\r\n'],
      ['Keep 🪴 here.\r\nThen continue.', 7, 'Keep 🪴'],
    ]) {
      const name = JSON.stringify([text, end]);
      const valid = check(text, text, end);
      assert.ok(valid, name);
      assert.equal(valid.sources[0].text, lf(text).slice(0, end), name);
      assert.equal(valid.excerpts[0].text, held ?? text, name);
      for (const rows of [valid.sources, valid.excerpts])
        assert.deepEqual([rows[0].citation.end, rows[0].citation.digest], [end ?? lf(text).length, digest(lf(text))], name);
      if (text.includes('\r')) assert.equal(check(text, text, end, { citationFormat: 'raw' }), null, 'an LF digest is not a raw digest');
    }
    assert.equal(check('A\r\n🪴 and more', 'A\r\n🪴 and more', 3), null, 'a span cannot end inside an emoji');
  });

  test(`a ${release} citation is refused after an edit inside or past its span`, () => {
    const text = 'Keep\r\nthe decision 🪴.\r\nThen continue.';
    const end = 'Keep\nthe decision 🪴'.length;
    assert.ok(check(text, text, end));
    for (const edited of [text.replace('Keep', 'Drop'), text.replace('continue', 'conclude'), text + ' Edited.', text.replace('\r\n', '\r\n\r\n')]) {
      assert.equal(check(edited, text, end), null, JSON.stringify(edited));
      assert.equal(check(edited, text), null, JSON.stringify(edited));
    }
  });
}

test('an earlier summary ignores a tool result that quotes a marker, and a current one counts it', () => {
  const tool = { ...source(2, 'tool', 'log: header [redacted] by server') };
  const { key: _key, ...fields } = tool.citation;
  const typed = { ...fields, itemType: 'command_execution' };
  tool.citation = { key: citationKey(typed), ...typed };
  const question = source(1, 'user', 'Question'), answer = source(3, 'assistant', 'Answer');
  const current = evidence({ sources: [question, tool, answer] });
  const citations = [question.citation, answer.citation];
  const { coverage } = selectSummarySources(evidence({ sources: [question, answer] }), 65_536);
  assert.ok(revalidateSummarySources(current, { sources: citations, coverage }));
  assert.equal(revalidateSummarySources(current, { sources: citations, coverage, ...raw }), null);
  assert.equal(revalidateSummarySources(evidence({ sources: [question, tool, source(3, 'assistant', 'Edited')] }), { sources: citations, coverage }), null);
  const added = { ...tool, text: 'log: another result' };
  assert.equal(revalidateSummarySources(evidence({ sources: [question, added, answer] }), { sources: citations, coverage }), null);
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
    assert.equal(publication({ ...row, coverage, verbatim: true }), true);
    assert.equal(publication(row), false);
  }
});

test('a changed count of excluded messages or other items retires the publication', () => {
  const current = evidence();
  const { sources, coverage } = selectSummarySources(current, 65_536);
  const citations = sources.map(({ citation }) => citation);
  assert.ok(revalidateSummarySources(current, { sources: citations, coverage, ...raw }));
  assert.equal(revalidateSummarySources(evidence({ otherItems: 4 }), { sources: citations, coverage, ...raw }), null);
  assert.equal(revalidateSummarySources(evidence({ excludedMessages: 1 }), { sources: citations, coverage, ...raw }), null);
});
