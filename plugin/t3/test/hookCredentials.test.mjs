import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { redactCredentials } from '../src/core/credentials.ts';
import { captureHook } from '../src/core/providerHook.ts';
import { checkoutIdentity } from '../src/core/standaloneIdentity.ts';
import { hash } from '../src/lcm/standaloneConversation.ts';
import { captureHistory, conversationHistory } from '../src/standaloneHistory.ts';
import { installStandalone } from './standaloneFixture.mjs';

// Every key is synthetic. Joining the parts keeps scanners off this file.
const key = (...parts) => parts.join('');
const openai = key('sk-', 'proj4Zt9QmX2vLb7RwKc8NdYpHs3JfGa6Te1');
const github = key('ghp_', 'R7kQ2mZx9LbV4tNc8WpYs3JfHa6Te1Gd5UoB');
const aws = key('AKIA', 'QZ7M4XK2PLW6RTVB');
const slack = key('xoxb-', '483920174625-593817264059-', 'Kq7Zt2Wm9Lx4Rb8Vn3Yc6Pd1');
const pem = ['-----BEGIN ' + 'PRIVATE KEY-----', ...Array.from({ length: 6 }, (_, i) =>
  'MIIEvQ' + i + 'zR7kQmXvLbTwKcNdYpHsJfGaUeOiSqWlDhBnMtCxVyFrZgAjEkPo'), '-----END ' + 'PRIVATE KEY-----'].join('\n');
const forms = {
  raw: [openai, openai],
  quoted: ['curl -H "X-Api-Key: ' + openai + '" https://example.test', openai],
  'JSON escaped inside text': [JSON.stringify(JSON.stringify({ client_secret: 'plain-words-here', n: '\n' + github })), 'plain-words-here', github],
  'wrapped across lines': ['Use ' + github.slice(0, 22) + '\n    ' + github.slice(22) + '\nthen continue.', github.slice(0, 22), github.slice(22)],
  'wrapped by a shell continuation': ['token ' + openai.slice(0, 24) + '\\\n' + openai.slice(24), openai.slice(0, 24), openai.slice(24)],
  'beside multibyte text': ['🔑' + openai + '🪴é' + github + '…', openai, github],
  'cut before its end': ['é🪴 ' + openai.slice(0, 30), openai.slice(0, 30)],
  'private key': ['key:\n' + pem + '\nend', ...pem.split('\n').slice(1, -1)],
  'private key cut before its end': [pem.slice(0, 180), ...pem.slice(0, 180).split('\n').slice(1)],
  'provider tokens': [aws + ' and ' + slack, aws, slack],
  'short password in an environment file': ['DB_PASSWORD=hunter-2\nPORT=80', 'hunter-2'],
  'short password in JSON': ['{"password": "hunter-2"}', 'hunter-2'],
  'bearer header': ['Authorization: Bearer ' + key('abcd1234', 'efgh5678'), key('abcd1234', 'efgh5678')],
};

test('the rules match the privacy crate and every form of a credential is redacted', t => {
  const generated = spawnSync('python3', [resolve(import.meta.dirname, '../generate-credential-rules.py'), '--check'], { encoding: 'utf8' });
  assert.equal(generated.status, 0, generated.stderr);
  for (const [name, [text, ...secrets]] of Object.entries(forms)) {
    const safe = redactCredentials(text);
    assert.match(safe, /\[TraceDecay redacted: /, name);
    for (const secret of secrets) assert.ok(!safe.includes(secret), name);
    assert.equal(redactCredentials(safe), safe, name + ' is stable');
  }
  const kept = redactCredentials(forms['beside multibyte text'][0]);
  assert.match(kept, /^🔑\[[^\]]+\]🪴é\[[^\]]+\]…$/u, 'the text around a key survives');

  const cpu = process.cpuUsage();
  for (const hostile of ['okta', 'curl ', 'curl x\n', 'kind: secret data: a: ', '-----BEGIN PRIVATE KEY-----', 'key="', 'a1B2-_/+'])
    redactCredentials(hostile.repeat(Math.floor(24_000 / hostile.length)));
  const { user } = process.cpuUsage(cpu);
  t.diagnostic('CPU for 7 hostile 24,000-character messages: ' + Math.round(user / 1000) + ' ms');
  assert.ok(user < 10_000_000);
});

test('ordinary code, hashes and identifiers are stored unchanged', () => {
  for (const text of [
    'be164d8dd9d787904fb15568328dea1041f90b04 fixes 8a58656fe5',
    'sha256 ' + 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    'thread 123e4567-e89b-12d3-a456-426614174000 in /var/tmp/123e4567-e89b-12d3-a456-426614174000/out.log',
    'integrity sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==',
    'const token = getToken();\nlet secret = config.secret;\nif (token.startsWith("x")) token = token.slice(1, -1);',
    'type Options = { apiKey: string; password?: string; token: Token };',
    'client = new Client({ apiKey: process.env.API_KEY, token: $TOKEN })',
    'fn sign(secret: &[u8], token: &str) -> GraphRetiredReplayCleanupFinalizeOutcomeV1 {}',
    'plugin/t3/src/workspaces/agents/squad/village/coastalDistrict2.ts',
    'The token count was 48213 and the password policy is unchanged. Tokens: 512.',
    'for (const [index, value] of rows.entries()) total += value * 1024;',
  ]) assert.equal(redactCredentials(text), text);
});

test('passwords in connection URLs match the fixture shared with the privacy crate', async () => {
  const fixture = resolve(import.meta.dirname, '../../../crates/tracedecay-privacy/tests/fixtures/url-passwords.json');
  const { redacted, unchanged } = JSON.parse(await readFile(fixture, 'utf8'));
  assert.ok(redacted.length && unchanged.length);
  for (const { name, text, redacted: expected } of redacted) {
    assert.equal(redactCredentials(text), expected, name);
    assert.equal(redactCredentials(expected), expected, name + ' is stable');
  }
  for (const text of unchanged) assert.equal(redactCredentials(text), text);
});

async function fixture(t) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-credentials-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'checkout');
  const history = join(scratch, 'history.sqlite');
  execFileSync('git', ['init', '-q', '--template=', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const { checkoutId } = await Effect.runPromise(checkoutIdentity(root));
  const run = effect => Effect.runPromise(Effect.scoped(effect));
  const request = (input, file = history) => run(conversationHistory(file, input, Effect.succeed(checkoutId)));
  const hook = (provider, event) => run(captureHook(root, history, provider, Buffer.from(JSON.stringify(event))));
  // Includes any journal or WAL beside the history.
  const stored = async () => Buffer.concat(await Promise.all((await readdir(scratch))
    .filter(name => name.includes('.sqlite')).map(name => readFile(join(scratch, name)))));
  return { scratch, root, history, checkoutId, request, hook, stored };
}

test('no form of a credential reaches the history, recall, expansion, handoff or export', async t => {
  const { root, request, hook, stored } = await fixture(t);
  const deliver = {
    codex: (sessionId, id, prompt) => ({ session_id: sessionId, cwd: root, hook_event_name: 'UserPromptSubmit', turn_id: id, prompt }),
    claude: (sessionId, id, last_assistant_message) => ({ session_id: sessionId, cwd: root, hook_event_name: 'Stop', prompt_id: id, last_assistant_message }),
    kiro: (sessionId, _id, prompt) => ({ session_id: sessionId, cwd: root, hook_event_name: 'userPromptSubmit', prompt }),
  };
  for (const [provider, event] of Object.entries(deliver)) {
    const session = { provider, sessionId: 'pasted-keys' };
    await request({ ...session, operation: 'capture-grant' });
    const answers = [];
    for (const [index, [text]] of Object.values(forms).entries()) {
      const receipt = await hook(provider, event(session.sessionId, 'turn-' + index, 'note ' + index + ' ' + text));
      assert.equal(receipt.credentialsRedacted, true);
      const run = { ...session, runId: receipt.runId, revision: receipt.revision };
      const page = await request({ ...run, operation: 'expand', budget: 8000 });
      assert.equal(page.sources[0].text, redactCredentials('note ' + index + ' ' + text));
      // Paged citations address the stored text exactly.
      let copy = '';
      for (let offset = 0, textOffset = 0; offset !== null;) {
        const part = await request({ ...run, operation: 'expand', budget: 40, offset, textOffset });
        copy += part.sources.map(source => source.text).join('');
        ({ nextOffset: offset, nextTextOffset: textOffset } = part);
      }
      assert.equal(copy, page.sources[0].text);
      const published = await request({ ...run, operation: 'publish', summary: 'Summary quoting ' + text });
      answers.push(receipt, page, published);
    }
    answers.push(await request({ ...session, operation: 'handoff' }), await request({ ...session, operation: 'export' }),
      await request({ ...session, operation: 'recall', query: 'summary' }));
    const output = JSON.stringify(answers);
    const bytes = await stored();
    for (const [name, [, ...secrets]] of Object.entries(forms)) for (const secret of secrets) {
      assert.ok(!output.includes(secret), provider + ' output: ' + name);
      assert.ok(!bytes.includes(secret), provider + ' history: ' + name);
      if (secret.length > 7) assert.deepEqual((await request({ ...session, operation: 'recall', query: secret, target: 'messages' })).hits, []);
    }
    const ordinary = await hook(provider, event(session.sessionId, 'plain', 'Commit be164d8dd9d787904fb15568328dea1041f90b04'));
    assert.equal('credentialsRedacted' in ordinary, false);
  }
});

test('receipts, revisions and errors do not depend on the redacted secret', async t => {
  const { request, hook, root, history, checkoutId } = await fixture(t);
  const revisions = [];
  for (const [sessionId, pin] of [['pin', '482913'], ['pin', '730264']]) {
    const session = { provider: 'codex', sessionId };
    if (!revisions.length) await request({ ...session, operation: 'capture-grant' });
    const text = 'Use password=' + pin;
    const { runId, revision } = await hook('codex', { session_id: sessionId, cwd: root, hook_event_name: 'Stop',
      turn_id: 'turn-' + revisions.length, last_assistant_message: text });
    const body = { previous: null, messages: [{ id: 'last_assistant_message', role: 'assistant', text: redactCredentials(text) }], summary: null };
    assert.equal(revision, hash([hash([checkoutId, 'codex', sessionId]), runId, body]));
    revisions.push(body.messages[0].text);
  }
  assert.equal(revisions[0], revisions[1], 'two different secrets store and hash the same bytes');
  const db = new DatabaseSync(history, { readOnly: true });
  const dump = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()
    .map(({ name }) => JSON.stringify(db.prepare('SELECT * FROM ' + name).all())).join('');
  db.close();
  assert.doesNotMatch(dump, /482913|730264/);
});

test('an archive made before redaction is cleaned on import and its retry stays idempotent', async t => {
  const { scratch, checkoutId, request, stored } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'legacy' };
  const scope = hash([checkoutId, session.provider, session.sessionId]);
  const entry = (runId, text, summary = null) => {
    const body = { previous: null, messages: [{ id: 'prompt', role: 'user', text }], summary };
    return { runId, revision: hash([scope, runId, body]), record: JSON.stringify(body) };
  };
  const plain = entry('plain', 'Nothing private.');
  // Redacting each short value makes this message longer than one may be.
  const long = 'token=abcdef\n'.repeat(1_800);
  const archive = { version: 1, scope, entries: [plain, entry('keyed', 'Key ' + openai, 'Uses ' + github), entry('long', long)] };
  const load = () => request({ ...session, operation: 'import', archive });
  assert.deepEqual(await load(), { inserted: 3, tombstoned: 0, unchanged: 0, suppressed: 0, redacted: 2 });
  assert.deepEqual(await load(), { inserted: 0, tombstoned: 0, unchanged: 3, suppressed: 0 });
  const bytes = await stored();
  for (const secret of [openai, github, 'abcdef\n']) assert.ok(!bytes.includes(secret));
  const { archive: exported } = await request({ ...session, operation: 'export' });
  assert.deepEqual(exported.entries[0], plain);
  assert.equal(JSON.parse(exported.entries[2].record).gap, 'source-withheld');
  const copy = join(scratch, 'copy.sqlite');
  assert.equal((await request({ ...session, operation: 'import', archive: exported }, copy)).inserted, 3);
  assert.deepEqual((await request({ ...session, operation: 'export' }, copy)).archive, exported);
  const forged = { ...archive, entries: [{ ...archive.entries[1], runId: 'forged' }] };
  await assert.rejects(request({ ...session, operation: 'import', archive: forged }), { reason: 'invalid-input' });
});

test('a truncated frame, a refused frame and a failed write are told apart', async t => {
  const { root, history, checkoutId, request, hook } = await fixture(t);
  const session = { provider: 'codex', sessionId: 'frames' };
  const grant = await request({ ...session, operation: 'capture-grant' });
  const event = { session_id: 'frames', cwd: root, hook_event_name: 'Stop', turn_id: 'one', n: [1, -2.5e3, true, null],
    last_assistant_message: 'private 🪴 é \n\u0007 words' };
  const frame = Buffer.from(JSON.stringify(event));
  const deliver = bytes => Effect.runPromise(Effect.flip(Effect.scoped(captureHook(root, history, 'codex', bytes))));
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
  const full = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql === 'COMMIT') throw Object.assign(new Error('database or disk is full'), { errcode: 13 });
    return exec.call(this, sql);
  });
  const failed = await deliver(frame);
  assert.equal(failed.reason, 'storage-failed');
  assert.match(failed.diagnostic.recovery, /send the event again/);
  full.mock.restore();
  assert.deepEqual(await request({ ...session, operation: 'capture-status' }), grant, 'no failure consumes the cursor');
  assert.equal((await hook('codex', event)).cursor, grant.cursor + 1);
  await request({ ...session, operation: 'capture-revoke' });
  assert.equal((await deliver(frame)).reason, 'denied');
  await assert.rejects(Effect.runPromise(Effect.scoped(captureHistory(join(root, '..', 'absent.sqlite'), session,
    Effect.succeed(checkoutId), () => assert.fail('must not be admitted')))), { reason: 'unavailable' });
});

test('an installed hook keeps a key out of its output, its errors and its files', async t => {
  const { scratch, root, history, request, stored } = await fixture(t);
  const installed = await installStandalone(scratch, { withAddon: false });
  await request({ provider: 'codex', sessionId: 'cli', operation: 'capture-grant' });
  const event = { session_id: 'cli', cwd: root, hook_event_name: 'UserPromptSubmit', turn_id: 'one', prompt: 'Try ' + openai };
  const deliver = (input, args = []) => spawnSync(process.execPath, [installed.cli, root, ...args, '--hook', 'codex'], {
    input, encoding: 'utf8', cwd: scratch, env: { ...installed.env, TRACEDECAY_HOOK_HISTORY: history } });
  const input = JSON.stringify(event);
  const results = [deliver(input), deliver(input), deliver(input.slice(0, -1)), deliver(input + '}'),
    deliver(JSON.stringify({ ...event, turn_id: 'two' }), ['--history', history])];
  assert.deepEqual(results.map(({ status }) => status), [0, 1, 1, 1, 0], results.map(({ stderr }) => stderr).join('\n'));
  assert.deepEqual(results.slice(1, 4).map(({ stderr }) => JSON.parse(stderr).state), ['stale', 'incomplete-input', 'invalid-input']);
  assert.match(JSON.parse(results[2].stderr).diagnostic.recovery, /complete event again/);
  for (const { stdout, stderr } of results) assert.ok(!(stdout + stderr).includes(openai));
  assert.ok(!(await stored()).includes(openai));
});
