import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from '@rstest/core';
import { AuthOrchestrationReadScope } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import { featureHostCompatibility } from '@t3tools/plugin-api/feature-sharing';
import { createAdoptionMaintenance } from '../../src/adoption/operator.ts';
import { adoptedDecisions, adoptedSummaries } from '../../src/adoption/read.ts';
import { readAdoptedDecisions, readAdoptedSummaries } from '../../src/adoption/readDefinition.ts';
import { decodeAdoptionExport, preservedHandoff } from '../../src/adoption/schema.ts';
import { snapshotPlan } from '../../src/adoption/pages.ts';
import { adoptionCollection } from '../../src/adoption/store.ts';
import { searchDecisions } from '../../src/decisionSearchSource.ts';
import { inspectBoat } from '../../src/impactHost.ts';
import { traceDecayRelease } from '../../src/release.ts';
import { identity } from '../../src/schema.ts';
import { approve, decision, fixture, message, sha, siblingMessage, text } from '../adoptionFixture.mjs';
import { adoptionHost, hostOptions as options, other, scope, sibling, source, target } from '../adoptionHost.mjs';

type Request = Parameters<typeof createAdoptionMaintenance>[1];
type Scope = Parameters<typeof createAdoptionMaintenance>[0];
type Export = Parameters<typeof preservedHandoff>[0]['export'];
// A copy of the preserved handoff that a test edits before review.
type Mutable<Value> = { -readonly [Key in keyof Value]: Mutable<Value[Key]> };
type Handoff = Mutable<NonNullable<ReturnType<typeof preservedHandoff>>>;
type Fact = { id: string; status: string; revision: number };
type History = { sequence: number; revision: number; event: string; helpful: boolean | null };

function found<Value>(value: Value | undefined): Value {
  assert.ok(value !== undefined);
  return value;
}

const prepare = (request: { action: string; [field: string]: unknown }, targetThread: typeof scope = scope) =>
  createAdoptionMaintenance(targetThread as Scope, request as Request);
const refused = (reason: string) => ({ status: 'refused', reason });
// The ordinary release by itself: same plugin identity and collection, with
// only its read declarations. No writer for the adoption collection exists.
const ordinary = {
  ...identity, ...featureHostCompatibility, format: 29, evidence: { version: '3' }, contributions: [],
  projectStorage: [adoptionCollection.declaration],
  operations: [readAdoptedDecisions, readAdoptedSummaries].map(({ localId, version, scope, access }) =>
    ({ localId, version, scope, access })),
  artifacts: { node: { entry: 'http://127.0.0.1:1/mf-manifest.json', expose: './feature' } },
};
const ordinaryPlugin = { ...identity, target: 'node', projectStorage: [adoptionCollection],
  activate: Effect.succeed([adoptedDecisions, adoptedSummaries]) };
const rollbackRelease = {
  ...ordinary, releaseId: 'fixture-without-adoption',
  operations: [{ localId: 'boat-checks', version: '1', scope: 'thread', access: 'read' }],
};
const rollbackPlugin = { ...ordinaryPlugin, releaseId: rollbackRelease.releaseId, activate: Effect.succeed([inspectBoat]) };

test('the ordinary release declares read-only adopted operations and no adoption writer or recall tool', () => {
  const release = traceDecayRelease('http://127.0.0.1:1/node.json', 'http://127.0.0.1:1/web.json');
  assert.ok(release.tools && release.domains && release.projectStorage);
  for (const id of ['adopted-decisions', 'adopted-summaries']) {
    assert.deepEqual(release.operations.find(operation => operation.localId === id),
      { localId: id, version: '1', scope: 'thread', access: 'read' });
    assert.equal(release.tools.some(tool => 'operationId' in tool && tool.operationId === id), false);
  }
  assert.equal(release.domains.some(domain => domain.localId === 'adoption-maintenance'), false);
  assert.ok(release.projectStorage.some(collection => collection.localId === 'project-adoption'));
});

test.skipIf(!process.env.T3_ROOT)('a reviewed handoff exposes the adopted snapshot to the ordinary release under source scope', { timeout: options.timeout }, async t => {
  const db = await adoptionHost(t, [message, siblingMessage]);
  const read = (operation: string, input: object = {}, readScope: typeof scope = scope, principal?: { sessionId: string; scopes: (typeof AuthOrchestrationReadScope)[] }) =>
    db.read(ordinary, ordinaryPlugin, operation, input, readScope, principal);
  const checkRollback = async () => {
    for (const operation of ['adopted-decisions', 'adopted-summaries']) {
      await assert.rejects(db.read(rollbackRelease, rollbackPlugin, operation, {}), { code: 'incompatible' });
    }
  };
  const search = (term: string, readScope: typeof scope = scope) => searchDecisions({
    query: 'adopted: ' + term, scope: readScope, signal: new AbortController().signal, limit: 10,
    invoke: (async (operation: { localId: string }, input: object) =>
      ({ ok: true, value: await read(operation.localId, input, readScope) })) as Parameters<typeof searchDecisions>[0]['invoke'],
  });
  const snapshot = await approve(fixture);
  const handoffValue = preservedHandoff({ digest: snapshot.approvalDigest, export: fixture as Export });
  assert.ok(handoffValue);
  assert.deepEqual(handoffValue.mapping, {
    projects: [{ source: target.projectId, target: target.projectId }],
    threads: [scope, sibling].map(({ threadId }) => ({ source: threadId, target: threadId })).sort((a, b) => a.source < b.source ? -1 : 1),
  });
  const handoff = await approve(handoffValue, 'handoff');

  // Before import, and after an import without handoff, ordinary reads see nothing.
  assert.deepEqual(await read('adopted-decisions'), { state: 'unavailable' });
  assert.deepEqual(await db.invoke(prepare(handoff)), refused('stale-handoff'));
  assert.deepEqual(await db.invoke(prepare(snapshot)), { status: 'applied', collectionRevision: 1, replayed: false });
  assert.deepEqual(await read('adopted-decisions'), { state: 'unavailable' });
  assert.deepEqual(await read('adopted-summaries'), { state: 'unavailable' });

  assert.deepEqual(await search('decision'), { results: [] });

  // Unsupported identity mappings, stale bindings and changed bytes fail closed.
  const copy = () => structuredClone(handoffValue) as Handoff;
  const renamed = copy();
  found(renamed.mapping.threads[0]).target = 'renamed-thread';
  const missing = copy();
  missing.mapping.threads.pop();
  const extra = copy();
  extra.mapping.projects.push({ source: 'second-project', target: 'second-project' });
  for (const value of [renamed, missing, extra])
    assert.deepEqual(await db.invoke(prepare(await approve(value, 'handoff'))), refused('unsupported-mapping'));
  const staleRevision = copy();
  staleRevision.adoption.revision = 9;
  const staleDigest = copy();
  staleDigest.adoption.digest = '0'.repeat(64);
  for (const value of [staleRevision, staleDigest])
    assert.deepEqual(await db.invoke(prepare(await approve(value, 'handoff'))), refused('stale-handoff'));
  assert.deepEqual(await db.invoke(prepare({ ...handoff, approvalDigest: snapshot.approvalDigest })), refused('review-changed'));
  assert.deepEqual(await db.invoke(prepare(await approve({ ...handoffValue, target: { ...target, projectId: other.projectId } },
    'handoff'), other), other), refused('stale-handoff'));
  assert.deepEqual(await db.invoke(prepare(snapshot)), { status: 'applied', collectionRevision: 1, replayed: true });

  // An interrupted handoff task exposes nothing; a fresh invocation completes it.
  await db.invoke(prepare(handoff), scope, { interrupt: true });
  assert.deepEqual(await read('adopted-decisions'), { state: 'unavailable' });
  assert.equal(db.commits(), 1);
  assert.deepEqual(await db.invoke(prepare(handoff)), { status: 'handed-off', collectionRevision: 2, replayed: false });
  assert.deepEqual(await db.invoke(prepare(handoff)), { status: 'handed-off', collectionRevision: 2, replayed: true });
  assert.deepEqual(await db.invoke(prepare(snapshot)), { status: 'applied', collectionRevision: 2, replayed: true });
  assert.deepEqual(await db.invoke(prepare({ action: 'inspect' })), { status: 'inspected', stored: {
    type: 'snapshot', digest: snapshot.approvalDigest, revision: 10, collectionRevision: 2, handoffDigest: handoff.approvalDigest,
  } });
  // A second distinct snapshot or another handoff cannot replace the reviewed binding.
  const competing = structuredClone(fixture);
  found(competing.payload.facts[0]).content = 'Competing decision.';
  assert.deepEqual(await db.invoke(prepare(await approve(competing))), refused('conflict'));
  const competingHandoff = { ...handoffValue, adoption: { ...handoffValue.adoption, digest: 'f'.repeat(64) } };
  assert.deepEqual(await db.invoke(prepare(await approve(competingHandoff, 'handoff'))), refused('conflict'));
  assert.equal(db.commits(), 2);

  // The ordinary release, selected alone, reads original records.
  const adoption = { digest: snapshot.approvalDigest, handoffDigest: handoff.approvalDigest, source, revision: 10,
    collectionRevision: 2 };
  const decisions = await read('adopted-decisions');
  assert.equal(decisions.state, 'ready');
  assert.deepEqual(decisions.adoption, adoption);
  assert.equal(decisions.next, null);
  assert.deepEqual(decisions.facts.map((fact: Fact) => [fact.id, fact.status, fact.revision]),
    [['fact-edited', 'saved', 3], ['fact-old', 'saved', 2], ['fact-new', 'saved', 1], ['fact-erased', 'forgotten', 2]]);
  const [edited, old, replacement, erased] = decisions.facts;
  assert.equal(edited.content, decision);
  assert.deepEqual(edited.sources, [{ kind: 'message', threadId: scope.threadId, messageId: message.id, digest: sha(text) }]);
  assert.deepEqual(edited.verdict, { value: 'standing', by: 'person', at: '2026-11-04T00:00:00Z' });
  assert.deepEqual(edited.history.map((row: History) => [row.sequence, row.revision, row.event, row.helpful]),
    [[1, 1, 'created', null], [2, 2, 'edited', null], [3, 3, 'feedback', true], [4, 3, 'feedback', null]]);
  assert.deepEqual(edited.history[0].sources, [{ kind: 'message', threadId: scope.threadId, messageId: message.id,
    digest: sha(text) }]);
  assert.deepEqual([old.supersededBy, replacement.supersedes], ['fact-new', 'fact-old']);
  assert.deepEqual(erased, { status: 'forgotten', id: 'fact-erased', revision: 2, supersedes: null, supersededBy: null,
    verdict: null, history: [{ sequence: 8, revision: 2, event: 'forgotten', actorKind: 'person', contentDigest: null,
      content: null, sources: [], trustBefore: null, trustAfter: 0.5, helpful: null, relatedFactId: null,
      createdAt: '2026-11-08T00:00:00Z', reason: null, reviewedFactIds: [] }] });
  assert.deepEqual(await read('adopted-decisions', { offset: 1, digest: '0'.repeat(64) }), { state: 'stale' });
  assert.deepEqual((await read('adopted-decisions', { offset: 3, digest: snapshot.approvalDigest })).facts.map((fact: Fact) => fact.id),
    ['fact-erased']);

  // The palette gets only the current match's identity. Opening it repeats
  // the evidence check using the exact snapshot digest and array position.
  const key = 'decision:adopted:' + adoption.digest + ':0';
  assert.deepEqual(await search('PRIVATE DECISION'), { results: [{
    id: key, title: 'Adopted · fact-edited · revision 3', destination: { pageId: 'tracedecay/workspace/squad', resultKey: key },
  }] });
  const selected = { recall: { digest: adoption.digest, index: 0 } };
  const hit = await read('adopted-decisions', selected);
  assert.equal(hit.state, 'recalled');
  assert.deepEqual(hit.adoption, adoption);
  assert.deepEqual([hit.id, hit.revision, hit.content, hit.sources], [edited.id, edited.revision, decision, edited.sources]);
  assert.ok(hit.evidenceRevision);
  assert.equal('history' in hit, false);
  assert.deepEqual(await read('adopted-decisions', { recall: { digest: '0'.repeat(64), index: 0 } }), { state: 'stale' });
  for (const term of ['First wording', 'Earlier rule', 'Replacement rule', 'fact-erased'])
    assert.deepEqual(await search(term), { results: [] });
  for (const index of [1, 2, 3, 4])
    assert.deepEqual(await read('adopted-decisions', { recall: { digest: adoption.digest, index } }), { state: 'unavailable' });
  assert.deepEqual(await read('adopted-decisions', selected, sibling), { state: 'unavailable' });
  assert.deepEqual(await search('decision', other), { results: [] });
  assert.equal((await search('Replacement rule', sibling)).results[0]?.title, 'Adopted · fact-new · revision 1');
  await assert.rejects(read('adopted-decisions', selected, scope, { sessionId: 'no-read', scopes: [] }), { code: 'forbidden' });

  // Summaries are visible and verifiable only from the thread that owns them.
  const summaries = await read('adopted-summaries');
  assert.deepEqual(summaries.summaries, [{ id: 'summary', position: '1', scrubbed: false,
    sources: [{ kind: 'message', messageId: message.id, digest: sha(text) }], citations: [[message.id]] }]);
  const verified = await read('adopted-summaries', { summaryId: 'summary' });
  assert.equal(verified.state, 'verified');
  assert.deepEqual([verified.digest, verified.revision, verified.sources], [snapshot.approvalDigest, 10,
    [{ messageId: message.id, digest: sha(text) }]]);
  assert.deepEqual(await read('adopted-summaries', { summaryId: 'sibling-summary' }), { state: 'refused', reason: 'not-found' });
  assert.deepEqual((await read('adopted-summaries', {}, sibling)).summaries.map((summary: { id: string }) => summary.id), ['sibling-summary']);
  assert.equal((await read('adopted-summaries', { summaryId: 'sibling-summary' }, sibling)).state, 'verified');
  // A foreign project sees nothing; a session without read scope is refused by the host.
  assert.deepEqual(await read('adopted-decisions', {}, other), { state: 'unavailable' });
  await assert.rejects(read('adopted-decisions', {}, scope, { sessionId: 'no-read', scopes: [] }), { code: 'forbidden' });
  // Ordinary reads never write the collection.
  assert.equal(db.commits(), 2);

  // Changed canonical evidence refuses verification without hiding the record.
  await db.update({ ...message, text: 'Edited canonical source.' });
  assert.deepEqual(await read('adopted-summaries', { summaryId: 'summary' }), { state: 'refused', reason: 'evidence-unavailable' });
  assert.equal((await read('adopted-decisions')).facts[0].content, decision);

  assert.deepEqual(await search('decision'), { results: [] });
  assert.deepEqual(await read('adopted-decisions', selected), { state: 'unavailable' });
  await db.update({ ...message, threadId: sibling.threadId });
  assert.deepEqual(await read('adopted-summaries', { summaryId: 'summary' }),
    { state: 'refused', reason: 'evidence-unavailable' });
  assert.equal((await read('adopted-summaries')).summaries[0].id, 'summary');
  assert.deepEqual(await read('adopted-decisions', selected), { state: 'unavailable' });
  await db.update(message);
  assert.equal((await read('adopted-decisions', selected)).state, 'recalled');

  await checkRollback();
  assert.deepEqual(await read('adopted-decisions'), decisions);
  assert.equal((await read('adopted-summaries', { summaryId: 'summary' })).state, 'verified');
  assert.equal(db.commits(), 2);

  // A separately reviewed retraction removes contents from ordinary reads and fences stale input.
  const retraction = await approve({ ...fixture, revision: 11, payload: { type: 'retraction', previousRevision: 10 } });
  assert.deepEqual(await db.invoke(prepare(retraction)), { status: 'applied', collectionRevision: 3, replayed: false });
  const retracted = { state: 'retracted', revision: 11, digest: retraction.approvalDigest, collectionRevision: 3 };
  assert.deepEqual(await read('adopted-decisions'), retracted);
  assert.deepEqual(await read('adopted-decisions', selected), retracted);
  assert.deepEqual(await search('decision'), { results: [] });
  assert.deepEqual(await read('adopted-summaries', { summaryId: 'summary' }), retracted);
  assert.deepEqual(await db.invoke(prepare(handoff)), refused('retracted'));
  assert.deepEqual(await db.invoke(prepare(snapshot)), refused('retracted'));
  assert.deepEqual(await db.invoke(prepare(retraction)), { status: 'applied', collectionRevision: 3, replayed: true });
  await checkRollback();
  assert.deepEqual(await read('adopted-decisions'), retracted);
  assert.deepEqual(await read('adopted-summaries', { summaryId: 'summary' }), retracted);
  assert.equal(db.commits(), 3);
});

test.skipIf(!process.env.T3_ROOT)('a handoff refuses a snapshot without reconciliation identities it cannot map', { timeout: options.timeout }, async t => {
  const db = await adoptionHost(t, [message]);
  const clean = { format: 'tracedecay-project-adoption-v1', source: target, target, revision: 4, payload: {
    type: 'snapshot', counts: { facts: 1, summaries: 0 },
    facts: [{ status: 'saved', id: 'clean-decision', revision: 1, content: 'Clean decision.', sources: [] }], summaries: [],
  } };
  const snapshot = await approve(clean);
  assert.deepEqual(await db.invoke(prepare(snapshot)), { status: 'applied', collectionRevision: 1, replayed: false });
  const value = preservedHandoff({ digest: snapshot.approvalDigest, export: clean as Export });
  assert.ok(value);
  assert.deepEqual(value.mapping, { projects: [{ source: target.projectId, target: target.projectId }], threads: [] });
  const unmapped = { ...value, mapping: { ...value.mapping, threads: [{ source: 'orphan', target: 'orphan' }] } };
  assert.deepEqual(await db.invoke(prepare(await approve(unmapped, 'handoff'))), refused('unsupported-mapping'));
  assert.deepEqual(await db.invoke(prepare(await approve(value, 'handoff'))),
    { status: 'handed-off', collectionRevision: 2, replayed: false });
  const reader = { sessionId: 'reader', scopes: [AuthOrchestrationReadScope] };
  const decisions = await db.read(ordinary, ordinaryPlugin, 'adopted-decisions', {}, scope, reader);
  const noSource = await db.read(ordinary, ordinaryPlugin, 'adopted-decisions',
    { recall: { query: 'clean', limit: 5 } }, scope, reader);
  assert.deepEqual(noSource, { state: 'matches', adoption: decisions.adoption, matches: [] });
  assert.deepEqual(decisions.facts, [{ status: 'saved', id: 'clean-decision', revision: 1, content: 'Clean decision.',
    sources: [], userSourcePositions: [], supersedes: null, supersededBy: null, verdict: null, history: [] }]);
});

test.skipIf(!process.env.T3_ROOT)('v2 hands off an inline v1 snapshot without replacing it and fences v1 readers on the first write', { timeout: options.timeout }, async t => {
  const db = await adoptionHost(t, [message, siblingMessage]);
  const snapshot = await approve(fixture);
  const handoff = await approve(preservedHandoff({ digest: snapshot.approvalDigest, export: fixture as Export }), 'handoff');
  assert.equal((await db.invoke(prepare(snapshot))).collectionRevision, 1);
  const sqlite = new DatabaseSync(db.root + '/host.sqlite');
  t.onTestFinished(() => sqlite.close());
  sqlite.exec(`UPDATE plugin_project_collections SET schema_version = 1, minimum_reader_version = 1,
    migrations_json = '[]' WHERE collection_id = 'project-adoption';
    UPDATE plugin_project_records SET schema_version = 1 WHERE collection_id = 'project-adoption'`);
  assert.deepEqual(await db.invoke(prepare(snapshot)), { status: 'applied', collectionRevision: 1, replayed: true });
  assert.deepEqual(await db.invoke(prepare(handoff)), { status: 'handed-off', collectionRevision: 2, replayed: false });
  const published = await db.read(ordinary, ordinaryPlugin, 'adopted-decisions', {});
  assert.equal(published.adoption.digest, snapshot.approvalDigest);
  assert.equal(published.facts[0].content, decision);
  const row = sqlite.prepare("SELECT schema_version, minimum_reader_version FROM plugin_project_collections WHERE collection_id = 'project-adoption'").get();
  assert.ok(row);
  assert.equal(row.schema_version, 2);
  assert.equal(row.minimum_reader_version, 2);
});

// 37 parts in 10 storage commits.
function largeProject() {
  const template = found(fixture.payload.summaries[0]);
  const summaries = Array.from({ length: 4000 }, (_, i) => ({
    ...template, id: sha('summary' + i), position: String(i + 1),
    sources: [{ ...found(template.sources[0]), digest: i ? sha('text' + i) : sha(text) }],
  }));
  const facts = Array.from({ length: 518 }, (_, i) => ({
    id: sha('decision' + i), status: 'saved', revision: 1, sources: [], content: sha('value' + i),
  }));
  return { summaries, large: { ...fixture, payload: { type: 'snapshot', facts, summaries,
    counts: { facts: facts.length, summaries: summaries.length } } } };
}

test.skipIf(!process.env.T3_ROOT)('a rival batch or retraction between import batches stays invisible and is never this task\'s success', { timeout: options.timeout }, async t => {
  const { large } = largeProject();
  const snapshot = await approve(large);
  const handoff = await approve(preservedHandoff({ digest: snapshot.approvalDigest, export: large as Export }), 'handoff');
  // Plan from the decoded export, exactly as the task does.
  const { commits: plan } = await Effect.runPromise(decodeAdoptionExport(snapshot.json).pipe(
    Effect.flatMap(value => snapshotPlan({ digest: snapshot.approvalDigest, export: value }))));
  const retraction = await approve({ ...fixture, revision: 11, payload: { type: 'retraction', previousRevision: 10 } });
  const sql = (value: unknown) => "'" + JSON.stringify(value).replaceAll("'", "''") + "'";
  const where = "collection_id = 'project-adoption' AND project_id = NEW.project_id AND plugin_id = NEW.plugin_id";
  // Another task's commit lands inside this task's transaction, right after its batch at `revision`.
  const rival = (sqlite: DatabaseSync, revision: number, body: string) => sqlite.exec(`CREATE TRIGGER rival AFTER INSERT ON plugin_project_commits
    WHEN NEW.collection_id = 'project-adoption' AND NEW.revision = ${revision} AND NEW.owner_key != 'task:rival' BEGIN
    ${body}
    UPDATE plugin_project_collections SET revision = ${revision + 1} WHERE ${where};
    INSERT INTO plugin_project_commits (plugin_id, collection_id, project_id, owner_key, actor_session_id, mutation_id,
      command_id, request_hash, revision) VALUES (NEW.plugin_id, NEW.collection_id, NEW.project_id, 'task:rival', NULL,
      'rival.${revision}', 'rival', 'rival', ${revision + 1});
    END`);
  const open = async () => {
    const db = await adoptionHost(t, [message]);
    const sqlite = new DatabaseSync(db.root + '/host.sqlite');
    t.onTestFinished(() => sqlite.close());
    const read = (input: object) => db.read(ordinary, ordinaryPlugin, 'adopted-summaries', input);
    return { db, sqlite, read };
  };

  // The identical import's third batch, written by a rival, is resumed rather than rewritten.
  {
    const { db, sqlite, read } = await open();
    rival(sqlite, 2, found(plan[2]).changes.map(change => {
      assert.ok(change.type === 'put');
      return `INSERT INTO plugin_project_records
      (plugin_id, collection_id, project_id, record_key, schema_version, value_json)
      VALUES (NEW.plugin_id, NEW.collection_id, NEW.project_id, '${change.key}', 2, ${sql(change.value)});`;
    }).join('\n'));
    sqlite.exec(`CREATE TRIGGER interrupt_adoption BEFORE INSERT ON plugin_project_commits
      WHEN NEW.collection_id = 'project-adoption' AND NEW.revision = 6 BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END`);
    assert.deepEqual(await db.invoke(prepare(snapshot)), refused('storage-unavailable'));
    sqlite.exec('DROP TRIGGER interrupt_adoption; DROP TRIGGER rival');
    assert.equal(db.commits(), 5);
    assert.deepEqual(await read({}), { state: 'unavailable' });
    assert.deepEqual(await db.invoke(prepare({ action: 'inspect' })), { status: 'inspected', stored: null });
    assert.deepEqual(await db.invoke(prepare(handoff)), refused('stale-handoff'));
    assert.deepEqual(await read({}), { state: 'unavailable' });
    assert.deepEqual(await db.invoke(prepare(snapshot)), { status: 'applied', collectionRevision: 10, replayed: false });
    assert.deepEqual(await db.invoke(prepare(snapshot)), { status: 'applied', collectionRevision: 10, replayed: true });
    assert.deepEqual(await read({}), { state: 'unavailable' });
    assert.deepEqual(await db.invoke(prepare(handoff)), { status: 'handed-off', collectionRevision: 11, replayed: false });
    assert.equal((await read({})).summaries.length > 0, true);
  }

  // A retraction between batches wins; the interrupted import neither resumes nor reports success.
  {
    const { db, sqlite, read } = await open();
    const withdrawn = { clearedRevision: 2, record: { digest: retraction.approvalDigest, export: JSON.parse(retraction.json) } };
    rival(sqlite, 2, `DELETE FROM plugin_project_records WHERE ${where};
      INSERT INTO plugin_project_records (plugin_id, collection_id, project_id, record_key, schema_version, value_json)
      VALUES (NEW.plugin_id, NEW.collection_id, NEW.project_id, 'adoption', 2, ${sql(withdrawn)});`);
    assert.deepEqual(await db.invoke(prepare(snapshot)), refused('retracted'));
    sqlite.exec('DROP TRIGGER rival');
    const retracted = { state: 'retracted', revision: 11, digest: retraction.approvalDigest, collectionRevision: 3 };
    assert.deepEqual(await read({}), retracted);
    assert.deepEqual(await db.invoke(prepare(snapshot)), refused('retracted'));
    assert.deepEqual(await db.invoke(prepare(handoff)), refused('retracted'));
    assert.deepEqual(await read({}), retracted);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM plugin_project_records WHERE collection_id = 'project-adoption'").get()?.n, 1);
  }

  // Two queued identical imports write one set of batches, in whichever order the worker drains them.
  {
    const { db, sqlite } = await open();
    await db.invoke(prepare(snapshot), scope, { interrupt: true });
    const { replayed: _, ...applied } = await db.invoke(prepare(snapshot));
    assert.deepEqual(applied, { status: 'applied', collectionRevision: 10 });
    assert.deepEqual({ ...sqlite.prepare(`SELECT COUNT(DISTINCT owner_key) AS owners, COUNT(*) AS n FROM plugin_project_commits
      WHERE collection_id = 'project-adoption'`).get() }, { owners: 1, n: 10 });
    assert.deepEqual(await db.invoke(prepare(snapshot)), { status: 'applied', collectionRevision: 10, replayed: true });
  }
});

test.skipIf(!process.env.T3_ROOT)('a large project resumes an interrupted import and publishes only a complete, reviewed snapshot', { timeout: options.timeout }, async t => {
  const db = await adoptionHost(t, [message]);
  const sqlite = new DatabaseSync(db.root + '/host.sqlite');
  t.onTestFinished(() => sqlite.close());
  const read = (input: object) => db.read(ordinary, ordinaryPlugin, 'adopted-summaries', input);
  const { large, summaries } = largeProject();
  const snapshot = await approve(large);
  const handoff = await approve(preservedHandoff({ digest: snapshot.approvalDigest, export: large as Export }), 'handoff');
  sqlite.exec(`CREATE TRIGGER interrupt_adoption BEFORE INSERT ON plugin_project_commits
    WHEN NEW.collection_id = 'project-adoption' AND NEW.revision = 2
    BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END`);
  assert.deepEqual(await db.invoke(prepare(snapshot)), refused('storage-unavailable'));
  sqlite.exec('DROP TRIGGER interrupt_adoption');
  assert.equal(db.commits(), 1);
  assert.deepEqual(await read({}), { state: 'unavailable' });
  assert.deepEqual(await db.invoke(prepare(handoff)), refused('stale-handoff'));
  assert.deepEqual(await db.invoke(prepare(await approve(fixture))), refused('conflict'));
  const applied = await db.invoke(prepare(snapshot));
  assert.equal(applied.status, 'applied');
  assert.equal(applied.replayed, false);
  assert.ok(applied.collectionRevision >= 3);
  assert.deepEqual(await db.invoke(prepare(snapshot)), { ...applied, replayed: true });
  assert.deepEqual(await read({}), { state: 'unavailable' });
  const handed = await db.invoke(prepare(handoff));
  assert.deepEqual(handed, { status: 'handed-off', collectionRevision: applied.collectionRevision + 1, replayed: false });
  assert.deepEqual(await db.invoke(prepare(handoff)), { ...handed, replayed: true });
  assert.equal((await read({ summaryId: found(summaries[0]).id })).state, 'verified');
  assert.equal((await read({ offset: 3999, digest: snapshot.approvalDigest })).summaries[0].id, found(summaries[3999]).id);

  const retraction = await approve({ ...fixture, revision: 11, payload: { type: 'retraction', previousRevision: 10 } });
  assert.deepEqual(await db.invoke(prepare(retraction)),
    { status: 'applied', collectionRevision: handed.collectionRevision + 1, replayed: false });
  assert.equal((await read({})).state, 'retracted');
  assert.deepEqual(await db.invoke(prepare(snapshot)), refused('retracted'));
  const rows = sqlite.prepare("SELECT value_json FROM plugin_project_records WHERE collection_id = 'project-adoption'").all();
  assert.equal(rows.length, 1);
  assert.equal(JSON.parse(found(rows[0]).value_json as string).record.export.payload.type, 'retraction');
});
