import assert from 'node:assert/strict';
import { describe, test, type TestContext } from '@rstest/core';
import { FeatureGenerationError } from '@t3tools/plugin-api/feature-generation';
import * as Context from 'effect/Context';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { readHostedSummary } from '../../src/lcm/hostedDefinition.ts';
import {
  barrier, hostedProject, isMark, isPublish, isRefusedReserve, isReserve, modelSelection, until,
} from '../summaryHostedConcurrencyFixture.mjs';

type Project = ReturnType<typeof hostedProject>;
type Thread = ReturnType<Project['thread']>;
type Event = { readonly op: string; readonly thread: string; readonly mutationId: string };
type Execution = Effect.Effect<string, { readonly reason: string }, unknown>;
type Answer = { readonly statements: readonly { readonly text: string; readonly sourceKeys: readonly string[] }[] };
// The fixture provides every service that a summary uses. T3's others are absent here.
const services = Context.makeUnsafe<unknown>(new Map());
const run = Effect.runPromiseWith(services);
const fork = Effect.runForkWith(services);
const gate = () => Deferred.makeUnsafe<void>();
const open = (deferred: Deferred.Deferred<void>) => run(Deferred.succeed(deferred, undefined));
const outcomes = (entries: readonly { readonly result: string }[]) => entries.map(({ result }) => result);
const decodeReport = Schema.decodeUnknownSync(readHostedSummary.output);
const readReport = async (thread: Thread) => decodeReport(await thread.read());
async function readReady(thread: Thread) {
  const report = await readReport(thread);
  assert.ok(report.state === 'ready', report.state);
  return report;
}
async function readUnpublished(thread: Thread) {
  const report = await readReport(thread);
  assert.ok(report.state === 'empty', report.state);
  return report;
}
async function assertAnswerLost(thread: Thread, expected: object) {
  const { stopped, choices, continuation, dismissible, ...result } = await readUnpublished(thread);
  assert.deepEqual(dismissible?.map(item => [item.runId, item.confirm]), [['run-a', true]]);
  assert.deepEqual(result, expected);
  assert.deepEqual(stopped, [{ runId: 'run-a', saved: 0, reason: 'answer-lost', calls: 2 }]);
  assert.equal(choices?.[0]?.runId, 'run-a');
  assert.ok(continuation?.key);
}
// The reason a task failed, or its settlement when it returned a plan.
const attempt = (effect: Execution) => run(effect.pipe(Effect.result)).then(result =>
  Result.isSuccess(result) ? result.success : 'failed:' + result.failure.reason);
// Acts once, just before the first commit that matches.
const once = (project: Project, match: (event: Event) => boolean,
  act: (event: Event) => Effect.Effect<unknown> | void) => {
  let done = false;
  project.intercept((event: Event) => {
    if (done || !match(event)) return undefined;
    done = true;
    return act(event);
  });
};
// Holds a request open at the generator. A request that never arrives ends the wait, so
// a task that lost its work fails an assertion in place of stalling the run.
const held = () => {
  const release = gate();
  const hold = {
    release, dispatched: false,
    generate: (output: Answer) => Effect.sync(() => { hold.dispatched = true; }).pipe(
      Effect.andThen(Deferred.await(release)), Effect.as(output)),
  };
  return hold;
};
const allDispatched = async (holds: ReadonlyMap<string, ReturnType<typeof held>>) => {
  await until(() => [...holds.values()].every(({ dispatched }) => dispatched));
  return Object.fromEntries([...holds].map(([id, { dispatched }]) => [id, dispatched]));
};
// Every reservation waits until each party has asked for one.
const reserveTogether = (project: Project, parties: number) => {
  const together = barrier(parties);
  project.intercept((event: Event) => isReserve(event) ? together : undefined);
};
/** Starts every thread's task with its request held open. */
function startHeld(t: TestContext, project: Project, ids: readonly string[]) {
  const holds = new Map(ids.map(id => [id, held()]));
  const threads = ids.map(id => {
    const hold = holds.get(id);
    assert.ok(hold);
    return { thread: project.thread(id, hold), hold };
  });
  for (const { thread } of threads) thread.configure(true);
  reserveTogether(project, ids.length);
  const tasks = threads.map(({ thread, hold }) => ({ thread, hold, fiber: fork(thread.execute()) }));
  t.onTestFinished(async () => { await Promise.all(tasks.map(({ fiber }) => run(Fiber.interrupt(fiber)))); });
  return { holds, tasks };
}

test('two threads that finish at one project revision are both dispatched once and published', async t => {
  const project = hostedProject();
  const { holds, tasks } = startHeld(t, project, ['a', 'b']);

  assert.deepEqual(await allDispatched(holds), { a: true, b: true });
  // Each task first recorded its run. Then both asked to reserve against revision 2. The loser read the collection again.
  const reserves = project.commits(isReserve);
  assert.deepEqual(reserves.map(({ expectedRevision, result }) => [expectedRevision, result]),
    [[2, 'committed'], [2, 'conflict'], [3, 'committed']]);
  assert.equal(reserves[1].thread, reserves[2].thread);
  assert.notEqual(reserves[0].thread, reserves[1].thread);

  for (const { thread, hold, fiber } of tasks) {
    await open(hold.release);
    assert.equal(await run(Fiber.join(fiber)), 'settled');
    const { summary } = await readReady(thread);
    assert.equal(summary.statements[0]?.text, 'Summary of ' + thread.id);
    assert.equal(thread.stored().status, 'published');
    assert.deepEqual(thread.requests(), { calls: 1, capabilityChecks: thread.id === reserves[1].thread ? 2 : 1 });
  }
});

test('six threads that finish together each reserve and dispatch exactly once', async t => {
  const project = hostedProject();
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const { holds, tasks } = startHeld(t, project, ids);

  assert.deepEqual(await allDispatched(holds), Object.fromEntries(ids.map(id => [id, true])));
  const reserves = project.commits(isReserve);
  assert.equal(reserves.filter(({ result }) => result === 'committed').length, ids.length);
  assert.ok(reserves.some(({ result }) => result === 'conflict'));
  assert.deepEqual(outcomes(reserves).filter(result => result !== 'committed' && result !== 'conflict'), []);
  assert.equal(project.revision(), 2 * ids.length, 'one record and one reservation each');
  for (const { thread } of tasks) assert.equal(thread.stored().status, 'reserved');

  for (const { thread, hold, fiber } of tasks) {
    await open(hold.release);
    assert.equal(await run(Fiber.join(fiber)), 'settled');
    assert.equal((await readReady(thread)).summary.statements[0]?.text, 'Summary of ' + thread.id);
    assert.equal(thread.requests().calls, 1);
  }
});

test('a second claim for one run that loses the reservation does not dispatch', async () => {
  const project = hostedProject();
  const thread = project.thread('a');
  thread.configure(true);
  reserveTogether(project, 2);
  const settled = await Promise.all(['claim-one', 'claim-two'].map(taskId => attempt(thread.execute(taskId))));
  assert.deepEqual(outcomes(project.commits(isReserve)), ['committed', 'conflict']);
  assert.equal(thread.requests().calls, 1);
  assert.ok(settled.includes('settled'));
});

type Refused = {
  readonly settlement: string; readonly record: undefined; readonly issue?: string; readonly reserves?: readonly string[];
  readonly change?: (thread: Thread) => void;
  readonly capabilities?: (checks: number) => Effect.Effect<never, FeatureGenerationError> | undefined;
};
describe('a conflict is not tried again once the run can no longer be summarized', () => {
  const refused: Record<string, Refused> = {
    'the evidence changed': {
      change: thread => thread.changeEvidence(), settlement: 'fenced', record: undefined,
    },
    'the thread was archived': {
      change: thread => thread.archive(), settlement: 'failed:invalid-scope', record: undefined,
    },
    'summaries were disabled': {
      change: thread => thread.configure(false), settlement: 'failed:stale', record: undefined, reserves: ['conflict', 'stale'],
    },
    'the consented generator is no longer offered': {
      capabilities: checks => checks === 1 ? undefined :
        Effect.fail(new FeatureGenerationError({ code: 'unavailable', retryable: true })),
      settlement: 'settled', record: undefined, issue: 'generator-unavailable',
    },
  };
  for (const [name, scenario] of Object.entries(refused)) {
    test(name, async () => {
      const project = hostedProject();
      const hooks = {
        capabilities: (checks: number) => scenario.capabilities?.(checks) ?? Effect.succeed({
          tools: ['none'], history: ['isolated'], workspace: ['none'], userInstructions: ['none'],
          maxPromptBytes: 65_536, maxOutputTokens: 4096, maxTimeoutMs: 30_000,
        }),
      };
      const thread = project.thread('a', hooks);
      thread.configure(true);
      // Another thread commits first. The run changes after this task learns of the conflict.
      let step = 0;
      project.intercept((event: Event) => {
        if (step === 0 && isReserve(event)) step = 1, project.foreignCommit();
        else if (step === 1 && isRefusedReserve(event)) step = 2, scenario.change?.(thread);
      });
      assert.equal(await attempt(thread.execute()), scenario.settlement);
      assert.deepEqual(outcomes(project.commits(isReserve)), scenario.reserves ?? ['conflict']);
      assert.equal(thread.requests().calls, 0);
      assert.equal(thread.stored(), scenario.record);
      if (scenario.issue) assert.deepEqual(await readReport(thread),
        { state: 'empty', modelSelection, generationIssue: scenario.issue, latestCompletedAt: '2026-12-12T00:02:00.000Z', latestRun: thread.failed });
    });
  }
});

test('a reservation that keeps losing the project revision stops without dispatching', async () => {
  const project = hostedProject();
  const thread = project.thread('a');
  thread.configure(true);
  project.intercept((event: Event) => { if (isReserve(event)) project.foreignCommit(); });
  assert.equal(await attempt(thread.execute()), 'failed:conflict');
  const reserves = project.commits(isReserve);
  assert.equal(reserves.length, 8);
  assert.deepEqual(new Set(outcomes(reserves)), new Set(['conflict']));
  // Each attempt asked for the revision it had just read.
  assert.deepEqual(reserves.map(({ expectedRevision }) => expectedRevision), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual([thread.requests().calls, thread.stored()], [0, undefined]);
  const { paused, next } = await readUnpublished(thread);
  assert.deepEqual([paused?.runs, paused?.savedSteps, next?.runId], [1, 0, 'run-a'], 'the user can continue it');
});

test('a reservation whose reply is lost is never tried again or dispatched', async () => {
  const project = hostedProject();
  const thread = project.thread('a');
  thread.configure(true);
  once(project, isReserve, () => Effect.succeed({ loseReply: true }));
  assert.equal(await attempt(thread.execute()), 'failed:storage');
  assert.deepEqual(outcomes(project.commits(isReserve)), ['committed']);
  assert.equal(thread.stored().status, 'reserved');
  // The request may have been sent as far as any later task can tell.
  const interrupted = { state: 'empty', modelSelection, generationIssue: 'interrupted', latestRun: thread.failed };
  await assertAnswerLost(thread, interrupted);
  assert.equal(await attempt(thread.execute('later-claim')), 'settled');
  assert.deepEqual(outcomes(project.commits(isReserve)), ['committed']);
  assert.equal(thread.requests().calls, 0);
  await assertAnswerLost(thread, interrupted);
});

describe('another thread that commits while a request ends does not cost the summary', () => {
  test('once', async () => {
    const project = hostedProject();
    const thread = project.thread('a');
    thread.configure(true);
    once(project, isMark, () => { project.foreignCommit(); });
    assert.equal(await attempt(thread.execute()), 'settled');
    assert.deepEqual(outcomes(project.commits(isMark)), ['conflict', 'committed']);
    assert.equal((await readReport(thread)).state, 'ready');
    assert.equal(thread.requests().calls, 1);
  });
  test('on every attempt to note the result', async () => {
    const project = hostedProject();
    const thread = project.thread('a');
    thread.configure(true);
    project.intercept((event: Event) => { if (isMark(event)) project.foreignCommit(); });
    assert.equal(await attempt(thread.execute()), 'settled');
    assert.deepEqual(outcomes(project.commits(isMark)), Array(8).fill('conflict'));
    assert.deepEqual(outcomes(project.commits(isPublish)), ['committed']);
    assert.equal((await readReport(thread)).state, 'ready');
    assert.equal(thread.requests().calls, 1);
  });
  test('the generator refuses preflight before a reservation', async () => {
    const project = hostedProject();
    const hooks = {
      preflight: Effect.fail(new FeatureGenerationError({ code: 'unsupported', retryable: false })),
      generate: () => Effect.die('The refused generator must never dispatch'),
    };
    const thread = project.thread('a', hooks);
    thread.configure(true);
    assert.equal(await attempt(thread.execute()), 'settled');
    assert.deepEqual(project.commits(isReserve), []);
    assert.deepEqual(project.commits(isMark), []);
    assert.equal(thread.stored(), undefined);
    assert.equal(thread.requests().calls, 0);
    assert.deepEqual(await readReport(thread),
      { state: 'empty', modelSelection, generationIssue: 'generator-unavailable', latestCompletedAt: '2026-12-12T00:02:00.000Z', latestRun: thread.failed });
  });
});

test('a lost storage acknowledgement after a known reply only retries publication', async () => {
  const project = hostedProject();
  const thread = project.thread('a');
  thread.configure(true);
  once(project, isMark, () => Effect.succeed({ loseReply: true }));
  assert.equal(await attempt(thread.execute()), 'failed:storage');
  assert.deepEqual(outcomes(project.commits(isMark)), ['committed']);
  assert.equal(await attempt(thread.execute('later-claim')), 'settled');
  assert.equal(thread.requests().calls, 1);
  assert.equal((await readReport(thread)).state, 'ready');
});

test('a legacy store can retry a stale publication without adding a model request', async () => {
  const project = hostedProject();
  const first = project.thread('a');
  const second = project.thread('b');
  first.configure(true);
  second.configure(true);
  // The second thread reserves after the first task returned its plan and before T3 settles it.
  let other: Fiber.Fiber<string, { readonly reason: string }> | undefined;
  once(project, event => event.op === 'settle' && event.thread === 'a', () => {
    other = fork(second.execute());
    return Effect.promise(() => until(() => second.stored() !== undefined));
  });
  assert.equal(await attempt(first.execute()), 'conflict');
  assert.ok(other);
  assert.equal(await run(Fiber.join(other)), 'settled');
  assert.deepEqual(outcomes(project.commits(isPublish)), ['conflict', 'committed']);
  assert.equal((await readReport(second)).state, 'ready');
  assert.deepEqual([first.stored().status, first.stored().outcome], ['reserved', 'completed']);
  const { paused, generationIssue } = await readUnpublished(first);
  assert.deepEqual([paused?.runs, paused?.savedSteps, generationIssue], [1, 1, undefined], 'its paid answer is saved and can still be published');
  assert.equal(await attempt(first.execute('later-claim')), 'settled');
  assert.equal(first.requests().calls, 1);
  assert.equal((await readReport(first)).state, 'ready');
});
