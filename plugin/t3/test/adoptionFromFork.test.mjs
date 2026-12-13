import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { convertForkAdoption, convertForkRetraction, maxForkExportBytes } from '../src/adoption/fromFork.ts';
import { reviewAdoption } from '../src/adoption/store.ts';

const source = { environmentId: 'fork', projectId: 'project' };
const target = { environmentId: 'clean', projectId: 'project' };
const revision = 15;
const time = '2026-12-10T11:00:00.000Z';
const rowScope = { project_id: source.projectId };
const threadId = 'thread-2';
const digest = 'a'.repeat(64);
const sha256 = input => createHash('sha256').update(input).digest('hex');
const summaryId = value => 'summary:' + sha256(value);
const leafId = summaryId('leaf');
const parentId = summaryId('parent');
const toolId = summaryId('tool');
const toolParentId = summaryId('tool parent');
const ancestorId = summaryId('ancestor');
const message = { kind: 'message', threadId, messageId: 'message-7', runId: 'run-1', digest };
const ranges = [{ start: 4, end: 7, total: 10 }, { start: 1, end: 3, total: 10 }];
const position = (identity = 'message:message-7', start = '000000000004', depth = '99') =>
  [time, identity, start, depth].join('\x01');
const lossSources = ['facts', 'history', 'commands', 'deliveries', 'views', 'summaries'];
const ticket = (value, json, changes) => ({ source, target, revision, sha256: sha256(json),
  counts: Object.fromEntries(lossSources.map(key => [key, value[key]?.length ?? 0])), ...changes });
const convert = (value, changes, json = JSON.stringify(value)) =>
  Effect.runPromise(convertForkAdoption(json, ticket(value, json, changes)));
const review = json => Effect.runPromise(reviewAdoption(json));

function summary(id, sources, rowPosition, scrubbed) {
  const citations = sources.map(ref => ref.kind === 'summary' ? ref.summaryId : ref.range
    ? 'range:' + JSON.stringify([ref.kind, ref.messageId, ref.range.start, ref.range.end, ref.range.total])
    : ref.kind === 'message' ? ref.messageId : 'turn_item:' + ref.itemId);
  return { ...rowScope, thread_id: threadId, summary_id: id, created_at: time, position: rowPosition,
    payload_json: JSON.stringify({ projectId: source.projectId, threadId, id, createdAt: time, scrubbed,
      modelSelection: { instanceId: 'codex', model: 'fixture' }, sources, statements: [{ citations }] }),
  };
}
const child = id => ({ kind: 'summary', threadId, summaryId: id });
const payloadEdit = (value, index, edit) => {
  const row = value.summaries[index];
  const valueOf = JSON.parse(row.payload_json);
  edit(valueOf);
  row.payload_json = JSON.stringify(valueOf);
};

function fixture() {
  const saved = { ...rowScope, id: 'saved', status: 'saved', revision: 2, content: 'Keep this fact.',
    sources_json: JSON.stringify([message, { kind: 'user' }]), entities_json: '["entity"]', tags_json: '["tag"]',
    kind: 'note', trust: 1, retrieval_count: 3, created_at: time, updated_at: time, forgotten_at: null,
    origin_json: '{"kind":"user"}', supersedes_id: null, superseded_by_id: null,
    verdict: 'standing', verdict_by: 'person', verdict_at: time,
  };
  const forgotten = { ...saved, id: 'forgotten', revision: 3, status: 'forgotten', content: null,
    sources_json: '[]', entities_json: '[]', tags_json: '[]', forgotten_at: time };
  const history = (fact, sequence, event) => ({ ...rowScope, sequence, fact_id: fact.id,
    revision: fact.revision, event, actor_json: '{"kind":"user"}', content_digest: null,
    content: fact.content, sources_json: fact.sources_json, trust_before: null, trust_after: 1,
    helpful: null, related_fact_id: null, created_at: time, reason: null, reviewed_fact_ids_json: '[]',
  });
  return {
    format: 't3-project-adoption-v1', ...source, facts: [forgotten, saved],
    history: [history(saved, 1, 'baseline'), history(forgotten, 4, 'forgotten')],
    commands: [
      { ...rowScope, command_id: 'edit', fact_id: 'saved', request_digest: digest, search_json: null, created_at: null },
      { ...rowScope, command_id: 'search', fact_id: null, request_digest: digest, created_at: time,
        search_json: JSON.stringify({ rootRequestId: 'search', queryDigest: digest,
          ranking: { matches: [{ factId: 'saved', revision: 2, score: { holographic: 1, lexical: 1,
            tokenOverlap: 1, temporalDecay: 1, reinforcement: 1, trust: 1, combined: 1 } }], coverage: 'complete' },
          positions: [0], nextOffset: null }) },
    ],
    deliveries: [{ ...rowScope, thread_id: threadId, attempt_id: 'attempt', run_id: 'run-1',
      message_id: 'message-7', provider_instance_id: 'codex', status: 'sent', created_at: time,
      updated_at: time, items_json: '[]', omissions_json: '[]', provider_thread_id: null,
      native_thread_id: null, budget_json: null }],
    views: [{ ...rowScope, thread_id: threadId, fact_id: 'saved' }],
    summaries: [
      summary(parentId, [child(leafId)], position(undefined, undefined, '98')),
      summary(leafId, ranges.map(range => ({ ...message, range })), position(), true),
    ],
  };
}

test('converts source and target, facts, forgotten proofs and the ordered summary graph for clean review', async () => {
  const { json, review: receipt, loss } = await convert(fixture());
  const result = JSON.parse(json);
  const { kind: _kind, ...ref } = message;
  assert.deepEqual(result, { format: 'tracedecay-project-adoption-v1', source, target, revision,
    payload: { type: 'snapshot', counts: { facts: 2, summaries: 2 }, facts: [
      { id: 'forgotten', revision: 3, status: 'forgotten' },
      { id: 'saved', revision: 2, status: 'saved', content: 'Keep this fact.',
        sources: [{ ...ref, projectId: source.projectId }] },
    ], summaries: [
      { id: leafId, threadId, position: position(), scrubbed: true,
        sources: ranges.map(range => ({ ...message, projectId: source.projectId, range })) },
      { id: parentId, threadId, position: position(undefined, undefined, '98'), scrubbed: false,
        sources: [{ kind: 'summary', summaryId: leafId }] },
    ] } });
  assert.deepEqual(receipt, await review(json));
  assert.deepEqual(loss, {
    sourceSha256: sha256(JSON.stringify(fixture())),
    priorRows: { facts: 2, history: 2, commands: 2, deliveries: 1, views: 1, summaries: 2 },
    omittedRows: { history: 2, mutationAndOtherCommands: 1, searchReceipts: 1, deliveries: 1, views: 1 },
    factMetadataRows: 2, supersessionFactIds: [], verdictFactIds: ['forgotten', 'saved'],
    userSources: [{ factId: 'saved', count: 1 }], summaryMetadataRows: 2, omittedSummaries: [],
  });
});

test('reports all tool-item omissions and their dependency closure while preserving independent records', async () => {
  const raw = fixture();
  raw.summaries.unshift(summary(ancestorId, [child(toolParentId)], position(undefined, undefined, '97')),
    summary(toolParentId, [child(leafId), child(toolId)], position(undefined, undefined, '98')),
    summary(toolId, [message, { kind: 'turn_item', threadId, itemId: 'item-9', digest }], position()));
  const { json, loss } = await convert(raw);
  const snapshot = JSON.parse(json).payload;
  assert.deepEqual(snapshot.summaries.map(({ id }) => id), [leafId, parentId]);
  assert.deepEqual(snapshot.facts[0], { id: 'forgotten', revision: 3, status: 'forgotten' });
  assert.deepEqual(loss.omittedSummaries, [
    { id: toolId, turnItemReferences: 1, messageReferences: 1, summaryReferences: 0, omittedChildren: [] },
    { id: toolParentId, turnItemReferences: 0, messageReferences: 0, summaryReferences: 2, omittedChildren: [toolId] },
    { id: ancestorId, turnItemReferences: 0, messageReferences: 0, summaryReferences: 1, omittedChildren: [toolParentId] },
  ]);
});

test('refuses changed, partial, cross-project, stale, ambiguous and unscrubbed artifacts', async () => {
  const raw = fixture();
  await assert.rejects(convert(raw, { sha256: digest }), { reason: 'snapshot-changed' });
  await assert.rejects(convert(raw, { source: { ...source, environmentId: 'another-fork' } }), { reason: 'scope-mismatch' });
  await assert.rejects(convert(raw, { target: { ...target, projectId: 'foreign' } }), { reason: 'scope-mismatch' });
  await assert.rejects(convert(raw, { counts: { ...ticket(raw, '').counts, history: raw.history.length + 1 } }),
    { reason: 'incomplete', path: 'history' });
  await assert.rejects(convert(raw, { revision: 0 }), { reason: 'invalid-binding' });
  for (const [reason, edit] of [
    ['invalid-export', value => { delete value.views; }],
    ['invalid-export', value => { value.facts.push(value.facts[1]); }],
    ['invalid-export', value => { value.facts[1].sources_json = '[{"kind":"user","k\\u0069nd":"user"}]'; }],
    ['scope-mismatch', value => { value.history[0].project_id = 'foreign'; }],
    ['incomplete', value => { value.history.pop(); }],
    ['incomplete', value => { value.facts[1].supersedes_id = 'forgotten'; }],
    ['invalid-export', value => {
      value.facts[0].superseded_by_id = 'saved';
      value.facts[1].superseded_by_id = 'forgotten';
    }],
    ['incomplete', value => { value.views[0].fact_id = 'unknown'; }],
    ['stale', value => { value.history[0].revision++; }],
    ['unscrubbed', value => { value.facts[0].content = 'forgotten'; }],
    ['unscrubbed', value => { value.history[1].content = 'forgotten'; }],
    ['invalid-export', value => { payloadEdit(value, 1, p => { p.statements[0].text = 'prose'; }); }],
    ['invalid-export', value => { payloadEdit(value, 1, p => { p.sources[0].text = 'transcript'; }); }],
    ['invalid-export', value => { payloadEdit(value, 1, p => { p.sources[0].digest = 'b'.repeat(64); }); }],
    ['invalid-export', value => { value.deliveries[0].items_json = '[{"text":"excerpt"}]'; }],
    ['scope-mismatch', value => { payloadEdit(value, 0, p => { p.threadId = 'foreign'; }); }],
    ['incomplete', value => { value.summaries.pop(); }],
    ['invalid-export', value => { value.summaries[0] = summary(parentId, [child(parentId)], position()); }],
  ]) {
    const invalid = fixture();
    edit(invalid);
    await assert.rejects(convert(invalid), { reason }, edit.toString());
  }
  const ambiguous = JSON.stringify(raw).replace('"facts":', '"f\\u0061cts":[],"facts":');
  await assert.rejects(convert(raw, {}, ambiguous), { reason: 'invalid-export' });
});

test('bounds both the UTF-8 historical input and the serialized clean result', async () => {
  const raw = fixture();
  const key = 'padding';
  const bulky = '🧪'.repeat(maxForkExportBytes / 3);
  const oversize = JSON.stringify({ ...raw, [key]: bulky });
  assert.ok(oversize.length < maxForkExportBytes);
  await assert.rejects(convert(raw, {}, oversize), { reason: 'oversized', path: 'snapshot' });
  const sample = JSON.stringify(raw);
  assert.equal((await convert(raw, {}, sample.padEnd(maxForkExportBytes))).review.counts.facts, 2);
  await assert.rejects(convert(raw, {}, sample.padEnd(maxForkExportBytes + 1)), { reason: 'oversized' });
  raw.facts[1].content = 'keep'.repeat(17_000);
  await assert.rejects(convert(raw), { reason: 'oversized' });
});

test('clean review accepts only bounded historical position forms and preserves valid keys exactly', async () => {
  const { json } = await convert(fixture());
  const raw = JSON.parse(json);
  for (const replacement of [position('message:' + 'x'.repeat(256), '9007199254740991'),
    position('turn_item:item-9', '000000000000', '00'), 'older-clean-ordinal']) {
    raw.payload.summaries[0].position = replacement;
    const receipt = await review(JSON.stringify(raw));
    assert.match(receipt.digest, /^[a-f0-9]{64}$/);
  }
  for (const replacement of [position('message:' + 'x'.repeat(257)), position('other:item-9'),
    position('message:bad\tkey'), position().replace('\x01', '\x02'), position(undefined, '0'),
    position(undefined, '9'.repeat(17)), position(undefined, '9007199254740992'),
    position(undefined, '0000000000001'), position().replace('12-10T', '11-31T'),
    position(undefined, undefined, '999'), position() + '\x01extra']) {
    raw.payload.summaries[0].position = replacement;
    await assert.rejects(review(JSON.stringify(raw)), { reason: 'invalid-export' });
  }
});

test('prepares a separate reviewed metadata-only retraction and rejects non-increasing revisions', async () => {
  const retract = changes => Effect.runPromise(convertForkRetraction({
    source, target, revision: revision + 1, previousRevision: revision, ...changes,
  }));
  const { json, review: receipt } = await retract();
  assert.deepEqual(JSON.parse(json), { format: 'tracedecay-project-adoption-v1', source, target,
    revision: revision + 1, payload: { type: 'retraction' } });
  assert.deepEqual(receipt, await review(json));
  assert.equal(receipt.counts, null);
  await assert.rejects(retract({ revision }), { reason: 'stale' });
  await assert.rejects(retract({ target: { ...target, projectId: 'foreign' } }), { reason: 'scope-mismatch' });
  await assert.rejects(retract({ json: 'prior content' }), { reason: 'invalid-binding' });
});
