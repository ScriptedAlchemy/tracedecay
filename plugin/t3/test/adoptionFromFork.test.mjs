import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { convertForkAdoption, convertForkRetraction } from '../src/adoption/fromFork.ts';
import { maxAdoptionBytes } from '../src/adoption/limits.ts';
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
    ? 'range:' + JSON.stringify([ref.kind, ref.kind === 'message' ? ref.messageId : 'turn_item:' + ref.itemId,
      ref.range.start, ref.range.end, ref.range.total])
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
  const raw = fixture();
  const { json, review: receipt, loss } = await convert(raw);
  const result = JSON.parse(json);
  const { kind: _kind, ...ref } = message;
  assert.deepEqual(result, { format: 'tracedecay-project-adoption-v1', source, target, revision,
    payload: { type: 'snapshot', counts: { facts: 2, summaries: 2 }, facts: [
      { id: 'forgotten', revision: 3, status: 'forgotten' },
      { id: 'saved', revision: 2, status: 'saved', content: 'Keep this fact.',
        sources: [{ ...ref, projectId: source.projectId }] },
    ], summaries: [
      { id: leafId, threadId, position: position(), scrubbed: true,
        sources: ranges.map(range => ({ ...message, projectId: source.projectId, range })),
        citations: [JSON.parse(raw.summaries[1].payload_json).statements[0].citations] },
      { id: parentId, threadId, position: position(undefined, undefined, '98'), scrubbed: false,
        sources: [{ kind: 'summary', summaryId: leafId }], citations: [[leafId]] },
    ], fork: { sourceSha256: sha256(JSON.stringify(raw)), counts: ticket(raw, JSON.stringify(raw)).counts,
      facts: ['forgotten', 'saved'].map(factId => ({ factId, supersedes: null, supersededBy: null,
        verdict: { value: 'standing', by: 'person', at: time }, userSourcePositions: factId === 'saved' ? [1] : [] })),
      history: [
        { sequence: 1, factId: 'saved', revision: 2, event: 'baseline', actorKind: 'user',
          contentDigest: null, content: 'Keep this fact.', sources: [{ ...ref, projectId: source.projectId }, { kind: 'user' }],
          trustBefore: null, trustAfter: 1, helpful: null, relatedFactId: null, createdAt: time, reason: null, reviewedFactIds: [] },
        { sequence: 4, factId: 'forgotten', revision: 3, event: 'forgotten', actorKind: 'user',
          contentDigest: null, content: null, sources: [], trustBefore: null, trustAfter: 1, helpful: null,
          relatedFactId: null, createdAt: time, reason: null, reviewedFactIds: [] },
      ] } } });
  assert.deepEqual(receipt, await review(json));
  assert.deepEqual(loss, {
    sourceSha256: sha256(JSON.stringify(fixture())),
    priorRows: { facts: 2, history: 2, commands: 2, deliveries: 1, views: 1, summaries: 2 },
    omittedRows: { mutationAndOtherCommands: 1, searchReceipts: 1, deliveries: 1, views: 1 },
    scrubbedContentDigests: 0,
    factMetadataRows: 2, historyActorDetails: 2, summaryMetadataRows: 2,
    summaryIdentities: { current: 0, legacy: 0, opaque: 2 }, summaryAliases: [], divergentReferences: [],
  });
});

test('preserves ranged tool citations, mixed leaves, and their complete dependency closure', async () => {
  const raw = fixture();
  const item = { kind: 'turn_item', threadId, itemId: 'item-9', digest, range: ranges[0] };
  raw.summaries.unshift(summary(ancestorId, [child(toolParentId)], position(undefined, undefined, '97')),
    summary(toolParentId, [child(leafId), child(toolId)], position(undefined, undefined, '98')),
    summary(toolId, [message, item], position()));
  const { json, loss } = await convert(raw);
  const snapshot = JSON.parse(json).payload;
  assert.equal(snapshot.summaries.length, 5);
  assert.deepEqual(snapshot.facts[0], { id: 'forgotten', revision: 3, status: 'forgotten' });
  const index = id => snapshot.summaries.findIndex(row => row.id === id);
  assert.ok(index(toolId) < index(toolParentId) && index(toolParentId) < index(ancestorId));
  assert.deepEqual(snapshot.summaries[index(toolId)].sources,
    [message, item].map(ref => ({ ...ref, projectId: source.projectId })));
  assert.deepEqual(snapshot.summaries[index(toolId)].citations,
    [JSON.parse(raw.summaries[2].payload_json).statements[0].citations]);
  assert.equal(loss.summaryMetadataRows, 5);
  for (const edit of [
    value => { value.fork.history.pop(); },
    value => { value.fork.facts[0].supersededBy = 'saved'; },
    value => { value.fork.facts[1].userSourcePositions = [1, 1]; },
    value => { value.fork.history[1].content = 'scrubbed content'; },
    value => { value.summaries[index(toolId)].citations[0].push('foreign-tool'); },
  ]) {
    const exportValue = JSON.parse(json);
    edit(exportValue.payload);
    await assert.rejects(review(JSON.stringify(exportValue)), { reason: 'invalid-export' });
  }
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
      value.facts[0].supersedes_id = 'saved';
      value.facts[1].superseded_by_id = 'forgotten';
      value.facts[1].supersedes_id = 'forgotten';
    }],
    ['incomplete', value => { value.facts[0].superseded_by_id = 'saved'; }],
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
  const { json } = await convert(raw);
  await assert.rejects(review(json.replace('"revision":', '"revi\\u0073ion":1,"revision":')),
    { reason: 'invalid-export' });
});

test('bounds the UTF-8 historical input at one complete artifact and each clean row', async () => {
  const raw = fixture();
  const oversize = JSON.stringify({ ...raw, padding: '🧪'.repeat(Math.ceil(maxAdoptionBytes / 4) + 1) });
  assert.ok(oversize.length < maxAdoptionBytes);
  await assert.rejects(convert(raw, {}, oversize), { reason: 'oversized', path: 'snapshot' });
  const sample = JSON.stringify(raw);
  assert.equal((await convert(raw, {}, sample.padEnd(maxAdoptionBytes))).review.counts.facts, 2);
  await assert.rejects(convert(raw, {}, sample.padEnd(maxAdoptionBytes + 1)), { reason: 'oversized' });
  raw.facts[1].content = raw.history[0].content = 'keep'.repeat(17_000);
  await assert.rejects(convert(raw), { reason: 'oversized' });
});

test('converts a multi-MiB capture with 4,000 summaries and facts, checking every count', async () => {
  const raw = fixture();
  const template = raw.facts[1];
  for (let i = 0; i < 4_000; i++) {
    const id = 'bulk-' + i;
    const ref = { ...message, messageId: i === 0 ? 'm'.repeat(520) : 'bulk-message-' + i };
    const fact = { ...template, id, revision: 1, content: 'Bulk decision ' + i + ' '.repeat(400),
      sources_json: JSON.stringify([ref]) };
    raw.facts.push(fact);
    raw.history.push({ ...rowScope, sequence: 10 + i, fact_id: id, revision: 1, event: 'created',
      actor_json: '{"kind":"user"}', content_digest: null, content: fact.content, sources_json: fact.sources_json,
      trust_before: null, trust_after: 1, helpful: null, related_fact_id: null, created_at: time, reason: null,
      reviewed_fact_ids_json: '[]' });
    raw.summaries.push(summary(summaryId('bulk' + i), [ref], position('message:' + ref.messageId)));
  }
  const started = performance.now();
  const { json, review: receipt, loss } = await convert(raw);
  const elapsed = performance.now() - started;
  assert.ok(Buffer.byteLength(json) > 2 * 1024 * 1024);
  assert.deepEqual(receipt.counts, { facts: 4_002, summaries: 4_002 });
  assert.deepEqual(loss.priorRows, { facts: 4_002, history: 4_002, commands: 2, deliveries: 1, views: 1, summaries: 4_002 });
  assert.ok(elapsed < 15_000, 'conversion took ' + Math.round(elapsed) + ' ms');
  await assert.rejects(convert(raw, { counts: { ...loss.priorRows, summaries: 4_001 } }),
    { reason: 'incomplete', path: 'summaries' });
});

// T3 curation forgets each fact at its latest revision with a scrubbed
// curator row. A replaced fact points at its replacement without a backlink.
function curated() {
  const raw = fixture();
  const saved = raw.facts[1];
  const reviewed = ['old-a', 'old-b', 'aside', 'replacement'];
  const tombstone = (id, replacement) => ({ ...raw.facts[0], id, revision: 2, superseded_by_id: replacement,
    verdict: replacement ? null : 'task', verdict_by: replacement ? null : 'agent', verdict_at: replacement ? null : time });
  raw.facts.push(tombstone('old-a', 'replacement'), tombstone('old-b', 'replacement'), tombstone('aside', null),
    { ...saved, id: 'replacement', revision: 1, verdict: null, verdict_by: null, verdict_at: null });
  const row = (sequence, factId, revision, event, extra = {}) => ({ ...raw.history[0], sequence, fact_id: factId,
    revision, event, content: null, sources_json: '[]', ...extra });
  raw.history.push(row(5, 'replacement', 1, 'created', { content: saved.content, sources_json: saved.sources_json }));
  const curations = [['old-a', 'replacement'], ['old-b', 'replacement'], ['aside', null]];
  for (const [index, [id]] of curations.entries()) raw.history.push(row(6 + index, id, 1, 'created'));
  for (const [index, [id, replacement]] of curations.entries()) raw.history.push(row(10 + index, id, 2, 'curated', {
    actor_json: '{"kind":"curator"}', content_digest: digest, related_fact_id: replacement,
    reviewed_fact_ids_json: JSON.stringify(reviewed) }));
  return raw;
}

test('accepts one-way curated replacements and set-aside tombstones only from a scrubbed latest curator row', async () => {
  const raw = curated();
  const { json } = await convert(raw);
  const { fork } = JSON.parse(json).payload;
  const lineage = Object.fromEntries(fork.facts.map(row => [row.factId, [row.supersedes, row.supersededBy]]));
  assert.deepEqual([lineage['old-a'], lineage['old-b'], lineage.aside, lineage.replacement],
    [[null, 'replacement'], [null, 'replacement'], [null, null], [null, null]]);
  assert.ok(fork.history.filter(row => row.event === 'curated').every(row => row.contentDigest === null));
  const backlinked = curated();
  backlinked.facts.find(row => row.id === 'replacement').supersedes_id = 'old-a';
  await convert(backlinked);

  const curatorRow = (value, id) => value.history.find(row => row.fact_id === id && row.event === 'curated');
  for (const [reason, edit] of [
    ['incomplete', value => { curatorRow(value, 'aside').reviewed_fact_ids_json = '[]'; }],
    ['incomplete', value => { curatorRow(value, 'aside').related_fact_id = 'saved'; }],
    ['incomplete', value => { curatorRow(value, 'old-a').actor_json = '{"kind":"agent"}'; }],
    ['incomplete', value => { curatorRow(value, 'old-a').related_fact_id = 'saved'; }],
    ['incomplete', value => { curatorRow(value, 'old-a').related_fact_id = null; }],
    ['incomplete', value => { curatorRow(value, 'old-b').reviewed_fact_ids_json = '["old-a","old-b","aside"]'; }],
    ['incomplete', value => { curatorRow(value, 'old-b').reviewed_fact_ids_json = '["old-a","aside","replacement"]'; }],
    ['incomplete', value => { curatorRow(value, 'old-a').event = 'forgotten'; }],
    ['incomplete', value => { value.facts.find(row => row.id === 'replacement').supersedes_id = 'saved'; }],
    ['incomplete', value => { value.facts.find(row => row.id === 'old-a').superseded_by_id = 'absent'; }],
    ['unscrubbed', value => { curatorRow(value, 'old-a').reason = 'kept rationale'; }],
    ['unscrubbed', value => { curatorRow(value, 'aside').sources_json = JSON.stringify([message]); }],
  ]) {
    const invalid = curated();
    edit(invalid);
    await assert.rejects(convert(invalid), { reason }, edit.toString());
  }

  for (const edit of [
    payload => { payload.fork.history.find(row => row.factId === 'old-a' && row.event === 'curated').actorKind = 'agent'; },
    payload => { payload.fork.history.find(row => row.factId === 'old-a' && row.event === 'curated').relatedFactId = null; },
    payload => { payload.fork.history.find(row => row.factId === 'old-b' && row.event === 'curated').reviewedFactIds = ['old-b']; },
    payload => { payload.fork.history.find(row => row.factId === 'old-a' && row.event === 'curated').event = 'feedback'; },
    payload => { payload.fork.facts.find(row => row.factId === 'replacement').supersedes = 'saved'; },
    // A curated row at the latest revision always forgets the fact.
    payload => {
      payload.fork.history.push({ ...payload.fork.history.find(row => row.factId === 'replacement'),
        sequence: 20, revision: 2, event: 'curated', actorKind: 'curator' });
      payload.facts.find(row => row.id === 'replacement').revision = 2;
    },
  ]) {
    const clean = JSON.parse(json);
    edit(clean.payload);
    await assert.rejects(review(JSON.stringify(clean)), { reason: 'invalid-export' }, edit.toString());
  }
});

test('clean review accepts only bounded historical position forms and preserves valid keys exactly', async () => {
  const { json } = await convert(fixture());
  const raw = JSON.parse(json);
  for (const replacement of [position('message:' + 'x'.repeat(2048), '9007199254740991'),
    position('turn_item:item-9', '000000000000', '00'), 'older-clean-ordinal']) {
    raw.payload.summaries[0].position = replacement;
    const receipt = await review(JSON.stringify(raw));
    assert.match(receipt.digest, /^[a-f0-9]{64}$/);
  }
  for (const replacement of [position('message:' + 'x'.repeat(2049)), position('other:item-9'),
    position('message:bad\tkey'), position().replace('\x01', '\x02'), position(undefined, '0'),
    position(undefined, '9'.repeat(17)), position(undefined, '9007199254740992'),
    position(undefined, '0000000000001'), position().replace('12-10T', '11-31T'),
    position(undefined, undefined, '999'), position() + '\x01extra']) {
    raw.payload.summaries[0].position = replacement;
    await assert.rejects(review(JSON.stringify(raw)), { reason: 'invalid-export' });
  }
});

test('the offline command separates the approval receipt from private files and never overwrites a review', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'fork-review-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'capture.json');
  const value = fixture();
  const raw = JSON.stringify(value);
  writeFileSync(file, raw);
  const binding = ticket(value, raw);
  const output = join(directory, 'review');
  const command = fileURLToPath(new URL('../src/adoption/operatorCommand.ts', import.meta.url));
  const run = (input, ...args) => spawnSync(process.execPath, [command, ...args],
    { encoding: 'utf8', input: JSON.stringify(input) });
  const args = ['convert', file, output];
  const rejected = run({ ...binding, sha256: '0'.repeat(64) }, ...args);
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, '');
  assert.doesNotMatch(rejected.stderr, /Keep this fact/);
  const converted = run(binding, ...args);
  assert.equal(converted.status, 0, converted.stderr);
  const { json, review: receipt, ...report } = await convert(value);
  assert.deepEqual(JSON.parse(converted.stdout), receipt);
  assert.deepEqual(JSON.parse(readFileSync(join(output, 'reconciliation.json'), 'utf8')), report);
  assert.equal(run(binding, ...args).status, 1);
  assert.equal(readFileSync(join(output, 'adoption.json'), 'utf8'), json);
  const withdrawn = join(directory, 'withdraw');
  const result = run({ source, target, previousRevision: revision, revision: revision + 1 }, 'convert-retraction', withdrawn);
  assert.equal(result.status, 0, result.stderr);
  const tombstone = readFileSync(join(withdrawn, 'adoption.json'), 'utf8');
  assert.deepEqual(JSON.parse(result.stdout), await review(tombstone));
  assert.equal(JSON.parse(tombstone).payload.type, 'retraction');
});

test('prepares a separate reviewed metadata-only retraction and rejects non-increasing revisions', async () => {
  const retract = changes => Effect.runPromise(convertForkRetraction({
    source, target, revision: revision + 1, previousRevision: revision, ...changes,
  }));
  const { json, review: receipt } = await retract();
  assert.deepEqual(JSON.parse(json), { format: 'tracedecay-project-adoption-v1', source, target,
    revision: revision + 1, payload: { type: 'retraction', previousRevision: revision } });
  assert.deepEqual(receipt, await review(json));
  assert.equal(receipt.counts, null);
  await assert.rejects(retract({ revision }), { reason: 'stale' });
  await assert.rejects(retract({ target: { ...target, projectId: 'foreign' } }), { reason: 'scope-mismatch' });
  await assert.rejects(retract({ json: 'prior content' }), { reason: 'invalid-binding' });
});

test('conversion and clean review both require a history start and the forgotten revision', async () => {
  const raw = fixture();
  const [baseline, forgotten] = raw.history;
  const { json } = await convert(raw);
  baseline.event = 'edited';
  await assert.rejects(convert(raw), { reason: 'incomplete' });
  baseline.event = 'baseline';
  raw.history.splice(1, 0, { ...forgotten, sequence: 2, revision: 1, event: 'created' },
    { ...forgotten, sequence: 3, revision: 2, event: 'feedback' });
  await convert(raw);
  forgotten.event = 'feedback';
  await assert.rejects(convert(raw), { reason: 'incomplete' });
  for (const [index, event] of [[0, 'edited'], [1, 'feedback']]) {
    const clean = JSON.parse(json);
    clean.payload.fork.history[index].event = event;
    await assert.rejects(review(JSON.stringify(clean)), { reason: 'invalid-export' });
  }
  const migrated = fixture();
  migrated.history[1].event = 'baseline';
  await convert(migrated);
});

test('a new approval cannot certify changed historical text under an existing digest', async () => {
  const raw = fixture();
  raw.history[0].content_digest = sha256(raw.history[0].content);
  const { json } = await convert(raw);
  const clean = JSON.parse(json);
  clean.payload.fork.history[0].content = 'Unverified change.';
  await assert.rejects(review(JSON.stringify(clean)), { reason: 'invalid-export' });
});
