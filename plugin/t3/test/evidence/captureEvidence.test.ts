import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { renameSync, rmSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { describe, rs, test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import type * as Scope from 'effect/Scope';
import { captureHook } from '../../src/core/providerHook.ts';
import { checkoutIdentity } from '../../src/core/standaloneIdentity.ts';
import { readStdin } from '../../src/core/stdinFrame.mjs';
import { conversationFrameBytes, conversationHistory } from '../../src/standaloneHistory.ts';

// A killed hook leaves locks that the next one waits out, so these tests set no deadline of their own.
rs.setConfig({ maxConcurrency: 8 });

// Every message is synthetic.
const cli = resolve(import.meta.dirname, '../../standalone.mjs');
const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const init = (root: string) => execFileSync('git', ['init', '-q', '--template=', root], { env: gitEnv });
const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));
const session = { provider: 'codex', sessionId: 'evidence' };
const text = 'Reply 🪴 é\r\n漢字 e\u0301.\n';

const decodeRecord = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  messages: Schema.optionalKey(Schema.Array(Schema.Struct({ text: Schema.String }))),
  gap: Schema.optionalKey(Schema.String),
})));
const decodeReceipt = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture(t: TestContext) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-capture-evidence-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'checkout');
  const history = join(scratch, 'history.sqlite');
  init(root);
  const owner = checkoutIdentity(root).pipe(Effect.map(found => found.checkoutId));
  const request = (operation: string, fields: object = {}, file = history) =>
    run(conversationHistory(file, { ...session, operation, ...fields }, owner));
  const capture = async (operation: 'capture-grant' | 'capture-status', file = history) => {
    const state = await request(operation, {}, file);
    assert.ok('cursor' in state && state.cursor !== undefined);
    return { ...state, cursor: state.cursor };
  };
  const exported = async (file = history) => {
    const reply = await request('export', {}, file);
    assert.ok('archive' in reply);
    return reply;
  };
  const event = (turn_id: string, last_assistant_message: string | null = text) =>
    ({ session_id: session.sessionId, cwd: root, hook_event_name: 'Stop', turn_id, last_assistant_message });
  const send = async (bytes: Uint8Array) => {
    const receipt = await run(captureHook(root, history, session.provider, bytes));
    assert.ok('runId' in receipt && 'cursor' in receipt);
    return receipt;
  };
  const hook = (...args: Parameters<typeof event>) => send(Buffer.from(JSON.stringify(event(...args))));
  const entries = async (file?: string) => (await exported(file)).archive.entries;
  const texts = async () => (await entries()).flatMap(({ runId, record }) => {
    if (record === null) return [];
    const { messages, gap } = decodeRecord(record);
    return [[runId, messages?.[0]?.text ?? gap]];
  });
  return { scratch, root, history, request, capture, exported, event, send, hook, entries, texts };
}

// Delivers one frame to a fresh hook process.
function deliver({ root, history }: Fixture, frame: Uint8Array, preload?: string) {
  const child = spawn(process.execPath, [...(preload ? ['--import', preload] : []),
    cli, root, '--history', history, '--hook', session.provider],
  { env: { ...gitEnv, HOME: root, NODE_NO_WARNINGS: '1' } });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stdin.on('error', () => {}); // The hook stops reading an oversize frame.
  child.stdin.end(frame);
  return once(child, 'close').then(([status, killed]: unknown[]) =>
    ({ status, killed, receipt: stdout ? decodeReceipt(stdout) : undefined }));
}

describe.concurrent('capture evidence', () => {
  test('a frame read in two chunks keeps its bytes wherever the read stops', async t => {
    const frame = Buffer.from(JSON.stringify({ text }));
    const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');
    assert.ok(stdin);
    t.onTestFinished(() => { Object.defineProperty(process, 'stdin', stdin); });
    const read = (chunks: Buffer[], limit: number) => {
      const stream = new PassThrough();
      Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
      const pending = readStdin(new AbortController().signal, limit, () => new Error('too large'));
      for (const chunk of chunks) stream.write(chunk);
      stream.end();
      return pending;
    };
    for (let at = 1; at < frame.length; at++) {
      const chunks = [frame.subarray(0, at), frame.subarray(at)];
      assert.deepEqual(await read(chunks, frame.length), frame, 'split at byte ' + at);
      await assert.rejects(read(chunks, frame.length - 1), /too large/, 'the limit counts bytes, not characters');
    }
  });

  test('truncated, malformed and oversize frames neither block nor alter the valid ones around them', async t => {
    const f = await fixture(t);
    const grant = await f.capture('capture-grant');
    const framed = (turn: string) => Buffer.from(JSON.stringify(f.event(turn, turn + ': ' + text)));
    const first = framed('one'), second = framed('two');
    const valid = [first, second, framed('three')];
    const cut = Buffer.from(JSON.stringify(f.event('cut')));
    const split = cut.indexOf('🪴');
    const oversize = Buffer.from(JSON.stringify(f.event('huge', '🪴'.repeat(conversationFrameBytes / 4))));
    assert.ok(oversize.length > conversationFrameBytes);
    const bad: [frame: Buffer, state: string][] = [
      [cut.subarray(0, split + 2), 'incomplete-input'],
      [cut.subarray(0, cut.length - 1), 'incomplete-input'],
      [Buffer.concat([cut.subarray(0, split + 2), cut.subarray(split + 4)]), 'invalid-input'],
      [Buffer.concat([first, second]), 'invalid-input'],
      [oversize, 'invalid-input'],
    ];
    // Hosts start one process per event and may run several at once.
    const frames: [frame: Buffer, state?: string][] = [...valid.map((frame): [Buffer] => [frame]), ...bad];
    const answers = await Promise.all(frames.map(([frame]) => deliver(f, frame)));
    for (const [i, [, state]] of frames.entries()) {
      const answer = answers[i];
      assert.equal(answer?.status, state ? 1 : 0, JSON.stringify(answer));
      assert.ok(answer?.receipt);
      assert.equal(answer.receipt.state, state);
    }
    assert.deepEqual((await f.texts()).sort(), ['one', 'three', 'two'].map(turn => ['Stop:id:' + turn, turn + ': ' + text]));
    assert.equal((await f.capture('capture-status')).cursor, grant.cursor + valid.length, 'a refused frame consumes no cursor');
    // The refusal is not remembered, so the complete frame is still accepted.
    assert.equal((await f.send(cut)).cursor, grant.cursor + valid.length + 1);
  });

  test('corrected input replaces the gap of its event once, and settled input stays settled', async t => {
    const f = await fixture(t);
    const grant = await f.capture('capture-grant');
    const cases = { withheld: 'cut 🪴'.slice(0, -1), truncated: 'a'.repeat(24_001), unavailable: null };
    let { cursor } = grant;
    for (const [turn, damaged] of Object.entries(cases)) {
      const gap = await f.hook(turn, damaged);
      assert.ok('gap' in gap);
      assert.equal(gap.gap, 'source-' + turn);
      await assert.rejects(f.hook(turn, damaged), { reason: 'stale' }, 'the same damaged input is settled');
      const saved = await f.hook(turn, turn + ' ' + text);
      cursor += 2;
      assert.equal(saved.cursor, cursor, 'each accepted delivery advances the cursor once');
      assert.equal(saved.runId, gap.runId);
      const row = (await f.entries()).find(entry => entry.runId === gap.runId);
      assert.ok(row?.record);
      assert.deepEqual(JSON.parse(row.record), { previous: gap.revision,
        messages: [{ id: 'last_assistant_message', role: 'assistant', text: turn + ' ' + text }], summary: null });
      // Saved text is evidence. No later delivery may rewrite or withdraw it.
      for (const later of [turn + ' ' + text, 'other text', damaged])
        await assert.rejects(f.hook(turn, later), { reason: 'stale' });
      assert.deepEqual((await f.entries()).find(entry => entry.runId === gap.runId), row);
    }
    assert.equal((await f.capture('capture-status')).cursor, cursor);

    // An operator's redaction also outlives a corrected delivery.
    const gap = await f.hook('redacted', null);
    await f.request('redact', { runId: gap.runId, revision: gap.revision });
    await assert.rejects(f.hook('redacted'), { reason: 'stale' });
    assert.equal((await f.entries()).find(entry => entry.runId === gap.runId)?.record, null);
  });

  test('a corrected delivery that never got the lock is reported busy, not saved', async t => {
    const f = await fixture(t);
    await f.capture('capture-grant');
    await f.hook('blocked', null);
    await f.hook('kept');
    const writer = new DatabaseSync(f.history);
    t.onTestFinished(() => { if (writer.isOpen) writer.close(); });
    writer.exec('BEGIN IMMEDIATE');
    // Startup under load can consume the hook's entire answer window. End the
    // first wait at the real lock attempt, with and without time to check for a replay.
    const send = (event: object, elapsed = 2_000) => {
      const preload = 'data:text/javascript,' + encodeURIComponent(`
        import { DatabaseSync } from 'node:sqlite';
        let now = 0;
        performance.now = () => now;
        const { exec } = DatabaseSync.prototype;
        DatabaseSync.prototype.exec = function (sql) {
          if (sql === 'BEGIN IMMEDIATE' && this.location() === ${JSON.stringify(f.history)}) now += ${elapsed};
          return exec.call(this, sql);
        };`);
      return deliver(f, Buffer.from(JSON.stringify(event)), preload);
    };
    const [corrected, same, kept, expired] = await Promise.all([
      send(f.event('blocked')), send(f.event('blocked', null)), send(f.event('kept')), send(f.event('kept'), 4_300),
    ]);
    writer.exec('ROLLBACK');
    assert.deepEqual(corrected.receipt, { state: 'conflict' }, 'its text is not in the history');
    assert.deepEqual(same.receipt, { state: 'stale' });
    assert.deepEqual(kept.receipt, { state: 'stale' });
    assert.deepEqual(expired.receipt, { state: 'conflict' }, 'a saved event cannot be confirmed after the answer deadline');
    assert.equal((await f.hook('blocked')).runId, 'Stop:id:blocked');
  });

  test('an archive with corrected text fills the gap a replica already holds and keeps the runs around it', async t => {
    const f = await fixture(t);
    const replica = join(f.scratch, 'replica.sqlite');
    const transfer = (archive: object) => f.request('import', { archive }, replica);
    await f.capture('capture-grant');
    await f.hook('gap', null);
    const { archive: early } = await f.exported();
    await transfer(early);
    await f.hook('gap');
    await f.hook('next');
    const { archive: late } = await f.exported();
    const counts = { inserted: 0, tombstoned: 0, unchanged: 0, suppressed: 0 };
    assert.deepEqual(await transfer(late), { ...counts, inserted: 1, filled: 1 });
    assert.deepEqual(await f.entries(replica), late.entries);
    assert.deepEqual(await transfer(late), { ...counts, unchanged: 2 });
    assert.deepEqual(await transfer(early), { ...counts, unchanged: 1 }, 'the older archive cannot bring the gap back');
    assert.deepEqual(await f.entries(replica), late.entries);

    // Text that does not name the local gap as its predecessor proves nothing about it.
    const other = join(f.scratch, 'other.sqlite');
    await f.capture('capture-grant', other);
    await run(captureHook(f.root, other, session.provider, Buffer.from(JSON.stringify(f.event('gap', 'a'.repeat(24_001))))));
    const held = await f.entries(other);
    await assert.rejects(f.request('import', { archive: late }, other), { reason: 'conflict' });
    assert.deepEqual(await f.entries(other), held);
  });

  // Kills the hook at each transaction boundary of the history, then sends the
  // event again as a host or operator would.
  const boundaries = ['BEGIN', 'END', 'BEGIN IMMEDIATE', 'COMMIT'].flatMap(sql =>
    ['before', 'after'].map(at => [at, sql] as const));
  for (const [at, sql] of boundaries) {
    test(`a hook killed ${at} ${sql} leaves the evidence of an uninterrupted capture after a resend`, async t => {
      const f = await fixture(t);
      const clean = join(f.scratch, 'clean.sqlite');
      const steps: Parameters<typeof f.event>[] =
        [['first', 'first ' + text], ['corrected', null], ['corrected', text], ['last', 'last ' + text]];
      const interrupted: unknown[] = [];
      await f.capture('capture-grant');
      const preload = 'data:text/javascript,' + encodeURIComponent(`
        import { DatabaseSync } from 'node:sqlite';
        const { exec } = DatabaseSync.prototype;
        DatabaseSync.prototype.exec = function (sql) {
          if (sql !== ${JSON.stringify(sql)} || this.location() !== ${JSON.stringify(f.history)}) return exec.call(this, sql);
          if (${at === 'after'}) exec.call(this, sql);
          process.kill(process.pid, 'SIGKILL');
        };`);
      for (const step of steps) {
        const frame = Buffer.from(JSON.stringify(f.event(...step)));
        const before = await f.texts();
        assert.equal((await deliver(f, frame, preload)).killed, 'SIGKILL');
        // Only the commit itself makes a delivery visible.
        const committed = at === 'after' && sql === 'COMMIT';
        assert.equal(JSON.stringify(await f.texts()) !== JSON.stringify(before), committed);
        // Another delivery in between reports the killed one as lost. The resend must withdraw that report.
        if (step === steps[0]) await f.hook('between');
        const resent = await deliver(f, frame);
        interrupted.push(resent.status === 0 ? 'saved' : resent.receipt?.state);
      }
      assert.deepEqual(interrupted, steps.map(() => at === 'after' && sql === 'COMMIT' ? 'stale' : 'saved'));

      const byRun = (entries: Awaited<ReturnType<typeof f.entries>>) => [...entries].sort((a, b) => a.runId < b.runId ? -1 : 1);
      const live = byRun((await f.entries()).filter(({ record }) => record !== null));
      const status = await f.capture('capture-status');
      assert.equal('gaps' in status ? status.gaps : undefined, undefined, 'nothing stays reported as lost');
      const reference = { scope: (await f.exported()).archive.scope };
      await f.request('import', { archive: { version: 1, ...reference, entries: live } }, clean);
      // The uninterrupted capture, in a history of its own.
      const plain = join(f.scratch, 'plain.sqlite');
      await f.capture('capture-grant', plain);
      const uninterrupted: typeof steps = [...steps, ['between']];
      for (const step of uninterrupted)
        await run(captureHook(f.root, plain, session.provider, Buffer.from(JSON.stringify(f.event(...step)))));
      const expected = byRun(await f.entries(plain));
      assert.deepEqual(live, expected);
      assert.deepEqual(byRun(await f.entries(clean)), expected);
      const recall = async (file: string) => {
        const reply = await f.request('recall', { query: 'reply', target: 'messages' }, file);
        assert.ok('hits' in reply);
        return reply.hits.map(({ id, revision }) => [id, revision]).sort();
      };
      assert.equal((await recall(plain)).length, 4);
      assert.deepEqual(await recall(f.history), await recall(plain));
      assert.deepEqual(await recall(clean), await recall(plain));
    });
  }

});

// These tests patch SQLite for the whole process, so they run one at a time.
describe('a change after the ownership check', () => {
  const changes: [name: string, change: (fixture: Fixture) => void][] = [
    ['a recreated Git directory', ({ root }) => {
      rmSync(join(root, '.git'), { recursive: true });
      init(root);
    }],
    ['a replaced checkout', ({ root }) => {
      renameSync(root, root + '-moved');
      init(root);
    }],
    // A copy made in this process would drop its SQLite locks.
    ['a history replaced by its copy', ({ history }) => {
      execFileSync('cp', [history, history + '.copy']);
      renameSync(history + '.copy', history);
    }],
  ];
  for (const [name, change] of changes) {
    test(name + ' refuses the capture and the import it interrupts', async t => {
      for (const write of ['capture', 'import']) {
        const f = await fixture(t);
        const source = join(f.scratch, 'source.sqlite');
        await f.capture('capture-grant', source);
        await run(captureHook(f.root, source, session.provider, Buffer.from(JSON.stringify(f.event('moved')))));
        const { archive } = await f.exported(source);
        await f.capture('capture-grant');
        const opened = new DatabaseSync(f.history, { readOnly: true });
        t.onTestFinished(() => opened.close());
        // The row is written but not committed. The last checks come after it.
        let interruptions = 0;
        const { run: runStatement } = StatementSync.prototype;
        const patched = rs.spyOn(StatementSync.prototype, 'run').mockImplementation(function (this: StatementSync, ...values) {
          const result = Reflect.apply(runStatement, this, values);
          if (this.sourceSQL.startsWith('INSERT INTO tracedecay_exchanges') && interruptions++ === 0) change(f);
          return result;
        });
        await assert.rejects(write === 'import' ? f.request('import', { archive }) : f.hook('moved'), { reason: 'stale' }, write);
        patched.mockRestore();
        assert.equal(interruptions, 1);
        for (const db of [opened, new DatabaseSync(f.history, { readOnly: true })]) {
          assert.equal(db.prepare('SELECT count(*) AS n FROM tracedecay_exchanges').get()?.n, 0);
          assert.equal(db.prepare('SELECT cursor FROM tracedecay_capture').get()?.cursor, 0);
          if (db !== opened) db.close();
        }
      }
    });
  }
});
