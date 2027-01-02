import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FeatureProjectCollectionUpdate } from '@t3tools/plugin-api/feature-client';
import type { TestContext } from '@rstest/core';
import * as Schema from 'effect/Schema';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Stream from 'effect/Stream';
import { MemoryItem, editFact, factsCollection, factsDomain, factTools, forgetFact, recalledCommand, saveFact, setRecall } from '../../src/facts/definition.ts';
import { identity } from '../../src/schema.ts';
import { traceDecayRelease } from '../../src/release.ts';
import { decisions, readImpact, remember, retract } from '../../src/impact.ts';
import { featurePlugin } from '../../src/server.ts';
import { path, setupContext } from '../contextFixture.mjs';
import { agents, database, items as rawItems, panel } from '../factsFixture.mjs';
import { installedTest } from '../installedRestart.mjs';

const testInstalled = installedTest(import.meta.filename);
const options = { skip: !process.env.T3_ROOT, timeout: 60000 };
const statement = 'The billing ledger writes to Postgres through the outbox table SYNTHETIC-31877.';
const edited = 'The billing ledger writes to Postgres through the relay queue SYNTHETIC-42988.';
const foreignFact = 'The billing ledger of the other project writes to SYNTHETIC-53099 Postgres.';
const question = 'Where does the billing ledger write its Postgres rows?';

function setup(t: TestContext, context: { root: string; phase?: number }) {
  return setupContext(t, undefined, context);
}

function items(answer: unknown) {
  const rows: unknown = rawItems(answer);
  assert.ok(Schema.is(Schema.Array(MemoryItem))(rows));
  return rows;
}

function requireCode(error: unknown): asserts error is { code: string; pluginError?: unknown } {
  assert.ok(Schema.is(Schema.Struct({ code: Schema.String, pluginError: Schema.optionalKey(Schema.Unknown) }))(error));
}

const deliverer = (host: Awaited<ReturnType<typeof setup>>) => (id: string, text = question, target = host.scope) => Effect.gen(function* () {
  const coordinator = yield* host.ContextCoordinator;
  return yield* coordinator.deliver(yield* host.request(id, text, {}, 'start', target), Effect.succeed, () => 'uncertain');
});

testInstalled('a fact saved in one thread is recalled in another until it is forgotten, across restarts', {
  ...options, phases: 3,
}, async (t, { root, phase, previous }) => {
  const host = await setup(t, { root, phase });
  const { run, scope } = host;
  const author = { ...scope, threadId: 'author' };
  const planner = { ...scope, threadId: 'planner' };
  const foreign = { ...scope, projectId: 'other-project', threadId: 'other-thread' };
  const deliver = deliverer(host);
  const db = database(host);

  if (phase === 0) return run(Effect.gen(function* () {
    yield* host.createProjectAt(foreign.projectId, host.checkout);
    yield* (yield* host.Sink.EventSinkV2).write({
      events: [host.threadCreated(foreign), host.threadCreated(planner, { interactionMode: 'plan' })],
    });
    for (const target of [author, planner, foreign]) yield* host.request('open-' + target.threadId, 'Start', {}, 'start', target);
    const agent = yield* agents(host);
    const write = agent('author');
    const first = yield* write('fact-save', { kind: 'decision', statement, tags: ['billing'], memoryRevision: 0 }, 'save-1');
    assert.equal(first.value.memoryRevision, 1, JSON.stringify(first));
    const { id } = first.value;

    // A retry repeats the receipt. A retry that lost its command ID meets the revision it already used.
    const retry = yield* write('fact-save', { kind: 'decision', statement, tags: ['billing'], memoryRevision: 0 }, 'save-1');
    assert.deepEqual([retry.replayed, retry.value], [true, first.value]);
    const renamed = yield* write('fact-save', { kind: 'decision', statement, tags: ['billing'], memoryRevision: 0 }, 'save-2');
    assert.equal(renamed.error, 'conflict');
    assert.deepEqual(db.facts('decisions').map((row: { key: string }) => row.key), ['fact/' + id]);

    const other = agent('other-thread');
    yield* other('fact-save', { kind: 'note', statement: foreignFact, memoryRevision: 0 }, 'save-1');
    assert.deepEqual(items(yield* other('memory-search', {})).map(item => item.text), [foreignFact]);
    const found = yield* agent('reader')('memory-search', { query: 'ledger postgres' });
    assert.deepEqual(items(found).map(item => ['id' in item ? item.id : undefined, item.text, item.threadId]), [[id, statement, 'author']]);

    // Nothing is sent before the project opts in, and one project's choice is not another's.
    assert.equal(yield* deliver('before-opt-in'), '');
    yield* panel(host, author)(setRecall, { recall: true, memoryRevision: 1 }, 'opt-in');
    const recalled = yield* deliver('first');
    assert.ok(recalled.includes(statement) && !recalled.includes(foreignFact), recalled);
    assert.ok(Buffer.byteLength(recalled) <= 4096);
    assert.equal(yield* deliver('foreign', question, foreign), '');
    yield* panel(host, foreign)(setRecall, { recall: true, memoryRevision: 1 }, 'opt-in-other');
    const theirs = yield* deliver('foreign-on', question, foreign);
    assert.ok(theirs.includes(foreignFact) && !theirs.includes(statement), theirs);
    // An unrelated message and a message no person wrote get nothing.
    assert.equal(yield* deliver('unrelated', 'Rename the avatar component and tidy its imports'), '');
    const coordinator = yield* host.ContextCoordinator;
    const automated = yield* host.request('agent-written', question, { createdBy: 'agent' });
    assert.equal(yield* coordinator.deliver(automated, Effect.succeed, () => 'uncertain'), '');
    return { id };
  }));

  assert.ok(Schema.is(Schema.Struct({ id: Schema.String }))(previous));
  const { id } = previous;
  if (phase === 1) {
    await run(Effect.gen(function* () {
      assert.ok((yield* deliver('restarted')).includes(statement));
      const receipts = yield* deliver('receipts', recalledCommand);
      const { deliveries } = JSON.parse(receipts.split('\n').at(-1));
      assert.deepEqual(deliveries, ['restarted', 'first'].map(name =>
        ({ messageId: 'message-' + name, status: 'accepted', facts: [{ id, revision: 1 }] })));
      assert.ok(!receipts.includes('SYNTHETIC'), 'receipts must not copy a fact');

      const agent = yield* agents(host);
      const replacement = { id, kind: 'decision', statement: edited, tags: ['billing'], citations: [] };
      const stale = yield* agent('author')('fact-edit', { ...replacement, memoryRevision: 1 }, 'edit-stale');
      assert.equal(stale.error, 'conflict');
      const done = yield* agent('author')('fact-edit', { ...replacement, memoryRevision: 2 }, 'edit-1');
      assert.deepEqual(done.value, { id, memoryRevision: 3 });
      const recalled = yield* deliver('edited');
      assert.ok(recalled.includes(edited) && !recalled.includes(statement), recalled);

      // A fact forgotten while its turn is being prepared is not sent.
      const prepared = yield* host.request('in-flight', question);
      const isCurrent = yield* Effect.cached(panel(host, author)(forgetFact, { id, memoryRevision: 3 }, 'forget-panel').pipe(
        Effect.tap(({ value }) => Effect.sync(() => assert.deepEqual(value, { id, memoryRevision: 4 }))), Effect.as(true)));
      const coordinator = yield* host.ContextCoordinator;
      assert.equal(yield* coordinator.deliver({ ...prepared, isCurrent }, Effect.succeed, () => 'uncertain'), '');
      assert.equal(yield* deliver('forgotten'), '');

      // An agent forgets in a supervised thread and in plan mode, and the delivered copy goes too.
      for (const [threadId, memoryRevision] of [['author', 4], ['planner', 6]] as const) {
        const again = yield* agent(threadId)('fact-save', { kind: 'note', statement, memoryRevision }, 'save-again-' + threadId);
        assert.ok((yield* deliver('saved-again-' + threadId)).includes(statement));
        const deleted = yield* agent(threadId)('fact-forget', { id: again.value.id, memoryRevision: memoryRevision + 1 }, 'forget-' + threadId);
        assert.deepEqual(deleted.value, { id: again.value.id, memoryRevision: memoryRevision + 2 }, JSON.stringify(deleted));
      }
    }));
    const stored = db.dump();
    for (const text of ['SYNTHETIC-31877', 'SYNTHETIC-42988']) assert.ok(!stored.includes(text), text + ' must be erased');
    assert.ok(stored.includes('SYNTHETIC-53099'));
    return { id };
  }

  await run(Effect.gen(function* () {
    assert.equal(yield* deliver('after-restart'), '');
    const agent = (yield* agents(host))('reader');
    assert.deepEqual(items(yield* agent('memory-search', { query: 'ledger' })), []);
    assert.deepEqual(items(yield* agent('memory-search', { id })), []);
    const late = yield* panel(host, author)(editFact,
      { id, kind: 'note', statement: edited, tags: [], citations: [], memoryRevision: 8 }, 'late-edit').pipe(Effect.flip);
    requireCode(late);
    assert.ok(late.pluginError && typeof late.pluginError === 'object' && 'reason' in late.pluginError);
    assert.deepEqual([late.code, late.pluginError.reason], ['refused', 'forgotten']);
    assert.ok(!db.dump().includes('SYNTHETIC-42988'), 'a late edit must not store the text again');
    assert.equal(yield* deliver('after-late-edit'), '');
    assert.ok((yield* deliver('foreign-after', question, foreign)).includes(foreignFact));
  }));
});

testInstalled('a change to an unknown, forgotten or superseded fact is refused and stores nothing', options, async (t, { root }) => {
  const host = await setup(t, { root });
  const db = database(host);
  await host.run(Effect.gen(function* () {
    yield* host.request('open', 'Start', {}, 'start', { ...host.scope, threadId: 'author' });
    const agent = (yield* agents(host))('author');
    const save = (statement: string, memoryRevision: number) => agent('fact-save', { kind: 'note', statement, memoryRevision }, 'save-' + memoryRevision)
      .pipe(Effect.map(({ value }) => value.id));
    const standing = yield* save('Keys rotate every 90 days', 0);
    const old = yield* save('Backups run hourly', 1);
    const content = { kind: 'note', statement: 'Keys rotate every 7 days', tags: [], citations: [] };
    yield* agent('fact-supersede', { id: old, memoryRevision: 2, ...content, statement: 'Backups run daily' }, 'supersede');
    const erased = yield* save('Forget me', 3);
    yield* agent('fact-forget', { id: erased, memoryRevision: 4 }, 'forget');

    const unknown = standing.slice(0, -1) + (standing.endsWith('0') ? '1' : '0');
    const change = { memoryRevision: 5 };
    const vote = { ...change, revision: 1, verdict: 'helpful' };
    const cases = [
      ...[[unknown, 'no-such-fact'], [erased, 'forgotten']].flatMap(([id, reason]) => [
        ['fact-edit', { id, ...change, ...content }, reason], ['fact-supersede', { id, ...change, ...content }, reason],
        ['fact-restore', { id, ...change }, reason], ['fact-forget', { id, ...change }, reason], ['fact-feedback', { id, ...vote }, reason],
      ]),
      ['fact-edit', { id: old, ...change, ...content }, 'superseded'], ['fact-supersede', { id: old, ...change, ...content }, 'superseded'],
      ['fact-feedback', { id: old, ...vote, revision: 2 }, 'superseded'], ['fact-restore', { id: standing, ...change }, 'not-superseded'],
      ['fact-feedback', { id: standing, ...vote, revision: 2 }, 'fact-changed'],
    ];
    const before = db.facts('decisions');
    for (const [index, [tool, input, reason]] of cases.entries()) {
      const answer = yield* agent(tool, input, 'refused-' + index);
      assert.deepEqual([answer.error, answer.pluginError?.reason], ['refused', reason], tool + ' ' + JSON.stringify(answer));
    }
    assert.deepEqual(db.facts('decisions'), before);
    // Superseded text stays readable, so forgetting must still reach it.
    assert.deepEqual((yield* agent('fact-forget', { id: old, ...change }, 'forget-old')).value, { id: old, memoryRevision: 6 });
    assert.ok(!db.dump().includes('Backups run hourly'));
  }));
});

testInstalled('Chinese and Japanese words match inside a longer run of text', options, async (t, { root }) => {
  const host = await setup(t, { root });
  await host.run(Effect.gen(function* () {
    const deliver = deliverer(host);
    yield* host.request('open', 'Start', {}, 'start', { ...host.scope, threadId: 'author' });
    const agent = (yield* agents(host))('author');
    const chinese = '我们的服务使用数据库连接池，配置上限为二十个连接';
    const japanese = 'データベース接続プールの上限は二十に設定する';
    for (const [memoryRevision, statement] of [chinese, japanese].entries())
      yield* agent('fact-save', { kind: 'note', statement, memoryRevision }, 'save-' + memoryRevision);
    yield* panel(host, host.scope)(setRecall, { recall: true, memoryRevision: 2 }, 'on');
    for (const [query, expected] of [['数据库', chinese], ['库', chinese], ['データベース', japanese], ['接続', japanese]] as const)
      assert.deepEqual(items(yield* agent('memory-search', { query })).map(({ text }) => text), [expected], query);
    for (const [name, message, expected] of [['zh', '请问数据库连接池的配置上限是多少？', chinese],
      ['ja', 'データベース接続の上限はいくつですか', japanese]] as const) {
      const recalled = yield* deliver(name, message);
      assert.ok(recalled.includes(expected), recalled);
    }
    for (const [name, message] of [['zh-other', '请把头像组件重命名并整理一下导入'], ['ja-other', '画像の名前を変更してください']] as const)
      assert.equal(yield* deliver(name, message), '');
  }));
});

testInstalled('project memory follows real decision commits from another thread and resumes at the latest revision', options, async (t, { root }) => {
  const host = await setup(t, { root });
  const { run, scope, Domain, Runtime, principal } = host;
  const author = { ...scope, threadId: 'author' };
  const foreign = { ...scope, projectId: 'other-project', threadId: 'other-thread' };
  const note = 'Keep the cross-thread parser entry point public';
  await run(Effect.scoped(Effect.gen(function* () {
    yield* host.createProjectAt(foreign.projectId, host.checkout);
    yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated(foreign)] });
    yield* host.request('watcher', 'Start', {}, 'start', scope);
    const runtime = yield* Runtime.FeatureRuntime;
    const generation = runtime.catalog[0].generation;
    const watch = (collectionId: string, requestId: string, target = scope, cursor?: string):
    Stream.Stream<FeatureProjectCollectionUpdate, unknown> =>
      runtime.watchProjectCollection({ ...identity, generation, collectionId, requestId, scope: target,
        ...(cursor === undefined ? {} : { cursor }) }, principal);
    const facts = yield* Stream.toPull(watch(factsCollection.localId, 'facts'));
    const local = yield* Stream.toPull(watch(decisions.localId, 'decisions'));
    const other = yield* Stream.toPull(watch(decisions.localId, 'other', foreign));
    for (const next of [facts, local, other]) {
      const [frame] = yield* next;
      assert.ok(frame?.type === 'snapshot');
      assert.equal(frame.revision, 0);
    }

    const commands = panel(host, author);
    const saved = yield* commands(saveFact, { kind: 'note', statement, memoryRevision: 0 }, 'draft-base');
    assert.equal(saved.value.memoryRevision, 1);
    const [factFrame] = yield* facts;
    assert.ok(factFrame?.type === 'update');
    assert.equal(factFrame.revision, 1);

    const reader = (yield* agents(host))('reader');
    const initial = yield* reader('memory-search', {});
    assert.deepEqual([initial.value.memoryRevision, initial.value.decisionRevision], [1, 0]);
    const decision = yield* host.save(0, note);
    const [update] = yield* local;
    assert.ok(update?.type === 'update');
    assert.equal(update.revision, 1);
    const found = yield* reader('memory-search', { query: 'parser' });
    assert.deepEqual([found.value.memoryRevision, found.value.decisionRevision, items(found).map(item => item.text)], [1, 1, [note]]);

    const { next } = (yield* reader('memory-search', { limit: 1 })).value;
    assert.deepEqual(next, { offset: 1, memoryRevision: 1, decisionRevision: 1 });
    assert.equal(items(yield* reader('memory-search', { limit: 1, cursor: next })).length, 1);

    const commits = yield* Domain.DomainCommit;
    yield* commits.execute({ ...identity, generation, scope: foreign, domainId: 'knowledge',
      commandId: 'foreign-save', requestId: 'foreign-save', commandName: remember.localId, commandVersion: remember.version,
      input: { path, worktree: decision.worktree, digest: decision.digest, note: 'Foreign parser decision', projectRevision: 0 },
    }, principal);
    const [foreignUpdate] = yield* other;
    assert.ok(foreignUpdate?.type === 'update');
    assert.equal(foreignUpdate.revision, 1);

    yield* commits.execute({ ...identity, generation, scope: author, domainId: 'knowledge',
      commandId: 'retraction', requestId: 'retraction', commandName: retract.localId, commandVersion: retract.version,
      input: { path, revision: 1, projectRevision: 1 },
    }, principal);
    const [retraction] = yield* local;
    assert.ok(retraction?.type === 'update');
    assert.equal(retraction.revision, 2);
    // The retracted decision moved every later row, so a page begun before it cannot continue.
    const continued = yield* reader('memory-search', { limit: 1, cursor: next });
    assert.deepEqual([continued.error, continued.pluginError?.reason], ['plugin-error', 'conflict']);
    const resumed = Option.getOrThrow(yield* Stream.runHead(watch(decisions.localId, 'resume', scope, update.cursor)));
    assert.ok(resumed.type === 'resume');
    assert.equal(resumed.revision, 2);
    const gone = yield* reader('memory-search', { query: 'parser' });
    assert.deepEqual([gone.value.memoryRevision, gone.value.decisionRevision, items(gone)], [1, 2, []]);
    const editedFact = yield* commands(editFact, { id: saved.value.id, kind: 'note', statement: edited, tags: [],
      citations: [], memoryRevision: initial.value.memoryRevision }, 'write-open-draft');
    assert.equal(editedFact.value.memoryRevision, 2);
    const [editedFrame] = yield* facts;
    assert.ok(editedFrame?.type === 'update');
    assert.equal(editedFrame.revision, 2);
  })));
});

testInstalled('search joins facts and decisions, shows each citation state and follows supersession and votes', options, async (t, { root }) => {
  const host = await setup(t, { root });
  const { run, scope, checkout } = host;
  await run(Effect.gen(function* () {
    const deliver = deliverer(host);
    for (const threadId of ['author', 'reader'])
      yield* host.request('talk-' + threadId, 'We agreed to keep parser errors typed.', {}, 'start', { ...scope, threadId });
    yield* host.save(0, 'Keep the parser entry point public');
    const agent = yield* agents(host);
    const author = agent('author');
    const { analysis } = yield* host.inspectImpact({ ...scope, threadId: 'author' }, { path });
    const quote = 'keep parser errors typed';
    const cited = {
      kind: 'convention', statement: 'Parser failures use typed errors, never thrown strings.', tags: ['parser'], citations: [
        { type: 'file', path, worktree: analysis.worktree, digest: analysis.digest },
        { type: 'message', messageId: 'message-talk-author', quote },
        { type: 'message', messageId: 'message-talk-author', quote: 'words nobody wrote' },
        { type: 'message', messageId: 'message-missing', quote },
      ],
    };
    const saved = yield* author('fact-save', { ...cited, memoryRevision: 0 }, 'cited');
    const { id } = saved.value;
    const found = yield* author('memory-search', { query: 'parser' });
    assert.equal(found.value.coverage, 'complete');
    assert.deepEqual(items(found).map(item => item.type).sort(), ['decision', 'fact']);
    const states = (answer: unknown) => Object.fromEntries(items(answer).map(item => [item.type, item.citations.map(({ state }) => state)]));
    assert.deepEqual(states(found), { decision: ['matching'], fact: ['matching', 'matching', 'changed', 'unavailable'] });
    assert.deepEqual([found.value.memoryRevision, found.value.decisionRevision], [1, 1]);
    const detail = yield* author('memory-search', { id });
    assert.deepEqual([detail.value.memoryRevision, detail.value.decisionRevision, items(detail).length], [1, 1, 1]);
    yield* Effect.promise(() => writeFile(join(checkout, path), 'pub fn changed() {}\n'));
    assert.deepEqual(states(yield* agent('reader')('memory-search', {})),
      { decision: ['changed'], fact: ['changed', 'other-thread', 'other-thread', 'other-thread'] });
    assert.equal((yield* host.inspectImpact(scope, { path })).decisions[0].note, 'Keep the parser entry point public');

    yield* panel(host, scope)(setRecall, { recall: true, memoryRevision: 1 }, 'on');
    const ask = 'How should parser failures report typed errors?';
    assert.match(yield* deliver('ask', ask), /never thrown strings/);
    const next = yield* author('fact-supersede', { id, memoryRevision: 2, kind: 'convention', tags: ['parser'], citations: [],
      statement: 'Parser failures use typed errors with a source span.' }, 'supersede');
    const swapped = yield* deliver('superseded', ask);
    assert.ok(swapped.includes('source span') && !swapped.includes('thrown strings'), swapped);
    assert.deepEqual(items(yield* author('memory-search', { query: 'thrown' })), []);
    const [superseded] = items(yield* author('memory-search', { query: 'thrown', superseded: true }));
    assert.ok(superseded?.type === 'fact');
    assert.equal(superseded.supersededBy, next.value.id);
    yield* author('fact-restore', { id, memoryRevision: 3 }, 'restore');
    const both = yield* deliver('restored', ask);
    assert.ok(both.includes('source span') && both.includes('thrown strings'), both);

    // One vote per thread. More unhelpful than helpful votes keep a fact out of recall, not out of search.
    yield* author('fact-feedback', { id, revision: 1, verdict: 'helpful', memoryRevision: 4 }, 'vote-1');
    yield* author('fact-feedback', { id, revision: 1, verdict: 'unhelpful', memoryRevision: 5 }, 'vote-2');
    assert.ok(!(yield* deliver('voted', ask)).includes('thrown strings'));
    const [rated] = items(yield* author('memory-search', { id }));
    assert.ok(rated?.type === 'fact');
    assert.deepEqual(rated.feedback, { helpful: 0, unhelpful: 1, irrelevant: 0 });
    yield* author('fact-edit', { id, memoryRevision: 6, ...cited, citations: [] }, 'edit');
    assert.ok((yield* deliver('edited', ask)).includes('thrown strings'), 'an edit starts its feedback over');

    // The longest statement T3 accepts is cut in a list and complete by ID.
    const long = ('長い記録 ' + 'x'.repeat(95)).repeat(120);
    assert.equal(long.length, 12000);
    const big = yield* author('fact-save', { kind: 'note', statement: long, memoryRevision: 7 }, 'long');
    const [listed] = items(yield* author('memory-search', { limit: 1 }));
    assert.ok(listed);
    assert.deepEqual([listed.truncated, listed.text.length], [true, 600]);
    assert.equal(items(yield* author('memory-search', { id: big.value.id }))[0]?.text, long);
    const page = yield* author('memory-search', { limit: 2 });
    assert.deepEqual(page.value.next, { offset: 2, memoryRevision: page.value.memoryRevision, decisionRevision: page.value.decisionRevision });
    assert.equal(items(yield* author('memory-search', { limit: 2, cursor: page.value.next })).length, 2);
  }));
});

testInstalled('fact search keeps healthy evidence and unreadable settings keep recall off', options, async (t, { root }) => {
  const host = await setup(t, { root });
  const db = database(host);
  await host.run(Effect.gen(function* () {
    const { scope } = host;
    yield* host.request('open-damaged-store', 'Start');
    const write = (yield* agents(host))(scope.threadId);
    const first = yield* write('fact-save', { kind: 'note', statement, memoryRevision: 0 }, 'save');
    assert.ok(first.value, JSON.stringify(first));
    const old = first.value.id;
    const replacement = yield* write('fact-supersede', {
      id: old, kind: 'note', statement: edited, tags: [], citations: [], memoryRevision: 1,
    }, 'replace');
    assert.ok(replacement.value, JSON.stringify(replacement));
    const current = replacement.value.id;
    yield* panel(host, scope)(setRecall, { recall: true, memoryRevision: 2 }, 'opt-in');
    const deliver = deliverer(host);
    assert.match(yield* deliver('opted-in'), /SYNTHETIC-42988/);

    const put = (key: string, raw: string) => db.write(
      'INSERT OR REPLACE INTO plugin_project_records VALUES (?,?,?,?,?,?)', identity.pluginId, 'facts', scope.projectId, key, 1, raw);
    put('fact/' + '0'.repeat(20), '{');
    put('superseded/' + old, '{');
    put('vote/' + current + '/broken', JSON.stringify({ revision: 2, verdict: 7 }));
    put('vote/' + current + '/healthy', JSON.stringify({ revision: 2, verdict: 'helpful' }));
    put('settings', '{');
    const found = yield* write('memory-search', { superseded: true });
    assert.equal(found.value.coverage, 'partial');
    assert.equal(found.value.unreadable, 4);
    assert.equal(found.value.recall, false);
    const [healthy] = items(found);
    assert.deepEqual(items(found).map(item => item.text), [edited]);
    assert.ok(healthy?.type === 'fact');
    assert.deepEqual(healthy.feedback, { helpful: 1, unhelpful: 0, irrelevant: 0 });
    assert.deepEqual(items(yield* write('memory-search', { id: old })), []);
    assert.equal(yield* deliver('settings-damaged'), '');
  }));
});

testInstalled('an older release leaves facts alone and a newer record version is refused, not misread', {
  ...options, phases: 3,
}, async (t, { root, phase, previous }) => {
  const host = await setup(t, { root, phase });
  const { run, scope, infrastructure, Runtime } = host;
  const db = database(host);
  if (phase === 0) {
    await run(Effect.gen(function* () {
      yield* host.save(0, 'A decision every release reads');
      yield* panel(host, scope)(saveFact, { kind: 'note', statement, memoryRevision: 0 }, 'save');
      yield* panel(host, scope)(setRecall, { recall: true, memoryRevision: 1 }, 'on');
    }));
    return db.facts('decisions');
  }
  if (phase === 2) {
    db.write(`UPDATE plugin_project_collections SET schema_version = 2, minimum_reader_version = 2, migrations_json = ?
      WHERE collection_id = 'facts'`, JSON.stringify([{ id: 'facts-v2', checksum: 'a'.repeat(64), fromVersion: 1, toVersion: 2 }]));
    await run(Effect.gen(function* () {
      const read = yield* (yield* agents(host))('reader')('memory-search', {});
      assert.deepEqual([read.error, read.pluginError?.reason], ['plugin-error', 'incompatible']);
      const refused = yield* panel(host, scope)(saveFact, { kind: 'note', statement: 'x', memoryRevision: 2 }, 'newer').pipe(Effect.flip);
      requireCode(refused);
      assert.equal(refused.code, 'incompatible');
      assert.equal(yield* deliverer(host)('newer', question), '');
      assert.equal((yield* host.inspectImpact(scope, { path })).decisions.length, 1);
    }));
    assert.deepEqual(db.facts('decisions'), previous);
    return;
  }

  // The previous catalog had neither the collection nor its domain, tools and read.
  type EntryWithId = { localId: string } | { declaration: { localId: string } };
  const localId = (entry: EntryWithId) => 'declaration' in entry ? entry.declaration.localId : entry.localId;
  const without = <Entry extends EntryWithId>(
    list: readonly Entry[] | undefined, id: string,
  ) => {
    assert.ok(list);
    return list.filter(entry => localId(entry) !== id);
  };
  const current = traceDecayRelease('http://127.0.0.1/mf-manifest.json', '/federation/tracedecay/mf-manifest.json', []);
  assert.ok(current.tools && current.projectWorkers);
  const projectWorkers = current.projectWorkers;
  const tools = new Set(factTools.map(tool => tool.localId));
  const release = { ...current,
    projectStorage: without(current.projectStorage, factsCollection.localId), domains: without(current.domains, factsDomain.localId),
    tools: current.tools.filter(tool => !tools.has(tool.localId)), operations: without(current.operations, 'memory-search') };
  const older = {
    ...featurePlugin,
    projectStorage: without(featurePlugin.projectStorage, factsCollection.localId), domains: without(featurePlugin.domains, factsDomain.localId),
    activate: featurePlugin.activate.pipe(Effect.map(all => all.filter(({ definition }) => definition.localId !== 'memory-search'))),
    projectWorkers: featurePlugin.projectWorkers.map((worker, index) => {
      const declaration = projectWorkers[index];
      assert.ok(declaration);
      return { ...worker, declaration };
    }),
  };
  await run(Effect.gen(function* () {
    const impact: unknown = yield* host.inspectImpact(scope, { path });
    assert.ok(Schema.is(readImpact.output)(impact));
    assert.deepEqual(impact.decisions.map(({ note }) => note), ['A decision every release reads']);
  }), Runtime.layerFromSelection({ format: 1, plugins: [{ enabled: true, release }] }, async () => ({ featurePlugin: older }))
    .pipe(Layer.provideMerge(infrastructure)));
  assert.deepEqual(db.facts('decisions'), previous);

  await run(Effect.gen(function* () {
    yield* host.request('open', 'Start');
    assert.deepEqual(items(yield* (yield* agents(host))('reader')('memory-search', { query: 'outbox' })).map(({ text }) => text), [statement]);
  }));
  return previous;
});
