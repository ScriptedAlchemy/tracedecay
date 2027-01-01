import assert from 'node:assert/strict';
import { jsonDigest } from '../../src/core/digest.ts';
import { historyReply } from '../historyReply.ts';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { rs, test, type TestContext } from '@rstest/core';
import type * as Scope from 'effect/Scope';
import * as Effect from 'effect/Effect';
const { default: plugin } = await import(new URL('../../../opencode/tracedecay.ts', import.meta.url).href);
import { captureHook } from '../../src/core/providerHook.ts';
import { checkoutIdentity } from '../../src/core/standaloneIdentity.ts';
import { captureHistory, conversationHistory } from '../../src/standaloneHistory.ts';
import { installStandalone, runCli } from '../standaloneFixture.mjs';

const catalog = JSON.parse(await readFile(new URL('../../../../tests/fixtures/packaged_host_events/opencode/baseline.json',
  import.meta.url), 'utf8'));
const native = (identity: string) => catalog.events.find((e: { identity: string; support: string }) => e.identity === identity && e.support === 'native').request;
const tool = native('post_tool_use');
const boundary = native('stop');
const session = { provider: 'opencode', sessionId: tool.sessionID };
const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

async function fixture(t: TestContext) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-opencode-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'repo');
  const history = join(scratch, 'history.sqlite');
  execFileSync('git', ['init', '-q', '--template=', root], { env: { PATH: process.env.PATH, HOME: scratch } });
  const checkout = Effect.map(checkoutIdentity(root), value => value.checkoutId);
  const conversation = (operation: string, extra = {}) => run(conversationHistory(history, { ...session, operation, ...extra }, checkout));
  const deliver = (event: unknown) => run(captureHook(root, history, 'opencode', Buffer.from(JSON.stringify({ directory: root, event }))));
  await conversation('capture-grant');
  return { scratch, root, history, checkout, conversation, deliver };
}

test('the OpenCode plugin forwards only owned boundaries and distinct calls to the installed CLI', async t => {
  const { scratch, root, history, conversation } = await fixture(t);
  const installed = await installStandalone(scratch, { withAddon: false });
  await chmod(installed.cli, 0o755);
  await symlink(installed.cli, join(scratch, 'tracedecay'));
  const original = { ...process.env };
  // The spawned CLI inherits the native environment on macOS.
  const useEnvironment = (env: NodeJS.ProcessEnv) => {
    for (const key of Object.keys(process.env)) if (env[key] === undefined) delete process.env[key];
    for (const [key, value] of Object.entries(env)) if (value !== undefined) process.env[key] = value;
  };
  t.onTestFinished(() => useEnvironment(original));
  useEnvironment({ ...installed.env, PATH: scratch + delimiter + installed.env.PATH, TRACEDECAY_HOOK_HISTORY: history });

  type Hook = (call: unknown) => Promise<void>;
  let after: Hook | undefined;
  const drained = Promise.withResolvers<void>();
  let unownedCursor;
  const errors = rs.spyOn(console, 'error').mockImplementation(() => {});
  const located = (directory: string) => ({ type: 'session.step.started', location: { directory }, data: boundary.data });
  const dispose = await plugin.setup({
    location: { directory: root },
    tool: { hook: async (name: string, callback: Hook) => { assert.equal(name, 'execute.after'); after = callback; } },
    event: { subscribe: async function* () {
      const deleted = { type: 'session.deleted', data: boundary.data };
      const invalid = [
        { sessionID: 'other', tool: 'edit', messageID: 'm' },
        { durable: { ...boundary.durable, seq: -1 } },
        { durable: { ...boundary.durable, version: -1 } },
        { type: 'session.step.started', durable: { ...boundary.durable, seq: -1 } },
        { type: undefined },
        { id: undefined }, { id: ' ' }, { id: 'x'.repeat(257) }, { id: '\ud800' },
      ];
      for (const [index, fields] of invalid.entries()) {
        yield { ...boundary, location: { directory: root }, ...fields };
        yield { ...boundary, id: 'unseen-' + index };
        yield deleted;
      }
      for (const [index, event] of [deleted, located(scratch)].entries()) {
        yield located(root);
        yield { ...event, durable: { ...boundary.durable, aggregateID: 'foreign' } };
        yield { ...boundary, id: 'uncertain-' + index };
      }
      unownedCursor = historyReply(await conversation('capture-status'), 'cursor').cursor;
      yield located(root);
      yield { ...boundary, data: { ...boundary.data, error: 'sensitive'.repeat(32_000) } };
      yield located(scratch);
      yield { ...boundary, id: 'moved' };
      yield { ...located(root), durable: { ...boundary.durable, aggregateID: 'foreign' } };
      yield { ...boundary, id: 'foreign' };
      yield located(root);
      yield { type: 'session.deleted', data: boundary.data };
      yield { ...boundary, id: 'deleted' };
      drained.resolve();
    } },
  });
  t.onTestFinished(dispose);
  await drained.promise;
  assert.equal(unownedCursor, 0);
  assert.deepEqual(errors.mock.calls, []);
  assert.ok(after);
  await after({ ...tool, location: { directory: scratch }, id: 'foreign-tool' });
  await after(tool);
  await after({ ...tool, messageID: 'new-message' });
  const { archive } = historyReply(await conversation('export'), 'archive');
  assert.equal(archive.entries.length, 3);
  assert.equal(new Set(archive.entries.map(e => e.runId)).size, 3);
  for (const entry of archive.entries)
    assert.deepEqual(JSON.parse(entry.record ?? assert.fail('missing record')), { previous: null, gap: 'source-unavailable' });
  assert.doesNotMatch(JSON.stringify(archive), /sensitive|REDACTED|MESSAGE_ID|capture-target/);
  const writer = new DatabaseSync(history);
  try {
    writer.exec('BEGIN IMMEDIATE');
    for (const event of [tool, boundary])
      assert.deepEqual(runCli(installed, scratch, 'replay', [root, '--history', history, '--hook', 'opencode'],
        { input: JSON.stringify({ directory: root, event }), status: 1 }), { state: 'stale' });
  } finally {
    writer.close();
  }
  assert.equal(historyReply(await conversation('capture-status'), 'cursor').cursor, 3);

  const submit = async (event: unknown) => {
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, [installed.cli, root, '--history', history, '--hook', 'opencode'],
        { env: installed.env }, (error, stdout) => error && error.code !== 1 ? reject(error) : resolve(stdout));
      assert.ok(child.stdin);
      child.stdin.end(JSON.stringify({ directory: root, event }));
    });
    return JSON.parse(output);
  };
  const next = { ...boundary, id: 'next' };
  const race = await Promise.all([submit(next), submit(next), submit({ ...tool, id: 'another' })]);
  assert.deepEqual(race.map(r => r.state).sort(), ['evidence-gap', 'evidence-gap', 'stale']);
  assert.deepEqual(race.filter(r => r.cursor).map(r => r.cursor).sort(), [4, 5]);
  assert.equal(historyReply(await conversation('capture-status'), 'cursor').cursor, 5);
});

test('OpenCode uses native call membership and sparse execution ordinals inside each session', async t => {
  const { deliver, conversation, history, root } = await fixture(t);
  const first = historyReply(await deliver(tool), 'runId');
  await assert.rejects(deliver({ ...tool, input: {}, result: {} }), { reason: 'stale' });
  const next = historyReply(await deliver(native('tool_completed')), 'runId');
  const otherPart = historyReply(await deliver({ ...tool, id: 'other-call' }), 'runId');
  assert.equal(new Set([first, next, otherPart].map(r => r.runId)).size, 3);
  const interrupted = { ...boundary, type: 'session.execution.interrupted' };
  const at = (seq: number) => ({ ...interrupted, durable: { ...boundary.durable, seq } });
  const earlier = historyReply(await deliver(at(2)), 'runId');
  for (const invalid of [{ ...tool, messageID: '' }, { ...tool, location: { directory: tmpdir() } },
    { ...tool, ...boundary }, { ...boundary, durable: { ...boundary.durable, aggregateID: 'foreign' } },
    at(-1), at(1.5), at(Number.MAX_SAFE_INTEGER + 1)])
    await assert.rejects(deliver(invalid), { reason: 'invalid-input' });
  await assert.rejects(run(captureHook(root, history, 'opencode', Buffer.from('{"event":'))), { reason: 'incomplete-input' });
  const later = historyReply(await deliver(at(87)), 'runId');
  assert.ok(earlier.cursor !== undefined);
  assert.equal(later.cursor, earlier.cursor + 1);
  assert.match(later.runId, /^session\.execution\.interrupted:member:87:/);
  await assert.rejects(deliver(at(2)), { reason: 'stale' });
  const sibling = { sessionId: 'sibling' };
  await conversation('capture-grant', sibling);
  assert.equal(historyReply(await deliver({ ...tool, sessionID: sibling.sessionId }), 'cursor').cursor, 1);
  assert.equal(historyReply(await conversation('handoff'), 'gaps').gaps.length, 5);
  await conversation('capture-revoke');
  await assert.rejects(deliver(tool), { reason: 'denied' });
  await conversation('capture-grant');
  await assert.rejects(deliver(tool), { reason: 'stale' });
  assert.equal(historyReply(await conversation('capture-status'), 'cursor').cursor, 5);
});

test('an old call or event ID equal to a membership digest cannot certify a replay', async t => {
  const { deliver, conversation } = await fixture(t);
  const legacy = [
    ['execute.after:id:' + jsonDigest([tool.messageID, tool.id, tool.tool]), tool],
    [boundary.type + ':id:' + boundary.durable.seq + ':' + jsonDigest([boundary.id, boundary.durable.version]), boundary],
    [boundary.type + ':id:' + jsonDigest(boundary.id), { id: boundary.id, type: boundary.type, data: boundary.data }],
  ];
  for (const [runId, event] of legacy) {
    const { cursor, consentRevision } = historyReply(await conversation('capture-status'), 'consentRevision');
    await conversation('capture-gap', { runId, cursor, consentRevision, revision: null, gap: 'source-unavailable' });
    const fresh = historyReply(await deliver(event), 'runId');
    assert.notEqual(fresh.runId, runId);
    assert.equal(fresh.cursor, cursor + 2);
    await assert.rejects(deliver(event), { reason: 'stale' });
  }
  assert.equal(historyReply(await conversation('capture-status'), 'cursor').cursor, 6);
});

test('a replay is checked against the active grant and verified record before admission', async t => {
  const { history, checkout, conversation, deliver } = await fixture(t);
  const { runId } = historyReply(await deliver(tool), 'runId');
  const admitted: unknown[] = [];
  const replay = (check: Effect.Effect<string, unknown>) => run(captureHistory(history, session, check, { nativeRunId: runId, replay: true },
    state => { admitted.push(state); return assert.fail('unexpected admission'); }));
  await assert.rejects(replay(checkout), { reason: 'stale' });
  let checks = 0;
  const revoke = Effect.gen(function* () {
    if (++checks === 2) yield* Effect.promise(() => conversation('capture-revoke'));
    return yield* checkout;
  });
  await assert.rejects(replay(revoke), { reason: 'denied' });
  await conversation('capture-grant');
  const writer = new DatabaseSync(history);
  try {
    writer.prepare('UPDATE tracedecay_exchanges SET record=? WHERE runId=?').run('{}', runId);
  } finally {
    writer.close();
  }
  await assert.rejects(replay(checkout), { reason: 'invalid-record' });
  assert.deepEqual(admitted, []);
});
