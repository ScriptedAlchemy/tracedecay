import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { runCli } from './standaloneFixture.mjs';

const packer = resolve(import.meta.dirname, '../package-standalone.mjs');
const tarball = process.env.TD_STANDALONE_TARBALL;
const checksums = process.env.TD_STANDALONE_CHECKSUMS;
const npmCli = process.env.TD_NPM_CLI ?? join(dirname(process.execPath), process.platform === 'win32'
  ? 'node_modules/npm/bin/npm-cli.js' : '../lib/node_modules/npm/bin/npm-cli.js');
const run = promisify(execFile);

test('the standalone candidate checksum inventory identifies the exact archive', {
  skip: !(tarball && checksums) && 'Supply TD_STANDALONE_TARBALL and TD_STANDALONE_CHECKSUMS.',
}, async () => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(tarball)) hash.update(chunk);
  assert.equal(await readFile(checksums, 'utf8'), `${hash.digest('hex')}  ${basename(tarball)}\n`);
});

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
  skip: !tarball && 'Supply TD_STANDALONE_TARBALL with the exact archive to test.',
  timeout: 120_000,
}, async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-standalone-package-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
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

  await npm('install', '--prefix', consumer, '--engine-strict', '--no-audit', '--no-fund', resolve(tarball));

  const modules = join(consumer, 'node_modules');
  const installed = join(modules, '@tracedecay/standalone');
  const manifestPath = join(installed, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const release = JSON.parse(await readFile(new URL('../../../.release-please-manifest.json', import.meta.url), 'utf8'));
  const workspaceManifest = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'));
  const consumerRequire = createRequire(manifestPath);
  const effectManifest = consumerRequire('effect/package.json');
  const effectRoot = dirname(consumerRequire.resolve('effect/package.json'));
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'dist/Runtime.js'])
    assert.ok((await readFile(join(effectRoot, file))).length > 0, file);
  for (const file of ['src/Runtime.ts', 'dist/Runtime.js.map', 'dist/Runtime.d.ts'])
    await assert.rejects(readFile(join(effectRoot, file)), { code: 'ENOENT' });
  assert.equal(manifest.version, release['.']);
  assert.equal(effectManifest.version, workspaceManifest.devDependencies.effect);
  assert.deepEqual(manifest.dependencies, { effect: workspaceManifest.devDependencies.effect });
  assert.deepEqual(manifest.bundleDependencies, ['effect']);
  assert.deepEqual(manifest.os, [process.platform]);
  assert.deepEqual(manifest.cpu, [process.arch]);
  const platform = process.env.TD_STANDALONE_PLATFORM;
  if (platform) {
    const releaseArch = { arm64: 'aarch64', x64: 'x86_64' }[process.arch];
    const releaseOs = { darwin: 'macos', linux: 'linux', win32: 'windows' }[process.platform];
    assert.equal(`${releaseArch}-${releaseOs}`, platform);
  }
  if (process.platform === 'linux') {
    const glibc = process.report.getReport().header.glibcVersionRuntime;
    assert.equal(manifest.libc, glibc ? 'glibc' : 'musl');
    if (platform) assert.equal(manifest.libc, 'glibc');
  }
  const cli = join(installed, manifest.bin.tracedecay);
  const npmBin = join(modules, '.bin/tracedecay');
  if (process.platform === 'win32') {
    assert.ok((await readFile(npmBin + '.cmd', 'utf8')).includes(manifest.bin.tracedecay.replaceAll('/', '\\')));
  } else {
    assert.equal(await realpath(npmBin), cli);
  }

  const automation = ['--automation-store', join(home, 'automation.sqlite'),
    '--automation-config', join(home, 'config.json'), '--automation-output', join(home, 'out')];
  await assert.rejects(run(process.execPath, [cli, '--automation', '{}'], workspace),
    error => error.code === 2 && error.stdout === '' && /^Usage: /.test(error.stderr));
  await assert.rejects(run(process.execPath, [cli, '--automation', '{}', ...automation], workspace),
    error => error.code === 1 && JSON.parse(error.stdout).state === 'invalid-input');
  const status = await run(process.execPath, [cli, '--automation', '{"operation":"status"}', ...automation], workspace);
  assert.equal(JSON.parse(status.stdout).settings.enabled, false);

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
