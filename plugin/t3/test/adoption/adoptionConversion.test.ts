import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { pathToFileURL } from 'node:url';
import { FeatureProjectStorage, FeatureProjectStorageWriter } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { MinimumLogLevel } from 'effect/References';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import { convertForkAdoption, convertForkRetraction, resolveForkCommand } from '../../src/adoption/fromFork.ts';
import { adoptedDecisions } from '../../src/adoption/read.ts';
import { decodeAdoptionExport, preservedHandoff } from '../../src/adoption/schema.ts';
import { adoptionCollection, applyAdoption, readAdoption, reviewAdoption, reviewAdoptionHandoff } from '../../src/adoption/store.ts';

// Synthetic prior-fork rows shaped like the fork's ProjectKnowledge writers:
// baseline and created/edited rows carry content, other events do not, and
// forgetting scrubs every earlier body and citation of that fact.
const source = { environmentId: 'fork-synthetic', projectId: 'conversion-project' };
const target = { environmentId: 'clean-synthetic', projectId: source.projectId };
const time = '2026-12-13T09:00:00.000Z';
const scope = { project_id: source.projectId };
const threadId = 'conversion-thread';
type FactRow = {
  project_id: string; id: string; status: string; revision: number; content: string | null; sources_json: string;
  forgotten_at: string | null; supersedes_id: string | null; superseded_by_id: string | null;
  entities_json: string; tags_json: string; kind: string; trust: number; retrieval_count: number; created_at: string;
  updated_at: string; origin_json: string; verdict: string | null; verdict_by: string | null; verdict_at: string | null;
};
type HistoryRow = {
  project_id: string; sequence: number; fact_id: string; revision: number; event: string; content: string | null;
  content_digest: string | null; sources_json: string; actor_json: string; trust_before: number | null;
  trust_after: number; helpful: number | null; related_fact_id: string | null; created_at: string; reason: string | null;
  reviewed_fact_ids_json: string;
};
type Ref = { kind: string; threadId: string; messageId?: string; summaryId?: string; runId?: string; digest?: string };

function found<Value>(value: Value | undefined): Value {
  assert.ok(value !== undefined);
  return value;
}
// A host service double with only the members these paths call.
const partial = <Service>(members: object) => members as Service;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const m1 = { kind: 'message', threadId, messageId: 'message-1', runId: 'run-1', digest: sha256('first') };
const m2 = { kind: 'message', threadId, messageId: 'message-2', digest: sha256('second') };
const user = { kind: 'user' };
const tables = ['facts', 'history', 'commands', 'deliveries', 'views', 'summaries'] as const;

const fact = (id: string, revision: number, content: string | null, sources: object[], extra: object = {}): FactRow => ({ ...scope, id, status: 'saved', revision, content,
  sources_json: JSON.stringify(sources), entities_json: '[]', tags_json: '[]', kind: 'decision', trust: 0.5,
  retrieval_count: 0, created_at: time, updated_at: time, forgotten_at: null, origin_json: '{"kind":"user"}',
  supersedes_id: null, superseded_by_id: null, verdict: null, verdict_by: null, verdict_at: null, ...extra });
const event = (sequence: number, factId: string, revision: number, kind: string, content: string | null = null,
  sources: object[] = [], extra: object = {}): HistoryRow => ({ ...scope, sequence,
  fact_id: factId, revision, event: kind, actor_json: '{"kind":"user"}',
  content_digest: content === null || kind === 'baseline' ? null : sha256(content), content,
  sources_json: JSON.stringify(sources), trust_before: null, trust_after: 0.5, helpful: null, related_fact_id: null,
  created_at: time, reason: null, reviewed_fact_ids_json: '[]', ...extra });
const mutation = (commandId: string, factId: string) => ({ ...scope, command_id: commandId, fact_id: factId,
  request_digest: sha256(commandId), search_json: null as string | null, created_at: null as string | null });
const score = { holographic: 1, lexical: 1, tokenOverlap: 1, temporalDecay: 1, reinforcement: 1, trust: 1, combined: 1 };

const key = (ref: Ref) => ref.kind === 'summary' ? ref.summaryId : ref.messageId;
const currentId = (sources: Ref[]) => 'summary:' + sha256(['v2', threadId,
  ...sources.map(ref => ref.kind === 'summary' ? ref.summaryId : key(ref) + ':' + ref.digest)].join('\n'));
const legacyId = (sources: Ref[]) => 'summary:' + sha256([threadId, ...sources.map(ref => ref.messageId + ':' + ref.digest)].join('\n'));
const summary = (id: string, sources: Ref[], position: string) => ({ ...scope, thread_id: threadId, summary_id: id, position, created_at: time,
  payload_json: JSON.stringify({ projectId: source.projectId, threadId, id, createdAt: time, sources,
    statements: [{ citations: sources.map(key) }], modelSelection: { model: 'fixture' } }) });
const child = (summaryId: string) => ({ kind: 'summary', threadId, summaryId });
const leafCurrent = currentId([m1]);
const leafLegacy = legacyId([m1]);
const parent = currentId([child(leafCurrent)]);

/** One project whose facts went through edits, feedback, supersession, restore, merge and forget. */
function fixture() {
  return {
    format: 't3-project-adoption-v1', ...source,
    facts: [
      fact('dup', 2, 'Deploy from main.', [m1, m2]),
      { ...fact('gone', 2, null, []), status: 'forgotten', forgotten_at: time },
      // Same sources as the latest revision, encoded with a different key order; decoding normalizes it.
      { ...fact('policy', 7, 'Two reviews.', []), superseded_by_id: 'policy-next',
        sources_json: JSON.stringify([{ digest: m1.digest, runId: m1.runId, messageId: m1.messageId, threadId,
          kind: 'message' }, user]) },
      { ...fact('policy-next', 2, 'Three reviews.', [m2]), supersedes_id: 'policy',
        verdict: 'standing', verdict_by: 'person', verdict_at: time },
    ],
    history: [
      event(1, 'policy', 3, 'baseline', 'One review.', [m1]),
      event(2, 'dup', 1, 'created', 'Deploy from main.', [m1]),
      event(3, 'policy', 4, 'edited', 'Two reviews.', [m1, user]),
      { ...event(4, 'gone', 1, 'created'), content_digest: sha256('erased') },
      event(5, 'policy', 5, 'feedback', null, [], { helpful: 1, trust_before: 0.45 }),
      event(6, 'policy', 6, 'feedback'),
      event(8, 'policy', 7, 'superseded', null, [], { related_fact_id: 'policy-next' }),
      event(9, 'policy-next', 1, 'created', 'Three reviews.', [m2], { related_fact_id: 'policy' }),
      event(10, 'policy-next', 2, 'restored'),
      event(11, 'dup', 2, 'edited', 'Deploy from main.', [m1, m2]),
      event(12, 'gone', 2, 'forgotten'),
    ],
    commands: [
      mutation('create-dup', 'dup'), mutation('create-gone', 'gone'), mutation('edit-policy', 'policy'),
      mutation('feedback-1', 'policy'), mutation('feedback-2', 'policy'), mutation('forget-gone', 'gone'),
      mutation('restore-next', 'policy-next'),
      { ...scope, command_id: 'search-1', fact_id: null, request_digest: sha256('search'), created_at: time,
        search_json: JSON.stringify({ rootRequestId: 'search-1', queryDigest: sha256('q'), ranking: { coverage: 'complete',
          matches: [{ factId: 'policy', revision: 7, score }] }, positions: [0], nextOffset: null }) },
      mutation('supersede-policy', 'policy'),
    ],
    deliveries: [],
    views: [{ ...scope, thread_id: threadId, fact_id: 'policy' }],
    summaries: [
      summary(parent, [child(leafCurrent)], '3'),
      summary(leafCurrent, [m1], '2'),
      summary(leafLegacy, [m1], '1'),
    ],
  };
}

type ForkExport = ReturnType<typeof fixture>;
const counts = (value: ForkExport) => Object.fromEntries(tables.map(table => [table, value[table].length])) as
  Record<typeof tables[number], number>;
const convert = (value: ForkExport, json: string = JSON.stringify(value)) => Effect.runPromise(convertForkAdoption(json,
  { source, target, revision: 15, sha256: sha256(json), counts: counts(value) }));
const review = (json: string) => Effect.runPromise(reviewAdoption(json));

test('converts a multi-revision fork history with receipts and both summary identity forms', async () => {
  const { json, review: receipt, loss, mutationReceipts } = await convert(fixture());
  const { payload } = JSON.parse(json);
  assert.deepEqual(receipt, await review(json));
  assert.deepEqual(payload.facts.map((row: Clean['facts'][number]) => [row.id, row.revision, row.status]),
    [['dup', 2, 'saved'], ['gone', 2, 'forgotten'], ['policy', 7, 'saved'], ['policy-next', 2, 'saved']]);
  assert.deepEqual(payload.fork.history.filter((row: Clean['fork']['history'][number]) => row.factId === 'policy')
    .map((row: Clean['fork']['history'][number]) => [row.revision, row.event, row.helpful]),
    [[3, 'baseline', null], [4, 'edited', null], [5, 'feedback', true], [6, 'feedback', null], [7, 'superseded', null]]);
  assert.deepEqual(mutationReceipts, fixture().commands.filter(row => row.search_json === null)
    .map(row => ({ commandId: row.command_id, factId: row.fact_id, requestDigest: row.request_digest })));
  assert.deepEqual(mutationReceipts.filter(row => row.factId === 'gone').map(row => row.commandId),
    ['create-gone', 'forget-gone']);
  assert.deepEqual(payload.summaries.map((row: Clean['summaries'][number]) => row.id).slice(-1), [parent]);
  assert.deepEqual(loss.omittedRows, { mutationAndOtherCommands: 8, searchReceipts: 1, deliveries: 0, views: 1 });
  assert.equal(Object.hasOwn(payload.fork, 'receipts'), false);
  assert.deepEqual(loss.summaryIdentities, { current: 2, legacy: 1, opaque: 0 });
  assert.deepEqual(loss.summaryAliases, [[leafCurrent, leafLegacy].sort()]);
  assert.deepEqual(loss.divergentReferences, []);
  assert.doesNotMatch(json, /erased/);
  // The prior host's forget keeps the erased text's digest on earlier rows.
  assert.equal(json.includes(sha256('erased')), false);
  assert.equal(loss.scrubbedContentDigests, 1);
});

// The reviewed payload as clean review reads it back.
type Clean = {
  facts: { id: string; revision: number; status: string }[];
  summaries: { id: string }[];
  fork: { history: { factId: string; revision: number; event: string; helpful: boolean | null; contentDigest: string | null }[] };
};

type Gone = { event: string; contentDigest: string | null };
type Page = { state: string; facts: { id: string; history: Gone[] }[] };

// A clean export converted before tombstone digests were scrubbed.
async function unscrubbed() {
  const { json } = await convert(fixture());
  const value = JSON.parse(json);
  const clean: Clean = value.payload;
  found(clean.fork.history.find(row => row.factId === 'gone' && row.event === 'created')).contentDigest = sha256('erased');
  const exported = await Effect.runPromise(decodeAdoptionExport(JSON.stringify(value)));
  return { json: JSON.stringify(value), record: { digest: sha256(JSON.stringify(exported)), export: exported } };
}

test('clean review refuses a forgotten fact digest and readers withhold one stored earlier', async () => {
  const legacy = await unscrubbed();
  await assert.rejects(review(legacy.json), { reason: 'invalid-export' });
  const handoff = JSON.stringify(preservedHandoff(legacy.record));
  const { digest } = await Effect.runPromise(reviewAdoptionHandoff(handoff));
  const record = { ...legacy.record, handoff: { digest, handoff: JSON.parse(handoff) } };
  const page = await Effect.runPromise(adoptedDecisions.handle({}).pipe(
    Effect.provideService(FeatureServiceInvocation, partial<typeof FeatureServiceInvocation.Service>({
      scope: { type: 'thread', ...target, threadId },
      principal: { sessionId: 'session' }, pluginId, consumerPluginId: pluginId })),
    Effect.provideService(FeatureProjectStorage, partial<typeof FeatureProjectStorage.Service>({
      list: () => Effect.succeed({ revision: 2, complete: true, records: [{ key: 'adoption', value: record }] }) })),
  ) as Effect.Effect<Page>);
  assert.equal(page.state, 'ready');
  const gone = found(page.facts.find(row => row.id === 'gone'));
  assert.deepEqual(gone.history.map(row => [row.event, row.contentDigest]), [['created', null], ['forgotten', null]]);
  assert.equal(JSON.stringify(page).includes(sha256('erased')), false);
  assert.ok(found(page.facts.find(row => row.id === 'policy')).history.some(row => row.contentDigest === sha256('Two reviews.')));
});

test('routes every captured command to the prior store and binds the answer to the approved snapshot', async () => {
  const value = fixture();
  const input = JSON.stringify(value);
  const ticket = { source, target, revision: 15, sha256: sha256(input), counts: counts(value) };
  const { review: receipt } = await convert(value);
  const resolve = (command: { commandId: string; requestDigest: string }, approved: string = receipt.digest, attestation: typeof ticket = ticket) =>
    Effect.runPromise(resolveForkCommand(input, attestation, approved, command));
  assert.deepEqual(await resolve({ commandId: 'edit-policy', requestDigest: sha256('edit-policy') }),
    { owner: 'predecessor', commandId: 'edit-policy', kind: 'mutation', factId: 'policy', factStatus: 'saved', request: 'same' });
  // Forget leaves the receipt with the prior store; the tombstone carries no content.
  assert.deepEqual(await resolve({ commandId: 'create-gone', requestDigest: sha256('create-gone') }),
    { owner: 'predecessor', commandId: 'create-gone', kind: 'mutation', factId: 'gone', factStatus: 'forgotten', request: 'same' });
  assert.equal((await resolve({ commandId: 'edit-policy', requestDigest: sha256('different') })).request, 'conflict');
  assert.deepEqual(await resolve({ commandId: 'search-1', requestDigest: sha256('search') }),
    { owner: 'predecessor', commandId: 'search-1', kind: 'search' });
  assert.deepEqual(await resolve({ commandId: 'clean-host-command', requestDigest: sha256('x') }),
    { owner: 'not-captured', commandId: 'clean-host-command' });
  await assert.rejects(resolve({ commandId: 'edit-policy', requestDigest: sha256('edit-policy') }, sha256('other approval')),
    { reason: 'snapshot-changed', path: 'approval' });
  await assert.rejects(resolve({ commandId: 'edit-policy', requestDigest: sha256('edit-policy') }, receipt.digest,
    { ...ticket, revision: 16 }), { reason: 'snapshot-changed', path: 'approval' });
  await assert.rejects(resolve({ commandId: 'edit-policy', requestDigest: 'short' }), { reason: 'invalid-binding' });
  await assert.rejects(resolve({ commandId: 'edit-policy', requestDigest: sha256('edit-policy') }, receipt.digest,
    { ...ticket, sha256: sha256('changed capture') }), { reason: 'snapshot-changed', path: 'snapshot' });
});

test('refuses competing revisions and keeps the existing revision controls', async () => {
  const competing: [reason: string, path: string, edit: (value: ForkExport) => void][] = [
    // A second writer replaced the current body without a history row.
    ['competing-revision', 'facts[2]', value => { found(value.facts[2]).content = 'Five reviews.'; }],
    ['competing-revision', 'facts[0]', value => { found(value.facts[0]).sources_json = JSON.stringify([m1]); }],
    // Two writers both recorded a body for revision 4.
    ['competing-revision', 'history[4]', value => {
      value.history[4] = event(5, 'policy', 4, 'edited', 'Two reviews from another writer.', [m1]);
    }],
    ['competing-revision', 'history[2]', value => { found(value.history[2]).content_digest = sha256('Other text.'); }],
    ['incomplete', 'history[4]', value => { found(value.history[4]).revision = 6; }],
    ['stale', 'history[2]', value => { found(value.history[2]).revision = 2; }],
    ['unscrubbed', 'history[3]', value => { found(value.history[3]).content = 'erased'; }],
    // A summary whose stored ID digests other sources may not take that content's identity.
    ['competing-revision', 'summaries', value => {
      value.summaries[2] = summary(currentId([m2]), [m1], '1');
      value.summaries.push(summary(legacyId([m2]), [m2], '4'));
    }],
  ];
  for (const [reason, path, edit] of competing) {
    const value = fixture();
    edit(value);
    await assert.rejects(convert(value), { reason, path }, edit.toString());
  }
});

test('reports divergent reference digests and escaped duplicate keys inside nested JSON', async () => {
  const value = fixture();
  const changed = { ...m1, digest: sha256('first, edited later') };
  value.summaries.push(summary(currentId([changed]), [changed], '4'));
  const { loss } = await convert(value);
  assert.deepEqual(loss.divergentReferences, [{ kind: 'message', threadId, id: m1.messageId, digests: 2 }]);
  assert.deepEqual(loss.summaryIdentities, { current: 3, legacy: 1, opaque: 0 });

  const aliased = fixture();
  const second = found(aliased.summaries[1]);
  second.payload_json = second.payload_json.replace('"threadId":',
    '"thre\\u0061dId":"another","threadId":');
  await assert.rejects(convert(aliased), { reason: 'invalid-export', path: 'summaries[1].payload_json' });
});

test('validates mutation receipts offline and binds the original command history to the review digest', async () => {
  const invalidCommands: ((value: ForkExport) => void)[] = [
    value => { found(value.commands[0]).fact_id = null; },
    value => { found(value.commands[0]).request_digest = 'not-a-digest'; },
    value => { found(value.commands[0]).created_at = time; },
  ];
  for (const edit of invalidCommands) {
    const value = fixture();
    edit(value);
    await assert.rejects(convert(value), { reason: 'invalid-export', path: 'commands[0]' }, edit.toString());
  }
  const { json, review: receipt, mutationReceipts } = await convert(fixture());
  const changed = fixture();
  found(changed.commands[0]).request_digest = sha256('another request');
  const revised = await convert(changed);
  assert.notEqual(revised.review.digest, receipt.digest);
  assert.ok(revised.review.fork && receipt.fork);
  assert.notEqual(revised.review.fork.sourceSha256, receipt.fork.sourceSha256);
  assert.notDeepEqual(revised.mutationReceipts, mutationReceipts);
  const duplicate = fixture();
  duplicate.commands.push(found(duplicate.commands[0]));
  await assert.rejects(convert(duplicate), { reason: 'invalid-export' });
  const unknown = fixture();
  found(unknown.commands[0]).fact_id = 'unknown';
  await assert.rejects(convert(unknown), { reason: 'incomplete' });
  const incompatible = JSON.parse(json);
  incompatible.payload.fork.receipts = mutationReceipts;
  await assert.rejects(review(JSON.stringify(incompatible)), { reason: 'invalid-export' });
});

const hostOptions = { timeout: 60_000 };
const pluginId = 'tracedecay/workspace';

type Stored = {
  collectionRevision: number;
  record: { digest: string; export: { payload: { type: string; previousRevision?: number; fork: { sourceSha256: string } } } };
};

async function host(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'adoption-conversion-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  assert.ok(process.env.T3_ROOT);
  const app = resolve(process.env.T3_ROOT, 'apps/server');
  const require = createRequire(join(app, 'package.json'));
  const load = (file: string) => import(pathToFileURL(join(app, 'src', file + '.ts')).href);
  const platform = (name: string) => import(pathToFileURL(require.resolve('@effect/platform-node/' + name)).href);
  const [Sqlite, Project, Projection, Storage, NodeServices, NodeCrypto] = await Promise.all([
    load('persistence/Sqlite'), load('orchestration-v2/ProjectStore'), load('orchestration-v2/ProjectionStore'),
    load('plugins/FeatureProjectStorageStore'), platform('NodeServices'), platform('NodeCrypto'),
  ]);
  // Each invocation opens the same SQLite file again.
  const layer = Storage.layer.pipe(Layer.provideMerge(Layer.merge(Project.layer, Projection.layer).pipe(
    Layer.provideMerge(Sqlite.layerFromPath(join(root, 'host.sqlite'))))));
  // The T3 layers are untyped here; together they satisfy what each program requires.
  const run = <A, E, R>(program: Effect.Effect<A, E, R>) => Effect.runPromise(program.pipe(Effect.provide(layer),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, SecureRandom.layerWebCrypto)),
    Effect.provideService(MinimumLogLevel, 'None'), Effect.scoped) as Effect.Effect<A, E>);
  await run(Effect.gen(function* () {
    yield* (yield* Project.ProjectStoreV2).apply({ sequence: 1, eventId: 'created', aggregateKind: 'project',
      aggregateId: target.projectId, occurredAt: time, commandId: null, causationEventId: null, correlationId: null,
      metadata: {}, type: 'project.created', payload: { projectId: target.projectId, title: 'Conversion',
        workspaceRoot: root, defaultModelSelection: null, scripts: [], createdAt: time, updatedAt: time } });
  }));
  return <A, E, R>(program: Effect.Effect<A, E, R>, taskId = 'conversion-task') => run(Effect.gen(function* () {
    const store = yield* Storage.FeatureProjectStorageStore;
    const binding = store.bind({ pluginId, environmentId: target.environmentId, collections: [adoptionCollection],
      isCurrent: () => true });
    return yield* program.pipe(
      Effect.provideService(FeatureProjectStorage, binding.reader),
      Effect.provideService(FeatureProjectStorageWriter, binding.writer),
      Effect.provideService(FeatureServiceInvocation, partial<typeof FeatureServiceInvocation.Service>({
        scope: { type: 'project', ...target },
        principal: { taskId, commandId: taskId + '-command' }, pluginId, consumerPluginId: pluginId })),
      Effect.provideService(Storage.ProjectStorageTask, { projectId: target.projectId, taskId,
        commandId: taskId + '-command', isCurrent: Effect.succeed(true), claimCommit: () => () => {} }),
    );
  }));
}

test.skipIf(!process.env.T3_ROOT)('the receipt source digest survives reopen and replay, fences a later revision and clears on retraction', { timeout: hostOptions.timeout }, async t => {
  const invoke = await host(t);
  const { json, review: receipt } = await convert(fixture());
  assert.deepEqual(await invoke(applyAdoption(json, receipt.digest)), { collectionRevision: 1, replayed: false });
  assert.deepEqual(await invoke(applyAdoption(json, receipt.digest), 'retry'), { collectionRevision: 1, replayed: true });
  const stored = await invoke(readAdoption(target)) as Stored;
  assert.equal(stored.record.digest, receipt.digest);
  assert.equal(stored.record.export.payload.fork.sourceSha256, sha256(JSON.stringify(fixture())));
  assert.doesNotMatch(JSON.stringify(stored.record), /edit-policy|create-gone|forget-gone/);

  // The source wrote one more revision after the approved capture.
  const later = fixture();
  later.facts[0] = { ...found(later.facts[0]), revision: 3, content: 'Deploy from release.' };
  later.history.push(event(13, 'dup', 3, 'edited', 'Deploy from release.', [m1, m2]));
  later.commands.push(mutation('edit-dup', 'dup'));
  const next = await Effect.runPromise(convertForkAdoption(JSON.stringify(later), { source, target, revision: 16,
    sha256: sha256(JSON.stringify(later)), counts: counts(later) }));
  await assert.rejects(invoke(applyAdoption(next.json, next.review.digest)), { reason: 'conflict' });
  assert.deepEqual((await invoke(readAdoption(target)))?.record, stored.record);

  const retraction = await Effect.runPromise(convertForkRetraction({ source, target, revision: 16, previousRevision: 15 }));
  assert.deepEqual(await invoke(applyAdoption(retraction.json, retraction.review.digest)),
    { collectionRevision: 2, replayed: false });
  const closed = await invoke(readAdoption(target)) as Stored;
  assert.deepEqual(closed.record.export.payload, { type: 'retraction', previousRevision: 15 });
  assert.doesNotMatch(JSON.stringify(closed), /receipts|edit-policy/);
  await assert.rejects(invoke(applyAdoption(json, receipt.digest), 'after'), { reason: 'retracted' });
});

test.skipIf(!process.env.T3_ROOT)('a record stored with a tombstone digest stays readable and retractable but cannot be reapplied', { timeout: hostOptions.timeout }, async t => {
  const invoke = await host(t);
  const legacy = await unscrubbed();
  // Seed the record an earlier converter and reviewer would have published.
  await invoke(Effect.gen(function* () {
    yield* (yield* FeatureProjectStorageWriter).commit(adoptionCollection.declaration.localId, {
      mutationId: 'adoption.' + legacy.record.digest, expectedRevision: 0,
      changes: [{ type: 'put', key: 'adoption', value: legacy.record }] });
  }));
  assert.deepEqual((await invoke(readAdoption(target)))?.record, legacy.record);
  await assert.rejects(invoke(applyAdoption(legacy.json, legacy.record.digest), 'replay'), { reason: 'invalid-export' });
  assert.deepEqual((await invoke(readAdoption(target)))?.collectionRevision, 1);
  const retraction = await Effect.runPromise(convertForkRetraction({ source, target, revision: 16, previousRevision: 15 }));
  assert.deepEqual(await invoke(applyAdoption(retraction.json, retraction.review.digest)),
    { collectionRevision: 2, replayed: false });
  assert.deepEqual(await invoke(applyAdoption(retraction.json, retraction.review.digest), 'retry'),
    { collectionRevision: 2, replayed: true });
  const closed = await invoke(readAdoption(target)) as Stored;
  assert.equal(JSON.stringify(closed).includes(sha256('erased')), false);
  assert.deepEqual(closed.record.export.payload, { type: 'retraction', previousRevision: 15 });
});
