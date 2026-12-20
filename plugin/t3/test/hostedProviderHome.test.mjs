import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { test } from 'node:test';

const plugin = resolve(import.meta.dirname, '..');
const repository = resolve(plugin, '../..');
// The project worker, the squad roster and hosted summary recall: the
// hosted startup and ordinary recall paths.
const hostedSuites = ['squad.test.mjs', 'summaryHistory.test.mjs', 'summaryHosted.test.mjs'];

// Packages the build links from the T3 host. Their checkout must be readable.
function linkedRoots() {
  const roots = new Set();
  const visit = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.name.startsWith('@')) visit(path);
      else if (entry.isSymbolicLink()) {
        const target = realpathSync(path);
        const store = target.lastIndexOf(`${sep}node_modules${sep}`);
        roots.add(store === -1 ? target : target.slice(0, store));
      }
    }
  };
  visit(join(plugin, 'node_modules'));
  return [...roots];
}

function providerHome() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'td-provider-home-')));
  const write = (path, lines) => {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), lines.map(line => JSON.stringify(line) + '\n').join(''));
  };
  write('.claude/projects/project/claude-session.jsonl', [
    { type: 'user', sessionId: 'claude-session', cwd: repository, entrypoint: 't3-code', message: { role: 'user', content: 'hosted' } },
  ]);
  write('.codex/sessions/2026/01/01/rollout-2026-01-01T00-00-00-codex.jsonl', [
    { type: 'session_meta', payload: { id: 'codex', cwd: repository, originator: 'T3 Code' } },
  ]);
  return home;
}

function runHosted(home, scratch, permissions) {
  // The test runner cannot discover files under the permission model, so one
  // process imports the suites and reports them together.
  const entry = hostedSuites.map(name => `await import(${JSON.stringify(join(plugin, 'test', name))});`).join('');
  return spawnSync(process.execPath, [
    ...permissions, '--test-reporter=tap', '--input-type=module', '-e', entry,
  ], {
    cwd: plugin, encoding: 'utf8', timeout: 240_000,
    // No daemon socket, transcript directory or T3 host is reachable.
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: scratch,
      CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex') },
  });
}

const counts = output => Object.fromEntries([...output.matchAll(/^# (tests|pass|fail|skipped) (\d+)$/gm)]
  .map(([, name, value]) => [name, Number(value)]));

// Node's permission model denies every file read outside the allowed roots,
// writes outside the fixtures' scratch directory (where the fake T3 storage
// lives), child processes, workers, addons and network connections,
// including Unix sockets. A provider-home read, a daemon call or a hook
// command fails the suite instead of going unnoticed.
test('hosted startup and recall run without provider homes, a daemon or hooks', { timeout: 300_000 }, t => {
  const home = providerHome();
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'td-hosted-scratch-')));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  });
  const allowed = [plugin, join(repository, 'dashboard', 'src'), scratch, ...linkedRoots()];
  for (const root of allowed) assert.ok(!root.startsWith(home) && !home.startsWith(root));
  const isolated = runHosted(home, scratch, ['--permission', `--allow-fs-write=${scratch}`,
    ...allowed.map(root => `--allow-fs-read=${root}`)]);
  const result = counts(isolated.stdout);
  assert.equal(isolated.status, 0, isolated.stdout.slice(-4000) + isolated.stderr.slice(-4000));
  assert.equal(result.fail, 0);
  assert.ok(result.pass >= 66, `expected the hosted suites to run: ${JSON.stringify(result)}`);
  assert.doesNotMatch(isolated.stdout + isolated.stderr, /ERR_ACCESS_DENIED/);
});

// The same check fails when a hosted path does touch the denied home, so a
// green run above is not an artifact of the permission flags.
test('the isolation denies a read of the provider home', { timeout: 60_000 }, t => {
  const home = providerHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const probe = spawnSync(process.execPath, [
    '--permission', `--allow-fs-read=${plugin}`, '--input-type=module', '-e',
    `import { readdirSync } from 'node:fs'; readdirSync(${JSON.stringify(join(home, '.claude', 'projects'))});`,
  ], { cwd: plugin, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home } });
  assert.notEqual(probe.status, 0);
  assert.match(probe.stderr, /ERR_ACCESS_DENIED/);
});
