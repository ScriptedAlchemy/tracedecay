import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { FeatureProjectStorageCursor, FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Schema from 'effect/Schema';
import { heldAfter, rememberAnswer } from '../../src/heldRosters.ts';
import { heldRoster, readPages } from '../../src/readPages.ts';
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

test('honors the page cap and marks the result truncated', async () => {
  const script = Array.from({ length: 8 }, (_, index) => page({
    revision: 7,
    threads: [thread(`page-${index}`)],
    next: cursor(7, `key-${index}`),
    ...(index === 2 && { actorCount: 9 }),
  }));
  const { result, calls } = await run(script, { maxPages: 3 });
  assert.deepEqual(calls.map(input => input.countActors), [undefined, undefined, true]);
  assert.ok(result.status === 'complete');
  assert.equal(result.actorCount, 9);
  assert.equal(result.truncated, true);
  assert.equal(result.pages, 3);
  assert.equal(result.threads.length, 3);
  assert.equal(calls.length, 3);
});

test('uses the default 32-page cap', async () => {
  let calls = 0;
  const result = await readPages({
    signal: new AbortController().signal,
    readPage: async () => {
      calls += 1;
      return page({
        revision: 7,
        threads: [thread(`page-${calls}`)],
        next: cursor(7, `key-${calls}`),
      });
    },
  });

  assert.ok(result.status === 'complete');
  assert.equal(result.truncated, true);
  assert.equal(result.pages, 32);
  assert.equal(calls, 32);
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

const held = (name: string, count: number, { removed = [], pages = 1, restarted = false }: Partial<NonNullable<Page['held']>> = {}) =>
  ({ held: { name, count, removed, pages, restarted } });

test('a commit during a load keeps the threads that arrived, however often it happens', async () => {
  const next = (revision: number, id: string) => ({ revision, next: cursor(revision, id) });
  const { result, calls } = await run([
    page({ ...next(1, '1'), threads: [thread('1')], ...held('a', 1) }), pluginConflict(),
    page({ ...next(2, '2'), threads: [thread('2')], ...held('b', 2, { pages: 2 }) }), pluginConflict(),
    page({ ...next(3, '3'), threads: [thread('3')], ...held('c', 3, { pages: 3 }) }), pluginConflict(),
    page({ revision: 4, threads: [{ ...thread('4'), revision: 'newer' }], ...held('d', 3, { pages: 4, removed: ['2'] }) }),
  ], { held: heldRoster(), maxAttempts: 2 });
  assert.deepEqual(calls.map(call => [call.held, call.cursor?.afterKey, call.pages]), [
    ['', undefined, 32], ['a', '1', 31], ['a', undefined, 32], ['b', '2', 30], ['b', undefined, 32], ['c', '3', 29], ['c', undefined, 32]]);
  assert.ok(result.status === 'complete');
  assert.deepEqual(result.threads.map(row => row.threadId), ['1', '3', '4']);
});

test('conflicts that bring nothing new still end a read', async () => {
  const { result, calls } = await run([pluginConflict()], { held: heldRoster(), maxAttempts: 3 });
  assert.ok(result.status === 'failed' && result.kind === 'conflict');
  assert.equal(calls.length, 3);
});

test('a reader whose threads do not add up starts over', async () => {
  const roster = heldRoster();
  await run([page({ threads: [thread('1'), thread('2')], ...held('a', 2) })], { held: roster });
  const { result, calls } = await run([
    page({ revision: 2, threads: [thread('3')], ...held('b', 2) }),
    page({ revision: 2, threads: [thread('1'), thread('3')], ...held('c', 2) }),
  ], { held: roster });
  assert.deepEqual(calls.map(call => call.held), ['a', '']);
  assert.ok(result.status === 'complete');
  assert.deepEqual(result.threads, [thread('1'), thread('3')]);
});

test('a refusal, a server that forgot and ten minutes each drop what is held', async () => {
  const roster = heldRoster();
  const load = () => run([page({ threads: [thread('1')], ...held('a', 1) })], { held: roster });
  await load();
  const again = await run([page({ threads: [thread('2')], ...held('b', 1, { restarted: true }) })], { held: roster });
  assert.ok(again.result.status === 'complete');
  assert.deepEqual(again.result.threads, [thread('2')]);
  await run([denied()], { held: roster });
  assert.deepEqual([roster.name, roster.threads.size], ['', 0]);
  await load();
  roster.since -= 11 * 60_000;
  assert.equal(at((await load()).calls, 0).held, '');
});

test('a worker with nothing to serve yet leaves what is held alone', async () => {
  const roster = heldRoster();
  await run([page({ threads: [thread('1')], ...held('a', 1) })], { held: roster });
  assert.deepEqual((await run([page({ state: 'updating' })], { held: roster })).result, { status: 'busy', state: 'updating' });
  assert.deepEqual([roster.name, roster.threads.size], ['a', 1]);
});

test('an answer belongs to one project and lasts while somebody asks for it', () => {
  const kept = rememberAnswer('project', new Map([['1', 'digest']]));
  assert.equal(heldAfter('other', kept), undefined);
  for (let i = 0; i < 100; i++) {
    rememberAnswer('project', new Map());
    assert.equal(heldAfter('project', kept)?.size, 1);
  }
  for (let i = 0; i < 100; i++) rememberAnswer('project', new Map());
  assert.equal(heldAfter('project', kept), undefined);
  assert.equal(heldAfter('project', '')?.size, 0);
});

test('a fresh pass after eviction can revisit the same cursor without inheriting a saved status', async () => {
  const { result, calls } = await run([
    page({ state: 'updating', threads: [thread('old')], next: cursor(1, 'a'), ...held('a', 1) }),
    page({ revision: 2, threads: [thread('new')], next: cursor(2, 'a'), ...held('b', 1, { restarted: true }) }),
    page({ revision: 2, threads: [thread('last')], ...held('c', 2) }),
  ], { held: heldRoster() });
  assert.ok(result.status === 'complete');
  assert.deepEqual(result.threads, [thread('last'), thread('new')]);
  assert.deepEqual(calls.map(input => input.held), ['', 'a', 'b']);
  assert.equal(result.pages, 2);
});

test('repeated evictions with changing first pages still end the read', async () => {
  const { result, calls } = await run([
    ...Array.from({ length: 12 }, (_, i) => page({
      revision: i + 1, next: cursor(i + 1, String(i)), threads: [thread(String(i))],
      ...held(String(i), 1, { restarted: i > 0 }),
    })),
    denied(),
  ], { held: heldRoster(), maxAttempts: 3 });
  assert.ok(result.status === 'failed' && result.kind === 'conflict' && result.retryable);
  assert.ok(calls.length <= 4);
});
