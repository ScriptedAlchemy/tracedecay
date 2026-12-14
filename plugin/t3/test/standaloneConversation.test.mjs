import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import { standaloneConversation } from '../standalone.mjs';
import { conversationHistory } from '../src/standaloneHistory.ts';
import { installStandalone, runCli } from './standalonePortable.test.mjs';

const session = { provider: 'local', sessionId: 'design' };
const run = { ...session, runId: 'exchange-1' };
const record = { ...run, operation: 'record', revision: null, messages: [
  { id: 'request', role: 'user', text: 'Why?' },
  { id: 'answer', role: 'assistant', text: '🧪 Keep the export stable.' },
] };
const publish = { ...run, operation: 'publish', summary: 'Maintain the stable export.' };
const recall = { ...session, operation: 'recall', query: 'STABLE export' };

async function fixture(t) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-conversation-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'checkout');
  const history = join(scratch, 'history.sqlite');
  const init = () => execFileSync('git', ['init', '-q', '--template=', root], {
    env: { PATH: process.env.PATH, HOME: scratch, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  init();
  return { root, history, scratch, init, call: request => standaloneConversation({ root, history, request }) };
}

test('fresh portable processes plan, publish, recall, expand and retract one authorized exchange', async t => {
  const { root, history, scratch, init } = await fixture(t);
  const installed = await installStandalone(scratch, { withAddon: false });
  const cli = (label, request, status = 0) => runCli(installed, scratch, label,
    [root, '--history', history, '--conversation'], { input: JSON.stringify(request), status });
  assert.deepEqual(cli('oversized', { ...record, extra: 'x'.repeat(65_536) }, 1), { state: 'invalid-input' });
  assert.deepEqual(cli('missing', recall, 1), { state: 'unavailable' });
  assert.equal(existsSync(history), false);
  const saved = cli('record', record);
  const raw = cli('message-recall', { ...recall, target: 'messages' });
  assert.deepEqual(raw.hits[0].sources, saved.sources);
  assert.equal(raw.hits[0].text, undefined);
  const plan = cli('plan', { ...run, operation: 'plan' });
  assert.deepEqual(plan.leaves, [{ start: 0, end: 2 }]);
  assert.deepEqual(plan.sources, saved.sources);
  assert.equal(plan.revision, saved.revision);
  const publication = cli('publish', { ...publish, revision: saved.revision });
  assert.notEqual(publication.revision, saved.revision);
  const { hits, coverage } = cli('recall', recall);
  assert.deepEqual(coverage, { runs: 1, more: false });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].text, publish.summary);
  assert.equal(hits[0].revision, publication.revision);
  assert.deepEqual(hits[0].sources, publication.sources);
  assert.deepEqual(cli('handoff', { ...session, operation: 'handoff' }).offers[0].sources, publication.sources);

  const expand = { ...run, operation: 'expand', revision: hits[0].revision, budget: 5 };
  const first = cli('expand', expand);
  assert.deepEqual(first.sources, [{ ref: publication.sources[0], text: record.messages[0].text }]);
  assert.equal(first.nextOffset, 1);
  assert.equal(first.nextTextOffset, 0);
  const next = cli('next', { ...expand, offset: first.nextOffset, textOffset: first.nextTextOffset, budget: 100 });
  assert.deepEqual(next.sources, [{ ref: publication.sources[1], text: record.messages[1].text }]);
  assert.equal(next.nextOffset, null);
  assert.deepEqual(cli('invalid-cursor', { ...expand, offset: 1, textOffset: 1 }, 1), { state: 'invalid-cursor' });
  assert.deepEqual(cli('foreign', { ...expand, sessionId: 'foreign' }, 1), { state: 'denied' });
  assert.deepEqual(cli('provider', { ...expand, provider: 'other' }, 1), { state: 'denied' });

  const original = join(scratch, 'original');
  await rename(root, original);
  init();
  assert.deepEqual(cli('replacement', expand, 1), { state: 'denied' });
  await rename(root, join(scratch, 'replacement'));
  await rename(original, root);
  const edit = cli('edit', { ...record, revision: publication.revision, messages: [record.messages[0]] });
  assert.deepEqual(cli('stale', expand, 1), { state: 'stale' });
  assert.deepEqual(cli('late', { ...publish, revision: saved.revision }, 1), { state: 'stale' });
  assert.deepEqual(cli('edited-recall', recall).hits, []);
  assert.deepEqual(cli('edited-handoff', { ...session, operation: 'handoff' }).offers, []);
  const revised = cli('republish', { ...publish, revision: edit.revision });
  assert.equal(cli('redact', { ...run, operation: 'redact', revision: revised.revision }).redacted, true);
  assert.deepEqual(cli('replay', record, 1), { state: 'stale' });
  assert.deepEqual(cli('after-redaction', { ...expand, revision: revised.revision }, 1), { state: 'stale' });
  assert.deepEqual(cli('no-summary', recall, 1), { state: 'unavailable' });
});

test('identical run and message IDs stay isolated across sessions and bounded handoffs', async t => {
  const { call } = await fixture(t);
  for (const [runId, sessionId, summary] of [
    [run.runId, run.sessionId, 'stable export'], ['second', run.sessionId, 'stable export export'],
    [run.runId, 'other', 'foreign stable export'],
  ]) {
    const { revision } = await call({ ...record, runId, sessionId });
    await call({ ...publish, runId, sessionId, revision, summary });
  }
  const local = await call({ ...recall, limit: 1 });
  assert.equal(local.moreMatches, true);
  assert.equal(local.hits[0].id, 'second');
  assert.deepEqual((await call({ ...recall, sessionId: 'other' })).hits.map(hit => hit.text),
    ['foreign stable export']);
  const handoff = await call({ ...session, operation: 'handoff', limit: 1 });
  assert.equal(handoff.moreOffers, true);
  assert.deepEqual(handoff.offers.map(row => row.id), ['second']);
  assert.deepEqual(handoff.offers[0].sources.map(source => source.id), ['request', 'answer']);
});

test('invalid evidence, missing history and conflicting publishers fail closed', async t => {
  const { call, history } = await fixture(t);
  for (const request of [
    { ...record, messages: [...record.messages, record.messages[0]] },
    { ...record, messages: [{ ...record.messages[0], role: 'reasoning' }] },
    { ...record, privateText: 'excluded' }, { ...record, runId: 'x\0y' },
  ]) await assert.rejects(call(request), { reason: 'invalid-input' });
  assert.equal(existsSync(history), false);
  await assert.rejects(call({ ...publish, revision: 'a'.repeat(64) }), { reason: 'unavailable' });
  assert.equal(existsSync(history), false);
  const { revision } = await call(record);
  const results = await Promise.allSettled(['first', 'second'].map(summary => call({ ...publish, revision, summary })));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.ok(['conflict', 'stale'].includes(results.find(result => result.status === 'rejected').reason.reason));
  const db = new DatabaseSync(history);
  try {
    db.exec("UPDATE tracedecay_exchanges SET record=json_set(record, '$.messages[0].text', 'replacement')");
    await assert.rejects(call(recall), { reason: 'invalid-record' });
    await assert.rejects(call({ ...session, operation: 'handoff' }), { reason: 'invalid-record' });
  } finally {
    db.close();
  }
});

test('interrupting an uncommitted publication releases the writer and retains the prior exchange', async t => {
  const { history } = await fixture(t);
  const execute = (request, checkout = Effect.succeed('checkout'), signal) =>
    Effect.runPromise(Effect.scoped(conversationHistory(history, request, checkout)), { signal });
  const saved = await execute(record);
  const pending = { ...publish, revision: saved.revision };
  const controller = new AbortController();
  const writing = await Effect.runPromise(Deferred.make());
  let checks = 0;
  const checkout = Effect.gen(function* () {
    if (++checks === 2) {
      yield* Deferred.succeed(writing, undefined);
      yield* Effect.never;
    }
    return 'checkout';
  });
  const interrupted = execute(pending, checkout, controller.signal);
  await Effect.runPromise(Deferred.await(writing));
  assert.deepEqual((await execute(recall)).hits, []);
  await assert.rejects(execute(pending), { reason: 'conflict' });
  controller.abort();
  await assert.rejects(interrupted, /interrupt/i);
  assert.deepEqual((await execute(recall)).hits, []);
  const published = await execute(pending);
  assert.equal((await execute(recall)).hits[0].revision, published.revision);
});

test('a redaction during recall invalidates the in-flight response', async t => {
  const { history } = await fixture(t);
  const checkout = Effect.succeed('checkout');
  const execute = request => Effect.scoped(conversationHistory(history, request, checkout));
  const saved = await Effect.runPromise(execute(record));
  const { revision } = await Effect.runPromise(execute({ ...publish, revision: saved.revision }));
  let checks = 0;
  const recheck = Effect.gen(function* () {
    if (++checks === 2) yield* execute({ ...run, operation: 'redact', revision });
    return 'checkout';
  });
  await assert.rejects(Effect.runPromise(Effect.scoped(conversationHistory(history, recall, recheck))), { reason: 'stale' });
});
