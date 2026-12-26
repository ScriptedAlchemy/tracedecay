import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { FeatureProjectStorageCursor, FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Schema from 'effect/Schema';
import { readPages } from '../../src/readPages.ts';
import type { ThreadSummary } from '../../src/schema.ts';

type Options = Parameters<typeof readPages>[0];
type Input = Parameters<Options['readPage']>[0];
type Result = Awaited<ReturnType<Options['readPage']>>;
type Page = Extract<Result, { ok: true }>['value'];
type Outcome = Awaited<ReturnType<typeof readPages>>;

const thread = (threadId: string): ThreadSummary =>
  ({ type: 'thread', threadId, revision: 'core:1:1', actors: [], operations: [], requests: [], gaps: [] });
const decodeCursor = Schema.decodeUnknownSync(FeatureProjectStorageCursor);
const cursor = (revision: number, afterKey: string) => decodeCursor({
  pluginId: 'tracedecay', collectionId: 'roster', environmentId: 'local', projectId: 'project', prefix: '', revision, afterKey,
});
function at<Row>(rows: readonly Row[], index: number): Row {
  const row = rows.at(index);
  assert.ok(row, `no row ${index}`);
  return row;
}
function lastReplayGapOf(outcome: Outcome) {
  assert.ok(outcome.status === 'complete');
  return outcome.lastReplayGap;
}

function page({ revision = 1, threads = [], next = null, state = 'ready', ...rest }: Partial<Page> = {}): Result {
  return { ok: true, value: { revision, state, threads, next, ...rest } };
}

function pluginConflict(): Result {
  return {
    ok: false,
    code: 'plugin-error',
    retryable: false,
    pluginError: new FeatureProjectStorageError({ reason: 'conflict' }),
  };
}

function denied(): Result {
  return { ok: false, code: 'forbidden', retryable: false };
}

function terminal(): Result {
  return {
    ok: false,
    code: 'plugin-error',
    retryable: false,
    pluginError: new FeatureProjectStorageError({ reason: 'invalid-record' }),
  };
}

async function run(script: readonly (Result | (() => Result))[], options: Partial<Options> = {}) {
  const calls: (Input & { aborted: boolean })[] = [];
  const retries: { kind?: string; delayMs: number }[] = [];
  let index = 0;
  const controller = new AbortController();
  const wait = async (delayMs: number, signal: AbortSignal) => {
    retries.push({ delayMs });
    return !signal.aborted;
  };
  const result = await readPages({
    signal: controller.signal,
    retryDelayMs: 10,
    wait,
    onRetry: info => { retries.push(info); },
    ...options,
    readPage: async (input, signal) => {
      calls.push({ ...input, aborted: signal.aborted });
      const item = at(script, Math.min(index, script.length - 1));
      index += 1;
      return typeof item === 'function' ? item() : item;
    },
  });
  return { result, calls, retries, controller };
}

test('restarts from page zero after a conflict and never mixes revisions', async () => {
  const firstCursor = cursor(1, 'a');
  const secondCursor = cursor(2, 'b');
  const { result, calls } = await run([
    page({ revision: 1, threads: [thread('old-1')], next: firstCursor }),
    pluginConflict(),
    page({ revision: 2, threads: [thread('new-1')], next: secondCursor }),
    page({ revision: 2, threads: [thread('new-2')], next: null }),
  ], { maxAttempts: 4 });

  assert.ok(result.status === 'complete');
  assert.deepEqual(result.threads, [thread('new-1'), thread('new-2')]);
  assert.equal(result.revision, 2);
  assert.equal(result.attempts, 2);
  assert.deepEqual(calls.map((call) => call.cursor?.afterKey ?? null), [
    null, 'a', null, 'b',
  ]);
  assert.equal(at(calls, 2).knownRevision, undefined);
});

test('carries the replay window from the settled revision only', async () => {
  const lastReplayGap = { afterSequence: 8, throughSequence: 15 };
  const lost = page({ revision: 1, next: cursor(1, 'old'), lastReplayGap: { afterSequence: 1, throughSequence: 5 } });
  const fresh = page({ revision: 2, lastReplayGap });
  assert.deepEqual(lastReplayGapOf((await run([lost, pluginConflict(), fresh])).result), lastReplayGap);
  assert.equal(lastReplayGapOf((await run([lost, pluginConflict(), page({ revision: 2 })])).result), undefined);
});

test('detects a response that changes revision without a transport conflict', async () => {
  const { result, calls } = await run([
    page({ revision: 1, threads: [thread('old')], next: cursor(1, 'old') }),
    page({ revision: 2, threads: [thread('mixed')], next: null }),
    page({ revision: 3, threads: [thread('clean')], next: null }),
  ]);

  assert.ok(result.status === 'complete');
  assert.deepEqual(result.threads, [thread('clean')]);
  assert.equal(result.revision, 3);
  assert.equal(result.attempts, 2);
  assert.equal(calls.length, 3);
});

test('rejects a cursor carrying an older revision than its response', async () => {
  const { result, calls } = await run([
    page({ revision: 1, threads: [thread('old')], next: cursor(1, 'a') }),
    page({ revision: 2, threads: [thread('mixed')], next: cursor(2, 'b') }),
    page({ revision: 3, threads: [thread('clean')], next: null }),
  ]);

  assert.ok(result.status === 'complete');
  assert.deepEqual(result.threads, [thread('clean')]);
  assert.equal(result.revision, 3);
  assert.equal(result.attempts, 2);
  assert.equal(calls.length, 3);
});

test('bounds conflict restarts and reports persistent conflict without raw detail', async () => {
  const { result, calls, retries } = await run(
    Array.from({ length: 12 }, () => pluginConflict()),
    { maxAttempts: 3 },
  );

  assert.ok(result.status === 'failed');
  assert.equal(result.kind, 'conflict');
  assert.equal(result.attempts, 3);
  assert.equal(calls.length, 3);
  assert.equal(retries.filter((entry) => entry.kind === 'conflict').length, 2);
});

test('bounds repeated conflicts that arrive after populated pages', async () => {
  const firstCursor = cursor(1, 'old');
  const secondCursor = cursor(2, 'new');
  const { result, calls } = await run([
    page({ revision: 1, threads: [thread('old')], next: firstCursor }),
    pluginConflict(),
    page({ revision: 2, threads: [thread('new')], next: secondCursor }),
    pluginConflict(),
    pluginConflict(),
  ], { maxAttempts: 3 });

  assert.ok(result.status === 'failed');
  assert.equal(result.kind, 'conflict');
  assert.equal(result.attempts, 3);
  assert.deepEqual(calls.map((call) => call.cursor?.afterKey ?? null), [
    null, 'old', null, 'new', null,
  ]);
});

test('retries transient failures after a delay and does not classify them as terminal', async () => {
  const transient: Result = { ok: false, code: 'unavailable', retryable: true };
  const { result, calls, retries } = await run([
    transient, transient, page({ revision: 4, threads: [thread('ok')], next: null }),
  ]);

  assert.ok(result.status === 'complete');
  assert.equal(result.revision, 4);
  assert.equal(result.threads.length, 1);
  assert.equal(calls.length, 3);
  assert.deepEqual(retries.filter((entry) => entry.kind === 'transient').map((entry) => entry.delayMs), [10, 20]);
});

test('stops transient retries at the bound as retryable', async () => {
  const transient: Result = { ok: false, code: 'internal', retryable: true };
  const { result, calls } = await run([transient], { maxTransientRetries: 1 });

  assert.ok(result.status === 'failed');
  assert.equal(result.kind, 'transient');
  assert.equal(result.retryable, true);
  assert.equal(calls.length, 2);
});

test('returns cancellation without calling another page or publishing', async () => {
  const controller = new AbortController();
  let abortedDuringWait = false;
  const result = await readPages({
    signal: controller.signal,
    retryDelayMs: 10,
    wait: async (_delay, signal) => {
      controller.abort();
      abortedDuringWait = signal.aborted;
      return false;
    },
    readPage: async () => pluginConflict(),
  });

  assert.ok(result.status === 'cancelled');
  assert.equal(abortedDuringWait, true);
});

test('honors an already aborted signal', async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const result = await readPages({
    signal: controller.signal,
    readPage: async () => { calls += 1; return page(); },
  });
  assert.ok(result.status === 'cancelled');
  assert.equal(calls, 0);
});

test('cancels after an in-flight page settles without publishing it', async () => {
  const controller = new AbortController();
  const result = await readPages({
    signal: controller.signal,
    readPage: async () => {
      controller.abort();
      await Promise.resolve();
      return page({ revision: 1, threads: [thread('late')], next: null });
    },
  });

  assert.ok(result.status === 'cancelled');
});

test('treats denial and terminal plugin errors as terminal', async () => {
  const deniedRun = await run([denied()]);
  assert.ok(deniedRun.result.status === 'failed');
  assert.equal(deniedRun.result.kind, 'denied');
  assert.equal(deniedRun.result.retryable, false);

  const terminalRun = await run([terminal()]);
  assert.ok(terminalRun.result.status === 'failed');
  assert.equal(terminalRun.result.kind, 'terminal');
  assert.equal(terminalRun.result.retryable, false);
});

test('the server ends a limited roster, and its last thread bounds what is held', async () => {
  const { result, calls } = await run([
    page({ revision: 7, log: 'a', threads: [thread('1'), thread('2'), thread('3')], next: cursor(7, '3') }),
    page({ revision: 7, log: 'a', threads: [thread('4')], last: '4', actorCount: 9 }),
  ], { pages: 2 });
  assert.deepEqual(calls.map(input => input.pages), [2, 2]);
  assert.ok(result.status === 'complete');
  assert.equal(result.actorCount, 9);
  assert.equal(result.truncated, true);
  assert.equal(result.threads.length, 4);
});

test('a server that never ends the roster fails instead of being read forever', async () => {
  let calls = 0;
  const result = await readPages({
    signal: new AbortController().signal, wait: async () => true,
    readPage: async () => page({ revision: 7, log: 'a', threads: [thread(`page-${++calls}`)], next: cursor(7, `key-${calls}`) }),
  });
  assert.ok(result.status === 'failed');
  assert.equal(result.kind, 'conflict');
  assert.ok(calls < 300);
});

test('a commit between two pages of one log is caught up with, without starting over', async () => {
  const { result, calls } = await run([
    page({ revision: 1, log: 'a', threads: [thread('1'), thread('2')], next: cursor(1, '2') }),
    pluginConflict(),
    page({ revision: 2, log: 'a', threads: [thread('3')] }),
    page({ revision: 3, log: 'a', threads: [{ ...thread('1'), revision: 'newer' }], removed: ['2'] }),
  ]);
  assert.deepEqual(calls.map(({ cursor, since }) => [cursor?.afterKey, since?.revision]), [[undefined, undefined], ['2', undefined], ['2', undefined], [undefined, 1]]);
  assert.ok(result.status === 'complete');
  assert.equal(result.revision, 3);
  assert.deepEqual(result.threads, [{ ...thread('1'), revision: 'newer' }, thread('3')]);
});

test('a later read of the same project continues, and one after a denial starts over', async () => {
  const scope = 'continues';
  const down: Result = { ok: false, code: 'unavailable', retryable: true };
  const cut = await run([page({ log: 'a', threads: [thread('1')], next: cursor(1, '1') }), down], { scope });
  assert.ok(cut.result.status === 'failed' && cut.result.retryable);
  const resumed = await run([page({ log: 'a', threads: [thread('2')] })], { scope });
  assert.equal(at(resumed.calls, 0).cursor?.afterKey, '1');
  assert.ok(resumed.result.status === 'complete');
  assert.deepEqual(resumed.result.threads, [thread('1'), thread('2')]);

  const other = await run([page({ log: 'b', restarted: true, threads: [thread('3')] })], { scope });
  assert.deepEqual(at(other.calls, 0).since, { revision: 1 });
  assert.ok(other.result.status === 'complete');
  assert.deepEqual(other.result.threads, [thread('3')], 'another log vouches for nothing that was held');

  await run([denied()], { scope });
  const after = await run([page({ log: 'b' })], { scope });
  assert.deepEqual([at(after.calls, 0).log, at(after.calls, 0).since], [undefined, undefined]);
});

test('a worker with nothing to serve yet leaves what is held alone', async () => {
  const scope = 'waits';
  await run([page({ log: 'a', threads: [thread('1')] })], { scope });
  assert.deepEqual((await run([page({ state: 'updating' })], { scope })).result, { status: 'busy', state: 'updating' });
  const { result } = await run([page({ log: 'a' })], { scope });
  assert.ok(result.status === 'complete');
  assert.deepEqual(result.threads, [thread('1')]);
});

test('passes knownRevision only to the first initial request', async () => {
  const { result, calls } = await run([
    page({ revision: 9, threads: [thread('a')], next: null }),
  ], { knownRevision: 9 });

  assert.ok(result.status === 'complete');
  assert.equal(at(calls, 0).knownRevision, 9);
});

test('does not send knownRevision on cursor continuation requests', async () => {
  const { calls } = await run([
    page({ revision: 9, threads: [thread('a')], next: cursor(9, 'a') }),
    page({ revision: 9, threads: [thread('b')], next: null }),
  ], { knownRevision: 9 });

  assert.equal(at(calls, 0).knownRevision, 9);
  assert.equal(at(calls, 1).knownRevision, undefined);
  assert.equal(at(calls, 1).cursor?.afterKey, 'a');
});

test('maps updating and retrying states without treating them as complete', async () => {
  const updating = await run([page({ state: 'updating', revision: 1 })]);
  assert.deepEqual(updating.result, { status: 'busy', state: 'updating' });

  const retrying = await run([page({ state: 'retrying', revision: 1 })]);
  assert.deepEqual(retrying.result, { status: 'busy', state: 'retrying' });
});

test('returns saved threads as saved, never as complete', async () => {
  for (const state of ['updating', 'retrying'] as const) {
    const next = cursor(4, 'a');
    const { result, calls } = await run([
      page({ state, revision: 4, threads: [thread('a')], next }),
      page({ state, revision: 4, threads: [thread('b')] }),
    ], { knownRevision: 4 });
    assert.equal(calls.length, 2);
    assert.ok(result.status === 'saved');
    assert.equal(result.state, state);
    assert.deepEqual(result.threads, [thread('a'), thread('b')]);
  }
});

test('one page that was not current makes the whole roster saved', async () => {
  const next = cursor(4, 'a');
  for (const states of [['ready', 'updating'], ['updating', 'ready']] as const) {
    const { result } = await run([
      page({ state: states[0], revision: 4, threads: [thread('a')], next }),
      page({ state: states[1], revision: 4, threads: [thread('b')] }),
    ]);
    assert.ok(result.status === 'saved');
    assert.equal(result.state, 'updating');
  }
});

test('does not reread unchanged revisions when the caller supplies no cursor', async () => {
  const { result, calls } = await run([
    page({ state: 'unchanged', revision: 12 }),
  ], { knownRevision: 12 });

  assert.ok(result.status === 'unchanged');
  assert.equal(result.revision, 12);
  assert.equal(calls.length, 1);
});

test('a repeated continuation cannot publish a duplicated roster', async () => {
  const next = cursor(1, 'a');
  const { result, calls } = await run([
    page({ threads: [thread('old')], next }),
    page({ threads: [thread('old')], next }),
    page({ revision: 2, threads: [thread('clean')] }),
  ]);
  assert.ok(result.status === 'complete');
  assert.deepEqual(result.threads, [thread('clean')]);
  assert.equal(at(calls, 2).cursor, undefined);
});

test('unchanged is valid only for the revision supplied with the initial request', async () => {
  const next = cursor(2, 'b');
  for (const script of [
    [page({ state: 'unchanged', revision: 2 })],
    [page({ revision: 2, threads: [thread('old')], next }), page({ state: 'unchanged', revision: 1 })],
  ]) {
    const { result, calls } = await run([...script, page({ revision: 3, threads: [thread('clean')] })],
      { knownRevision: 1 });
    assert.ok(result.status === 'complete');
    assert.deepEqual(result.threads, [thread('clean')]);
    assert.equal(at(calls, -1).knownRevision, undefined);
  }
});

test('rejects an invalid revision on the first next cursor before sending it', async () => {
  const { result, calls } = await run([
    page({ revision: 2, next: cursor(1, 'stale') }),
    page({ revision: 3, threads: [thread('clean')] }),
  ]);
  assert.ok(result.status === 'complete');
  assert.deepEqual(result.threads, [thread('clean')]);
  assert.equal(at(calls, 1).cursor, undefined);
});

test('an interruption retries the same cursor without leaking thrown details', async () => {
  const next = cursor(1, 'a');
  const { result, calls, retries } = await run([
    page({ threads: [thread('a')], next }),
    () => { throw new Error('private transport detail'); },
    page({ threads: [thread('b')] }),
  ]);
  assert.ok(result.status === 'complete');
  assert.deepEqual(result.threads, [thread('a'), thread('b')]);
  assert.deepEqual(at(calls, 1), at(calls, 2));
  assert.doesNotMatch(JSON.stringify({ result, retries }), /private/);
});

test('an unconfirmed answer is asked again, and a later read asks T3 anew', async () => {
  const scope = 'confirms';
  const { result, calls } = await run([
    page({ state: 'updating', log: 'a', unconfirmed: true }),
    page({ state: 'updating', log: 'a', threads: [thread('1')], next: cursor(1, '1') }),
    page({ state: 'updating', log: 'a', unconfirmed: true }),
    page({ state: 'updating', log: 'a', threads: [thread('2')] }),
    page({ state: 'updating', log: 'a', removed: ['1'] }),
  ], { scope });
  assert.deepEqual(calls.map(({ continues, cursor, since }) => [continues, cursor?.afterKey, since?.revision]), [
    [undefined, undefined, undefined], [true, undefined, undefined], [true, '1', undefined], [true, '1', undefined],
    // Earlier pages were confirmed a while ago, so the last request starts over with T3.
    [undefined, undefined, 1],
  ]);
  assert.ok(result.status === 'saved');
  assert.deepEqual(result.threads, [thread('2')]);
  assert.equal(at((await run([page({ log: 'a' })], { scope })).calls, 0).continues, undefined);
});
