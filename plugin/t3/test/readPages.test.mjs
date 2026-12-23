import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readPages } from '../src/readPages.ts';

const thread = (id) => ({ threadId: id });

function page({ revision = 1, threads = [], next = null, state = 'ready' }) {
  return { ok: true, value: { revision, state, threads, next } };
}

function pluginConflict() {
  return {
    ok: false,
    code: 'plugin-error',
    retryable: false,
    pluginError: { _tag: 'FeatureProjectStorageError', reason: 'conflict' },
  };
}

function denied() {
  return { ok: false, code: 'forbidden', retryable: false };
}

function terminal() {
  return {
    ok: false,
    code: 'plugin-error',
    retryable: false,
    pluginError: { reason: 'invalid-record' },
  };
}

async function run(script, options = {}) {
  const calls = [];
  const retries = [];
  let index = 0;
  const controller = new AbortController();
  const wait = async (delayMs, signal) => {
    retries.push({ delayMs });
    return !signal.aborted;
  };
  const result = await readPages({
    signal: controller.signal,
    retryDelayMs: 10,
    wait,
    onRetry: (info) => retries.push(info),
    ...options,
    readPage: async (input, signal) => {
      calls.push({ ...input, aborted: signal.aborted });
      const item = script[Math.min(index, script.length - 1)];
      index += 1;
      return typeof item === 'function' ? item(input, calls.length) : item;
    },
  });
  return { result, calls, retries, controller };
}

test('restarts from page zero after a conflict and never mixes revisions', async () => {
  const firstCursor = { revision: 1, afterKey: 'a' };
  const secondCursor = { revision: 2, afterKey: 'b' };
  const { result, calls } = await run([
    page({ revision: 1, threads: [thread('old-1')], next: firstCursor }),
    pluginConflict(),
    page({ revision: 2, threads: [thread('new-1')], next: secondCursor }),
    page({ revision: 2, threads: [thread('new-2')], next: null }),
  ], { maxAttempts: 4 });

  assert.equal(result.status, 'complete');
  assert.deepEqual(result.threads, [thread('new-1'), thread('new-2')]);
  assert.equal(result.revision, 2);
  assert.equal(result.attempts, 2);
  assert.deepEqual(calls.map((call) => call.cursor?.afterKey ?? null), [
    null, 'a', null, 'b',
  ]);
  assert.equal(calls[2].knownRevision, undefined);
});

test('carries the replay window from the settled revision only', async () => {
  const lastReplayGap = { afterSequence: 8, throughSequence: 15 };
  const lost = page({ revision: 1, next: { revision: 1, afterKey: 'old' } });
  lost.value.lastReplayGap = { afterSequence: 1, throughSequence: 5 };
  const fresh = page({ revision: 2 });
  fresh.value.lastReplayGap = lastReplayGap;
  assert.deepEqual((await run([lost, pluginConflict(), fresh])).result.lastReplayGap, lastReplayGap);
  assert.equal((await run([lost, pluginConflict(), page({ revision: 2 })])).result.lastReplayGap, undefined);
});

test('detects a response that changes revision without a transport conflict', async () => {
  const { result, calls } = await run([
    page({ revision: 1, threads: [thread('old')], next: { revision: 1 } }),
    page({ revision: 2, threads: [thread('mixed')], next: null }),
    page({ revision: 3, threads: [thread('clean')], next: null }),
  ]);

  assert.equal(result.status, 'complete');
  assert.deepEqual(result.threads, [thread('clean')]);
  assert.equal(result.revision, 3);
  assert.equal(result.attempts, 2);
  assert.equal(calls.length, 3);
});

test('rejects a cursor carrying an older revision than its response', async () => {
  const { result, calls } = await run([
    page({ revision: 1, threads: [thread('old')], next: { revision: 1, afterKey: 'a' } }),
    page({ revision: 2, threads: [thread('mixed')], next: { revision: 2, afterKey: 'b' } }),
    page({ revision: 3, threads: [thread('clean')], next: null }),
  ]);

  assert.equal(result.status, 'complete');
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

  assert.equal(result.status, 'failed');
  assert.equal(result.kind, 'conflict');
  assert.equal(result.attempts, 3);
  assert.equal(calls.length, 3);
  assert.equal(retries.filter((entry) => entry.kind === 'conflict').length, 2);
});

test('bounds repeated conflicts that arrive after populated pages', async () => {
  const firstCursor = { revision: 1, afterKey: 'old' };
  const secondCursor = { revision: 2, afterKey: 'new' };
  const { result, calls } = await run([
    page({ revision: 1, threads: [thread('old')], next: firstCursor }),
    pluginConflict(),
    page({ revision: 2, threads: [thread('new')], next: secondCursor }),
    pluginConflict(),
    pluginConflict(),
  ], { maxAttempts: 3 });

  assert.equal(result.status, 'failed');
  assert.equal(result.kind, 'conflict');
  assert.equal(result.attempts, 3);
  assert.deepEqual(calls.map((call) => call.cursor?.afterKey ?? null), [
    null, 'old', null, 'new', null,
  ]);
});

test('retries transient failures after a delay and does not classify them as terminal', async () => {
  const transient = { ok: false, code: 'unavailable', retryable: true };
  const { result, calls, retries } = await run([
    transient, transient, page({ revision: 4, threads: [thread('ok')], next: null }),
  ]);

  assert.equal(result.status, 'complete');
  assert.equal(result.revision, 4);
  assert.equal(result.threads.length, 1);
  assert.equal(calls.length, 3);
  assert.deepEqual(retries.filter((entry) => entry.kind === 'transient').map((entry) => entry.delayMs), [10, 20]);
});

test('stops transient retries at the bound as retryable', async () => {
  const transient = { ok: false, code: 'storage', retryable: true };
  const { result, calls } = await run([transient], { maxTransientRetries: 1 });

  assert.equal(result.status, 'failed');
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

  assert.equal(result.status, 'cancelled');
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
  assert.equal(result.status, 'cancelled');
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

  assert.equal(result.status, 'cancelled');
});

test('treats denial and terminal plugin errors as terminal', async () => {
  const deniedRun = await run([denied()]);
  assert.equal(deniedRun.result.status, 'failed');
  assert.equal(deniedRun.result.kind, 'denied');
  assert.equal(deniedRun.result.retryable, false);

  const terminalRun = await run([terminal()]);
  assert.equal(terminalRun.result.status, 'failed');
  assert.equal(terminalRun.result.kind, 'terminal');
  assert.equal(terminalRun.result.retryable, false);
});

test('honors the page cap and marks the result truncated', async () => {
  const script = Array.from({ length: 8 }, (_, index) => page({
    revision: 7,
    threads: [thread(`page-${index}`)],
    next: { revision: 7, afterKey: `key-${index}` },
  }));
  script[2].value.actorCount = 9;
  const { result, calls } = await run(script, { maxPages: 3 });
  assert.deepEqual(calls.map(input => input.countActors), [undefined, undefined, true]);
  assert.equal(result.actorCount, 9);

  assert.equal(result.status, 'complete');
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
        next: { revision: 7, afterKey: `key-${calls}` },
      });
    },
  });

  assert.equal(result.status, 'complete');
  assert.equal(result.truncated, true);
  assert.equal(result.pages, 32);
  assert.equal(calls, 32);
});

test('passes knownRevision only to the first initial request', async () => {
  const { result, calls } = await run([
    page({ revision: 9, threads: [thread('a')], next: null }),
  ], { knownRevision: 9 });

  assert.equal(result.status, 'complete');
  assert.equal(calls[0].knownRevision, 9);
});

test('does not send knownRevision on cursor continuation requests', async () => {
  const { calls } = await run([
    page({ revision: 9, threads: [thread('a')], next: { revision: 9, afterKey: 'a' } }),
    page({ revision: 9, threads: [thread('b')], next: null }),
  ], { knownRevision: 9 });

  assert.equal(calls[0].knownRevision, 9);
  assert.equal(calls[1].knownRevision, undefined);
  assert.equal(calls[1].cursor.afterKey, 'a');
});

test('maps updating and retrying states without treating them as complete', async () => {
  const updating = await run([page({ state: 'updating', revision: 1 })]);
  assert.deepEqual(updating.result, { status: 'busy', state: 'updating' });

  const retrying = await run([page({ state: 'retrying', revision: 1 })]);
  assert.deepEqual(retrying.result, { status: 'busy', state: 'retrying' });
});

test('returns saved threads as saved, never as complete', async () => {
  for (const state of ['updating', 'retrying']) {
    const next = { revision: 4, afterKey: 'a' };
    const { result, calls } = await run([
      page({ state, revision: 4, threads: [thread('a')], next }),
      page({ state, revision: 4, threads: [thread('b')] }),
    ], { knownRevision: 4 });
    assert.equal(calls.length, 2);
    assert.equal(result.status, 'saved');
    assert.equal(result.state, state);
    assert.deepEqual(result.threads, [thread('a'), thread('b')]);
  }
});

test('one page that was not current makes the whole roster saved', async () => {
  const next = { revision: 4, afterKey: 'a' };
  for (const states of [['ready', 'updating'], ['updating', 'ready']]) {
    const { result } = await run([
      page({ state: states[0], revision: 4, threads: [thread('a')], next }),
      page({ state: states[1], revision: 4, threads: [thread('b')] }),
    ]);
    assert.equal(result.status, 'saved');
    assert.equal(result.state, 'updating');
  }
});

test('does not reread unchanged revisions when the caller supplies no cursor', async () => {
  const { result, calls } = await run([
    page({ state: 'unchanged', revision: 12 }),
  ], { knownRevision: 12 });

  assert.equal(result.status, 'unchanged');
  assert.equal(result.revision, 12);
  assert.equal(calls.length, 1);
});

test('a repeated continuation cannot publish a duplicated roster', async () => {
  const next = { revision: 1, afterKey: 'a' };
  const { result, calls } = await run([
    page({ threads: [thread('old')], next }),
    page({ threads: [thread('old')], next }),
    page({ revision: 2, threads: [thread('clean')] }),
  ]);
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.threads, [thread('clean')]);
  assert.equal(calls[2].cursor, undefined);
});

test('unchanged is valid only for the revision supplied with the initial request', async () => {
  const next = { revision: 2, afterKey: 'b' };
  for (const script of [
    [page({ state: 'unchanged', revision: 2 })],
    [page({ revision: 2, threads: [thread('old')], next }), page({ state: 'unchanged', revision: 1 })],
  ]) {
    const { result, calls } = await run([...script, page({ revision: 3, threads: [thread('clean')] })],
      { knownRevision: 1 });
    assert.equal(result.status, 'complete');
    assert.deepEqual(result.threads, [thread('clean')]);
    assert.equal(calls.at(-1).knownRevision, undefined);
  }
});

test('rejects an invalid revision on the first next cursor before sending it', async () => {
  const { result, calls } = await run([
    page({ revision: 2, next: { revision: 1, afterKey: 'stale' } }),
    page({ revision: 3, threads: [thread('clean')] }),
  ]);
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.threads, [thread('clean')]);
  assert.equal(calls[1].cursor, undefined);
});

test('an interruption retries the same cursor without leaking thrown details', async () => {
  const cursor = { revision: 1, afterKey: 'a' };
  const { result, calls, retries } = await run([
    page({ threads: [thread('a')], next: cursor }),
    () => { throw new Error('private transport detail'); },
    page({ threads: [thread('b')] }),
  ]);
  assert.deepEqual(result.threads, [thread('a'), thread('b')]);
  assert.deepEqual(calls[1], calls[2]);
  assert.doesNotMatch(JSON.stringify({ result, retries }), /private/);
});
