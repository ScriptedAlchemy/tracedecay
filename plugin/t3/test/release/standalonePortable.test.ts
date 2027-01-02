import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from '@rstest/core';
import { installStandalone, runCli } from '../standaloneFixture.mjs';

test('standalone queries, maps, impact and citations run without T3 packages', {
  timeout: 60_000,
}, async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-standalone-portable-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const install = await installStandalone(scratch);
  const read = (label: string, args: string[]) => runCli(install, scratch, label, args);

  const repository = join(scratch, 'synthetic-repository');
  await mkdir(repository, { recursive: true });
  const realRepository = await realpath(repository);
  const source = join(repository, 'lib.rs');
  const history = join(scratch, 'decisions.sqlite');
  const initialSource = [
    'pub fn cited_decision() {}',
    'pub fn invoke_cited_decision() { cited_decision(); }',
    '#[cfg(test)]',
    'mod tests {',
    '    #[test]',
    '    fn reaches_cited_decision() { super::invoke_cited_decision(); }',
    '}',
    '',
  ].join('\n');
  await writeFile(source, initialSource);

  const git = (...args: string[]) => execFileSync('git', args, {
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
  assert.deepEqual(symbols.nodes.map((node: { name: string }) => node.name),
    ['cited_decision', 'invoke_cited_decision', 'tests', 'reaches_cited_decision']);
  assert.deepEqual(symbols.sourceDigests, [{ path: 'lib.rs', digest: citedDigest, verified: true }]);
  const survey = read('survey', [
    repository, '--survey', JSON.stringify({ directory: '', offset: 0, branches: false }),
  ]);
  assert.equal(survey.head, head);
  assert.ok(Number.isSafeInteger(survey.entries[0].parcel) && survey.entries[0].parcel >= 0);
  assert.deepEqual(survey.entries.map((entry: { path: string }) => entry.path), ['lib.rs']);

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
    saved.analysis.callers.map((caller: { path: string; name: string; line: number }) => [caller.path, caller.name, caller.line]),
    [['lib.rs', 'invoke_cited_decision', 2]],
  );
  // The test reaches the decision only through its caller.
  assert.deepEqual(saved.analysis.tests.map((row: { name: string }) => row.name), ['reaches_cited_decision']);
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

  const writer = new DatabaseSync(history);
  try {
    writer.exec('BEGIN IMMEDIATE');
    const conflict = runCli(install, scratch, 'conflict', [
      repository, 'lib.rs', '--history', history, '--remember', 'Refused while busy',
    ], { status: 1 });
    assert.deepEqual(conflict, { state: 'conflict' });
  } finally {
    writer.close();
  }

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
    reopened.analysis.callers.map((caller: { name: string }) => caller.name),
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
