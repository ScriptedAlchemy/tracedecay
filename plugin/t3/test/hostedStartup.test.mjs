import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { checkoutAddon } from './engineResources.mjs';
import { installStandalone, runCli } from './standaloneFixture.mjs';

// Hosted startup composes only T3 and the project worker. This hook records any
// attempt to reach a TraceDecay daemon, Remote Brain listener, Tailscale or a
// second process, and refuses it so a fallback cannot hide behind a retry.
const legacyGuard = `
import { syncBuiltinESMExports } from 'node:module';
import { writeFileSync } from 'node:fs';
import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import net from 'node:net';
import tls from 'node:tls';

const attempts = [];
const refuse = (kind, detail) => {
  attempts.push({ kind, detail: String(detail ?? '') });
  throw new Error('hosted startup must not ' + kind);
};
net.Server.prototype.listen = function (...args) { refuse('listen', JSON.stringify(args[0] ?? null)); };
for (const name of ['connect', 'createConnection']) {
  net[name] = (...args) => refuse('connect', JSON.stringify(args[0] ?? null));
}
tls.connect = (...args) => refuse('connect', JSON.stringify(args[0] ?? null));
dgram.createSocket = (...args) => refuse('open a datagram socket', JSON.stringify(args[0] ?? null));
for (const name of ['spawn', 'execFile', 'fork', 'exec', 'spawnSync', 'execFileSync', 'execSync']) {
  const original = childProcess[name];
  childProcess[name] = function (file, ...rest) {
    if (name.startsWith('exec') && !name.startsWith('execFile')) refuse('run a shell', file);
    if (name === 'fork' || !/(^|[\\\\/])git(\\.exe)?$/.test(String(file))) refuse('spawn', file);
    return original.call(this, file, ...rest);
  };
}
syncBuiltinESMExports();
process.on('exit', () => writeFileSync(process.env.TD_LEGACY_LOG, JSON.stringify(attempts)));
`;
const legacyGuardUrl = 'data:text/javascript;base64,' + Buffer.from(legacyGuard).toString('base64');

const addonAvailable = async () => {
  try {
    await readFile(process.env.TRACEDECAY_ENGINE_ADDON ?? checkoutAddon(), { length: 1 });
    return true;
  } catch {
    return false;
  }
};

async function listing(path) {
  const found = [];
  for (const entry of await readdir(path, { recursive: true })) found.push(entry);
  return found.sort();
}

function startWorker(install, scratch, label, env) {
  const log = join(scratch, label + '.legacy.json');
  const child = spawn(process.execPath, ['--import', legacyGuardUrl, install.worker], {
    cwd: scratch,
    env: { ...env, TD_LEGACY_LOG: log },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  return {
    async open(project) {
      child.stdin.write(JSON.stringify({ format: 1, project }) + '\n');
    },
    async ask(input) {
      child.stdin.write(JSON.stringify({ id: ++id, worktreePath: null, input }) + '\n');
      const { value, done } = await replies.next();
      assert.equal(done, false, stderr);
      const reply = JSON.parse(value);
      assert.equal(reply.id, id);
      return reply.value;
    },
    async stop() {
      child.kill('SIGTERM');
      const [code, signal] = await once(child, 'exit');
      assert.ok(code === 0 || signal === 'SIGTERM', stderr);
      return JSON.parse(await readFile(log, 'utf8'));
    },
  };
}

test('hosted worker restarts and re-enables without legacy services, and standalone without T3 agrees', {
  timeout: 120_000,
}, async t => {
  if (!await addonAvailable()) return t.skip('Build the engine addon or set TRACEDECAY_ENGINE_ADDON.');
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-hosted-startup-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const install = await installStandalone(scratch);
  const plugin = join(install.root, 'plugin/t3');
  await copyFile(checkoutAddon(install.root), join(plugin, 'engine.node'));
  install.worker = join(plugin, 'engine.mjs');

  // Point every legacy discovery input at an empty or missing location. A
  // worker that consulted any of them would create a profile or connect.
  const home = join(scratch, 'hosted-home');
  await mkdir(home);
  const missingSocket = join(scratch, 'no-daemon', 'daemon.sock');
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_NO_WARNINGS: '1',
    HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home, XDG_CACHE_HOME: home,
    TMPDIR: tmpdir(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    TRACEDECAY_DAEMON_SOCKET: missingSocket,
  };

  const repository = join(scratch, 'hosted-repository');
  await mkdir(repository);
  await writeFile(join(repository, 'lib.rs'), 'pub fn target() {}\npub fn caller() { target(); }\n');
  const git = (...args) => execFileSync('git', args, { cwd: repository, env });
  git('init', '-q', '-b', 'main');
  git('add', 'lib.rs');
  git('-c', 'commit.gpgsign=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-qm', 'hosted startup fixture');
  const project = { projectId: 'hosted-startup', workspaceRoot: repository };
  const impact = { path: 'lib.rs', symbol: 'target' };

  const answers = [];
  for (const label of ['start', 'restart', 're-enable']) {
    const worker = startWorker(install, scratch, label, env);
    await worker.open(project);
    const answer = await worker.ask(impact);
    assert.equal(answer.state, 'ready', JSON.stringify(answer));
    assert.deepEqual(answer.callers.map(caller => caller.name), ['caller']);
    answers.push(answer);
    assert.deepEqual(await worker.stop(), [], label + ' reached a legacy TraceDecay service');
    if (label === 'restart') {
      // Disabling the plugin stops its worker; nothing persists for re-enable.
      assert.deepEqual(await listing(home), [], 'disable left a profile behind');
    }
  }
  // A generation names one worker's index; every other field must match.
  const stable = ({ generation, ...answer }) => answer;
  assert.deepEqual(stable(answers[1]), stable(answers[0]), 'a restart changed the answer');
  assert.deepEqual(stable(answers[2]), stable(answers[0]), 're-enabling changed the answer');
  assert.deepEqual(await listing(home), [], 'the worker created a TraceDecay profile or memory store');
  await assert.rejects(readdir(join(scratch, 'no-daemon')), { code: 'ENOENT' });

  // The standalone CLI composes the same Effect core with T3 imports refused.
  const standalone = runCli(install, scratch, 'standalone-impact', [repository, 'lib.rs', 'target']);
  assert.equal(standalone.analysis.state, 'ready', JSON.stringify(standalone.analysis));
  const located = callers => callers.map(caller => [caller.path, caller.name, caller.line]);
  assert.deepEqual(located(standalone.analysis.callers), located(answers[0].callers));
  assert.equal(standalone.analysis.head, answers[0].head);
});

test('the legacy guard records and refuses listeners, connections and non-Git processes', async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-hosted-guard-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const log = join(scratch, 'attempts.json');
  const probe = [
    "const net = require('node:net');",
    "const { execFileSync } = require('node:child_process');",
    "for (const attempt of [() => net.createServer().listen(0), () => net.connect(41641, '100.64.0.1'),",
    "  () => execFileSync('tracedecay', ['daemon', 'run']), () => execFileSync('git', ['--version'])])",
    "  try { attempt(); } catch {}",
  ].join('\n');
  const result = spawnSync(process.execPath, ['--import', legacyGuardUrl, '-e', probe], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TD_LEGACY_LOG: log }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const attempts = JSON.parse(await readFile(log, 'utf8'));
  assert.deepEqual(attempts.map(attempt => attempt.kind), ['listen', 'connect', 'spawn']);
  assert.equal(attempts[2].detail, 'tracedecay');
});
