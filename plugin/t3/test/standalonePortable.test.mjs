import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const cli = resolve(import.meta.dirname, '../standalone.mjs');

// Record attempts as well as rejecting them so optional imports cannot hide a dependency.
const boundaryHook = `
import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';

const t3Imports = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@t3tools/')) {
      t3Imports.push(specifier);
      throw new Error('portable CLI must not resolve ' + specifier);
    }
    return nextResolve(specifier, context);
  },
});

process.on('exit', () => {
  if (process.env.TD_T3_CALL_LOG) {
    writeFileSync(process.env.TD_T3_CALL_LOG, JSON.stringify(t3Imports));
  }
});
`;
const boundaryHookUrl = 'data:text/javascript;base64,' + Buffer.from(boundaryHook).toString('base64');

function runCli(scratch, label, args) {
  const callLog = join(scratch, `${label}.t3-imports.json`);
  const result = spawnSync(process.execPath, ['--import', boundaryHookUrl, cli, ...args], {
    cwd: scratch,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      TMPDIR: process.env.TMPDIR || '/tmp',
      NODE_NO_WARNINGS: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      TD_T3_CALL_LOG: callLog,
    },
  });

  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(
    JSON.parse(readFileSync(callLog, 'utf8')),
    [],
    `${label} resolved an @t3tools package`,
  );
  return JSON.parse(result.stdout);
}

test('standalone queries, maps, impact and citations run without T3 imports', {
  timeout: 60_000,
}, async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'td-standalone-portable-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));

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

  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (...args) => execFileSync('git', args, {
    cwd: repository,
    env: gitEnv,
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

  const symbols = runCli(scratch, 'symbols', [
    repository, '--project-code', JSON.stringify({ operation: 'symbols', filePath: 'lib.rs' }),
  ]);
  assert.deepEqual(symbols.nodes.map(node => node.name), ['cited_decision', 'invoke_cited_decision']);
  assert.deepEqual(symbols.sourceDigests, [{ path: 'lib.rs', digest: citedDigest, verified: true }]);
  const survey = runCli(scratch, 'survey', [
    repository, '--survey', JSON.stringify({ directory: '', offset: 0, branches: false }),
  ]);
  assert.equal(survey.head, head);
  assert.deepEqual(survey.entries.map(entry => entry.path), ['lib.rs']);

  const saved = runCli(scratch, 'save', [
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

  const reopened = runCli(scratch, 'reopen', [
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

  const stale = runCli(scratch, 'edit', [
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
});
