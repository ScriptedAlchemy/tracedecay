import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const plugin = resolve(import.meta.dirname, '..');
const repository = resolve(plugin, '../..');
const hostedSuites = ['squad.test.mjs', 'summaryHistory.test.mjs'];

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

function runHosted(entry, home, scratch) {
  assert.ok(process.env.T3_ROOT, 'T3_ROOT must point to the checked-out T3 host');
  const host = realpathSync(process.env.T3_ROOT);
  const allowed = new Set([plugin, join(repository, 'dashboard', 'src'), scratch, host, ...linkedRoots()]);
  for (const root of allowed) assert.ok(!root.startsWith(home) && !home.startsWith(root));
  return spawnSync(process.execPath, [
    '--permission', `--allow-fs-write=${scratch}`, ...[...allowed].map(root => `--allow-fs-read=${root}`),
    '--test-reporter=tap', '--input-type=module', '-e', entry,
  ], {
    cwd: plugin, encoding: 'utf8', timeout: 240_000,
    env: { PATH: process.env.PATH, T3_ROOT: host, HOME: home, USERPROFILE: home, TMPDIR: scratch,
      CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex') },
  });
}

const counts = output => Object.fromEntries([...output.matchAll(/^# (tests|pass|fail|skipped|todo) (\d+)$/gm)]
  .map(([, name, value]) => [name, Number(value)]));

test('hosted squad and summary recall run without provider homes, a daemon or hooks', { timeout: 300_000 }, t => {
  const home = providerHome();
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'td-hosted-scratch-')));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  });
  for (const suite of hostedSuites) {
    const entry = `await import(${JSON.stringify(pathToFileURL(join(plugin, 'test', suite)).href)});`;
    const isolated = runHosted(entry, home, scratch);
    assert.ifError(isolated.error);
    assert.equal(isolated.status, 0, suite + '\n' + isolated.stdout.slice(-4000) + isolated.stderr.slice(-4000));
    const result = counts(isolated.stdout);
    assert.ok(result.tests > 0, suite);
    assert.equal(result.pass, result.tests, suite);
    assert.equal(result.fail, 0, suite);
    assert.equal(result.skipped, 0, suite);
    assert.equal(result.todo, 0, suite);
    assert.doesNotMatch(isolated.stdout + isolated.stderr, /ERR_ACCESS_DENIED/);
  }
});

test('the isolation denies both provider homes, the network and child processes', { timeout: 60_000 }, t => {
  const home = providerHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'td-denial-scratch-')));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  for (const entry of [
    "import { readdirSync } from 'node:fs'; readdirSync(process.env.CLAUDE_CONFIG_DIR);",
    "import { readdirSync } from 'node:fs'; readdirSync(process.env.CODEX_HOME);",
    "import { connect } from 'node:net'; connect(1, '127.0.0.1');",
    "import { spawnSync } from 'node:child_process'; spawnSync(process.execPath, ['--version']);",
  ]) {
    const probe = runHosted(entry, home, scratch);
    assert.ifError(probe.error);
    assert.notEqual(probe.status, 0, entry);
    assert.match(probe.stderr, /ERR_ACCESS_DENIED/, entry);
  }
});
