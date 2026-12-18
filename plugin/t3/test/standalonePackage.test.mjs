import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { runCli } from './standaloneFixture.mjs';

const packer = resolve(import.meta.dirname, '../package-standalone.mjs');
const effect = process.env.TD_STANDALONE_EFFECT_TARBALL;
const addon = process.env.TRACEDECAY_ENGINE_ADDON;
const pin = process.env.TD_STANDALONE_ADDON_SHA256;
const npmCli = process.env.TD_NPM_CLI ?? join(dirname(process.execPath), process.platform === 'win32'
  ? 'node_modules/npm/bin/npm-cli.js' : '../lib/node_modules/npm/bin/npm-cli.js');
const run = promisify(execFile);

test('standalone packer rejects an addon that differs from its pin', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'td-standalone-bad-addon-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const file = join(scratch, 'wrong.node');
  const stage = join(scratch, 'package');
  await writeFile(file, 'wrong bytes');
  await assert.rejects(run(process.execPath, [packer, stage, '--addon', file, '--addon-sha256', '0'.repeat(64)]),
    /prebuilt addon differs from the trusted SHA-256 pin/);
  await assert.rejects(readFile(join(stage, 'package.json')), { code: 'ENOENT' });
});

test('the packed standalone CLI queries real code and reopens history in a clean npm install', {
  skip: !(effect && addon && pin) && 'Supply TD_STANDALONE_EFFECT_TARBALL, TRACEDECAY_ENGINE_ADDON and TD_STANDALONE_ADDON_SHA256.',
  timeout: 120_000,
}, async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-standalone-package-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const stage = join(scratch, 'package');
  const consumer = join(scratch, 'consumer');
  const home = join(scratch, 'home');
  const repository = join(scratch, 'repository');
  await Promise.all([mkdir(consumer), mkdir(home), mkdir(repository)]);
  const env = {
    PATH: [dirname(process.execPath), process.platform === 'win32' ? process.env.PATH : '/usr/bin:/bin'].join(delimiter),
    SystemRoot: process.env.SystemRoot,
    HOME: home, USERPROFILE: home, CODEX_HOME: home, XDG_CONFIG_HOME: home,
    TMPDIR: scratch, TEMP: scratch, TMP: scratch,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    npm_config_cache: join(scratch, 'npm-cache'), npm_config_userconfig: join(home, 'npmrc'),
    npm_config_globalconfig: join(home, 'npmrc-global'), npm_config_update_notifier: 'false',
  };
  const workspace = { cwd: scratch, env, timeout: 60_000 };
  const npm = (...args) => run(process.execPath, [npmCli, ...args, '--offline', '--ignore-scripts'], workspace);

  await run(process.execPath, [packer, stage, '--addon', resolve(addon), '--addon-sha256', pin], workspace);
  const { stdout } = await npm('pack', '--json', stage);
  const [{ filename }] = JSON.parse(stdout);
  await rm(stage, { recursive: true });
  await npm('install', '--prefix', consumer, '--no-audit', '--no-fund', join(scratch, filename), resolve(effect));

  const modules = join(consumer, 'node_modules');
  const installed = join(modules, '@tracedecay/standalone');
  const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
  const effectManifest = JSON.parse(await readFile(join(modules, 'effect/package.json'), 'utf8'));
  assert.deepEqual(manifest.dependencies, { effect: effectManifest.version });
  const cli = join(installed, manifest.bin.tracedecay);
  if (process.platform !== 'win32')
    assert.equal(await realpath(join(modules, '.bin/tracedecay')), cli);

  const source = 'pub fn target() {}\npub fn caller() { target(); }\n';
  await writeFile(join(repository, 'lib.rs'), source);
  const git = (...args) => execFileSync('git', args, { cwd: repository, env, encoding: 'utf8' });
  git('init', '-q', '-b', 'main', '--template=');
  git('add', 'lib.rs');
  git('-c', 'commit.gpgsign=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-qm', 'standalone package fixture');

  const read = (label, ...args) => runCli({ cli, env, root: consumer }, scratch, label, [repository, ...args]);
  const symbols = read('symbols', '--project-code', JSON.stringify({ operation: 'symbols', filePath: 'lib.rs' }));
  assert.deepEqual(symbols.nodes.map(row => row.name), ['target', 'caller']);
  assert.deepEqual(symbols.sourceDigests, [{
    path: 'lib.rs', digest: createHash('sha256').update(source).digest('hex'), verified: true,
  }]);
  const survey = read('survey', '--survey', JSON.stringify({ directory: '', offset: 0, branches: false }));
  assert.equal(survey.head, git('rev-parse', 'HEAD').trim());
  assert.deepEqual(survey.entries.map(row => row.path), ['lib.rs']);

  const history = join(scratch, 'decisions.sqlite');
  const note = 'Keep the installed caller stable';
  const saved = read('save', 'lib.rs', 'target', '--history', history, '--remember', note);
  assert.equal(saved.analysis.state, 'ready');
  assert.deepEqual(saved.analysis.callers.map(row => [row.name, row.line]), [['caller', 2]]);
  assert.equal(saved.projectRevision, 1);
  assert.equal(saved.decisions.length, 1);
  assert.equal(saved.decisions[0].note, note);
  const reopened = read('reopen', 'lib.rs', 'target', '--history', history);
  assert.deepEqual(reopened.decisions, saved.decisions);
});
