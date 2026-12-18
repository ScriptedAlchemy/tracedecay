import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, cp, mkdtemp, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const source = resolve(import.meta.dirname, '..');
const addonPath = 'bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node';
const require = createRequire(import.meta.url);

// Record attempts as well as rejecting them so optional imports cannot hide a dependency.
const boundaryHook = `
import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';

const rejected = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@t3tools/')) {
      rejected.push(specifier);
      throw new Error('portable CLI must not resolve ' + specifier);
    }
    const result = nextResolve(specifier, context);
    if (!result.url.startsWith('node:') && !result.url.startsWith(process.env.TD_PORTABLE_ROOT)) {
      rejected.push(result.url);
      throw new Error('portable CLI resolved outside its installation: ' + result.url);
    }
    return result;
  },
});

process.on('exit', () => {
  if (process.env.TD_T3_CALL_LOG) {
    writeFileSync(process.env.TD_T3_CALL_LOG, JSON.stringify(rejected));
  }
});
`;
const boundaryHookUrl = 'data:text/javascript;base64,' + Buffer.from(boundaryHook).toString('base64');

export async function installStandalone(scratch, {
  enginePath = join(source, 'engine.mjs'), withAddon = true, addonGz = process.env.TD_PORTABLE_ADDON_GZ,
} = {}) {
  const root = join(scratch, 'standalone');
  const plugin = join(root, 'plugin/t3');
  const addon = join(root, addonPath);
  const home = join(scratch, 'standalone-home');
  const cli = join(plugin, 'standalone.mjs');
  const modules = join(plugin, 'node_modules');
  await Promise.all([mkdir(join(plugin, 'src/lcm'), { recursive: true }), mkdir(modules, { recursive: true }),
    mkdir(dirname(addon), { recursive: true }), mkdir(home)]);
  await Promise.all([
    copyFile(join(source, 'standalone.mjs'), cli),
    copyFile(join(source, 'src/standaloneHistory.ts'), join(plugin, 'src/standaloneHistory.ts')),
    ...['plan.ts', 'read.ts', 'standalone.ts', 'standaloneConversation.ts'].map(name =>
      copyFile(join(source, 'src/lcm', name), join(plugin, 'src/lcm', name))),
    copyFile(enginePath, join(plugin, 'engine.mjs')),
    cp(join(source, 'src/core'), join(plugin, 'src/core'), { recursive: true, dereference: true }),
    cp(dirname(require.resolve('effect/package.json')), join(modules, 'effect'),
      { recursive: true, dereference: true }),
    withAddon && (addonGz
      ? writeFile(addon, gunzipSync(readFileSync(addonGz)))
      : copyFile(resolve(source, '../..', addonPath), addon)),
  ]);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: home, CODEX_HOME: home, XDG_CONFIG_HOME: home, TMPDIR: tmpdir(),
    NODE_NO_WARNINGS: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  return { cli, env, root };
}

export function runCli({ cli, env, root }, scratch, label, args, { input, status = 0 } = {}) {
  const callLog = join(scratch, `${label}.t3-imports.json`);
  const result = spawnSync(process.execPath, ['--import', boundaryHookUrl, cli, ...args], {
    cwd: scratch, input,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...env,
      TD_T3_CALL_LOG: callLog,
      TD_PORTABLE_ROOT: pathToFileURL(root + '/').href,
    },
  });

  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr || result.stdout);
  assert.deepEqual(
    JSON.parse(readFileSync(callLog, 'utf8')),
    [],
    `${label} attempted an import outside the standalone installation`,
  );
  return JSON.parse(result.stdout);
}

if (import.meta.main) test('standalone queries, maps, impact and citations run without T3 packages', {
  timeout: 60_000,
}, async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-standalone-portable-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const install = await installStandalone(scratch);
  const read = (label, args) => runCli(install, scratch, label, args);

  const repository = join(scratch, 'synthetic-repository');
  await mkdir(repository, { recursive: true });
  const realRepository = await realpath(repository);
  const source = join(repository, 'lib.rs');
  const history = join(scratch, 'decisions.sqlite');
  const initialSource = [
    'pub fn cited_decision() {}',
    'pub fn invoke_cited_decision() { cited_decision(); }',
    '',
  ].join('\n');
  await writeFile(source, initialSource);

  const git = (...args) => execFileSync('git', args, {
    cwd: repository,
    env: install.env,
    encoding: 'utf8',
  });
  git('init', '-q', '-b', 'main');
  git('add', 'lib.rs');
  git(
    '-c', 'commit.gpgsign=false',
    '-c', 'user.name=TraceDecay Fixture',
    '-c', 'user.email=fixture@example.invalid',
    'commit', '-qm', 'fixture citation source',
  );

  const head = git('rev-parse', 'HEAD').trim();
  const citedDigest = createHash('sha256').update(initialSource).digest('hex');
  const worktreeIdentity = createHash('sha256').update(realRepository).digest('hex');
  const note = 'Keep the portable caller citation stable';

  const symbols = read('symbols', [
    repository, '--project-code', JSON.stringify({ operation: 'symbols', filePath: 'lib.rs' }),
  ]);
  assert.deepEqual(symbols.nodes.map(node => node.name), ['cited_decision', 'invoke_cited_decision']);
  assert.deepEqual(symbols.sourceDigests, [{ path: 'lib.rs', digest: citedDigest, verified: true }]);
  const survey = read('survey', [
    repository, '--survey', JSON.stringify({ directory: '', offset: 0, branches: false }),
  ]);
  assert.equal(survey.head, head);
  assert.deepEqual(survey.entries.map(entry => entry.path), ['lib.rs']);

  const saved = read('save', [
    repository,
    'lib.rs',
    'cited_decision',
    '--history', history,
    '--remember', note,
  ]);

  assert.equal(existsSync(history), true);
  assert.equal(saved.analysis.state, 'ready', JSON.stringify(saved.analysis));
  assert.equal(saved.analysis.path, 'lib.rs');
  assert.equal(saved.analysis.head, head);
  assert.equal(saved.analysis.worktree, worktreeIdentity);
  assert.equal(saved.analysis.digest, citedDigest);
  assert.equal(saved.analysis.sourceDigest, `sha256:${citedDigest}`);
  assert.deepEqual(
    saved.analysis.callers.map(caller => [caller.path, caller.name, caller.line]),
    [['lib.rs', 'invoke_cited_decision', 2]],
  );
  assert.equal(saved.projectRevision, 1);
  assert.equal(saved.decisions.length, 1);
  assert.equal(saved.decisions[0].source, 'matching');
  assert.equal(saved.decisions[0].path, 'lib.rs');
  assert.equal(saved.decisions[0].note, note);
  assert.equal(saved.decisions[0].revision, 1);
  assert.equal(saved.decisions[0].threadId, null);
  assert.equal(saved.decisions[0].worktree, worktreeIdentity);
  assert.equal(saved.decisions[0].digest, citedDigest);
  assert.ok(Number.isFinite(Date.parse(saved.decisions[0].authoredAt)));

  const reopened = read('reopen', [
    repository,
    'lib.rs',
    'cited_decision',
    '--history', history,
  ]);

  assert.equal(reopened.analysis.state, 'ready');
  assert.equal(reopened.analysis.digest, citedDigest);
  assert.equal(reopened.analysis.worktree, worktreeIdentity);
  assert.deepEqual(
    reopened.analysis.callers.map(caller => caller.name),
    ['invoke_cited_decision'],
  );
  assert.equal(reopened.projectRevision, 1);
  assert.deepEqual(reopened.decisions, saved.decisions);
  assert.equal(reopened.decisions[0].source, 'matching');

  const editedSource = 'pub fn cited_decision() {}\n';
  await writeFile(source, editedSource);
  const changedDigest = createHash('sha256').update(editedSource).digest('hex');

  const stale = read('edit', [
    repository,
    'lib.rs',
    'cited_decision',
    '--history', history,
  ]);

  assert.equal(stale.analysis.state, 'ready');
  assert.equal(stale.analysis.digest, changedDigest);
  assert.notEqual(changedDigest, citedDigest);
  assert.deepEqual(stale.analysis.callers, []);
  assert.equal(stale.projectRevision, 1);
  assert.equal(stale.decisions.length, 1);
  assert.equal(stale.decisions[0].source, 'changed');
  assert.equal(stale.decisions[0].digest, citedDigest);
  assert.equal(stale.decisions[0].worktree, worktreeIdentity);
  assert.equal(stale.decisions[0].note, note);

  // Keep the source bytes and path identical across two independent repositories.
  const original = join(scratch, 'original-checkout');
  await rename(repository, original);
  await mkdir(repository);
  git('init', '-q', '--template=');
  await writeFile(source, initialSource);
  const other = read('replacement', [repository, 'lib.rs', '--history', history]);
  assert.equal(other.analysis.digest, saved.analysis.digest);
  assert.equal(other.projectRevision, 0);
  assert.deepEqual(other.decisions, []);
  await rename(repository, join(scratch, 'second-checkout'));
  await rename(original, repository);
  assert.deepEqual(read('restored', [repository, 'lib.rs', '--history', history]).decisions, stale.decisions);
});
