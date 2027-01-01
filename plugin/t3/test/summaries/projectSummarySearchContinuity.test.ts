import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import { jsonDigest } from '../../src/core/digest.ts';
import { forgetFact, saveFact, setRecall } from '../../src/facts/definition.ts';
import { threadReadEvidence, threadSearchEvidence } from '../../src/lcm/projectDefinition.ts';
import { linkedWorkEvidence } from '../../src/linkedWorkDefinition.ts';
import { panel } from '../factsFixture.mjs';
import { longAnswer, projectSummaryHost, scripted } from '../projectSummaryFixture.mjs';

const hostTest = test.skipIf(!process.env.T3_ROOT);
const options = { timeout: 60_000 };

hostTest('linked work uses completed file observations and prioritizes the host review paths', options, async t => {
  const app = await projectSummaryHost(t, 'linked-work');
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'b');
    const extraItems = ['one.ts', 'two.ts', '../outside.ts'].map(fileName => ({
      type: 'file_change', fileName, changes: [{ operation: 'update', path: fileName }],
    }));
    yield* app.say('a', 1, { extraItems });
    const input = {
      target: { kind: 'pull-request' as const, host: 'github.com', repository: 'one/two', number: 7, headSha: '123',
        checks: { passed: 0, pending: 1, failed: 0, incomplete: false } },
      reviewPaths: ['two.ts'],
    };
    const read = (thread: string) => app.invoke(linkedWorkEvidence, app.thread(thread), input);
    assert.deepEqual((yield* read('a')).recordedChanges.map(change => change.path), ['two.ts', 'one.ts']);
    assert.deepEqual((yield* read('b')).recordedChanges, []);
    assert.equal(app.requests.length, 0);
  }));
});

hostTest('a published summary invalidates the previous search continuation', options, async t => {
  const short = 'ledger postgres';
  const repeated = 'ledger postgres postgres postgres';
  const long = short + ' content'.repeat(40);
  const statements = [short, repeated, long];
  const app = await projectSummaryHost(t, 'summary-search-continuation', { answer: request => scripted(statements.shift())(request) });
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'b');
    yield* app.on();
    yield* app.say('a', 1);
    yield* app.settle;
    yield* app.say('a', 2);
    yield* app.settle;
    const search = { query: 'ledger postgres', limit: 1 };
    const first = yield* app.search('a', search);
    assert.equal(first.state, 'ready');
    assert.deepEqual(first.summaries.map(row => row.excerpt), [short]);
    assert.ok(first.next);
    const continued = yield* app.search('a', { ...search, cursor: first.next });
    assert.equal(continued.state, 'ready');
    assert.deepEqual(continued.summaries.map(row => row.excerpt), [repeated]);
    assert.equal(continued.next, null);

    yield* app.say('b', 1);
    yield* app.settle;
    const stale = yield* app.search('a', { ...search, cursor: first.next });
    assert.equal(stale.state, 'conflict');
    const restarted = yield* app.search('a', { ...search, limit: 3 });
    assert.equal(restarted.state, 'ready');
    assert.deepEqual(restarted.summaries.map(row => row.excerpt), [repeated, short, long]);
  }));
});

for (const change of ['archive', 'edit']) {
  hostTest(`summary search hides an earlier match after a concurrent ${change} and fills the page`, options, async t => {
    const app = await projectSummaryHost(t, 'summary-search-' + change);
    await app.run(Effect.gen(function* () {
      yield* app.start('a', 'b', 'c', 'd', 'reader');
      yield* app.on();
      for (const id of ['d', 'c', 'b']) yield* app.say(id, 1);
      const first = yield* app.say('a', 1);
      yield* app.settle;
      const input = { limit: 2 };
      const before = yield* app.search('reader', input);
      assert.equal(before.state, 'ready');
      assert.deepEqual(before.summaries.map(row => row.threadId), ['a', 'b']);

      const checkingSecond = Deferred.makeUnsafe<void>();
      const changed = Deferred.makeUnsafe<void>();
      app.script.beforeThread = id => id === 'b'
        ? Deferred.succeed(checkingSecond, undefined).pipe(Effect.andThen(Deferred.await(changed))) : Effect.void;
      yield* Effect.forkChild(Effect.gen(function* () {
        yield* Deferred.await(checkingSecond);
        if (change === 'archive') yield* app.end('a', 'archived');
        else yield* app.write([first.edited]);
        yield* Deferred.succeed(changed, undefined);
      }));
      const page = yield* app.search('reader', input);
      assert.equal(page.state, 'ready');
      assert.deepEqual(page.summaries.map(row => row.threadId), ['b', 'c']);
      assert.equal(page.hidden, 1);
      assert.ok(page.next);
      assert.equal(page.next.offset, 3);
      const rest = yield* app.search('reader', { ...input, cursor: page.next });
      assert.equal(rest.state, 'ready');
      assert.deepEqual(rest.summaries.map(row => row.threadId), ['d']);
      assert.equal(rest.next, null);
    }));
  });
}

hostTest('a summary opt-out during the last workspace read withholds the cited answer', options, async t => {
  const app = await projectSummaryHost(t, 'summary-read-revocation');
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    yield* app.say('a', 1);
    yield* app.settle;
    const read = () => app.invoke(threadReadEvidence, app.thread('a'), { runIds: ['a-1'] });
    assert.equal((yield* read()).summaries.length, 1);

    const checking = Deferred.makeUnsafe<void>();
    const disabled = Deferred.makeUnsafe<void>();
    let reads = 0;
    app.script.beforeSummaryWorkspace = Effect.suspend(() => ++reads === 2
      ? Deferred.succeed(checking, undefined).pipe(Effect.andThen(Deferred.await(disabled))) : Effect.void);
    yield* Effect.forkChild(Effect.gen(function* () {
      yield* Deferred.await(checking);
      yield* app.off;
      yield* Deferred.succeed(disabled, undefined);
    }));
    assert.deepEqual(yield* read(), { summaries: [] });
    assert.equal(reads, 2);
  }));
});

hostTest('thread search returns only current, opted-in message references without generating more summaries', options, async t => {
  const app = await projectSummaryHost(t, 'thread-sources', { answer: scripted('Bookkeeping uses transactions.') });
  const search = (query: string) => app.invoke(threadSearchEvidence, app.project, { query, limit: 5 });
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    const turn = yield* app.say('a', 1);
    yield* app.settle;
    const read = () => app.invoke(threadReadEvidence, app.thread('a'), { runIds: ['a-1'] });
    const context = yield* read();
    assert.equal(context.summaries[0]?.text, 'Bookkeeping uses transactions.');
    assert.equal(context.summaries[0]?.runId, 'a-1');
    assert.ok(context.summaries[0]?.sources.length);
    const summary = yield* search('bookkeeping');
    assert.equal(summary.matches.length, 1);
    assert.equal(summary.matches[0]?.threadId, 'a');
    assert.deepEqual(yield* search('bookkeeping unrelated'), { matches: [] });
    yield* app.write([turn.edited]);
    assert.deepEqual(yield* read(), { summaries: [] });
    assert.deepEqual(yield* search('bookkeeping'), { matches: [] });
    yield* app.off;

    const change = panel(app.host, app.thread('a'));
    const { value } = yield* change(saveFact, {
      kind: 'decision', statement: 'Accounting runs on Postgres.', memoryRevision: 0,
      citations: [
        { type: 'message', messageId: 'a-1-user', quote: 'words nobody wrote' },
        { type: 'message', messageId: 'a-1-assistant', quote: 'ledger uses Postgres' },
      ],
    }, 'save-citation');
    assert.deepEqual(yield* search('accounting'), { matches: [] });
    yield* change(setRecall, { recall: true, memoryRevision: 1 }, 'recall');
    assert.deepEqual(yield* search('accounting'), {
      matches: [{ threadId: 'a', messageId: 'a-1-assistant', digest: jsonDigest(longAnswer) }],
    });
    yield* change(forgetFact, { id: value.id, memoryRevision: 2 }, 'forget');
    assert.deepEqual(yield* search('accounting'), { matches: [] });
    assert.equal(app.requests.length, 1);
  }));
});
