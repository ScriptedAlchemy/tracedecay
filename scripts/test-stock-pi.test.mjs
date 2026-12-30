// Runs stock Pi against the packed standalone CLI in disposable homes. A
// loopback model answers each prompt, so no account or provider is involved.
//   TD_STANDALONE_TARBALL  the package under test
//   TD_RUST_CLI            a released Rust `tracedecay` that managed Pi itself
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';

const extension = resolve(import.meta.dirname, '../plugin/pi');
const npm = join(dirname(process.execPath), 'npm');
const answer = 'Loopback answer.';
const prompt = 'private prompt for Pi verification';
const requests = [];
let scratch, server, clientBin, hostBin;

function run(command, args, { cwd, env, input = '', status = 0, timeout = 60_000 }) {
  return new Promise((done, fail) => {
    const child = execFile(command, args, { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? error.code : 0;
      if (code === status) done({ stdout, stderr });
      else fail(new Error(`${command} ${args.join(' ')} ended with ${code ?? error.signal}\n${stdout}\n${stderr}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function serveModel(request, response) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  requests.push(JSON.parse(Buffer.concat(chunks)));
  const event = (delta, finish_reason) => `data: ${JSON.stringify({
    id: 'reply', object: 'chat.completion.chunk', created: 1, model: 'reply', choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(event({ role: 'assistant', content: answer }, null) + event({}, 'stop') + 'data: [DONE]\n\n');
}

const exists = path => access(path).then(() => true, () => false);

// One operator: a home, a checkout and a private history outside it.
async function operator(name) {
  const root = join(scratch, name);
  const home = join(root, 'home');
  const checkout = join(root, 'checkout');
  const history = join(root, 'history.sqlite');
  const agent = join(home, '.pi/agent');
  await mkdir(agent, { recursive: true });
  const env = {
    PATH: [clientBin, hostBin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
    HOME: home, TMPDIR: scratch, NO_COLOR: '1', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1',
    XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'),
    XDG_STATE_HOME: join(home, '.local/state'), XDG_CACHE_HOME: join(home, '.cache'),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  };
  await run('git', ['init', '-q', '--template=', checkout], { cwd: root, env });
  await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { loopback: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'unused',
    models: [{ id: 'reply' }],
  } } }));
  const options = { cwd: checkout, env };
  return {
    agent, history, options,
    install: () => run('pi', ['install', extension], options),
    // Pi reports a failed extension handler on stderr and still exits 0.
    async turn(sessionId, capture = { TRACEDECAY_HOOK_HISTORY: history }) {
      const { stdout, stderr } = await run('pi',
        ['--session-id', sessionId, '--model', 'loopback/reply', '--print', prompt],
        { ...options, env: { ...env, ...capture } });
      assert.equal(stdout.trim(), answer, stderr);
      return stderr;
    },
    async conversation(sessionId, operation) {
      const { stdout } = await run('tracedecay', ['.', '--history', history, '--conversation'],
        { ...options, input: JSON.stringify({ provider: 'pi', sessionId, operation }) });
      return JSON.parse(stdout);
    },
  };
}

// The environment in which the Rust CLI at this path manages Pi.
const withRustCli = (options, cli) => ({ ...options, env: { ...options.env,
  PATH: [dirname(resolve(cli)), hostBin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) } });

const failures = stderr => stderr.split('\n').filter(line => line.startsWith('Extension error'));
const events = ({ gaps }) => gaps.map(({ runId, gap }) => [runId.replace(/:id:[0-9a-f-]{36}$/, ''), gap]);
const turnEvents = [['agent_end', 'source-unavailable'], ['session_start', 'source-unavailable']];

before(async () => {
  const tarball = process.env.TD_STANDALONE_TARBALL;
  assert.ok(tarball, 'Set TD_STANDALONE_TARBALL to the package under test.');
  scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-pi-')));
  const env = { PATH: process.env.PATH, HOME: scratch };
  const install = (prefix, ...args) => run(npm,
    ['install', '--prefix', join(scratch, prefix), '--ignore-scripts', '--no-audit', '--no-fund', ...args],
    { cwd: scratch, env, timeout: 180_000 });
  // Both installs write under scratch. Teardown must wait even when one fails.
  const installs = await Promise.allSettled([
    install('client', '--offline', resolve(tarball)),
    install('host', '@earendil-works/pi-coding-agent@1.11.0'),
  ]);
  for (const result of installs) {
    if (result.status === 'rejected') throw result.reason;
  }
  clientBin = join(scratch, 'client/node_modules/.bin');
  hostBin = join(scratch, 'host/node_modules/.bin');
  server = createServer(serveModel).listen(0, '127.0.0.1');
  await once(server, 'listening');
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

test('an installed Pi extension records both lifecycle events only with consent', async () => {
  const pi = await operator('activation');
  const session = randomUUID();
  await pi.install();

  requests.length = 0;
  assert.deepEqual(failures(await pi.turn(randomUUID(), {})), []);
  assert.equal(await exists(pi.history), false);
  const names = requests[0].tools.map(tool => tool.function.name);
  for (const name of ['project_code', 'code_source', 'source_range', 'survey'])
    assert.ok(names.includes('tracedecay_' + name), names.join());
  assert.match(JSON.stringify(requests[0].messages), /tracedecay-cli/, 'Pi did not offer the packaged skill');

  const unconsented = failures(await pi.turn(session));
  assert.equal(unconsented.length, 2, unconsented.join('\n'));
  for (const line of unconsented) assert.match(line, /"unavailable".*capture-grant/);
  assert.equal(await exists(pi.history), false);

  await pi.conversation(session, 'capture-grant');
  assert.deepEqual(failures(await pi.turn(session)), []);
  assert.equal((await pi.conversation(session, 'capture-status')).cursor, 2);
  assert.deepEqual(events(await pi.conversation(session, 'handoff')), turnEvents);

  // A fresh Pi process that resumes the session keeps its grant and cursor.
  assert.deepEqual(failures(await pi.turn(session)), []);
  assert.equal((await pi.conversation(session, 'capture-status')).cursor, 4);
  const resumed = await pi.conversation(session, 'handoff');
  assert.deepEqual(events(resumed), [...turnEvents, ...turnEvents]);
  assert.equal(new Set(resumed.gaps.map(gap => gap.runId)).size, 4);

  assert.equal(failures(await pi.turn(randomUUID())).length, 2, 'another session used this grant');
  await pi.conversation(session, 'capture-revoke');
  const revoked = failures(await pi.turn(session));
  assert.equal(revoked.length, 2);
  for (const line of revoked) assert.match(line, /"denied".*capture-status/);
  assert.deepEqual(await pi.conversation(session, 'capture-status'), { state: 'disabled', cursor: 4 });
  const saved = await readFile(pi.history);
  for (const text of [prompt, answer]) assert.equal(saved.includes(text), false, 'the history holds conversation text');
});

test('moving the Pi source directory preserves the grant and delivers each event once', async () => {
  const pi = await operator('relocated');
  const previous = join(scratch, 'relocated/previous/pi');
  await cp(extension, previous, { recursive: true });
  await run('pi', ['install', previous], pi.options);
  const session = randomUUID();
  await pi.conversation(session, 'capture-grant');
  requests.length = 0;
  assert.deepEqual(failures(await pi.turn(session)), []);
  assert.ok(JSON.stringify(requests[0].messages).includes(join(previous, 'skill/SKILL.md')));
  assert.equal((await pi.conversation(session, 'capture-status')).cursor, 2);

  // Local package identity is the path. Installing the new directory keeps the old one registered.
  const packages = async () => JSON.parse(await readFile(join(pi.agent, 'settings.json'), 'utf8')).packages;
  await pi.install();
  assert.equal((await packages()).length, 2);
  await run('pi', ['remove', previous], pi.options);
  assert.equal((await packages()).length, 1);
  assert.ok(await exists(join(previous, 'index.ts')), 'removing the registration deleted its source');
  requests.length = 0;
  assert.deepEqual(failures(await pi.turn(session)), []);
  const messages = JSON.stringify(requests[0].messages);
  assert.ok(messages.includes(join(extension, 'skill/SKILL.md')));
  assert.ok(!messages.includes(join(previous, 'skill/SKILL.md')));
  assert.equal((await pi.conversation(session, 'capture-status')).cursor, 4);
  assert.deepEqual(events(await pi.conversation(session, 'handoff')), [...turnEvents, ...turnEvents]);
});

test('Pi moves from the Rust CLI registration to the standalone extension', async () => {
  const rust = process.env.TD_RUST_CLI;
  assert.ok(rust, 'Set TD_RUST_CLI to a released Rust CLI.');
  const pi = await operator('upgrade');
  const oldOptions = withRustCli(pi.options, rust);
  const settings = join(pi.agent, 'settings.json');
  const unrelated = join(pi.agent, 'extensions/note/index.ts');
  const owned = ['extensions/tracedecay/index.ts', 'skills/tracedecay-cli/SKILL.md'].map(name => join(pi.agent, name));
  await mkdir(dirname(unrelated), { recursive: true });
  await writeFile(settings, '{ "theme": "light" }\n');
  await writeFile(unrelated, 'export default function () {}\n');

  await run('tracedecay', ['install', '--agent', 'pi'], oldOptions);
  assert.match(await readFile(owned[0], 'utf8'), /hook-pi-event/);
  assert.ok(await exists(owned[1]));
  await run('tracedecay', ['uninstall', '--agent', 'pi'], oldOptions);
  for (const path of owned) assert.equal(await exists(path), false, path);
  assert.equal(await readFile(settings, 'utf8'), '{ "theme": "light" }\n');

  await pi.install();
  assert.equal(JSON.parse(await readFile(settings, 'utf8')).theme, 'light');
  assert.equal(await readFile(unrelated, 'utf8'), 'export default function () {}\n');
  const session = randomUUID();
  await pi.conversation(session, 'capture-grant');
  assert.deepEqual(failures(await pi.turn(session)), []);
  assert.equal((await pi.conversation(session, 'capture-status')).cursor, 2);
  assert.deepEqual(events(await pi.conversation(session, 'handoff')), turnEvents);
});

test('Pi names a leftover Rust CLI registration until it is removed', async () => {
  const rust = process.env.TD_RUST_CLI;
  assert.ok(rust, 'Set TD_RUST_CLI to a released Rust CLI.');
  const pi = await operator('leftover');
  // The old extension calls the binary that installed it. Removing that copy
  // leaves what an operator has after replacing the Rust CLI.
  const cli = join(scratch, 'leftover/rust/tracedecay');
  await mkdir(dirname(cli));
  await copyFile(rust, cli);
  await run('tracedecay', ['install', '--agent', 'pi'], withRustCli(pi.options, cli));
  await rm(dirname(cli), { recursive: true });
  await pi.install();
  const oldExtension = join(pi.agent, 'extensions/tracedecay');
  const oldSkill = join(pi.agent, 'skills/tracedecay-cli');
  const session = randomUUID();
  await pi.conversation(session, 'capture-grant');

  const both = failures(await pi.turn(session));
  assert.equal(both.length, 1, both.join('\n'));
  assert.ok(both[0].includes(join(oldExtension, 'index.ts')), both[0]);
  assert.ok(both[0].includes(join(oldSkill, 'SKILL.md')), both[0]);
  // The leftover neither blocks the current extension nor records an event twice.
  assert.equal((await pi.conversation(session, 'capture-status')).cursor, 2);
  assert.deepEqual(events(await pi.conversation(session, 'handoff')), turnEvents);

  await rm(oldExtension, { recursive: true });
  const skillOnly = failures(await pi.turn(session));
  assert.equal(skillOnly.length, 1, skillOnly.join('\n'));
  assert.equal(skillOnly[0].includes(oldExtension), false, skillOnly[0]);
  assert.ok(skillOnly[0].includes(join(oldSkill, 'SKILL.md')), skillOnly[0]);

  await rm(oldSkill, { recursive: true });
  requests.length = 0;
  assert.deepEqual(failures(await pi.turn(session)), []);
  assert.ok(JSON.stringify(requests[0].messages).includes(join(extension, 'skill/SKILL.md')),
    'Pi did not return to the packaged skill');
  assert.equal((await pi.conversation(session, 'capture-status')).cursor, 6);
});
