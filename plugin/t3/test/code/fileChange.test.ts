import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, chmod, mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test, type TestContext, rs } from '@rstest/core';
import * as Schema from 'effect/Schema';
import * as Effect from 'effect/Effect';
import { EnvironmentId, ProjectId, ThreadId, type PluginOperationJson } from '@t3tools/contracts';
import { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import { changeStages } from '../../../../dashboard/src/workspaces/agents/squad/village/changeStages.ts';
import { createReader } from '../../engine.mjs';
import { diffLines, hunksOf, type DiffLine } from '../../src/core/lineDiff.ts';
import { Places, workerPlacesInput } from '../../src/core/survey.ts';
import { nativeAddon } from '../engineResources.mjs';
import { featurePlugin } from '../../src/server.ts';
import { evidenceHost, hostOptions, scope, sibling } from '../evidenceHost.mjs';

rs.setConfig({ maxConcurrency: 4 });

const environmentId = 'change-fixture';
const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

const gitIn = (cwd: string) => (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture',
  '-c', 'user.email=test@example.invalid', ...args], {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
}).trim();

/** Read one checkout the way the page does. */
function opened(t: TestContext, root: string) {
  const reader = createReader({ projectId: 'change-test', workspaceRoot: root }, nativeAddon);
  t.onTestFinished(() => reader.close());
  let checkoutId: string | undefined;
  async function read(input: object) {
    // A survey also compares the working tree. Read the address apart from it.
    checkoutId ??= (await reader.query(null, { survey: { environmentId, directory: '', offset: 0, branches: false } })).checkoutId;
    const head = gitIn(root)('rev-parse', 'HEAD');
    const query = Schema.decodeUnknownSync(workerPlacesInput)({ environmentId, checkoutId, head, ...input });
    const value = await reader.query(null, { worldPlaces: query });
    assert.ok(Buffer.byteLength(JSON.stringify(value)) < 65_000);
    return Schema.decodeUnknownSync(Places)(value);
  }
  const readChange = (path: string, more?: object) => read({ path, change: true, ...more });
  async function change(path: string, more?: object) {
    const result = await readChange(path, more);
    assert.equal(result.state, 'change');
    return result;
  }
  return { read, readChange, change };
}

async function fixture(t: TestContext, files: Record<string, string | Buffer>) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-change-')));
  const root = join(temp, 'main');
  await mkdir(root);
  const git = gitIn(root);
  async function write(path: string, text: string | Buffer) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const commit = (message: string) => { git('add', '-A'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'main');
  for (const [path, text] of Object.entries(files)) await write(path, text);
  commit('seed');
  const reads = opened(t, root);
  t.onTestFinished(() => rm(temp, { recursive: true, force: true }));
  return { root, git, write, commit, ...reads };
}

const text = (rows: readonly Pick<DiffLine, 'kind' | 'text'>[]) => rows.filter(row => row.kind !== ' ').map(row => row.kind + row.text);
const source = `export function kept(value: number) {
  return value;
}

export function edited(value: number) {
  return value + 1;
}

export function dropped() {
  return kept(1);
}
`;
const next = source.replace('value + 1', 'value + 2').replace(/\nexport function dropped[^}]*}\n/, `
export function arrived() {
  return edited(3);
}
`);

describe.concurrent('file change', () => {
test('a line diff is minimal and rebuilds both sides', () => {
  let seed = 7;
  const random = (limit: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % limit;
  const common = (a: string[], b: string[]) => {
    const rows = Array.from({ length: a.length + 1 }, () => new Int32Array(b.length + 1));
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
      rows[i]![j] = a[i - 1] === b[j - 1] ? rows[i - 1]![j - 1]! + 1 : Math.max(rows[i - 1]![j]!, rows[i]![j - 1]!);
    return rows[a.length]![b.length];
  };
  for (let i = 0; i < 1500; i++) {
    const linesOf = () => Array.from({ length: random(14) }, () => 'line ' + random(5));
    const a = linesOf(), b = linesOf();
    const lines = diffLines(a, b);
    assert.deepEqual(lines.filter(row => row.kind !== '+').map(row => row.text), a);
    assert.deepEqual(lines.filter(row => row.kind !== '-').map(row => row.text), b);
    assert.ok(lines.every(row => (!row.old || a[row.old - 1] === row.text) && (!row.new || b[row.new - 1] === row.text)));
    assert.equal(lines.filter(row => row.kind === ' ').length, common(a, b));
    assert.deepEqual(text(hunksOf(lines).rows), text(lines));
  }
});

test('a working edit names its declarations and exact lines, then moves to a commit', async t => {
  const { git, write, commit, change } = await fixture(t, { 'src/a.ts': source });
  const seed = git('rev-parse', 'HEAD');
  const first = await change('src/a.ts');
  assert.deepEqual([first.comparison, first.dirty, first.before, first.commit?.oid, first.commit?.parent],
    ['commit', false, null, seed, null]);
  assert.deepEqual(first.base, { name: 'main', commit: seed, remote: false, standing: 'landed' });

  await write('src/a.ts', next);
  const working = await change('src/a.ts');
  assert.deepEqual([working.comparison, working.dirty, working.committed, working.shape], ['working', true, false, 'text']);
  assert.equal(working.after?.digest, sha256(next));
  assert.equal(working.before?.blob, git('rev-parse', 'HEAD:src/a.ts'));
  assert.equal(working.after?.blob, git('hash-object', '--no-filters', 'src/a.ts'));
  assert.equal(working.base?.standing, 'absent');
  assert.deepEqual(text(working.rows), ['-  return value + 1;', '+  return value + 2;',
    '-export function dropped() {', '-  return kept(1);', '+export function arrived() {', '+  return edited(3);']);
  const [added, removed] = git('diff', '--numstat').split('\t').map(Number);
  assert.deepEqual([working.added, working.removed], [added, removed]);
  assert.deepEqual(working.declarations?.map(row => [row.change, row.name, row.line, row.removed, row.added]), [
    ['changed', 'edited', 5, 1, 1], ['added', 'arrived', 9, 0, 2], ['removed', 'dropped', 9, 2, 0],
  ]);

  // The working view and the commit before it stay separate.
  const before = await change('src/a.ts', { against: 'commit' });
  assert.deepEqual([before.comparison, before.commit?.oid, before.dirty], ['commit', seed, true]);

  const oid = commit('edit');
  const saved = await change('src/a.ts');
  assert.deepEqual([saved.comparison, saved.commit?.oid, saved.commit?.parent, saved.committed], ['commit', oid, seed, true]);
  assert.deepEqual(text(saved.rows), text(working.rows));
  assert.equal(saved.after?.blob, working.after?.blob);
});

type StageInput = Parameters<typeof changeStages>[0];
const reportDefaults = {
  checksBase: null, checksMatchHead: 'unknown', detailObservedAt: null, parts: [], activity: null,
  observedAt: null, attention: [], approvals: null, incomplete: false,
} as const;
const accepted = (change: StageInput['change'], pulls: StageInput['pulls'] = []) => changeStages({ change, attempts: [], running: [], testRuns: 0, outdated: false, pulls })
  .find(stage => stage.key === 'accepted')?.standing;

test('a change is accepted only while the base branch holds it, even after a squash', async t => {
  const { git, write, commit, change } = await fixture(t, { 'a.ts': source });
  git('switch', '-qc', 'topic');
  await write('a.ts', next);
  commit('topic edit');
  assert.equal(accepted(await change('a.ts')), 'no');
  git('switch', '-q', 'main');
  await write('a.ts', next);
  const squash = commit('squashed');
  git('switch', '-q', 'topic');
  const landed = await change('a.ts');
  assert.deepEqual(landed.base, { name: 'main', commit: squash, remote: false, standing: 'landed' });
  assert.equal(accepted(landed), 'yes');
  // Merging main back does not turn the accepted change into something main always had.
  git('switch', '-qc', 'synced');
  git('merge', '-q', '--no-edit', 'main');
  const synced = await change('a.ts', { against: 'commit' });
  assert.notEqual(synced.commit?.oid, squash);
  assert.equal(synced.base?.standing, 'landed');
  git('switch', '-q', 'topic');
  // Main took the change and moved on. Its lines may remain, so neither answer is known.
  git('switch', '-q', 'main');
  await write('a.ts', next + '// later\n');
  commit('later edit');
  git('switch', '-q', 'topic');
  assert.deepEqual([(await change('a.ts')).base?.standing, accepted(await change('a.ts'))], ['replaced', 'unknown']);
  git('switch', '-q', 'main');
  await write('a.ts', source);
  commit('undo it all');
  git('switch', '-q', 'topic');
  assert.deepEqual([(await change('a.ts')).base?.standing, accepted(await change('a.ts'))], ['undone', 'no']);
});

test('a merge that was reverted, or a change undone before it left its branch, is not accepted', async t => {
  const { git, write, commit, change } = await fixture(t, { 'a.ts': source, 'b.ts': source });
  git('switch', '-qc', 'topic');
  await write('a.ts', next);
  commit('topic edit');
  git('switch', '-q', 'main');
  git('merge', '-q', '--no-ff', '--no-edit', 'topic');
  git('switch', '-q', 'topic');
  assert.equal(accepted(await change('a.ts')), 'yes');
  git('switch', '-q', 'main');
  git('revert', '--no-edit', '-m1', 'HEAD');
  git('switch', '-q', 'topic');
  assert.deepEqual([(await change('a.ts')).base?.standing, accepted(await change('a.ts'))], ['undone', 'no']);
  await write('b.ts', next);
  commit('edit');
  await write('b.ts', source);
  commit('undo');
  assert.deepEqual([(await change('b.ts')).base?.standing, accepted(await change('b.ts'))], ['already', 'no']);
});

test('a base that changed the file in its own way never denies the change', async t => {
  const theirs = (text: string) => text.replace('return value;', 'return value + 0;');
  const setup = async () => {
    const built = await fixture(t, { 'a.ts': source, 'run.sh': 'echo\n' });
    built.git('switch', '-qc', 'topic');
    await built.write('a.ts', next);
    built.commit('topic edit');
    return built;
  };
  const answer = async ({ change }: Awaited<ReturnType<typeof fixture>>, path = 'a.ts', pulls?: StageInput['pulls']) => {
    const value = await change(path);
    return [value.base?.standing, accepted(value, pulls)];
  };
  for (const how of ['squash', 'cherry-pick']) {
    const repo = await setup();
    const { git, write, commit } = repo;
    const tip = git('rev-parse', 'HEAD');
    git('switch', '-q', 'main');
    await write('a.ts', theirs(source));
    commit('their edit');
    if (how === 'squash') { git('merge', '-q', '--squash', 'topic'); commit('squashed'); } else git('cherry-pick', 'topic');
    assert.equal(git('show', 'main:a.ts'), theirs(next).trimEnd());
    git('switch', '-q', 'topic');
    assert.deepEqual(await answer(repo), ['changed', 'unknown'], how);
    // The base is already fetched, so its merged request does not ask for a fetch.
    git('remote', 'add', 'origin', 'https://example.invalid/x.git');
    git('update-ref', 'refs/remotes/origin/main', 'main');
    const pulls: StageInput['pulls'] = [{ touches: true, item: { kind: 'pr', id: 'pr', scope: 'x/y', key: '#7', title: null, snapshot: null },
      report: { ...reportDefaults, state: 'observed', headSha: tip, checksCommit: null, counts: [], checksHidden: false, pullRequestState: 'merged' as const } }];
    const stage = changeStages({ change: await repo.change('a.ts'), attempts: [], running: [], testRuns: 0, outdated: false, pulls })
      .find(row => row.key === 'accepted');
    assert.equal(stage?.standing, 'unknown');
    assert.doesNotMatch(stage!.notes.join(), /fetch(ed yet| would)/);
    // Once the base is back where the work began, it plainly holds none of it.
    git('update-ref', '-d', 'refs/remotes/origin/main');
    git('remote', 'remove', 'origin');
    git('switch', '-q', 'main');
    await write('a.ts', source);
    commit('all undone');
    git('switch', '-q', 'topic');
    assert.deepEqual(await answer(repo), ['absent', 'no'], how);
  }
});

test('a file that the base moved is not called undone or missing', async t => {
  for (const how of ['merge', 'squash', 'moved first', 'folder moved']) {
    const repo = await fixture(t, { 'src/old.ts': source, 'b.md': 'one\n' });
    const { git, write, commit, change } = repo;
    git('switch', '-qc', 'topic');
    await write('src/new.ts', next);
    commit('add');
    const standing = async () => { const value = await change('src/new.ts'); return [value.base?.standing, accepted(value)]; };
    assert.deepEqual(await standing(), ['absent', 'no']);
    git('switch', '-q', 'main');
    if (how === 'merge') git('merge', '-q', '--no-ff', '--no-edit', 'topic');
    else git('merge', '-q', '--squash', 'topic');
    if (how === 'squash') commit('squashed');
    await mkdir(join(repo.root, 'lib'));
    git('mv', 'src/new.ts', how === 'folder moved' ? 'lib/new.ts' : 'lib/moved.ts');
    if (how === 'folder moved') await write('lib/new.ts', next + '// adapted\n');
    commit('moved');
    git('switch', '-q', 'topic');
    const [state, stage] = await standing();
    assert.equal(stage, 'unknown', how + ' ' + state);
  }
});

test('a mode-only commit counts as landed only once the base has its mode', async t => {
  const { root, git, commit, change } = await fixture(t, { 'run.sh': 'echo\n' });
  git('switch', '-qc', 'topic');
  await chmod(join(root, 'run.sh'), 0o755);
  commit('executable');
  const standing = async () => { const value = await change('run.sh'); return [value.base?.standing, accepted(value)]; };
  assert.deepEqual(await standing(), ['absent', 'no']);
  git('switch', '-q', 'main');
  git('merge', '-q', '--squash', 'topic');
  commit('squashed');
  git('switch', '-q', 'topic');
  assert.deepEqual(await standing(), ['landed', 'yes']);
});

test('a shallow clone denies nothing, and learns the answer once its history arrives', async t => {
  const { root, git, write, commit } = await fixture(t, { 'a.ts': source });
  git('switch', '-qc', 'topic');
  await write('a.ts', next);
  commit('topic edit');
  git('switch', '-q', 'main');
  git('merge', '-q', '--squash', 'topic');
  commit('squashed');
  await write('a.ts', next + '// later\n');
  commit('later');
  const at = join(dirname(root), 'shallow');
  git('clone', '-q', '--depth', '1', '--no-single-branch', '--branch', 'topic', 'file://' + root, at);
  const { change } = opened(t, at);
  const shallow = await change('a.ts');
  assert.deepEqual([shallow.base?.name, shallow.base?.standing, accepted(shallow)], ['origin/main', null, 'unknown']);
  git('-C', at, 'fetch', '-q', '--unshallow');
  assert.equal((await change('a.ts')).base?.standing, 'replaced');
});

test('a commit on a local main is not accepted while its remote lacks it', async t => {
  const { git, write, commit, change } = await fixture(t, { 'a.ts': source });
  const seed = git('rev-parse', 'HEAD');
  await write('a.ts', next);
  const local = commit('local only');
  git('remote', 'add', 'origin', 'https://example.invalid/x.git');
  assert.deepEqual([(await change('a.ts')).base, accepted(await change('a.ts'))], [null, 'unknown']);
  git('update-ref', 'refs/remotes/origin/main', seed);
  const ahead = await change('a.ts');
  assert.deepEqual([ahead.base, accepted(ahead)],
    [{ name: 'origin/main', commit: seed, remote: true, standing: 'absent' }, 'no']);
  git('update-ref', 'refs/remotes/origin/main', local);
  assert.equal(accepted(await change('a.ts')), 'yes');
});

test('a pull request marks only the files it changed', async t => {
  const { git, write, commit, change, read } = await fixture(t, { 'a.ts': source, 'b.ts': source });
  const seed = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'topic');
  await write('a.ts', next);
  const tip = commit('topic edit');
  const ask = async (path: string, more?: object) => {
    const result = await read({ path, proposal: tip, base: seed, baseRef: null, ...more });
    assert.equal(result.state, 'proposal');
    return result;
  };
  const closed = async (path: string) => {
    const { touches } = await ask(path);
    return changeStages({ change: await change(path), attempts: [], running: [], testRuns: 0, outdated: false, pulls: [{ touches,
      item: { kind: 'pr', id: 'pr', scope: 'x/y', key: '#7', title: null, snapshot: null },
      report: { ...reportDefaults, state: 'observed', headSha: tip, checksCommit: null, counts: [], checksHidden: false, pullRequestState: 'closed' as const } }] })
      .find(stage => stage.key === 'rejected')?.standing;
  };
  assert.deepEqual([await closed('a.ts'), await closed('b.ts')], ['yes', 'unknown']);
  assert.equal((await ask('a.ts', { base: null, baseRef: 'main' })).touches, true);
  // An unknown base, an unfetched head, or a base that already holds the request settles nothing.
  assert.equal((await ask('a.ts', { base: null, baseRef: 'gone' })).touches, null);
  assert.equal((await ask('a.ts', { proposal: 'f'.repeat(40) })).touches, null);
  assert.equal((await ask('a.ts', { base: tip })).touches, null);
  for (const baseRef of ['--all', 'main^{tree}', 'a b']) await assert.rejects(ask('a.ts', { baseRef }));
});

test('a file that Git calls clean never reads as changed', async t => {
  const secret = 'export const id = "$Id$";\n';
  const { root, git, write, commit, change } = await fixture(t, { 'crlf.ts': source, 'ident.ts': secret, 'auto.md': 'one\ntwo\n',
    'large.txt': 'x\n'.repeat(700_000), 'stored.dat': 'STORED\n', '.gitattributes': '*.ts text eol=crlf\nident.ts ident\nstored.dat filter=up\n' });
  git('config', 'filter.up.smudge', 'tr A-Z a-z');
  git('config', 'filter.up.clean', `touch ${join(root, '.git/RAN')}; tr a-z A-Z`);
  git('config', 'core.autocrlf', 'true');
  await symlink('crlf.ts', join(root, 'link.ts'));
  commit('link');
  const paths = ['crlf.ts', 'ident.ts', 'auto.md', 'large.txt', 'stored.dat'];
  for (const path of paths) await rm(join(root, path));
  git('checkout', '--', '.');
  // Settle the index, as Git's own status does once a second has passed.
  const old = new Date(Date.now() - 60_000);
  for (const path of paths) await utimes(join(root, path), old, old);
  assert.equal(git('status', '--porcelain'), '');
  await rm(join(root, '.git/RAN'), { force: true });
  for (const path of [...paths, 'link.ts']) {
    const clean = await change(path);
    assert.deepEqual([path, clean.dirty, clean.comparison, clean.committed, accepted(clean)], [path, false, 'commit', true, 'yes']);
  }
  // A touched file is compared by content, in the form that Git would store.
  await utimes(join(root, 'crlf.ts'), new Date(), new Date());
  assert.equal((await change('crlf.ts')).dirty, false);
  await write('crlf.ts', next.replaceAll('\n', '\r\n'));
  const edited = await change('crlf.ts');
  assert.deepEqual([edited.dirty, edited.endings, edited.after?.blob], [true, false, git('hash-object', '--', 'crlf.ts')]);
  // Only its own filter could settle an edited filtered file, and that never runs.
  await rm(join(root, '.git/RAN'), { force: true });
  await write('stored.dat', 'other\n');
  const unknown = await change('stored.dat');
  assert.deepEqual([unknown.dirty, unknown.after?.blob, unknown.shape, accepted(unknown)], [null, null, 'filtered', 'unknown']);
  await assert.rejects(access(join(root, '.git/RAN')));
  // A file that Git was told to skip is not clean just because Git does not look.
  git('update-index', '--assume-unchanged', 'auto.md');
  await write('auto.md', 'one\nthree\n');
  assert.equal((await change('auto.md')).dirty, true);
});

for (const distinct of [7, 6000]) test(`many scattered edits keep exact counts with ${distinct} distinct lines`, async t => {
  const lines = Array.from({ length: 6000 }, (_, i) => `row ${i % distinct}`);
  const { git, write, change } = await fixture(t, { 'big.md': lines.join('\n') + '\n' });
  await write('big.md', lines.map((line, i) => i % 6 ? line : line + ' edited').join('\n') + '\n');
  const { added, removed } = await change('big.md');
  assert.deepEqual([added, removed], git('diff', '--numstat').split('\t').slice(0, 2).map(Number));
  assert.equal(added, 1000);
  const a = lines, b = lines.flatMap((line, i) => i % 3 ? [line] : ['new ' + i, line + '!']);
  const rows = diffLines(a, b);
  assert.deepEqual(rows.filter(row => row.kind !== '+').map(row => row.text), a);
  assert.deepEqual(rows.filter(row => row.kind !== '-').map(row => row.text), b);
  assert.ok(rows.every(row => (!row.old || a[row.old - 1] === row.text) && (!row.new || b[row.new - 1] === row.text)));
});

test('a check that passed on an older revision does not verify newer content', async t => {
  const { git, write, commit, change } = await fixture(t, { 'a.ts': source, 'b.md': 'one\n' });
  const older = git('rev-parse', 'HEAD');
  const verified = (value: StageInput['change'], checksCommit: string) => changeStages({ change: value, attempts: [], running: [], testRuns: 0, outdated: false,
    pulls: [{ item: { kind: 'pr', id: 'pr', scope: 'x/y', key: '#7', title: null, snapshot: null }, report: { ...reportDefaults,
      state: 'observed', headSha: checksCommit, checksCommit, counts: [{ status: 'success' as const, count: 2 }], checksHidden: false,
      pullRequestState: 'open' as const } }] }).find(stage => stage.key === 'verified')?.standing;
  assert.equal(verified(await change('a.ts'), older), 'yes');
  await write('a.ts', next);
  assert.equal(verified(await change('a.ts'), older), 'unknown');
  const newer = commit('edit');
  const saved = await change('a.ts');
  assert.deepEqual([verified(saved, older), verified(saved, newer)], ['unknown', 'yes']);
  await write('b.md', 'two\n');
  const later = commit('another file');
  assert.equal(verified(await change('a.ts'), later), 'yes');
});

test('renames, new files, deletions and conflicts keep their own evidence', async t => {
  const { root, git, write, commit, change } = await fixture(t, { 'old.ts': source, 'gone.ts': 'export const gone = 1;\n', 'both.ts': source });
  git('mv', 'old.ts', 'moved.ts');
  await write('moved.ts', source.replace('value + 1', 'value + 9'));
  const moved = await change('moved.ts');
  assert.deepEqual([moved.before?.path, moved.after?.path], ['old.ts', 'moved.ts']);
  assert.deepEqual(text(moved.rows), ['-  return value + 1;', '+  return value + 9;']);
  assert.deepEqual(moved.declarations?.map(row => [row.change, row.name]), [['changed', 'edited']]);
  await write('fresh.ts', 'export function fresh() {\n  return 7;\n}\n');
  const fresh = await change('fresh.ts');
  assert.deepEqual([fresh.before, fresh.commit, fresh.removed], [null, null, 0]);
  assert.deepEqual([...new Set(fresh.declarations?.map(row => row.change))], ['added']);
  await rm(join(root, 'gone.ts'));
  const gone = await change('gone.ts');
  assert.deepEqual([gone.after, gone.added, gone.dirty], [null, 0, true]);
  const oid = commit('rename and delete');
  const committed = await change('moved.ts');
  assert.deepEqual([committed.commit?.oid, committed.before?.path], [oid, 'old.ts']);

  git('switch', '-qc', 'theirs');
  await write('both.ts', source.replace('value + 1', 'value + 5'));
  commit('theirs');
  git('switch', '-q', 'main');
  await write('both.ts', source.replace('value + 1', 'value + 6'));
  commit('ours');
  assert.throws(() => git('merge', 'theirs'));
  const conflict = await change('both.ts');
  assert.deepEqual([conflict.conflict, conflict.dirty, conflict.comparison], [true, true, 'working']);
  assert.ok(text(conflict.rows).some(row => row.startsWith('+<<<<<<<')));
  assert.equal(conflict.before?.blob, git('rev-parse', 'main:both.ts'));
});

test('binary, large and Git-filtered content never sends lines, and a credential is shown like any other text', async t => {
  const token = 'ghp_' + 'aB3dE5fG7h'.repeat(4).slice(0, 36);
  const { root, git, write, change, readChange } = await fixture(t, {
    'image.bin': Buffer.from([1, 0, 2]), 'large.txt': 'small\n', 'secret.ts': source, 'notes.md': 'hello\n',
    'stored.dat': 'pointer\n', '.gitattributes': 'stored.dat filter=evil\n', '.gitignore': 'private.ts\n',
  });
  await change('notes.md');
  git('config', 'filter.evil.clean', `touch ${join(root, 'RAN')}; cat`);
  await write('image.bin', Buffer.from([1, 0, 3]));
  await write('large.txt', 'x'.repeat(1024 * 1024 + 1));
  await write('secret.ts', source + `const key = '${token}';\n`);
  await write('stored.dat', 'real\n');
  await write('private.ts', source);
  for (const [path, shape] of [['image.bin', 'binary'], ['large.txt', 'large'], ['stored.dat', 'filtered']] as const) {
    const result = await change(path);
    assert.deepEqual([path, result.shape, result.rows, result.declarations], [path, shape, [], null]);
  }
  const secret = await change('secret.ts');
  assert.equal(secret.shape, 'text');
  assert.ok(text(secret.rows).includes(`+const key = '${token}';`));
  await assert.rejects(access(join(root, 'RAN')));
  assert.equal((await readChange('private.ts')).state, 'unavailable');
  await write('notes.md', 'hello there\n');
  assert.deepEqual(text((await change('notes.md')).rows), ['-hello', '+hello there']);
  await write('notes.md', 'token ' + token + '\n');
  assert.deepEqual(text((await change('notes.md')).rows), ['-hello', '+token ' + token]);
  await write('notes.md', 'hello\r\n');
  const endings = await change('notes.md');
  assert.deepEqual([endings.endings, endings.added, endings.removed, endings.dirty], [true, 0, 0, true]);
});

test('an edit while the change is open replaces its revision and stops its next page', async t => {
  const { write, change, readChange } = await fixture(t, { 'long.md': 'start\n' });
  const body = Array.from({ length: 3000 }, (_, i) => 'a changed line number ' + i).join('\n') + '\n';
  await write('long.md', body);
  let page = await change('long.md');
  const rows = [...page.rows];
  assert.ok(page.next !== null && page.next > 0);
  assert.equal((await readChange('long.md', { known: page.revision })).state, 'unchanged');
  while (page.next !== null) {
    page = await change('long.md', { revision: page.revision, offset: page.next });
    rows.push(...page.rows);
  }
  assert.equal(rows.length, page.total);
  assert.deepEqual(rows.filter(row => row.kind === '+').map(row => row.text), body.trimEnd().split('\n'));
  await write('long.md', body + 'later\n');
  assert.equal((await readChange('long.md', { revision: page.revision, offset: 10 })).state, 'stale');
  const later = await change('long.md', { known: page.revision });
  assert.equal(later.state, 'change');
  assert.notEqual(later.revision, page.revision);
});

test('standalone compares working bytes independently of checkpoint refs', async t => {
  const { git, write, change, readChange } = await fixture(t, { 'a.ts': source });
  await write('a.ts', next);
  const before = await change('a.ts');
  git('add', 'a.ts');
  const saved = git('commit-tree', git('write-tree'), '-m', 'checkpoint');
  git('update-ref', 'refs/t3/orchestration-v2/checkpoints/scope/1', saved);
  git('reset', '-q');
  assert.deepEqual(await change('a.ts'), before);
  assert.equal(before.checkpoint, null);
  const unchanged = await readChange('a.ts', { known: before.revision });
  assert.equal(unchanged.state, 'unchanged');
  assert.equal(unchanged.checkpoint, null);
});

test.skipIf(!process.env.T3_ROOT)('the thread change room only receives checkpoint evidence for its exact checkout and bytes',
  { timeout: hostOptions.timeout }, async t => {
  const path = 'a.ts';
  const { root, git, write } = await fixture(t, { [path]: source });
  const other = join(dirname(root), 'sibling');
  git('worktree', 'add', '--detach', other);
  await Promise.all([write(path, next), writeFile(join(other, path), next)]);

  let current = true, withdraw = false;
  const host = await evidenceHost(t, { workspaceRoot: root, siblingPath: other, onGitRead: (input: { args: readonly string[] }) => {
    if (withdraw && input.args.includes('ls-tree')) current = false;
  } });
  const worker = createReader({ projectId: scope.projectId, workspaceRoot: root }, nativeAddon);
  t.onTestFinished(() => worker.close());
  const operation = (await Effect.runPromise(featurePlugin.activate)).find(row => row.definition.localId === 'checkout-places');
  assert.ok(operation);
  const decode = Schema.decodeUnknownSync(Places);
  const head = git('rev-parse', 'HEAD');
  const read = async ({ checkout = root, selected = scope, capability = true, known }: {
    checkout?: string; selected?: typeof scope; capability?: boolean; known?: string;
  } = {}) => {
    const request = { checkoutId: sha256(JSON.stringify([selected.environmentId, checkout])), head, path, change: true,
      ...(known && { known }) };
    const invocation = {
      scope: { environmentId: EnvironmentId.make(selected.environmentId), projectId: ProjectId.make(selected.projectId),
        threadId: ThreadId.make(selected.threadId) },
      principal: { sessionId: 'file-checkpoint-test' },
      readThreadContext: Effect.die('Unexpected thread context read'),
      readDomainSnapshot: () => Effect.die('Unexpected domain read'),
      queryProjectWorker: (_worker: string, _resource: string, input: typeof PluginOperationJson.Type) =>
        Effect.promise((): Promise<typeof PluginOperationJson.Type> => worker.query(checkout === root ? null : checkout, input)),
    } satisfies typeof FeatureInvocation.Service;
    return decode(await host.withEvidence((evidence: typeof FeatureEvidence.Service) => operation.handle(request).pipe(
      Effect.provideService(FeatureInvocation, invocation),
      Effect.provideService(FeatureEvidence, evidence),
    ), { selected, checkpointFileVersions: capability, isCurrent: Effect.sync(() => current) }));
  };

  const foreign = await host.capture(sibling, 1, 1);
  const unrelated = await read();
  assert.equal(unrelated.state, 'change');
  assert.equal(unrelated.checkpoint, null);
  assert.ok(unrelated.rows.some(row => row.kind === '+'));
  const siblingChange = await read({ checkout: other, selected: sibling });
  assert.equal(siblingChange.state, 'change');
  assert.equal(siblingChange.checkpoint?.capturedAt, foreign.capturedAt);

  const saved = await host.capture(scope, 1, 2);
  const verified = await read({ known: unrelated.revision });
  assert.equal(verified.state, 'unchanged');
  assert.equal(verified.checkpoint?.capturedAt, saved.capturedAt);
  assert.notEqual(verified.checkpoint?.observationId, siblingChange.checkpoint?.observationId);
  const wrongCheckout = await read({ checkout: other });
  assert.equal(wrongCheckout.state, 'change');
  assert.equal(wrongCheckout.checkpoint, null);

  const absent = await read({ capability: false });
  assert.deepEqual(absent, unrelated);
  await write(path, next + '// different bytes\n');
  const changed = await read();
  assert.equal(changed.state, 'change');
  assert.equal(changed.checkpoint, null);
  for (let ordinal = 2; ordinal <= 27; ordinal++) await host.capture(scope, ordinal, ordinal + 1);
  await write(path, next);
  const retained = await read();
  assert.equal(retained.state, 'change');
  assert.deepEqual(retained.checkpoint, verified.checkpoint);

  withdraw = true;
  const stale = await read({ known: retained.revision });
  assert.equal(current, false);
  assert.equal(stale.state, 'unchanged');
  assert.equal(stale.checkpoint, null);
  withdraw = false;
  current = true;
  git('update-ref', '-d', saved.ref);
  assert.deepEqual(await read({ known: retained.revision }), { ...stale, checkpoint: null });
});

test('reach names the callers and tests of the inspected bytes', async t => {
  const { write, read } = await fixture(t, {
    'src/a.ts': source,
    'src/use.ts': "import { edited } from './a.ts';\nexport function user() {\n  return edited(4);\n}\n",
    'test/a.test.ts': "import { edited } from '../src/a.ts';\nimport { test } from 'node:test';\ntest('edited', () => { edited(1); });\nexport function testEdited() { return edited(2); }\n",
  });
  const reach = await read({ path: 'src/a.ts', digest: sha256(source), reach: 'edited' });
  assert.equal(reach.state, 'reach');
  assert.equal(reach.selection, 'symbol');
  assert.ok(reach.callers.some(row => row.path === 'src/use.ts' && row.name === 'user' && row.line === 2 && row.digest), JSON.stringify(reach));
  assert.ok(reach.tests.some(row => row.path === 'test/a.test.ts'), JSON.stringify(reach));
  await write('src/a.ts', next);
  assert.equal((await read({ path: 'src/a.ts', digest: sha256(source), reach: 'edited' })).state, 'stale');
});
});
