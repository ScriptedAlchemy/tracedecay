import assert from 'node:assert/strict';
import { jsonDigest } from '../../src/core/digest.ts';
import { historyReply } from '../historyReply.ts';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { rs, test, type TestContext } from '@rstest/core';
import type * as Scope from 'effect/Scope';
import * as Effect from 'effect/Effect';
import { captureHook } from '../../src/core/providerHook.ts';
import { checkoutIdentity } from '../../src/core/standaloneIdentity.ts';
import { captureHistory, conversationHistory } from '../../src/standaloneHistory.ts';

// Every value is synthetic. Joining the parts keeps scanners off this file.
const texts = ['Use password=482913 with postgres://app:hunter-2@db.example.test/main.',
  '🔑' + ['sk-', 'proj4Zt9QmX2vLb7RwKc8NdYpHs3JfGa6Te1'].join('') + '🪴é',
  '{"client_secret": "plain-words-here"}\nDB_PASSWORD=hunter-2'];

async function fixture(t: TestContext) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-credentials-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'checkout');
  const history = join(scratch, 'history.sqlite');
  execFileSync('git', ['init', '-q', '--template=', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const { checkoutId } = await Effect.runPromise(checkoutIdentity(root));
  const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));
  const request = (input: unknown, file = history) => run(conversationHistory(file, input, Effect.succeed(checkoutId)));
  const hook = (provider: string, event: unknown) => run(captureHook(root, history, provider, Buffer.from(JSON.stringify(event))));
  // Includes any journal or WAL beside the history.
  const stored = async () => Buffer.concat(await Promise.all((await readdir(scratch))
    .filter(name => name.includes('.sqlite')).map(name => readFile(join(scratch, name)))));
  return { scratch, root, history, checkoutId, request, hook, stored };
}

test('messages and summaries are kept, recalled, handed off and exported as written', async t => {
  const { root, request, hook } = await fixture(t);
  const deliver: Record<string, (id: string, text: string) => object> = {
    codex: (id, prompt) => ({ session_id: 'verbatim', cwd: root, hook_event_name: 'UserPromptSubmit', turn_id: id, prompt }),
    claude: (id, text) => ({ session_id: 'verbatim', cwd: root, hook_event_name: 'Stop', prompt_id: id, last_assistant_message: text }),
    kiro: (_id, prompt) => ({ session_id: 'verbatim', cwd: root, hook_event_name: 'userPromptSubmit', prompt }),
  };
  for (const [provider, event] of Object.entries(deliver)) {
    const session = { provider, sessionId: 'verbatim' };
    await request({ ...session, operation: 'capture-grant' });
    for (const [index, text] of texts.entries()) {
      const receipt = historyReply(await hook(provider, event('turn-' + index, text)), 'runId');
      assert.equal('credentialsRedacted' in receipt, false);
      const run = { ...session, runId: receipt.runId, revision: receipt.revision };
      const first = historyReply(await request({ ...run, operation: 'expand', budget: 8000 }), 'sources').sources[0];
      assert.ok(first && 'text' in first);
      assert.equal(first.text, text);
      await request({ ...run, operation: 'publish', summary: 'Summary quoting ' + text });
    }
    const { archive } = historyReply(await request({ ...session, operation: 'export' }), 'archive');
    assert.deepEqual(archive.entries.map(({ record }) => JSON.parse(record ?? assert.fail('missing record'))).map(({ messages, summary }) => [messages[0].text, summary]),
      texts.map(text => [text, 'Summary quoting ' + text]));
    assert.ok(JSON.stringify(await request({ ...session, operation: 'handoff' })).includes('hunter-2'));
    const { hits } = historyReply(await request({ ...session, operation: 'recall', query: '482913', target: 'messages' }), 'hits');
    assert.equal(hits.length, 1);
  }
});

test('an archive imports unchanged and its retry stays idempotent', async t => {
  const { checkoutId, request } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'legacy' };
  const scope = jsonDigest([checkoutId, session.provider, session.sessionId]);
  const entries = texts.map((text, index) => {
    const body = { previous: null, messages: [{ id: 'prompt', role: 'user', text }], summary: 'Uses ' + text };
    const runId = 'run-' + index;
    return { runId, revision: jsonDigest([scope, runId, body]), record: JSON.stringify(body) };
  });
  const archive = { version: 1, scope, entries };
  const load = () => request({ ...session, operation: 'import', archive });
  assert.deepEqual(await load(), { inserted: 3, tombstoned: 0, unchanged: 0, suppressed: 0 });
  assert.deepEqual(await load(), { inserted: 0, tombstoned: 0, unchanged: 3, suppressed: 0 });
  assert.deepEqual(historyReply(await request({ ...session, operation: 'export' }), 'archive').archive.entries, entries);
  const forged = { ...archive, entries: [{ ...entries[1], runId: 'forged' }] };
  await assert.rejects(request({ ...session, operation: 'import', archive: forged }), { reason: 'invalid-input' });
});

test('a history that an earlier release redacted still opens, reads and grows', async t => {
  const { root, history, checkoutId, request, hook } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'redacted' };
  await request({ ...session, operation: 'capture-grant' });
  const scope = jsonDigest([checkoutId, session.provider, session.sessionId]);
  // These are the rows that release wrote: markers in the text, a withheld run whose
  // markers outgrew the text limit, and the table an interrupted removal left behind.
  const text = 'Use [TraceDecay redacted: credential assignment] with [TraceDecay redacted: exact credential]db.example.test/main.';
  const rows = [['marked', { previous: null, messages: [{ id: 'prompt', role: 'user', text }], summary: 'Uses [TraceDecay redacted: private key].' }],
    ['withheld', { previous: null, gap: 'source-withheld' }]] as const;
  const db = new DatabaseSync(history);
  for (const [runId, body] of rows) db.prepare('INSERT INTO tracedecay_exchanges(scope, runId, revision, record) VALUES (?,?,?,?)')
    .run(scope, runId, jsonDigest([scope, runId, body]), JSON.stringify(body));
  db.exec("CREATE TABLE tracedecay_credential_removal (\n  scan TEXT NOT NULL\n) STRICT");
  db.prepare('INSERT INTO tracedecay_credential_removal(scan) VALUES (?)').run('0'.repeat(64));
  db.close();
  const read = (runId: string, body: unknown) => request({ ...session, runId, revision: jsonDigest([scope, runId, body]), operation: 'expand', budget: 8000 });
  const first = historyReply(await read(...rows[0]), 'sources').sources[0];
  assert.ok(first && 'text' in first);
  assert.equal(first.text, text);
  assert.equal(historyReply(await read(...rows[1]), 'gap').gap, 'source-withheld');
  const receipt = historyReply(await hook('codex', { session_id: session.sessionId, cwd: root, hook_event_name: 'Stop', turn_id: 'next', last_assistant_message: texts[0] }), 'runId');
  const { archive } = historyReply(await request({ ...session, operation: 'export' }), 'archive');
  assert.deepEqual(archive.entries.map(row => row.runId), ['marked', 'withheld', receipt.runId]);
  assert.equal(JSON.parse(archive.entries[2]?.record ?? assert.fail('missing third record')).messages[0].text, texts[0]);
});

test('an archive imports around runs that an earlier release masked', async t => {
  const { history, checkoutId, request } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'restored' };
  await request({ ...session, operation: 'capture-grant' });
  const scope = jsonDigest([checkoutId, session.provider, session.sessionId]);
  const entry = (runId: string, body: unknown) => ({ runId, revision: jsonDigest([scope, runId, body]), record: JSON.stringify(body) });
  const said = (text: string) => [{ id: 'prompt', role: 'user', text }];
  const mark = '[TraceDecay redacted: credential assignment]';
  const rows = {
    first: [{ previous: null, messages: said('Use password=482913 now.'), summary: 'Uses password=482913.' },
      { previous: null, messages: said('Use ' + mark + ' now.'), summary: 'Uses ' + mark + '.' }],
    // The markers outgrew the text limit, so that release kept a gap.
    long: [{ previous: null, messages: said('password=1 '.repeat(2000)), summary: null }, { previous: null, gap: 'source-withheld' }],
    later: [{ previous: null, messages: said('Nothing to mask.'), summary: null }],
  };
  const store = (runId: string, body: unknown) => {
    const db = new DatabaseSync(history), row = entry(runId, body);
    db.prepare('INSERT INTO tracedecay_exchanges(scope, runId, revision, record) VALUES (?,?,?,?)').run(scope, runId, row.revision, row.record);
    db.close();
  };
  store('first', rows.first[1]);
  store('long', rows.long[1]);
  const archive = (side: number) => ({ version: 1, scope, entries: Object.entries(rows).map(([id, bodies]) => entry(id, bodies[side] ?? bodies[0])) });
  const load = (side: number) => request({ ...session, operation: 'import', archive: archive(side) });
  const exported = async () => historyReply(await request({ ...session, operation: 'export' }), 'archive').archive.entries;
  // The masked rows stay as they are, are counted, and do not hold back the new run.
  assert.deepEqual(await load(0), { inserted: 1, tombstoned: 0, unchanged: 0, suppressed: 0, masked: 2 });
  assert.deepEqual(await exported(), archive(1).entries);
  assert.deepEqual(await load(0), { inserted: 0, tombstoned: 0, unchanged: 1, suppressed: 0, masked: 2 });
  assert.deepEqual(await load(1), { inserted: 0, tombstoned: 0, unchanged: 3, suppressed: 0 });

  // The other way round: a masked archive never replaces the original text.
  const kept = entry('kept', rows.first[0]);
  store('kept', rows.first[0]);
  const masked = { version: 1, scope, entries: [entry('kept', rows.first[1])] };
  assert.deepEqual(await request({ ...session, operation: 'import', archive: masked }), { inserted: 0, tombstoned: 0, unchanged: 1, suppressed: 0 });
  assert.ok((await exported()).some(row => row.record === kept.record));

  // Different words, or a summary written here since, are a real conflict and stay.
  for (const [runId, body] of [['words', { previous: null, messages: said('Never ' + mark + ' now.'), summary: null }],
    ['summary', { previous: 'a'.repeat(64), messages: said('Use ' + mark + ' now.'), summary: 'Written after the upgrade.' }]] as const) {
    store(runId, body);
    const original = entry(runId, { previous: null, messages: said('Use password=482913 now.'), summary: null });
    await assert.rejects(request({ ...session, operation: 'import', archive: { version: 1, scope, entries: [original] } }), { reason: 'conflict' });
    assert.ok((await exported()).some(row => row.record === JSON.stringify(body)));
  }
});

test('a truncated frame, a refused frame and a failed write are told apart', async t => {
  const { root, history, checkoutId, request, hook } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'frames' };
  const grant = historyReply(await request({ ...session, operation: 'capture-grant' }), 'cursor');
  const event = { session_id: 'frames', cwd: root, hook_event_name: 'Stop', turn_id: 'one', n: [1, -2.5e3, true, null],
    last_assistant_message: 'private 🪴 é \n\u0007 words' };
  const frame = Buffer.from(JSON.stringify(event));
  const deliver = (bytes: Buffer) => Effect.runPromise(Effect.flip(Effect.scoped(captureHook(root, history, 'codex', bytes))));
  for (let end = 0; end < frame.length; end++) {
    const error = await deliver(frame.subarray(0, end));
    assert.equal(error.reason, 'incomplete-input', 'cut at byte ' + end);
    assert.doesNotMatch(JSON.stringify(error) + error.message, /private/);
  }
  const text = frame.toString();
  for (const bad of ['x' + text, text + '}', text.replace(':', ' '), text.replace('true', 'trve'),
    Buffer.concat([frame.subarray(0, 20), Buffer.from([0xf0, 0x9f]), frame.subarray(20)]),
    JSON.stringify({ ...event, hook_event_name: 'Unknown' })]) {
    const error = await deliver(Buffer.from(bad));
    assert.equal(error.reason, 'invalid-input');
    assert.doesNotMatch(JSON.stringify(error) + error.message, /private/);
  }

  const { exec } = DatabaseSync.prototype;
  const full = rs.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
    if (sql === 'COMMIT') throw Object.assign(new Error('database or disk is full'), { errcode: 13 });
    return exec.call(this, sql);
  });
  const failed = await deliver(frame);
  assert.equal(failed.reason, 'storage-failed');
  assert.match(failed.diagnostic.recovery, /send the event again/);
  full.mockRestore();
  assert.deepEqual(await request({ ...session, operation: 'capture-status' }), grant, 'no failure consumes the cursor');
  assert.equal(historyReply(await hook('codex', event), 'cursor').cursor, grant.cursor + 1);
  await request({ ...session, operation: 'capture-revoke' });
  assert.equal((await deliver(frame)).reason, 'denied');
  await assert.rejects(Effect.runPromise(Effect.scoped(captureHistory(join(root, '..', 'absent.sqlite'), session,
    Effect.succeed(checkoutId), { nativeRunId: undefined }, () => assert.fail('must not be admitted')))), { reason: 'unavailable' });
});
