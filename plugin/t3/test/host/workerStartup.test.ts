import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from '@rstest/core';
import { checkoutAddon } from '../engineResources.mjs';
import { hostReadFrames } from '../hostGitFixture.mjs';
import { installStandalone, runCli } from '../standaloneFixture.mjs';

// T3 starts this project worker and answers its Git reads. This test does both
// without T3. The hook records any attempt to reach a TraceDecay daemon, Remote
// Brain listener, Tailscale or a second process, and refuses it so a fallback
// cannot hide behind a retry.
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
  throw new Error('the worker must not ' + kind);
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
    await readFile(process.env.TRACEDECAY_ENGINE_ADDON ?? checkoutAddon());
    return true;
  } catch {
    return false;
  }
};

async function listing(path: string) {
  const found = [];
  for (const entry of await readdir(path, { recursive: true })) found.push(entry);
  return found.sort();
}

async function fixtureRepository(scratch: string, env: NodeJS.ProcessEnv) {
  const repository = join(scratch, 'hosted-repository');
  await mkdir(repository);
  await writeFile(join(repository, 'lib.rs'), 'pub fn target() {}\npub fn caller() { target(); }\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repository, env });
  git('init', '-q', '-b', 'main');
  git('add', 'lib.rs');
  git('-c', 'commit.gpgsign=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-qm', 'worker startup fixture');
  return {
    repository,
    project: { projectId: 'hosted-startup', workspaceRoot: repository },
    impact: { path: 'lib.rs', symbol: 'target' },
  };
}

// Every legacy store a profile can hold, in each place a profile can live. The
// SQLite files are real so that an open-and-checkpoint would change their bytes.
function seedProfiles(roots: string[]) {
  const stores = [
    'global.db', 'user-memory.db', 'user-sessions.db', 'remote/nodes/node-a/remote.db',
  ];
  for (const root of roots) {
    for (const store of stores) {
      const file = join(root, store);
      mkdirSync(dirname(file), { recursive: true });
      const db = new DatabaseSync(file);
      db.exec(`CREATE TABLE facts (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
        INSERT INTO facts (body) VALUES ('synthetic ${store} row')`);
      db.close();
      chmodSync(file, 0o600);
    }
    mkdirSync(join(root, 'remote/nodes/node-a/spool'), { recursive: true });
    writeFileSync(join(root, 'remote/nodes/node-a/spool/frame-1.bin'), Buffer.from('pending frame'));
  }
}

// Identity of every file: content, size, mode and modification time. Any open,
// rewrite, checkpoint, rename or deletion shows up as a difference.
async function profileSnapshot(...roots: string[]) {
  const snapshot: Record<string, { size: number; mode: number; mtimeMs: number; sha256: string }> = {};
  for (const root of roots) {
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      const { size, mode, mtimeMs } = await stat(file);
      snapshot[file] = { size, mode, mtimeMs, sha256: createHash('sha256').update(await readFile(file)).digest('hex') };
    }
  }
  return snapshot;
}

type Install = Awaited<ReturnType<typeof installStandalone>> & { worker: string };
type WorkerAnswer = { state: string; generation: number; callers: { path: string; name: string; line: number }[]; head: string };

function startWorker(install: Install, scratch: string, label: string, env: NodeJS.ProcessEnv) {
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
  let workspaceRoot = scratch;
  return {
    async open(project: { projectId: string; workspaceRoot: string }) {
      ({ workspaceRoot } = project);
      child.stdin.write(JSON.stringify({ format: 1, project }) + '\n');
    },
    async ask(input: object): Promise<WorkerAnswer> {
      child.stdin.write(JSON.stringify({ id: ++id, worktreePath: null, checkoutGit: 1, input }) + '\n');
      while (true) {
        const { value, done } = await replies.next();
        assert.equal(done, false, stderr);
        const reply = JSON.parse(value);
        assert.equal(reply.id, id);
        if (!reply.read) return reply.value;
        for (const read of hostReadFrames(reply.read, workspaceRoot, env)) child.stdin.write(JSON.stringify({ id, read }) + '\n');
      }
    },
    async stop() {
      child.kill('SIGTERM');
      const [code, signal] = await once(child, 'exit');
      assert.ok(code === 0 || signal === 'SIGTERM', stderr);
      return JSON.parse(await readFile(log, 'utf8'));
    },
  };
}

test.skipIf(!await addonAvailable())('the project worker restarts and re-enables without legacy services, and the standalone command agrees', {
  timeout: 120_000,
}, async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-hosted-startup-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const staged = await installStandalone(scratch);
  const plugin = join(staged.root, 'plugin/t3');
  const install = { ...staged, worker: join(plugin, 'engine.ts') };
  await copyFile(checkoutAddon(install.root), join(plugin, 'engine.node'));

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

  const { project, impact, repository } = await fixtureRepository(scratch, env);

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
  const stable = ({ generation, ...answer }: WorkerAnswer) => answer;
  assert.ok(answers[0] && answers[1] && answers[2]);
  assert.deepEqual(stable(answers[1]), stable(answers[0]), 'a restart changed the answer');
  assert.deepEqual(stable(answers[2]), stable(answers[0]), 're-enabling changed the answer');
  assert.deepEqual(await listing(home), [], 'the worker created a TraceDecay profile or memory store');
  await assert.rejects(readdir(join(scratch, 'no-daemon')), { code: 'ENOENT' });

  // The standalone CLI composes the same Effect core with T3 imports refused.
  const standalone = runCli(install, scratch, 'standalone-impact', [repository, 'lib.rs', 'target']);
  assert.equal(standalone.analysis.state, 'ready', JSON.stringify(standalone.analysis));
  const located = (callers: WorkerAnswer['callers']) => callers.map(caller => [caller.path, caller.name, caller.line]);
  assert.deepEqual(located(standalone.analysis.callers), located(answers[0].callers));
  assert.equal(standalone.analysis.head, answers[0].head);
});

test.skipIf(!await addonAvailable())('worker and standalone runs leave an existing TraceDecay profile byte-identical', {
  timeout: 120_000,
}, async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-hosted-data-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const staged = await installStandalone(scratch);
  const plugin = join(staged.root, 'plugin/t3');
  const install = { ...staged, worker: join(plugin, 'engine.ts') };
  await copyFile(checkoutAddon(install.root), join(plugin, 'engine.node'));

  // The operator's profile is the default location under HOME and also the one
  // TRACEDECAY_DATA_DIR selects. Both hold live memory, sessions and a spool.
  const home = join(scratch, 'operator-home');
  const dataDir = join(scratch, 'operator-data');
  const profiles = [
    join(home, '.tracedecay'), join(home, '.local/share/tracedecay'),
    join(home, 'Library/Application Support/tracedecay'), dataDir,
  ];
  seedProfiles(profiles);
  const before = await profileSnapshot(home, dataDir);
  assert.equal(Object.keys(before).length, profiles.length * 5);

  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_NO_WARNINGS: '1',
    HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: join(home, '.local/share'), XDG_STATE_HOME: home,
    XDG_CACHE_HOME: home, TMPDIR: tmpdir(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    TRACEDECAY_DATA_DIR: dataDir, TRACEDECAY_DAEMON_SOCKET: join(scratch, 'no-daemon', 'daemon.sock'),
  };
  const { project, impact, repository } = await fixtureRepository(scratch, env);

  for (const label of ['start', 'restart']) {
    const worker = startWorker(install, scratch, label, env);
    await worker.open(project);
    const answer = await worker.ask(impact);
    assert.equal(answer.state, 'ready', JSON.stringify(answer));
    assert.deepEqual(await worker.stop(), [], label + ' reached a legacy TraceDecay service');
  }

  const standalone = { ...install, env: { ...install.env, ...env } };
  const read = runCli(standalone, scratch, 'standalone-impact', [repository, 'lib.rs', 'target']);
  assert.equal(read.analysis.state, 'ready', JSON.stringify(read.analysis));

  // Selecting a profile store as the history file is refused and never opened for write.
  for (const store of ['global.db', 'user-memory.db', 'remote/nodes/node-a/remote.db']) {
    const refused = runCli(standalone, scratch, 'refuse-' + store.replaceAll('/', '-'), [
      repository, 'lib.rs', '--history', join(dataDir, store), '--remember', 'must not be written',
    ], { status: 1 });
    assert.equal(refused.state, 'incompatible', store);
  }

  assert.deepEqual(await profileSnapshot(home, dataDir), before, 'a run changed an existing profile');
  assert.deepEqual(await readdir(scratch).then(names => names.filter(name => name === 'no-daemon')), []);
});

test('control: the guard of these tests records and refuses listeners, connections and non-Git processes', async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-hosted-guard-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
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
  const attempts: { kind: string; detail: string }[] = JSON.parse(await readFile(log, 'utf8'));
  assert.deepEqual(attempts.map(attempt => attempt.kind), ['listen', 'connect', 'spawn']);
  assert.equal(attempts[2]?.detail, 'tracedecay');
});
