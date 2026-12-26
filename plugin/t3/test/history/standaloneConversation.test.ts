import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from '@rstest/core';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import { standaloneConversation } from '../../standalone.mjs';
import { conversationHistory } from '../../src/standaloneHistory.ts';
import { installStandalone, runCli } from '../standaloneFixture.mjs';

type ConversationResult = Effect.Success<ReturnType<typeof conversationHistory>>;
type ResultWith<Key extends PropertyKey> = Extract<ConversationResult, Record<Key, unknown>>;
type Consent = Pick<ResultWith<'consentRevision'>, 'consentRevision' | 'cursor'>;
type Results = {
  'capture-grant': Consent;
  record: ResultWith<'cursor'> & ResultWith<'sources'>;
  publish: ResultWith<'sources'>;
  recall: ResultWith<'hits'>;
  plan: ResultWith<'leaves'>;
  handoff: ResultWith<'offers'>;
  expand: ResultWith<'nextOffset'>;
  redact: ResultWith<'redacted'>;
  export: ResultWith<'archive'>;
  import: ResultWith<'inserted'>;
};
type Request = { operation: string };
type Response<R extends Request> = R['operation'] extends keyof Results ? Results[R['operation']] : unknown;
type Message = { id: string; role: string; text: string };

const session = { provider: 'local', sessionId: 'design' };
const run = { ...session, runId: 'exchange-1' };
const record = { ...run, operation: 'record', revision: null, messages: [
  { id: 'request', role: 'user', text: 'Why?' },
  { id: 'answer', role: 'assistant', text: '🧪 Keep the export stable.' },
] as const } as const;
const publish = { ...run, operation: 'publish', summary: 'Maintain the stable export.' } as const;
const recall = { ...session, operation: 'recall', query: 'STABLE export' } as const;
const grant = { ...session, operation: 'capture-grant' } as const;
const capture = (consent: Consent, request: typeof run & { operation: string; revision: string | null; messages: readonly Message[] } = record) => ({
  ...request, operation: 'record' as const, consentRevision: consent.consentRevision, cursor: consent.cursor,
});

async function fixture(t: TestContext) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-conversation-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'checkout');
  const history = join(scratch, 'history.sqlite');
  const init = () => execFileSync('git', ['init', '-q', '--template=', root], {
    env: { PATH: process.env.PATH, HOME: scratch, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  init();
  return { root, history, scratch, init, call: <const R extends Request>(request: R) =>
    invoke(root, history, request) };
}

function invoke<const R extends Request>(root: string, history: string, request: R): Promise<Response<R>> {
  assert.ok(standaloneConversation);
  return standaloneConversation({ root, history, request }) as Promise<Response<R>>;
}

test('fresh portable processes plan, publish, recall, expand and retract one authorized exchange', async t => {
  const { root, history, scratch, init } = await fixture(t);
  const installed = await installStandalone(scratch, { withAddon: false });
  const cli = <const R extends Request>(label: string, request: R, status = 0): Response<R> => runCli(installed, scratch, label,
    [root, '--history', history, '--conversation'], { input: JSON.stringify(request), status });
  assert.deepEqual(cli('oversized', { ...record, extra: 'x'.repeat(262_144) }, 1), { state: 'invalid-input' });
  assert.deepEqual(cli('missing', recall, 1), { state: 'unavailable' });
  assert.deepEqual(runCli(installed, scratch, 'missing-decision-read', [root, 'lib.rs', '--history', history]).decisions, []);
  assert.equal(existsSync(history), false);
  const consent = cli('capture-grant', grant);
  const saved = cli('record', capture(consent));
  const raw = cli('message-recall', { ...recall, target: 'messages' });
  assert.deepEqual(raw.hits[0]!.sources, saved.sources);
  assert.equal(raw.hits[0]!.text, undefined);
  const plan = cli('plan', { ...run, operation: 'plan' });
  assert.deepEqual(plan.leaves, [{ start: 0, end: 2 }]);
  assert.deepEqual(plan.sources, saved.sources);
  assert.equal(plan.revision, saved.revision);
  const publication = cli('publish', { ...publish, revision: saved.revision });
  assert.notEqual(publication.revision, saved.revision);
  const { hits, coverage } = cli('recall', recall);
  assert.deepEqual(coverage, { runs: 1, more: false });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.text, publish.summary);
  assert.equal(hits[0]!.revision, publication.revision);
  assert.deepEqual(hits[0]!.sources, publication.sources);
  assert.deepEqual(cli('handoff', { ...session, operation: 'handoff' }).offers[0]!.sources, publication.sources);

  const expand = { ...run, operation: 'expand', revision: hits[0]!.revision, budget: 5 } as const;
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
  const edit = cli('edit', capture({ ...consent, cursor: saved.cursor }, {
    ...record, revision: publication.revision, messages: [record.messages[0]],
  }));
  assert.deepEqual(cli('stale', expand, 1), { state: 'stale' });
  assert.deepEqual(cli('late', { ...publish, revision: saved.revision }, 1), { state: 'stale' });
  assert.deepEqual(cli('edited-recall', recall).hits, []);
  assert.deepEqual(cli('edited-handoff', { ...session, operation: 'handoff' }).offers, []);
  const revised = cli('republish', { ...publish, revision: edit.revision });
  assert.equal(cli('redact', { ...run, operation: 'redact', revision: revised.revision }).redacted, true);
  assert.deepEqual(cli('replay', capture({ ...consent, cursor: edit.cursor }), 1), { state: 'stale' });
  assert.deepEqual(cli('after-redaction', { ...expand, revision: revised.revision }, 1), { state: 'stale' });
  assert.deepEqual(cli('no-summary', recall, 1), { state: 'unavailable' });
});

test('identical run and message IDs stay isolated across sessions and bounded handoffs', async t => {
  const { call } = await fixture(t);
  const grants = new Map<string, Consent>();
  for (const [runId, sessionId, summary] of [
    [run.runId, run.sessionId, 'stable export'], ['second', run.sessionId, 'stable export export'],
    [run.runId, 'other', 'foreign stable export'],
  ] as const) {
    const consent = grants.get(sessionId) ?? await call({ ...grant, sessionId });
    const { revision, cursor } = await call(capture(consent, { ...record, runId, sessionId }));
    grants.set(sessionId, { ...consent, cursor });
    await call({ ...publish, runId, sessionId, revision, summary });
  }
  const local = await call({ ...recall, limit: 1 });
  assert.equal(local.moreMatches, true);
  assert.equal(local.hits[0]!.id, 'second');
  assert.deepEqual((await call({ ...recall, sessionId: 'other' })).hits.map(hit => hit.text),
    ['foreign stable export']);
  const handoff = await call({ ...session, operation: 'handoff', limit: 1 });
  assert.equal(handoff.moreOffers, true);
  assert.deepEqual(handoff.offers.map(row => row.id), ['second']);
  assert.deepEqual(handoff.offers[0]!.sources.map(source => source.id), ['request', 'answer']);
});

test('invalid evidence, missing history and conflicting publishers fail closed', async t => {
  const { call, history } = await fixture(t);
  for (const request of [
    { ...record, messages: [...record.messages, record.messages[0]] },
    { ...record, messages: [{ ...record.messages[0], role: 'reasoning' }] },
    { ...record, privateText: 'excluded' }, { ...record, runId: 'x\0y' },
  ]) await assert.rejects(call(capture({ consentRevision: 'a'.repeat(64), cursor: 0 }, request)), { reason: 'invalid-input' });
  assert.equal(existsSync(history), false);
  await assert.rejects(call({ ...publish, revision: 'a'.repeat(64) }), { reason: 'unavailable' });
  assert.equal(existsSync(history), false);
  const { revision } = await call(capture(await call(grant)));
  const results = await Promise.allSettled(['first', 'second'].map(summary => call({ ...publish, revision, summary })));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = results.find(result => result.status === 'rejected');
  assert.ok(rejected && ['conflict', 'stale'].includes(rejected.reason.reason));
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
  const execute = <const R extends Request>(request: R, checkout = Effect.succeed('checkout'), signal?: AbortSignal) =>
    Effect.runPromise(Effect.scoped(conversationHistory(history, request, checkout)), signal && { signal }) as Promise<Response<R>>;
  const saved = await execute(capture(await execute(grant)));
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
  assert.equal((await execute(recall)).hits[0]!.revision, published.revision);
});

test('a redaction during recall invalidates the in-flight response', async t => {
  const { history } = await fixture(t);
  const checkout = Effect.succeed('checkout');
  const execute = <const R extends Request>(request: R) =>
    Effect.scoped(conversationHistory(history, request, checkout)) as Effect.Effect<Response<R>, unknown>;
  const consent = await Effect.runPromise(execute(grant));
  const saved = await Effect.runPromise(execute(capture(consent)));
  const { revision } = await Effect.runPromise(execute({ ...publish, revision: saved.revision }));
  let checks = 0;
  const recheck = Effect.gen(function* () {
    if (++checks === 2) yield* execute({ ...run, operation: 'redact', revision });
    return 'checkout';
  });
  await assert.rejects(Effect.runPromise(Effect.scoped(conversationHistory(history, recall, recheck))), { reason: 'stale' });
});

test('export pages fit import, preserve provenance and never restore erased exchanges', async t => {
  const { root, call, history, scratch } = await fixture(t);
  const consent = await call(grant);
  let cursor = consent.cursor;
  const marker = 'erase-this-unique-marker';
  for (let i = 0; i < 12; i++) {
    const saved = await call(capture({ ...consent, cursor }, {
      ...record, runId: String(i), messages: [{ id: 'question', role: 'user', text: (i === 0 ? marker : 'x').repeat(i === 0 ? 800 : 24_000) }],
    }));
    cursor = saved.cursor;
  }
  assert.ok((await readFile(history)).includes(Buffer.from(marker)));
  const exportRequest = { ...session, operation: 'export' } as const;
  const imported = join(scratch, 'imported.sqlite');
  const receive = <const R extends Request>(request: R) => invoke(root, imported, request);
  const first = await call(exportRequest);
  assert.ok(first.nextAfter !== null);
  const load = (page: Results['export']) => receive({ ...session, operation: 'import', archive: page.archive });
  const counts = await load(first);
  assert.equal(counts.inserted, first.archive.entries.length);
  assert.equal((await load(first)).unchanged, first.archive.entries.length);
  assert.deepEqual(await receive({ ...session, operation: 'capture-status' }), { state: 'disabled', cursor: 0 });
  assert.deepEqual((await receive(exportRequest)).archive, first.archive);
  assert.equal((await call({ ...exportRequest, after: first.nextAfter })).nextAfter, null);
  await assert.rejects(receive({ ...session, sessionId: 'other', operation: 'import', archive: first.archive }), { reason: 'denied' });
  assert.deepEqual(await call({ ...session, operation: 'erase' }), { erased: 12 });
  assert.deepEqual(await call({ ...session, operation: 'capture-status' }), { state: 'disabled', cursor });
  assert.equal((await readFile(history)).includes(Buffer.from(marker)), false);
  const erased = await call(exportRequest);
  assert.equal(erased.archive.entries.length, 12);
  assert.ok(erased.archive.entries.every(entry => entry.record === null));
  assert.equal((await load(erased)).tombstoned, first.archive.entries.length);
  assert.equal((await load(first)).suppressed, first.archive.entries.length);
  await assert.rejects(call(capture({ ...consent, cursor }, { ...record, runId: 'after-erase' })), { reason: 'denied' });
});

test('an absent or malformed capture ledger leaves recorded data accessible for export', async t => {
  const { call, history } = await fixture(t);
  const consent = await call(grant);
  const saved = await call(capture(consent));
  const db = new DatabaseSync(history);
  try {
    db.exec('DROP TABLE tracedecay_capture');
    await assert.rejects(call(grant), { reason: 'unavailable' });
    await assert.rejects(call({ ...session, operation: 'capture-status' }), { reason: 'unavailable' });
    db.exec('CREATE TABLE tracedecay_capture (scope TEXT PRIMARY KEY, revision TEXT, cursor INTEGER)');
    await assert.rejects(call(capture({ ...consent, cursor: saved.cursor }, { ...record, runId: 'next' })),
      { reason: 'invalid-record' });
    await assert.rejects(call({ ...session, operation: 'capture-revoke' }), { reason: 'invalid-record' });
    const { archive } = await call({ ...session, operation: 'export' });
    assert.deepEqual(archive.entries.map(row => row.revision), [saved.revision]);
  } finally {
    db.close();
  }
});
