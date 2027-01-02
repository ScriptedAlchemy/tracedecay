import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { TextGenerationError } from '@t3tools/contracts';
import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { projectSummaryHost } from '../projectSummaryFixture.mjs';

// summarySearch.tla.ts and summaryRecovery.tla.ts describe where a refilled page goes on reading T3's feed, and which
// settings a request is marked with. Those are steps and no rule that a model can import.
const hostTest = test.skipIf(!process.env.T3_ROOT);

hostTest('an edit of one turn refills the page around the other turn of its thread', { timeout: 60_000 }, async t => {
  const app = await projectSummaryHost(t, 'summary-search-refill');
  await app.run(Effect.gen(function* () {
    yield* app.start('a', 'b', 'reader');
    yield* app.on();
    yield* app.say('b', 1);
    const first = yield* app.say('a', 1);
    yield* app.say('a', 2);
    yield* app.settle;
    const turns = (page: { summaries: readonly { threadId: string; turn: number }[] }) => page.summaries.map(row => `${row.threadId}-${row.turn}`);
    const before = yield* app.search('reader', { limit: 3 });
    assert.equal(before.state, 'ready');
    assert.deepEqual(turns(before), ['a-2', 'a-1', 'b-1']);

    const checkingSecond = Deferred.makeUnsafe<void>();
    const changed = Deferred.makeUnsafe<void>();
    app.script.beforeThread = id => id === 'b'
      ? Deferred.succeed(checkingSecond, undefined).pipe(Effect.andThen(Deferred.await(changed))) : Effect.void;
    yield* Effect.forkChild(Effect.gen(function* () {
      yield* Deferred.await(checkingSecond);
      yield* app.write([first.edited]);
      yield* Deferred.succeed(changed, undefined);
    }));
    // The thread of the first match is still listed, so reading its change twice would refuse the page.
    const page = yield* app.search('reader', { limit: 3 });
    assert.equal(page.state, 'ready');
    assert.deepEqual([turns(page), page.hidden, page.next], [['a-2', 'b-1'], 1, null]);
  }));
});

hostTest('a failed request counts against the settings saved just before it was sent', { timeout: 60_000 }, async t => {
  const starting = Deferred.makeUnsafe<void>();
  const saved = Deferred.makeUnsafe<void>();
  const app = await projectSummaryHost(t, 'summary-saved-before-send', {
    answer: request => Deferred.succeed(starting, undefined).pipe(Effect.andThen(Deferred.await(saved)),
      Effect.andThen(request.beforeDispatch), Effect.andThen(Effect.fail(new TextGenerationError({ operation: 'generateFeature',
        detail: 'scripted timeout', cause: new FeatureGenerationError({ code: 'deadline', retryable: false }) })))),
  });
  const streak = () => app.stored().map(({ value }) => value).find(value => 'failedInRow' in value)?.failedInRow;
  await app.run(Effect.gen(function* () {
    yield* app.start('a');
    yield* app.on();
    yield* app.say('a', 1, { question: 'Where is the note?', answer: 'In the ledger.' });
    const worker = yield* Effect.forkChild(app.settle);
    yield* Deferred.await(starting);
    // The same model again. Its task has already read the earlier save.
    yield* app.on();
    yield* Deferred.succeed(saved, undefined);
    yield* Fiber.join(worker);
    assert.equal(app.requests.length, 1);
    assert.equal(streak(), 1);
  }));
});
