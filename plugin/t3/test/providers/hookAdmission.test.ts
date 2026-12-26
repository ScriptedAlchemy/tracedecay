import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test, rs, type TestContext } from '@rstest/core';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import { captureHook } from '../../src/core/providerHook.ts';
import { checkoutIdentity } from '../../src/core/standaloneIdentity.ts';
import { anonymousRun } from '../../src/hookMarkers.ts';
import { captureHistory, conversationHistory, type CaptureAdmission } from '../../src/standaloneHistory.ts';
import { installStandalone, runCli } from '../standaloneFixture.mjs';

afterEach(() => { rs.restoreAllMocks(); });

type Session = { provider: string; sessionId: string };
type HookEvent = { cwd: string; hook_event_name: string; session_id?: string; turn_id?: string; last_assistant_message?: string;
  tool_use_id?: string; tool_name?: string; tool_response?: string };
type Hook = { command: string; timeout: number };
type HookConfig = { hooks: Record<string, [{ hooks: [Hook] }]> };
type Captured = { cursor: number; runId: string; revision?: string };
function cursorOf(value: unknown): number {
  assert.ok(value && typeof value === 'object' && 'cursor' in value && typeof value.cursor === 'number');
  return value.cursor;
}
type Delivery = { status?: number | null; aborted?: true; receipt?: Captured | { state: string } | '' };
function savedReceipt(value: unknown): Captured {
  assert.ok(value && typeof value === 'object' && 'cursor' in value && typeof value.cursor === 'number' &&
    'runId' in value && typeof value.runId === 'string');
  return { cursor: value.cursor, runId: value.runId, ...('revision' in value && typeof value.revision === 'string' && { revision: value.revision }) };
}

const plugin = resolve(import.meta.dirname, '../../..');
const stopEvent = async () => {
  const catalog: { events: { identity: string; support: string; request: HookEvent }[] } = JSON.parse(await readFile(join(plugin, '../tests/fixtures/packaged_host_events/codex.json'), 'utf8'));
  const stop = catalog.events.find(e => e.identity === 'stop' && e.support === 'native');
  assert.ok(stop);
  return stop.request;
};

async function fixture(t: TestContext) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-hook-admission-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const installed = await installStandalone(scratch, { withAddon: false });
  const history = join(scratch, 'hook observations.sqlite');
  const root = join(scratch, 'checkout');
  execFileSync('git', ['init', '-q', '--template=', root], { env: installed.env });
  const conversation = (session: Session, operation: string, fields: object = {}, file = history) => runCli(installed, scratch, 'conversation',
    [root, '--history', file, '--conversation'], { input: JSON.stringify({ ...session, operation, ...fields }) });
  // Native hosts start one process per event and may run several at once.
  const deliver = (event: object, signal?: AbortSignal, hook?: Hook, clock?: string, env?: NodeJS.ProcessEnv) => new Promise<Delivery>((done, failed) => {
    const args = hook ? hook.command.split(' ').slice(1) : [root, '--history', history, '--hook', 'codex'];
    const child = spawn(process.execPath, [...(clock ? ['--import', steppedClock] : []), installed.cli, ...args], {
      cwd: root, env: { ...installed.env, TRACEDECAY_HOOK_HISTORY: history, ...(clock && { TD_HOOK_CLOCK: clock }), ...env },
      ...(signal && { signal }), ...(hook && { timeout: hook.timeout * 1000 }),
    });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', chunk => stdout += chunk);
    child.on('error', error => error.name === 'AbortError' ? done({ aborted: true }) : failed(error));
    child.on('close', status => done({ status, receipt: stdout && JSON.parse(stdout) }));
    child.stdin.end(JSON.stringify(event));
  });
  return { scratch, root, history, conversation, deliver, base: { ...await stopEvent(), cwd: root } };
}

// A hook measures its waits on its own process clock, so how long it took to
// start decides which state of the history it sees when a wait ends. This
// clock instead reads the time from TD_HOOK_CLOCK, which the test sets, and
// logs every connection the hook opens with the time at which it opened it.
const steppedClock = 'data:text/javascript,' + encodeURIComponent(`
import { appendFileSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const file = process.env.TD_HOOK_CLOCK;
performance.now = () => Number(readFileSync(file, 'utf8'));
const sqlite = process.getBuiltinModule('node:sqlite');
const { DatabaseSync } = sqlite;
sqlite.DatabaseSync = class extends DatabaseSync {
  constructor(...args) {
    super(...args);
    appendFileSync(file + '.opened', process.pid + ' ' + performance.now() + '\\n');
  }
};
syncBuiltinESMExports();
`);

// Once a hook has opened the history, every Git command it starts hangs. A
// hook that gives up on the lock runs Git again only to check a saved event.
const gitHangsAfterOpen = 'data:text/javascript,' + encodeURIComponent(`
import { basename } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const sqlite = process.getBuiltinModule('node:sqlite');
const child = process.getBuiltinModule('node:child_process');
const { DatabaseSync } = sqlite;
const { execFile } = child;
let opened = false;
sqlite.DatabaseSync = class extends DatabaseSync {
  constructor(...args) {
    super(...args);
    opened = true;
  }
};
child.execFile = (file, args, ...rest) => opened && ['git', 'git.exe'].includes(basename(file).toLowerCase())
  ? execFile(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], ...rest) : execFile(file, args, ...rest);
syncBuiltinESMExports();
`);

// After the hook has given up on the lock (the stepped clock is at 4 s), its
// next look at the history file waits for the file TD_GATE.
const pauseAtGiveUp = 'data:text/javascript,' + encodeURIComponent(`
import { existsSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const fs = process.getBuiltinModule('node:fs');
const { lstatSync } = fs;
const { TD_GATE: gate, TD_GATE_HISTORY: history } = process.env;
let paused = false;
fs.lstatSync = function (path, options) {
  // Only the delivery's own look, not the file checks made while opening it.
  if (!paused && path === history && options?.bigint && performance.now() >= 4_000 &&
      new Error().stack.split('\\n')[2]?.includes('standaloneHistory.ts')) {
    paused = true;
    writeFileSync(gate + '.reached', '');
    const sleep = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(gate)) Atomics.wait(sleep, 0, 0, 10);
  }
  return lstatSync.apply(this, arguments);
};
syncBuiltinESMExports();
`);

function hookClock(scratch: string) {
  const file = join(scratch, 'hook-clock');
  const set = (ms: number) => {
    writeFileSync(file + '.next', String(ms));
    renameSync(file + '.next', file);
  };
  set(0);
  // Connections each hook opened at or after `since`, by process ID.
  const opened = (since: number) => {
    const counts = new Map<number, number>();
    const log = existsSync(file + '.opened') ? readFileSync(file + '.opened', 'utf8') : '';
    for (const [pid, at] of log.trim().split('\n').filter(Boolean).map(line => line.split(' ').map(Number)))
      if (at !== undefined && pid !== undefined && at >= since) counts.set(pid, (counts.get(pid) ?? 0) + 1);
    return counts;
  };
  return { file, set, opened };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const recalled = (conversation: Fixture['conversation'], session: Session, query: string) =>
  conversation(session, 'recall', { query, target: 'messages' }).hits.map(({ id }: { id: string }) => id);

test('concurrent Codex deliveries are each admitted once against one consent cursor', async t => {
  const { conversation, deliver, base } = await fixture(t);
  const event = { ...base, session_id: 'parallel-turns' };
  const session = { provider: 'codex', sessionId: event.session_id };
  const grant = conversation(session, 'capture-grant');
  const { turn_id, ...withoutId } = event;
  const distinct = [
    ...Array.from({ length: 4 }, (_, i) => ({ ...event, turn_id: turn_id + '-' + i, last_assistant_message: 'native marker ' + i })),
    ...Array.from({ length: 4 }, (_, i) => ({ ...withoutId, last_assistant_message: 'unnamed marker ' + i })),
  ];
  const delivered = await Promise.all(distinct.map(e => deliver(e)));
  assert.deepEqual(delivered.map(({ status }) => status), distinct.map(() => 0), JSON.stringify(delivered));
  const cursors = delivered.map(({ receipt }) => savedReceipt(receipt).cursor).sort((a, b) => a - b);
  assert.deepEqual(cursors, distinct.map((_, i) => grant.cursor + i + 1));
  assert.equal(conversation(session, 'capture-status').cursor, grant.cursor + distinct.length);
  for (const [i, { receipt }] of delivered.entries()) {
    const message = distinct[i]?.last_assistant_message;
    assert.ok(message);
    assert.deepEqual(recalled(conversation, session, message), [savedReceipt(receipt).runId]);
  }

  // Simultaneous copies of one native event commit exactly once.
  const copies = await Promise.all(Array.from({ length: 4 }, () =>
    deliver({ ...event, turn_id: 'shared-turn', last_assistant_message: 'shared marker' })));
  assert.deepEqual(copies.map(({ status }) => status).sort(), [0, 1, 1, 1]);
  for (const { status, receipt } of copies) if (status) assert.deepEqual(receipt, { state: 'stale' });
  assert.equal(recalled(conversation, session, 'shared marker').length, 1);
  assert.equal(conversation(session, 'capture-status').cursor, grant.cursor + distinct.length + 1);
});

test('native Codex bursts persist messages and tool gaps without host retries or output', async t => {
  const { base, history, deliver, conversation } = await fixture(t);
  const { hooks }: HookConfig = JSON.parse(await readFile(join(plugin, 'hooks/hooks-codex.json'), 'utf8'));
  const session = { provider: 'codex', sessionId: 'native' };
  const grant = conversation(session, 'capture-grant');
  const events: HookEvent[] = Array.from({ length: 8 }, (_, i) => i % 2
    ? { ...base, session_id: session.sessionId, turn_id: String(i), last_assistant_message: '  Response ' + i + '\n' }
    : { cwd: base.cwd, session_id: session.sessionId, hook_event_name: 'PostToolUse', tool_use_id: String(i),
      tool_name: 'Bash', tool_response: 'Unretained tool output' });
  const writer = new DatabaseSync(history);
  t.onTestFinished(() => { writer.isOpen && writer.close(); });
  writer.exec('BEGIN IMMEDIATE');
  const burst = Promise.all(events.map(event => deliver(event, undefined, hooks[event.hook_event_name]?.[0].hooks[0])));
  await new Promise(done => setTimeout(done, 400));
  writer.exec('ROLLBACK');
  assert.deepEqual(await burst, events.map(() => ({ status: 0, receipt: '' })));
  assert.equal(conversation(session, 'capture-status').cursor, grant.cursor + events.length);
  const rows = writer.prepare('SELECT runId, record FROM tracedecay_exchanges').all();
  assert.equal(rows.length, events.length);
  for (const [i, event] of events.entries()) {
    const row = rows.find(r => r.runId === event.hook_event_name + ':id:' + i);
    assert.deepEqual(JSON.parse(String(row?.record)), event.hook_event_name === 'Stop'
      ? { previous: null, messages: [{ id: 'last_assistant_message', role: 'assistant', text: event.last_assistant_message }], summary: null }
      : { previous: null, gap: 'source-unavailable' });
  }
});

test('a delivery waits for a short writer and gives up on a held lock without recording', async t => {
  const { history, conversation, deliver, base } = await fixture(t);
  const event = { ...base, session_id: 'locked', last_assistant_message: 'waited marker' };
  const session = { provider: 'codex', sessionId: event.session_id };
  const grant = conversation(session, 'capture-grant');
  const writer = new DatabaseSync(history);
  t.onTestFinished(() => { writer.isOpen && writer.close(); });

  writer.exec('BEGIN IMMEDIATE');
  const waiting = deliver(event);
  await new Promise(done => setTimeout(done, 300));
  writer.exec('ROLLBACK');
  const waited = await waiting;
  assert.equal(waited.status, 0, JSON.stringify(waited));
  assert.equal(savedReceipt(waited.receipt).cursor, grant.cursor + 1);

  const next = { ...event, turn_id: 'after-lock', last_assistant_message: 'retried marker' };
  writer.exec('BEGIN IMMEDIATE');
  const refused = await deliver(next);
  writer.exec('ROLLBACK');
  assert.deepEqual(refused, { status: 1, receipt: { state: 'conflict' } });
  assert.equal(conversation(session, 'capture-status').cursor, grant.cursor + 1);
  assert.deepEqual(recalled(conversation, session, 'retried marker'), []);
  // A manual retry is safe. Codex does not promise to send one.
  const redelivered = await deliver(next);
  assert.equal(redelivered.status, 0);
  assert.equal(savedReceipt(redelivered.receipt).cursor, grant.cursor + 2);
  assert.deepEqual(recalled(conversation, session, 'retried marker'), [savedReceipt(redelivered.receipt).runId]);
  assert.deepEqual(await deliver(next), { status: 1, receipt: { state: 'stale' } });
});

test('a delivery that gives up answers stale only when its native event is already saved', async t => {
  const { history, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'saved-elsewhere' };
  const grant = conversation(session, 'capture-grant');
  const event = { ...base, session_id: session.sessionId, turn_id: 'saved', last_assistant_message: 'saved once' };
  assert.equal((await deliver(event)).status, 0);
  const writer = new DatabaseSync(history);
  t.onTestFinished(() => { writer.isOpen && writer.close(); });

  // Behind a writer that never finishes, each delivery gives up. A reader can
  // still see what is saved, so only the copy of a saved event answers stale.
  writer.exec('BEGIN IMMEDIATE');
  const { turn_id, ...unnamed } = event;
  const [copy, other, anonymous] = await Promise.all([
    deliver(event),
    deliver({ ...event, turn_id: 'not-saved', last_assistant_message: 'never saved' }),
    deliver({ ...unnamed, last_assistant_message: 'saved once' }),
  ]);
  assert.deepEqual(copy, { status: 1, receipt: { state: 'stale' } });
  assert.deepEqual(other, { status: 1, receipt: { state: 'conflict' } });
  assert.deepEqual(anonymous, { status: 1, receipt: { state: 'conflict' } }, 'an event without a native ID is never looked up');
  // A writer that keeps readers out leaves nothing to check, so even the saved
  // event is reported busy rather than saved.
  writer.exec('ROLLBACK; BEGIN EXCLUSIVE');
  assert.deepEqual(await deliver(event), { status: 1, receipt: { state: 'conflict' } });
  writer.exec('ROLLBACK');
  // Without consent the copy is denied, as it would be with the lock.
  conversation(session, 'capture-revoke');
  writer.exec('BEGIN IMMEDIATE');
  assert.deepEqual(await deliver(event), { status: 1, receipt: { state: 'denied' } });
  writer.exec('ROLLBACK');
  assert.equal(conversation(session, 'capture-status').cursor, grant.cursor + 1);
  assert.deepEqual(recalled(conversation, session, 'never saved'), []);
});

test('a hanging check for a saved event ends at its limit and answers conflict', async t => {
  const { history, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'hanging-check' };
  conversation(session, 'capture-grant');
  const event = { ...base, session_id: session.sessionId, turn_id: 'saved', last_assistant_message: 'saved once' };
  assert.equal((await deliver(event)).status, 0);
  const writer = new DatabaseSync(history);
  t.onTestFinished(() => { writer.isOpen && writer.close(); });
  writer.exec('BEGIN IMMEDIATE');
  const started = performance.now();
  const answer = await deliver(event, undefined, undefined, undefined, { NODE_OPTIONS: '--import ' + gitHangsAfterOpen });
  const elapsed = performance.now() - started;
  console.info('answered after ' + Math.round(elapsed) + ' ms');
  assert.deepEqual(answer, { status: 1, receipt: { state: 'conflict' } });
  assert.ok(elapsed < 5_000, 'the host would have stopped the hook');
});

test('consent withdrawn or erased while the give-up check runs Git is denied, never stale', async t => {
  const { root, history, conversation } = await fixture(t);
  const { checkoutId } = await Effect.runPromise(checkoutIdentity(root));
  for (const operation of ['capture-revoke', 'erase']) {
    const session = { provider: 'codex', sessionId: 'withdrawn-' + operation };
    conversation(session, 'capture-grant');
    const runId = 'Stop:id:saved';
    const record: CaptureAdmission = ({ cursor, consentRevision }) => ({ ...session, operation: 'record', runId,
      revision: null, cursor, consentRevision, messages: [{ id: 'last_assistant_message', role: 'assistant', text: 'saved once' }] });
    await Effect.runPromise(Effect.scoped(captureHistory(history, session, Effect.succeed(checkoutId), { nativeRunId: runId }, record)));
    const writer = new DatabaseSync(history);
    t.onTestFinished(() => { writer.isOpen && writer.close(); });
    writer.exec('BEGIN IMMEDIATE');
    // The first checkout read starts the delivery. The only other one is the
    // check's Git step, during which the history changes.
    let reads = 0;
    const checkout = Effect.suspend(() => reads++ === 0 ? Effect.succeed(checkoutId) : Effect.promise(async () => {
      writer.close();
      await Effect.runPromise(Effect.scoped(conversationHistory(history, { ...session, operation }, Effect.succeed(checkoutId))));
      return checkoutId;
    }));
    // The delivery's deadline has passed, so it gives up at its first busy attempt.
    const answer = await Effect.runPromise(Effect.scoped(captureHistory(history, session, checkout, {
      nativeRunId: runId, deadline: performance.now(), answerBy: performance.now() + 60_000,
    }, record)).pipe(Effect.flip));
    assert.equal(reads, 2, operation);
    assert.equal(answer.reason, 'denied', operation);
  }
});

test.skipIf(process.platform === 'win32')('the give-up check never recovers a write that was cut off, and answers conflict',
  async t => {
    const { scratch, history, conversation, deliver, base } = await fixture(t);
    const session = { provider: 'codex', sessionId: 'cut-off-writer' };
    conversation(session, 'capture-grant');
    const event = { ...base, session_id: session.sessionId, turn_id: 'saved', last_assistant_message: 'saved once' };
    assert.equal((await deliver(event)).status, 0);
    // A writer that has spilled changes into the file before committing.
    const writer = spawn(process.execPath, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA cache_size = 2; BEGIN IMMEDIATE; CREATE TABLE spill(x)');
      const insert = db.prepare('INSERT INTO spill VALUES (randomblob(4000))');
      for (let i = 0; i < 64; i++) insert.run();
      process.stdout.write('spilled\\n');
      setInterval(() => {}, 1000);
    `, history], { stdio: ['ignore', 'pipe', 'inherit'] });
    t.onTestFinished(() => { writer.exitCode === null && writer.kill('SIGKILL'); });
    await once(writer.stdout, 'data');
    const clock = hookClock(scratch);
    const gate = join(scratch, 'gate');
    const pending = deliver(event, undefined, undefined, clock.file,
      { NODE_OPTIONS: '--import ' + pauseAtGiveUp, TD_GATE: gate, TD_GATE_HISTORY: history });
    while (clock.opened(0).size === 0) await new Promise(done => setTimeout(done, 10));
    // The hook gives up and pauses before its check. The writer dies, leaving
    // its journal for the next writer to roll back.
    clock.set(4_000);
    while (!existsSync(gate + '.reached')) await new Promise(done => setTimeout(done, 10));
    writer.kill('SIGKILL');
    await once(writer, 'exit');
    const files = () => [history, history + '-journal'].map(file => createHash('sha256').update(readFileSync(file)).digest('hex'));
    const before = files();
    writeFileSync(gate, '');
    assert.deepEqual(await pending, { status: 1, receipt: { state: 'conflict' } });
    assert.deepEqual(files(), before, 'the check changed the history or its journal');
  });

test('a delivery follows successive writers through an exclusive lock and a reserved lock', async t => {
  const { root, history, conversation } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'successive-writers' };
  const { checkoutId } = await Effect.runPromise(checkoutIdentity(root));
  const grant = conversation(session, 'capture-grant');
  const writer = new DatabaseSync(history);
  t.onTestFinished(() => writer.close());
  writer.exec('BEGIN EXCLUSIVE; UPDATE tracedecay_capture SET cursor=cursor+1');
  const handoff = setTimeout(() => writer.exec('COMMIT; BEGIN IMMEDIATE'), 1_100);
  const release = setTimeout(() => writer.exec('ROLLBACK'), 2_500);
  t.onTestFinished(() => { clearTimeout(handoff); clearTimeout(release); });

  const admitted: number[] = [];
  const saved = await Effect.runPromise(Effect.scoped(captureHistory(history, session, Effect.succeed(checkoutId),
    { nativeRunId: undefined }, ({ cursor, consentRevision, delivery }) => {
      admitted.push(cursor);
      return { ...session, operation: 'record', runId: 'Stop:' + anonymousRun(cursor, delivery), revision: null, cursor, consentRevision,
        messages: [{ id: 'last_assistant_message', role: 'assistant', text: 'after both writers' }] };
    })));
  assert.deepEqual(admitted, [grant.cursor + 1]);
  assert.equal(cursorOf(saved), grant.cursor + 2);
  assert.equal(conversation(session, 'capture-status').cursor, cursorOf(saved));
  assert.deepEqual(recalled(conversation, session, 'after both writers'), [savedReceipt(saved).runId]);
});

test('copies wait for a journaled write and report the committed native ID as stale', async t => {
  const { scratch, history, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'busy-replay' };
  const grant = conversation(session, 'capture-grant');
  const writer = new DatabaseSync(history);
  t.onTestFinished(() => writer.close());
  writer.exec('BEGIN EXCLUSIVE; UPDATE tracedecay_capture SET cursor=cursor+1');
  const clock = hookClock(scratch);
  const event = { ...base, session_id: session.sessionId, turn_id: 'repeated', last_assistant_message: 'one response' };
  const answered: Delivery[] = [];
  const pending = Promise.all(Array.from({ length: 4 }, () =>
    deliver(event, undefined, undefined, clock.file).then(copy => (answered.push(copy), copy))));
  const reach = async (condition: () => boolean) => {
    while (!condition()) {
      assert.deepEqual(answered, [], 'no copy answers while the writer holds the history');
      await new Promise(done => setTimeout(done, 10));
    }
  };
  // Every copy has started its first two-second wait.
  await reach(() => clock.opened(0).size === 4);
  // End that wait while the writer's rollback journal is on disk. Behind the
  // exclusive lock each attempt opens the history and fails, so a copy that
  // opens it twice more has decided to keep waiting instead of answering. The
  // clock then stays put, so the four-second limit cannot end the wait.
  clock.set(2_000);
  await reach(() => {
    const opened = clock.opened(2_000);
    return opened.size === 4 && [...opened.values()].every(count => count >= 2);
  });
  writer.exec('ROLLBACK');
  const copies = await pending;
  assert.deepEqual(copies.map(({ status }) => status).sort(), [0, 1, 1, 1], JSON.stringify(copies));
  for (const { status, receipt } of copies) if (status) assert.deepEqual(receipt, { state: 'stale' });
  assert.equal(conversation(session, 'capture-status').cursor, grant.cursor + 1);
  assert.deepEqual(recalled(conversation, session, event.last_assistant_message), ['Stop:id:repeated']);
});

test('a pending hook can follow several short writers past its first wait', async t => {
  const { history, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'busy-session' };
  const grant = conversation(session, 'capture-grant');
  const writer = new DatabaseSync(history);
  t.onTestFinished(() => { writer.isOpen && writer.close(); });
  // Keep the file lock between commits. Otherwise the hook can take it during
  // a handoff, or its shared lock can make the writer's COMMIT busy.
  writer.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE tracedecay_capture SET cursor=cursor+1');
  const { turn_id, ...event } = base;
  const pending = deliver({ ...event, session_id: session.sessionId, last_assistant_message: 'after all handoffs' });
  const timers = [500, 1_000, 1_500, 2_000].map(ms => setTimeout(() =>
    writer.exec('COMMIT; BEGIN IMMEDIATE; UPDATE tracedecay_capture SET cursor=cursor+1'), ms));
  timers.push(setTimeout(() => { writer.exec('COMMIT'); writer.close(); }, 2_750));
  t.onTestFinished(() => timers.forEach(clearTimeout));

  const result = await pending;
  assert.equal(result.status, 0, JSON.stringify(result));
  assert.equal(savedReceipt(result.receipt).runId.split(':hook:')[0], 'Stop:cursor:' + (grant.cursor + 5));
  assert.equal(savedReceipt(result.receipt).cursor, grant.cursor + 6);
  assert.equal(conversation(session, 'capture-status').cursor, savedReceipt(result.receipt).cursor);
  assert.deepEqual(recalled(conversation, session, 'after all handoffs'), [savedReceipt(result.receipt).runId]);
});

test('a hook behind writers that never pause answers before its host kills it', async t => {
  const { history, conversation, deliver, base } = await fixture(t);
  const { hooks }: HookConfig = JSON.parse(await readFile(join(plugin, 'hooks/hooks-codex.json'), 'utf8'));
  const hook = hooks.Stop?.[0].hooks[0];
  assert.ok(hook);
  assert.equal(hook.timeout, 5);
  const session = { provider: 'codex', sessionId: 'endless-writers' };
  conversation(session, 'capture-grant');
  const event = { ...base, session_id: session.sessionId, last_assistant_message: 'behind every writer' };
  const writer = new DatabaseSync(history);
  t.onTestFinished(() => { writer.isOpen && writer.close(); });
  writer.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE tracedecay_capture SET cursor=cursor+1');
  // Every commit is progress, which used to extend the wait to 16 seconds.
  const commits = setInterval(() =>
    writer.exec('COMMIT; BEGIN IMMEDIATE; UPDATE tracedecay_capture SET cursor=cursor+1'), 400);
  t.onTestFinished(() => clearInterval(commits));
  const started = performance.now();
  const [killable, reported] = await Promise.all([deliver(event, undefined, hook), deliver(event)]);
  console.info('answered after ' + Math.round(performance.now() - started) + ' ms');
  assert.equal(killable.status, 1, 'a killed hook has no exit status');
  assert.deepEqual(reported, { status: 1, receipt: { state: 'conflict' } });
  clearInterval(commits);
  writer.exec('COMMIT');
  writer.close();
  const sent = await deliver(event);
  assert.equal(sent.status, 0, 'neither refused delivery was recorded, so the event can be sent again');
  assert.deepEqual(recalled(conversation, session, 'behind every writer'), [savedReceipt(sent.receipt).runId]);
});

test('a pending hook follows writers that commit between journal checks', async t => {
  const { root, history, conversation } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'late-writes' };
  const checkout = Effect.succeed((await Effect.runPromise(checkoutIdentity(root))).checkoutId);
  const grant = conversation(session, 'capture-grant');
  const writer = new DatabaseSync(history);
  writer.exec('BEGIN IMMEDIATE');
  // SQLite's busy wait blocks this thread, often for longer than its 250 ms
  // timeout. Commit whenever the hook yields so every window sees a new commit.
  const started = performance.now();
  let commits = 0;
  const commit = setInterval(() => {
    writer.exec('UPDATE tracedecay_capture SET cursor=cursor+1; COMMIT');
    commits++;
    if (performance.now() - started < 4_800) writer.exec('BEGIN IMMEDIATE');
    else clearInterval(commit);
  }, 10);
  t.onTestFinished(() => { clearInterval(commit); writer.close(); });

  const admitted: number[] = [];
  const runId = 'Stop:id:pending';
  const saved = await Effect.runPromise(Effect.scoped(captureHistory(history, session, checkout,
    { nativeRunId: runId }, ({ cursor, consentRevision }) => {
      admitted.push(cursor);
      return { ...session, operation: 'record', runId, revision: null, cursor, consentRevision,
        messages: [{ id: 'last_assistant_message', role: 'assistant', text: 'after late writes' }] };
    })));
  assert.deepEqual(admitted, [grant.cursor + commits]);
  assert.equal(cursorOf(saved), grant.cursor + commits + 1);
  assert.equal(conversation(session, 'capture-status').cursor, cursorOf(saved));
  assert.deepEqual(recalled(conversation, session, 'after late writes'), [runId]);
});

for (const [phase, lock] of [['initial', 'EXCLUSIVE'], ['extended', 'EXCLUSIVE'], ['extended', 'IMMEDIATE']]) {
  test(`a hook refuses a separately granted history during the ${phase} wait behind BEGIN ${lock}`, async t => {
    const { root, history, scratch } = await fixture(t);
    const session = { provider: 'codex', sessionId: 'replaced' };
    const checkout = Effect.succeed((await Effect.runPromise(checkoutIdentity(root))).checkoutId);
    const request = (file: string, operation: string) => Effect.runPromise(Effect.scoped(
      conversationHistory(file, { ...session, operation }, checkout)));
    const original = join(scratch, 'original.sqlite');
    const replacement = join(scratch, 'replacement.sqlite');
    const first = await request(history, 'capture-grant');
    const second = await request(replacement, 'capture-grant');
    assert.ok('consentRevision' in first && 'consentRevision' in second);
    assert.notEqual(first.consentRevision, second.consentRevision);

    const writer = new DatabaseSync(history);
    t.onTestFinished(() => { writer.isOpen && writer.close(); });
    writer.exec('BEGIN ' + lock);
    // The hook's first attempt blocks this thread. Start the timer beforehand
    // so the swap runs at the first yield after the initial two-second window.
    const swap = setTimeout(() => {
      renameSync(history, original);
      renameSync(replacement, history);
    }, phase === 'initial' ? 100 : 2_050);
    t.onTestFinished(() => clearTimeout(swap));
    const runId = 'Stop:id:pending';
    const pending = Effect.runPromise(Effect.scoped(captureHistory(history, session, checkout,
      { nativeRunId: runId }, ({ cursor, consentRevision }) => ({ ...session, operation: 'record', runId,
        revision: null, cursor, consentRevision,
        messages: [{ id: 'last_assistant_message', role: 'assistant', text: 'pending event' }] }))));
    if (phase === 'extended') setImmediate(() => {
      // Backdating mtime before creation also changes birthtime on macOS,
      // making this look like a different history before the actual swap.
      const later = new Date(Date.now() + 1_000);
      utimesSync(history, later, later);
    });

    await assert.rejects(pending, { reason: 'stale' });
    writer.close();
    for (const [file, grant] of [[original, first], [history, second]] as const) {
      assert.deepEqual(await request(file, 'capture-status'), grant);
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        assert.deepEqual(db.prepare('SELECT runId FROM tracedecay_exchanges').all(), []);
      } finally {
        db.close();
      }
    }
  });
}

test('cancelling a delivery that is waiting for the lock leaves the cursor unchanged', async t => {
  const { history, conversation, deliver, base } = await fixture(t);
  const event = { ...base, session_id: 'cancelled', last_assistant_message: 'cancelled marker' };
  const session = { provider: 'codex', sessionId: event.session_id };
  const grant = conversation(session, 'capture-grant');
  const writer = new DatabaseSync(history);
  t.onTestFinished(() => { writer.isOpen && writer.close(); });
  writer.exec('BEGIN IMMEDIATE');
  const controller = new AbortController();
  const cancelled = deliver(event, controller.signal);
  await new Promise(done => setTimeout(done, 300));
  controller.abort();
  assert.deepEqual(await cancelled, { aborted: true });
  writer.exec('ROLLBACK');
  assert.deepEqual(conversation(session, 'capture-status'), grant);
  const redelivered = await deliver(event);
  assert.equal(redelivered.status, 0);
  assert.equal(savedReceipt(redelivered.receipt).cursor, grant.cursor + 1);
});

test('a busy commit keeps the admitted observation until a short reader finishes', async t => {
  const { root, history, conversation } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'reader' };
  const { checkoutId } = await Effect.runPromise(checkoutIdentity(root));
  const grant = conversation(session, 'capture-grant');
  const reader = new DatabaseSync(history, { readOnly: true });
  t.onTestFinished(() => { reader.isOpen && reader.close(); });
  reader.exec('BEGIN; SELECT * FROM tracedecay_capture');
  const admitted: number[] = [];
  const runId = 'PostToolUse:id:tool';
  const saved = await Effect.runPromise(Effect.scoped(captureHistory(history, session, Effect.succeed(checkoutId),
    { nativeRunId: runId }, ({ cursor, consentRevision }) => {
      admitted.push(cursor);
      if (admitted.length === 1) setImmediate(() => reader.close());
      return { ...session, operation: 'capture-gap', runId,
        revision: null, cursor, consentRevision, gap: 'source-unavailable' };
    })));
  assert.deepEqual(admitted, [grant.cursor]);
  assert.equal(cursorOf(saved), grant.cursor + 1);
  assert.equal(conversation(session, 'capture-status').cursor, cursorOf(saved));
  assert.deepEqual(conversation(session, 'expand', { runId: savedReceipt(saved).runId, revision: savedReceipt(saved).revision, budget: 100 }),
    { state: 'evidence-gap', runId: savedReceipt(saved).runId, revision: savedReceipt(saved).revision, gap: 'source-unavailable' });
});

test('a history replaced during the last busy commit is reported as stale', async t => {
  const { root, history, scratch } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'replaced-at-commit' };
  const { checkoutId } = await Effect.runPromise(checkoutIdentity(root));
  const request = (file: string, operation: string) => Effect.runPromise(Effect.scoped(
    conversationHistory(file, { ...session, operation }, Effect.succeed(checkoutId))));
  const original = join(scratch, 'original.sqlite');
  const replacement = join(scratch, 'replacement.sqlite');
  const first = await request(history, 'capture-grant');
  const second = await request(replacement, 'capture-grant');
  const reader = new DatabaseSync(history, { readOnly: true });
  t.onTestFinished(() => { reader.isOpen && reader.close(); });
  reader.exec('BEGIN; SELECT * FROM tracedecay_capture');

  // Pass the retry cutoff before COMMIT so its busy error is the final one.
  let checks = 0;
  const checkout = Effect.suspend(() => ++checks === 2
    ? Effect.sleep(2_050).pipe(Effect.as(checkoutId)) : Effect.succeed(checkoutId));
  const { exec } = DatabaseSync.prototype;
  let commits = 0;
  rs.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
    if (sql === 'COMMIT' && this.location() === history && ++commits === 1) {
      renameSync(history, original);
      renameSync(replacement, history);
    }
    return exec.call(this, sql);
  });
  const runId = 'PostToolUse:id:tool';
  await assert.rejects(Effect.runPromise(Effect.scoped(captureHistory(history, session, checkout,
    { nativeRunId: runId }, ({ cursor, consentRevision }) => ({ ...session, operation: 'capture-gap', runId,
      revision: null, cursor, consentRevision, gap: 'source-unavailable' })))), { reason: 'stale' });
  assert.equal(commits, 1);
  rs.restoreAllMocks();
  reader.close();
  assert.deepEqual(await request(original, 'capture-status'), first);
  assert.deepEqual(await request(history, 'capture-status'), second);
});

test('interrupting an admitted capture before commit rolls back its cursor and record', async t => {
  const { root, history, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'interrupted' };
  const execute = (request: unknown, checkout = Effect.succeed(root), signal?: AbortSignal) =>
    Effect.runPromise(Effect.scoped(conversationHistory(history, request, checkout)), signal ? { signal } : {});
  const grant = await execute({ ...session, operation: 'capture-grant' });
  const initialCursor = cursorOf(grant);
  const admitted: number[] = [];
  const admit = (runId: string): CaptureAdmission => ({ cursor, consentRevision }) => {
    admitted.push(cursor);
    return { ...session, operation: 'record', runId, revision: null, cursor, consentRevision,
      messages: [{ id: 'last_assistant_message', role: 'assistant', text: base.last_assistant_message }] };
  };
  const writing = await Effect.runPromise(Deferred.make());
  let checks = 0;
  const checkout = Effect.gen(function* () {
    if (++checks === 2) {
      yield* Deferred.succeed(writing, undefined);
      yield* Effect.never;
    }
    return root;
  });
  const controller = new AbortController();
  const interrupted = Effect.runPromise(Effect.scoped(captureHistory(history, session, checkout, { nativeRunId: 'first' }, admit('first'))),
    { signal: controller.signal });
  await Effect.runPromise(Deferred.await(writing));
  controller.abort();
  await assert.rejects(interrupted, /interrupt/i);
  assert.deepEqual(await execute({ ...session, operation: 'capture-status' }), grant);
  const saved = await Effect.runPromise(Effect.scoped(
    captureHistory(history, session, Effect.succeed(root), { nativeRunId: 'first' }, admit('first'))));
  assert.equal(cursorOf(saved), initialCursor + 1);
  assert.deepEqual(admitted, [initialCursor, initialCursor]);
  // An admission must stay within the delivery's own session and capture operations.
  await assert.rejects(Effect.runPromise(Effect.scoped(captureHistory(history, session, Effect.succeed(root),
    { nativeRunId: 'x' }, ({ cursor, consentRevision }) => ({ ...session, sessionId: 'other', operation: 'capture-gap', runId: 'x',
      revision: null, cursor, consentRevision, gap: 'source-unavailable' })))), { reason: 'invalid-input' });
  await execute({ ...session, operation: 'capture-revoke' });
  await assert.rejects(Effect.runPromise(Effect.scoped(captureHistory(history, session, Effect.succeed(root),
    { nativeRunId: 'after-revoke' }, admit('after-revoke')))), { reason: 'denied' });
  assert.deepEqual(admitted, [initialCursor, initialCursor]);
});

// Stop the installed process at actual module load and SQLite boundaries.
// The journal and the history use distinct connections.
const killHook = 'data:text/javascript,' + encodeURIComponent(`
import { registerHooks, syncBuiltinESMExports } from 'node:module';
const stop = () => process.kill(process.pid, 'SIGKILL');
const phase = process.env.TD_KILL_PHASE;
registerHooks({ load(url, context, next) {
  if (phase === 'loading' && url.endsWith('/hook.mjs')) stop();
  return next(url, context);
}});
const sqlite = process.getBuiltinModule('node:sqlite');
const { DatabaseSync } = sqlite;
sqlite.DatabaseSync = class extends DatabaseSync {
  constructor(...args) {
    super(...args);
    const file = this.location();
    this.history = file === process.env.TRACEDECAY_HOOK_HISTORY;
    this.markers = file === process.env.TRACEDECAY_HOOK_HISTORY + '.hooks';
  }
  exec(sql) {
    try {
      const result = super.exec(sql);
      if (this.history && phase === 'rotate' && sql === 'END')
        super.exec("UPDATE tracedecay_capture SET revision=lower(hex(randomblob(32)))");
      if (this.markers && phase === 'creating' && sql.startsWith('CREATE TABLE pending')) stop();
      // The marker is saved. Keep every later journal access busy.
      if (this.history && phase?.startsWith('busy') && sql === 'END') {
        globalThis.holder = new DatabaseSync(process.env.TRACEDECAY_HOOK_HISTORY + '.hooks');
        globalThis.holder.exec('BEGIN IMMEDIATE');
      }
      if (this.history && phase?.endsWith('committed') && sql === 'COMMIT') stop();
      return result;
    } catch (error) {
      if (this.history && phase === 'waiting' && sql === 'BEGIN IMMEDIATE' && error && typeof error === 'object' && 'errcode' in error && error.errcode === 5) stop();
      throw error;
    }
  }
};
syncBuiltinESMExports();
`);

test('a killed hook leaves one visible loss only after consent and before commit', async t => {
  const { history, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'interrupted-deliveries' };
  const grant = conversation(session, 'capture-grant');
  const event = { ...base, session_id: session.sessionId, last_assistant_message: 'private missing reply' };
  const kill = async (phase: string) => {
    const result = await deliver({ ...event, turn_id: phase }, undefined, undefined, undefined,
      { NODE_OPTIONS: '--import ' + killHook, TD_KILL_PHASE: phase });
    assert.equal(result.status, null, phase);
  };
  await kill('loading');
  assert.equal(existsSync(history + '.hooks'), false);
  await kill('committed');
  const writer = new DatabaseSync(history);
  try {
    writer.exec('BEGIN IMMEDIATE');
    await kill('waiting');
    await kill('waiting');
  } finally {
    writer.close();
  }
  const bytes = readFileSync(history + '.hooks');
  for (const secret of [event.last_assistant_message, session.sessionId, grant.consentRevision, 'Stop:id:waiting',
    createHash('sha256').update(event.last_assistant_message).digest('hex')]) assert.equal(bytes.includes(secret), false);
  const next = await deliver({ ...event, turn_id: 'next', last_assistant_message: 'next reply' });
  assert.equal(savedReceipt(next.receipt).cursor, grant.cursor + 3);
  const status = conversation(session, 'capture-status');
  assert.equal(status.gaps.length, 1);
  assert.equal(status.gaps[0].gap, 'source-unavailable');
  assert.match(status.gaps[0].runId, /^hook-lost:/);
  assert.deepEqual(conversation(session, 'handoff').gaps, status.gaps);
  assert.deepEqual(recalled(conversation, session, 'private missing reply'), ['Stop:id:committed']);
  assert.equal(savedReceipt((await deliver({ ...event, turn_id: 'later' })).receipt).cursor, savedReceipt(next.receipt).cursor + 1);
});

test('a busy journal cannot move an in-flight hook to a replacement grant', async t => {
  const { history, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'rotation' };
  const grant = conversation(session, 'capture-grant');
  const event = { ...base, session_id: session.sessionId };
  const saved = await deliver({ ...event, turn_id: 'initial' });
  const journal = new DatabaseSync(history + '.hooks');
  try {
    journal.exec('BEGIN IMMEDIATE');
    const refused = await deliver({ ...event, turn_id: 'old-grant' }, undefined, undefined, undefined,
      { NODE_OPTIONS: '--import ' + killHook, TD_KILL_PHASE: 'rotate' });
    assert.deepEqual(refused, { status: 1, receipt: { state: 'denied' } });
    const renewed = conversation(session, 'capture-grant');
    assert.equal(renewed.state, 'enabled');
    assert.deepEqual(conversation(session, 'capture-status'), renewed);
  } finally {
    journal.close();
  }
  const current = conversation(session, 'capture-status');
  assert.notEqual(current.consentRevision, grant.consentRevision);
  assert.equal(current.cursor, savedReceipt(saved.receipt).cursor);
});

test('revocation and erasure discard abandoned hook deliveries before regrant', async t => {
  const { root, history, conversation, deliver, base } = await fixture(t);
  for (const operation of ['capture-revoke', 'erase']) {
    const session = { provider: 'codex', sessionId: 'abandoned-' + operation };
    conversation(session, 'capture-grant');
    const event = { ...base, session_id: session.sessionId };
    const { cursor } = savedReceipt((await deliver({ ...event, turn_id: 'saved' })).receipt);
    await loseDelivery(history, deliver, event);
    const busy = new DatabaseSync(history + '.hooks');
    try {
      busy.exec('BEGIN IMMEDIATE');
      const checkout = Effect.succeed((await Effect.runPromise(checkoutIdentity(root))).checkoutId);
      const committed = operation === 'erase' ? { erased: 1 } : { state: 'disabled', cursor };
      assert.deepEqual(await Effect.runPromise(Effect.scoped(conversationHistory(history,
        { ...session, operation }, checkout))), { ...committed, markerCleanup: 'pending' });
      assert.equal(conversation(session, 'capture-status').state, 'disabled');
      assert.equal(pendingMarkers(history), 1);
    } finally {
      busy.close();
    }
    // The runs are already erased, so a repeated erase only finishes the cleanup.
    assert.deepEqual(conversation(session, operation), operation === 'erase' ? { erased: 0 } : { state: 'disabled', cursor });
    assert.equal(pendingMarkers(history), 0);
    const grant = conversation(session, 'capture-grant');
    assert.equal(savedReceipt((await deliver({ ...event, turn_id: 'next' })).receipt).cursor, grant.cursor + 1);
  }
});

// The journal can set pragmas in the same exec call as BEGIN IMMEDIATE.
const onBusy = (file: string, statement: string, release: () => void) => {
  const { exec } = DatabaseSync.prototype;
  let released = false;
  const mock = rs.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
    try {
      return exec.call(this, sql);
    } catch (error) {
      if (!released && error && typeof error === 'object' && 'errcode' in error && error.errcode === 5 && this.location() === file && sql.endsWith(statement)) {
        released = true;
        release();
      }
      throw error;
    }
  });
  return () => {
    mock.mockRestore();
    return released;
  };
};

// The hook has read consent and written its marker, and still holds its read
// lock on the history until the file TD_GATE exists.
const pauseAfterMarker = 'data:text/javascript,' + encodeURIComponent(`
import { existsSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const sqlite = process.getBuiltinModule('node:sqlite');
const { DatabaseSync } = sqlite;
const gate = process.env.TD_GATE;
sqlite.DatabaseSync = class extends DatabaseSync {
  exec(sql) {
    if (sql === 'END') {
      writeFileSync(gate + '.reached', '');
      const sleep = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(gate)) Atomics.wait(sleep, 0, 0, 10);
    }
    return super.exec(sql);
  }
};
syncBuiltinESMExports();
`);

test('withdrawal waits for an overlapping hook, then denies it and clears its marker', async t => {
  const { root, scratch, history, conversation, deliver, base } = await fixture(t);
  const checkout = Effect.succeed((await Effect.runPromise(checkoutIdentity(root))).checkoutId);
  for (const operation of ['capture-revoke', 'erase']) {
    const session = { provider: 'codex', sessionId: 'overlapping-' + operation };
    conversation(session, 'capture-grant');
    const event = { ...base, session_id: session.sessionId };
    const { cursor } = savedReceipt((await deliver({ ...event, turn_id: 'saved' })).receipt);
    const gate = join(scratch, 'gate-' + operation);
    let answered;
    const overlapping = deliver({ ...event, turn_id: 'overlapping', last_assistant_message: 'after withdrawal' },
      undefined, undefined, undefined, { NODE_OPTIONS: '--import ' + pauseAfterMarker, TD_GATE: gate })
      .then(answer => answered = answer);
    while (!existsSync(gate + '.reached')) {
      assert.equal(answered, undefined, 'the hook answered before it wrote its marker');
      await new Promise(done => setTimeout(done, 10));
    }
    assert.equal(pendingMarkers(history), 1);
    const restore = onBusy(history, 'COMMIT', () => writeFileSync(gate, ''));
    let result;
    try {
      result = await Effect.runPromise(Effect.scoped(conversationHistory(history, { ...session, operation }, checkout)));
    } finally {
      writeFileSync(gate, '');
      assert.equal(restore(), true, 'the hook made COMMIT busy');
    }
    assert.deepEqual(result, operation === 'erase' ? { erased: 1 } : { state: 'disabled', cursor });
    assert.deepEqual(await overlapping, { status: 1, receipt: { state: 'denied' } });
    assert.equal(pendingMarkers(history), 0);
    assert.deepEqual(conversation(session, 'capture-status'), { state: 'disabled', cursor });
    const db = new DatabaseSync(history, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT count(*) AS n FROM tracedecay_exchanges WHERE runId='Stop:id:overlapping'").get()?.n, 0);
    } finally {
      db.close();
    }
  }
});

test('withdrawal waits for a hook that is briefly using the journal', async t => {
  const { root, history, conversation, deliver, base } = await fixture(t);
  const checkout = Effect.succeed((await Effect.runPromise(checkoutIdentity(root))).checkoutId);
  for (const operation of ['capture-revoke', 'erase']) {
    const session = { provider: 'codex', sessionId: 'short-journal-' + operation };
    conversation(session, 'capture-grant');
    const event = { ...base, session_id: session.sessionId };
    const { cursor } = savedReceipt((await deliver({ ...event, turn_id: 'saved' })).receipt);
    await loseDelivery(history, deliver, event);
    const busy = new DatabaseSync(history + '.hooks');
    t.onTestFinished(() => { busy.isOpen && busy.close(); });
    busy.exec('BEGIN IMMEDIATE');
    const restore = onBusy(history + '.hooks', 'BEGIN IMMEDIATE', () => busy.close());
    const result = await Effect.runPromise(Effect.scoped(conversationHistory(history, { ...session, operation }, checkout)));
    assert.equal(restore(), true, 'the first cleanup found the journal busy');
    assert.deepEqual(result, operation === 'erase' ? { erased: 1 } : { state: 'disabled', cursor });
    assert.equal(pendingMarkers(history), 0);
  }
});

test('a withdrawal that cannot commit answers conflict and changes nothing', async t => {
  const { root, history, conversation, deliver, base } = await fixture(t);
  const checkout = Effect.succeed((await Effect.runPromise(checkoutIdentity(root))).checkoutId);
  const session = { provider: 'codex', sessionId: 'uncommitted' };
  conversation(session, 'capture-grant');
  const event = { ...base, session_id: session.sessionId, last_assistant_message: 'kept reply' };
  const { runId } = savedReceipt((await deliver({ ...event, turn_id: 'saved' })).receipt);
  await loseDelivery(history, deliver, event);
  const before = conversation(session, 'capture-status');
  const reader = new DatabaseSync(history, { readOnly: true });
  t.onTestFinished(() => { reader.isOpen && reader.close(); });
  for (const operation of ['capture-revoke', 'erase']) {
    reader.exec('BEGIN; SELECT * FROM tracedecay_capture');
    await assert.rejects(Effect.runPromise(Effect.scoped(conversationHistory(history,
      { ...session, operation }, checkout))), { reason: 'conflict' });
    reader.exec('ROLLBACK');
    assert.deepEqual(conversation(session, 'capture-status'), before);
    assert.deepEqual(recalled(conversation, session, 'kept reply'), [runId]);
    assert.equal(pendingMarkers(history), 1);
  }
  reader.close();
  assert.deepEqual(conversation(session, 'erase'), { erased: 1 });
  assert.equal(pendingMarkers(history), 0);
});

test('an expired marker or a journal moved with its history cannot create a gap', async t => {
  const { root, history, scratch, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'moved-history' };
  const grant = conversation(session, 'capture-grant');
  const event = { ...base, session_id: session.sessionId };
  const interrupt = async () => {
    const writer = new DatabaseSync(history);
    try {
      writer.exec('BEGIN IMMEDIATE');
      const result = await deliver(event, undefined, undefined, undefined,
        { NODE_OPTIONS: '--import ' + killHook, TD_KILL_PHASE: 'waiting' });
      assert.equal(result.status, null);
    } finally {
      writer.close();
    }
  };
  await interrupt();
  const journal = new DatabaseSync(history + '.hooks');
  try {
    assert.equal(journal.prepare('UPDATE pending SET started=0').run().changes, 1);
  } finally {
    journal.close();
  }
  assert.equal(savedReceipt((await deliver({ ...event, turn_id: 'after-expiry' })).receipt).cursor, grant.cursor + 1);
  await interrupt();
  const moved = join(scratch, 'moved.sqlite');
  renameSync(history, moved);
  renameSync(history + '.hooks', moved + '.hooks');
  const next = await Effect.runPromise(Effect.scoped(captureHook(root, moved, session.provider,
    Buffer.from(JSON.stringify({ ...event, turn_id: 'after-move' })))));
  assert.equal(cursorOf(next), grant.cursor + 2);
});

const dying = (phase: string) => ({ NODE_OPTIONS: '--import ' + killHook, TD_KILL_PHASE: phase });
const loseDelivery = async (history: string, deliver: Fixture['deliver'], event: object) => {
  const writer = new DatabaseSync(history);
  try {
    writer.exec('BEGIN IMMEDIATE');
    assert.equal((await deliver(event, undefined, undefined, undefined, dying('waiting'))).status, null);
  } finally {
    writer.close();
  }
};
type Marker = { id: string; grantKey: string; owner: string; event: string };
const markers = (history: string) => {
  const journal = new DatabaseSync(history + '.hooks', { readOnly: true });
  try {
    return journal.prepare('SELECT id, grantKey, owner, event FROM pending').all() as Marker[];
  } finally {
    journal.close();
  }
};

const pendingMarkers = (history: string) => markers(history).length;

test('the journal bounds pending deliveries across sessions and drops future dates', async t => {
  const { history, conversation, deliver, base } = await fixture(t);
  for (const sessionId of ['first', 'second']) conversation({ provider: 'codex', sessionId }, 'capture-grant');
  await loseDelivery(history, deliver, { ...base, session_id: 'first', turn_id: 'original' });
  const [first] = markers(history);
  assert.ok(first);
  const journal = new DatabaseSync(history + '.hooks');
  try {
    // Fill the first session's window without starting hundreds of hook processes.
    const now = Date.now();
    journal.prepare('UPDATE pending SET started=?').run(now - 1000);
    journal.prepare(`WITH RECURSIVE slots(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM slots WHERE n<256)
      INSERT INTO pending SELECT 'slot-' || n, grantKey, owner, lower(hex(randomblob(32))), afterSequence,
        CASE WHEN n=256 THEN ? ELSE ? + n END, pid FROM pending CROSS JOIN slots WHERE id=?`)
      .run(now + 86_400_000, now - 1000, first.id);
  } finally {
    journal.close();
  }
  await loseDelivery(history, deliver, { ...base, session_id: 'second', turn_id: 'latest' });
  const pending = markers(history);
  assert.equal(pending.length, 256);
  assert.equal(pending.filter(row => row.owner !== first.owner).length, 1);
  assert.ok(!pending.some(row => row.id === first.id || row.id === 'slot-256'));
});

test('pending identity follows the native event even when its message changes', async t => {
  const { history, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'same-native-event' };
  const grant = conversation(session, 'capture-grant');
  const event = { ...base, session_id: session.sessionId, turn_id: 'repeated' };
  await loseDelivery(history, deliver, { ...event, last_assistant_message: 'first text' });
  await loseDelivery(history, deliver, { ...event, last_assistant_message: 'second text' });
  assert.deepEqual(conversation(session, 'capture-status'), grant);
  const pending = markers(history);
  assert.equal(pending.length, 2);
  const [first, second] = pending;
  assert.ok(first && second);
  assert.notEqual(first.id, second.id);
  assert.equal(second.grantKey, first.grantKey);
  assert.equal(second.owner, first.owner);
  assert.equal(second.event, first.event);
  await loseDelivery(history, deliver, { ...event, turn_id: 'other', last_assistant_message: 'first text' });
  assert.equal(pendingMarkers(history), 3);
  assert.equal(new Set(markers(history).map(marker => marker.event)).size, 2);
});

test('a history replaced by a copy with the same grant does not inherit its markers', async t => {
  const { history, scratch, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'copied-history' };
  const grant = conversation(session, 'capture-grant');
  const event = { ...base, session_id: session.sessionId };
  await loseDelivery(history, deliver, { ...event, turn_id: 'before-copy' });
  const [before] = markers(history);
  assert.ok(before);
  const copy = join(scratch, 'copy.sqlite');
  copyFileSync(history, copy);
  const { ino } = statSync(history, { bigint: true });
  renameSync(copy, history);
  assert.notEqual(statSync(history, { bigint: true }).ino, ino);
  assert.deepEqual(conversation(session, 'capture-status'), grant);
  await loseDelivery(history, deliver, { ...event, turn_id: 'after-copy' });
  assert.equal(pendingMarkers(history), 1);
  const [after] = markers(history);
  assert.ok(after);
  assert.equal(after.grantKey, before.grantKey);
  assert.notEqual(after.owner, before.owner);
  assert.notEqual(after.event, before.event);
  assert.equal(savedReceipt((await deliver({ ...event, turn_id: 'next' })).receipt).cursor, grant.cursor + 2);
  assert.deepEqual(conversation(session, 'capture-status').gaps.map(({ runId }: { runId: string }) => runId), ['hook-lost:' + after.event]);
});

test('imported erasure clears pending markers once and preserves a later grant on replay', async t => {
  const { history, scratch, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'imported-erasure' };
  const source = join(scratch, 'source.sqlite');
  conversation(session, 'capture-grant', {}, source);
  conversation(session, 'erase', {}, source);
  const { archive } = conversation(session, 'export', {}, source);
  assert.equal(archive.scopeErased, true);
  const event = { ...base, session_id: session.sessionId };
  conversation(session, 'capture-grant');
  await loseDelivery(history, deliver, { ...event, turn_id: 'before-erase' });
  assert.equal(pendingMarkers(history), 1);
  conversation(session, 'import', { archive });
  assert.equal(conversation(session, 'capture-status').state, 'disabled');
  assert.equal(pendingMarkers(history), 0);
  const fresh = conversation(session, 'capture-grant');
  await loseDelivery(history, deliver, { ...event, turn_id: 'after-erase' });
  const pending = markers(history);
  assert.equal(pending.length, 1);
  conversation(session, 'import', { archive });
  assert.deepEqual(conversation(session, 'capture-status'), fresh);
  assert.deepEqual(markers(history), pending);
});

test('a journal whose creation was cut off blocks neither withdrawal nor later markers', async t => {
  const { history, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'cut-off-journal' };
  const event = { ...base, session_id: session.sessionId };
  for (const operation of ['capture-revoke', 'erase']) {
    conversation(session, 'capture-grant');
    await rm(history + '.hooks', { force: true });
    assert.equal((await deliver(event, undefined, undefined, undefined, dying('creating'))).status, null);
    assert.equal(statSync(history + '.hooks').size, 0);
    conversation(session, operation);
    assert.equal(conversation(session, 'capture-status').state, 'disabled');
    assert.equal(pendingMarkers(history), 0);
  }
  const grant = conversation(session, 'capture-grant');
  await rm(history + '.hooks');
  assert.equal((await deliver(event, undefined, undefined, undefined, dying('creating'))).status, null);
  await loseDelivery(history, deliver, { ...event, turn_id: 'lost' });
  assert.equal(savedReceipt((await deliver({ ...event, turn_id: 'next' })).receipt).cursor, grant.cursor + 2);
  assert.equal(conversation(session, 'capture-status').gaps.length, 1);
});

test('withdrawal reports a stranded marker rollback journal until cleanup can finish', async t => {
  const { history, conversation } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'orphaned-rollback' };
  const { cursor } = conversation(session, 'capture-grant');
  const rollback = history + '.hooks-journal';
  writeFileSync(rollback, 'unpaired', { mode: 0o600 });
  assert.deepEqual(conversation(session, 'capture-revoke'), { state: 'disabled', cursor, markerCleanup: 'pending' });
  assert.equal(conversation(session, 'capture-status').state, 'disabled');
  assert.equal(readFileSync(rollback, 'utf8'), 'unpaired');
  assert.equal(existsSync(history + '.hooks'), false);
  await rm(rollback);
  assert.deepEqual(conversation(session, 'capture-revoke'), { state: 'disabled', cursor });
});

test('erasing a history that lost its consent ledger succeeds and discards its markers', async t => {
  const { history, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'lost-ledger' };
  conversation(session, 'capture-grant');
  const event = { ...base, session_id: session.sessionId };
  assert.equal((await deliver({ ...event, turn_id: 'saved' })).status, 0);
  await loseDelivery(history, deliver, { ...event, turn_id: 'lost' });
  assert.equal(pendingMarkers(history), 1);
  const damaged = new DatabaseSync(history);
  try {
    damaged.exec('DROP TABLE tracedecay_capture');
  } finally {
    damaged.close();
  }
  assert.deepEqual(conversation(session, 'erase'), { erased: 1 });
  assert.equal(pendingMarkers(history), 0);
});

test('a journal that turns busy neither loses an event without a native ID nor reports it lost', async t => {
  const { history, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'busy-journal' };
  const grant = conversation(session, 'capture-grant');
  const { turn_id, ...event } = { ...base, session_id: session.sessionId };
  const saved = await deliver({ ...event, last_assistant_message: 'saved while busy' },
    undefined, undefined, undefined, dying('busy'));
  assert.equal(saved.status, 0, JSON.stringify(saved));
  assert.equal(savedReceipt(saved.receipt).cursor, grant.cursor + 1);
  assert.equal((await deliver({ ...event, last_assistant_message: 'committed while busy' },
    undefined, undefined, undefined, dying('busy-committed'))).status, null);
  assert.equal(pendingMarkers(history), 2, 'neither delivery could remove its marker');
  assert.equal(savedReceipt((await deliver(event)).receipt).cursor, grant.cursor + 3);
  assert.equal(conversation(session, 'capture-status').gaps, undefined);
  assert.equal(pendingMarkers(history), 0);
  assert.deepEqual(recalled(conversation, session, 'saved while busy'), [savedReceipt(saved.receipt).runId]);
  assert.equal(recalled(conversation, session, 'committed while busy').length, 1);
  // An event that really was lost is still reported once.
  await loseDelivery(history, deliver, event);
  assert.equal(savedReceipt((await deliver(event)).receipt).cursor, grant.cursor + 5);
  assert.equal(conversation(session, 'capture-status').gaps.length, 1);
});

test('sending an event without a native ID again keeps the gap of the lost delivery', async t => {
  const { history, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'anonymous-resend' };
  const grant = conversation(session, 'capture-grant');
  const { turn_id, ...event } = { ...base, session_id: session.sessionId, last_assistant_message: 'same reply' };
  await loseDelivery(history, deliver, event);
  // Until another hook is delivered, nothing reports the last loss.
  assert.deepEqual(conversation(session, 'capture-status'), grant);
  const first = await deliver(event);
  assert.equal(savedReceipt(first.receipt).cursor, grant.cursor + 2);
  const second = await deliver(event);
  assert.equal(savedReceipt(second.receipt).cursor, grant.cursor + 3);
  assert.equal(conversation(session, 'capture-status').gaps.length, 1);
  assert.deepEqual(recalled(conversation, session, 'same reply').sort(),
    [savedReceipt(first.receipt).runId, savedReceipt(second.receipt).runId].sort());
});

test('saving a lost native event later removes its gap', async t => {
  const { history, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'sent-again' };
  const grant = conversation(session, 'capture-grant');
  const event = { ...base, session_id: session.sessionId, last_assistant_message: 'other reply' };
  const late = { ...event, turn_id: 'late', last_assistant_message: 'late reply' };
  await loseDelivery(history, deliver, late);
  await loseDelivery(history, deliver, { ...event, turn_id: 'never' });
  assert.equal(savedReceipt((await deliver({ ...event, turn_id: 'next' })).receipt).cursor, grant.cursor + 3);
  const { gaps } = conversation(session, 'capture-status');
  assert.equal(gaps.length, 2);
  assert.equal(savedReceipt((await deliver(late)).receipt).cursor, grant.cursor + 4);
  const remaining = conversation(session, 'capture-status').gaps;
  assert.equal(remaining.length, 1, 'only the event that was never saved stays lost');
  assert.ok(gaps.some(({ runId }: { runId: string }) => runId === remaining[0].runId));
  assert.deepEqual(conversation(session, 'handoff').gaps, remaining);
  assert.deepEqual(recalled(conversation, session, 'late reply'), ['Stop:id:late']);
  assert.equal(savedReceipt((await deliver({ ...event, turn_id: 'after' })).receipt).cursor, grant.cursor + 5);
  assert.deepEqual(conversation(session, 'capture-status').gaps, remaining);
});

for (const change of ['deleted', 'moved']) test(`a history ${change} after its consent was read gets no marker at the old path`, async t => {
  const { root, scratch, history, conversation, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'gone-' + change };
  conversation(session, 'capture-grant');
  const { prepare } = DatabaseSync.prototype;
  let changes = 0;
  rs.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql) {
    // The last read before the marker is written.
    if (sql.startsWith('SELECT coalesce(max(sequence)') && this.location() === history && ++changes === 1) {
      if (change === 'moved') renameSync(history, join(scratch, 'moved.sqlite'));
      else rmSync(history);
    }
    return prepare.call(this, sql);
  });
  await assert.rejects(Effect.runPromise(Effect.scoped(captureHook(root, history, session.provider,
    Buffer.from(JSON.stringify({ ...base, session_id: session.sessionId }))))));
  assert.equal(changes, 1);
  rs.restoreAllMocks();
  assert.equal(existsSync(history), false);
  // An empty journal may remain. It must not describe the delivery.
  assert.equal(pendingMarkers(history), 0);
});

test('an error after a marker commits does not report its saved event as lost', async t => {
  const { root, history, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'late-journal-error' };
  const grant = conversation(session, 'capture-grant');
  const { turn_id, ...event } = { ...base, session_id: session.sessionId, last_assistant_message: 'saved anyway' };
  const { exec } = DatabaseSync.prototype;
  let failures = 0;
  rs.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
    const result = exec.call(this, sql);
    if (this.location() !== history + '.hooks') return result;
    // The directory sync after the commit fails, and so does the later cleanup.
    if (failures || sql === 'COMMIT') {
      failures++;
      if (this.isTransaction) exec.call(this, 'ROLLBACK');
      throw Object.assign(new Error('disk I/O error'), { errcode: 1290 });
    }
    return result;
  });
  const saved = await Effect.runPromise(Effect.scoped(captureHook(root, history, session.provider, Buffer.from(JSON.stringify(event)))));
  assert.equal(cursorOf(saved), grant.cursor + 1);
  assert.ok(failures >= 1);
  rs.restoreAllMocks();
  assert.equal(pendingMarkers(history), 1);
  // The delivery's process has ended by the time the next hook looks.
  const dead = spawn(process.execPath, ['-e', '']);
  await once(dead, 'close');
  const journal = new DatabaseSync(history + '.hooks');
  try {
    assert.ok(dead.pid !== undefined);
    journal.prepare('UPDATE pending SET pid=?').run(dead.pid);
  } finally {
    journal.close();
  }
  assert.equal(savedReceipt((await deliver({ ...event, turn_id: 'next' })).receipt).cursor, grant.cursor + 2);
  assert.equal(conversation(session, 'capture-status').gaps, undefined);
  assert.equal(pendingMarkers(history), 0);
});

test('the next hook of any session clears markers that a withdrawal left behind', async t => {
  const { history, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'withdrawn' };
  const other = { provider: 'codex', sessionId: 'still-enabled' };
  const waiting = { provider: 'codex', sessionId: 'also-enabled' };
  for (const enabled of [session, other, waiting]) conversation(enabled, 'capture-grant');
  await loseDelivery(history, deliver, { ...base, session_id: session.sessionId });
  await loseDelivery(history, deliver, { ...base, session_id: waiting.sessionId });
  const [first, second] = markers(history);
  assert.ok(first && second);
  assert.notEqual(first.grantKey, second.grantKey);
  const busy = new DatabaseSync(history + '.hooks');
  try {
    busy.exec('BEGIN IMMEDIATE');
    assert.equal(conversation(session, 'capture-revoke').markerCleanup, 'pending');
  } finally {
    busy.close();
  }
  assert.equal(pendingMarkers(history), 2);
  assert.equal((await deliver({ ...base, session_id: other.sessionId })).status, 0);
  const left = markers(history);
  assert.equal(left.length, 1, 'only the marker under a live grant stays');
  const [remaining] = left;
  assert.ok(remaining && [first.id, second.id].includes(remaining.id));
  // It still becomes a gap for its own session.
  assert.equal((await deliver({ ...base, session_id: waiting.sessionId, turn_id: 'next' })).status, 0);
  assert.equal(conversation(waiting, 'capture-status').gaps.length, 1);
});

test.skipIf(process.platform === 'win32')('a marker rollback journal that others can read is refused before use', async t => {
  const { history, conversation, deliver, base } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'planted-journal' };
  const grant = conversation(session, 'capture-grant');
  await loseDelivery(history, deliver, { ...base, session_id: session.sessionId, turn_id: 'lost' });
  const before = markers(history);
  writeFileSync(history + '.hooks-journal', '');
  chmodSync(history + '.hooks-journal', 0o644);
  const saved = await deliver({ ...base, session_id: session.sessionId, turn_id: 'saved' });
  assert.equal(savedReceipt(saved.receipt).cursor, grant.cursor + 1, 'the event is saved without the journal');
  assert.equal(readFileSync(history + '.hooks-journal', 'utf8'), '');
  await rm(history + '.hooks-journal');
  assert.deepEqual(markers(history), before);
});
