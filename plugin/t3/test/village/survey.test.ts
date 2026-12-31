import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { EnvironmentId, ProjectId, ThreadId } from '@t3tools/contracts';
import * as Schema from 'effect/Schema';
import { checkoutLandings } from '../../../../dashboard/src/workspaces/agents/squad/village/checkoutLandings.ts';
import type { Actor } from '../../../../dashboard/src/workspaces/agents/squad/model.ts';
import { currentHomes, neighbors } from '../../../../dashboard/src/workspaces/agents/squad/village/history.ts';
import { createReader } from '../../engine.ts';
import { QueryFailure } from '../../src/core/queryFailure.ts';
import { Survey, RepositoryGraph } from '../../src/schema.ts';
import { threadCheckout } from '../../src/threadWork.ts';
import { nativeAddon } from '../engineResources.mjs';

const standing = {
  name: 'resident', provider: 'codex', parentId: null, link: 'root', status: null, startedAt: null, endedAt: null,
} as const;

const failure = Schema.decodeUnknownSync(QueryFailure);

type Query = Record<string, string | number | boolean>;

function checkoutAt(cwd: string, environmentId: string, branch: string | null) {
  const checkout = threadCheckout({ workspaceRoot: cwd, worktreePath: null, cwd, branch,
    revision: 'core:2:0', watermark: 0, projectTitle: 'fixture', threadTitle: 'fixture',
    projectDeleted: false, threadDeleted: false, projectArchived: false, threadArchived: false, scope: {
    environmentId: EnvironmentId.make(environmentId), projectId: ProjectId.make('fixture'), threadId: ThreadId.make('fixture'),
  } });
  assert.ok(checkout);
  return checkout;
}

async function surveyFixture(t: TestContext, { gitRoot = true } = {}) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-survey-')));
  t.onTestFinished(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'main');
  await mkdir(root);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', ...args], {
      cwd: root,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
  if (gitRoot) git('init', '-q', '-b', 'main');
  const reader = createReader({ projectId: 'fixture', workspaceRoot: root }, nativeAddon);
  t.onTestFinished(() => reader.close());
  const environmentId = 'fixture';
  const query = (args: Query = {}, path: string | null = null) =>
    reader.query(path, { survey: { environmentId, directory: '', offset: 0, branches: false, ...args } });
  async function read(args?: Query, path?: string | null) {
    const reply = await query(args, path);
    const bytes = JSON.stringify(reply);
    assert.ok(Buffer.byteLength(bytes) < 65500);
    assert.ok(!bytes.includes(temp));
    return Schema.decodeUnknownSync(Survey)(reply);
  }
  return { temp, root, git, environmentId, reader, query, read };
}

test('count holds the files beneath a directory and total the entries to page', async (t) => {
  const { root, git, read } = await surveyFixture(t);
  await mkdir(join(root, 'src'));
  for (const name of ['a.ts', 'b.ts', 'c.ts']) await writeFile(join(root, 'src', name), 'export {};\n');
  await writeFile(join(root, 'README.md'), '# Fixture\n');
  git('add', '.');
  git('commit', '-qm', 'fixture');
  const page = await read();
  assert.deepEqual([page.count, page.total, page.entries.length], [4, 2, 2]);
  const files = await read({ filesOnly: true });
  assert.deepEqual([files.count, files.total], [4, 4]);
});

test('a registered folder has visible doors without Git history, source or graph access', async (t) => {
  const { temp, root, reader, read, query, environmentId } = await surveyFixture(t, { gitRoot: false });
  await mkdir(join(root, 'garden'));
  await writeFile(join(root, 'garden', 'rose.py'), 'unpublished body');
  await writeFile(join(root, 'map.txt'), 'unpublished body');
  await mkdir(join(root, '.private'));
  await mkdir(join(root, 'node_modules'));
  await symlink(temp, join(root, 'link'));
  const page = await read();
  assert.equal(page.source, 'workspace');
  assert.equal(page.partial, true);
  assert.deepEqual([page.head, page.branch, page.baseline, page.tips, page.changes], [null, null, null, [], []]);
  assert.deepEqual(page.entries.map(e => [e.path, e.folder]), [['map.txt', false], ['garden', true]]);
  assert.equal(page.total, 2);
  assert.deepEqual((await read({ filesOnly: true })).entries.map(e => e.path), ['map.txt', 'garden/rose.py']);
  assert.deepEqual((await read({ search: 'GARD' })).entries.map(e => e.path), ['garden/rose.py']);
  const nested = await read({ directory: 'garden' });
  assert.equal(nested.checkoutId, page.checkoutId);
  assert.deepEqual(nested.entries.map(e => e.path), ['garden/rose.py']);
  assert.ok(!JSON.stringify(nested).includes('unpublished body'));
  for (const directory of ['..', '.private', 'node_modules', 'link', 'garden/../link']) {
    assert.equal(failure(await query({ directory })).state, 'unavailable');
  }
  assert.equal(failure(await query({ branches: true })).state, 'unavailable');
  assert.equal(failure(await query({}, temp)).state, 'unavailable');
  assert.equal(failure(await reader.query(null, { path: 'map.txt' })).state, 'unavailable');
  const worldGraph = { environmentId, checkoutId: page.checkoutId, head: null, paths: ['map.txt'] };
  assert.equal(Schema.decodeUnknownSync(RepositoryGraph)(await reader.query(null, { worldGraph })).state, 'unavailable');
  await rename(root, join(temp, 'previous'));
  await mkdir(root);
  assert.equal(failure(await query()).state, 'unavailable');
});

test('the Git survey sizes visible non-code files without opening linked targets or publishing bodies', async t => {
  const { root, read } = await surveyFixture(t);
  const css = '.street { color: #432 } /* 🌻 */';
  await writeFile(join(root, 'street.css'), css);
  await writeFile(join(root, 'street.ts'), 'export const value = 42');
  await symlink('street.css', join(root, 'link.css'));
  const entries = (await read()).entries;
  assert.equal(entries.find(e => e.path === 'street.css')?.bytes, Buffer.byteLength(css));
  assert.deepEqual(entries.filter(e => e.bytes !== undefined).map(e => e.path), ['street.css']);
  assert.ok(!JSON.stringify(entries).includes('#432'));
  await writeFile(join(root, 'street.css'), '');
  assert.equal((await read()).entries.find(e => e.path === 'street.css')?.bytes, 0);
});

test('folder pages stay bounded and lose admission when the folder becomes a checkout', async (t) => {
  const { root, git, read, query } = await surveyFixture(t, { gitRoot: false });
  for (let i = 0; i < 13; i++) await writeFile(join(root, 'entry-' + i), '');
  const first = await read(), next = await read({ offset: 12 });
  assert.equal(first.entries.length, 12);
  assert.equal(next.entries.length, 1);
  assert.equal(new Set([...first.entries, ...next.entries].map(e => e.path)).size, 13);
  git('init', '-q', '-b', 'main');
  assert.equal(failure(await query()).state, 'unavailable');
});

for (const gitRoot of [true, false]) {
  test(`a ${gitRoot ? 'Git' : 'workspace'} directory revision covers doors outside the returned page`, async t => {
    const { root, git, read } = await surveyFixture(t, { gitRoot });
    for (let i = 0; i < 13; i++) {
      await writeFile(join(root, 'entry-' + String(i).padStart(2, '0') + '.ts'), 'export const value = 1;');
    }
    if (gitRoot) {
      git('add', '.');
      git('commit', '-qm', 'seed');
    }

    const first = await read();
    const nextPage = () => read({ offset: 12 });
    const next = await nextPage();
    assert.match(first.directoryRevision ?? '', /^[a-f0-9]{64}$/);
    assert.equal(next.directoryRevision, first.directoryRevision);
    await writeFile(join(root, 'entry-00.ts'), 'export const value = 2;');
    assert.equal((await nextPage()).directoryRevision, first.directoryRevision);

    await rename(join(root, 'entry-00.ts'), join(root, 'entry-00-moved.ts'));
    const changed = await nextPage();
    assert.equal(changed.head, first.head);
    assert.equal(changed.total, first.total);
    // A renamed file is a new one and takes the next lot, so its door moves to the last page.
    assert.deepEqual(changed.entries.map(({ path }) => path), ['entry-00-moved.ts']);
    assert.notEqual(changed.directoryRevision, first.directoryRevision);
    assert.equal((await read()).directoryRevision, changed.directoryRevision);
  });
}

test('searching a replacement keeps the original address on the earlier rename', async (t) => {
  const { root, git, read } = await surveyFixture(t);
  await writeFile(join(root, 'z'), 'original');
  await writeFile(join(root, 'zz'), 'unrelated');
  git('add', '.');
  git('commit', '-qm', 'seed');
  const initial = await read();
  assert.equal(initial.baseline, 'main');
  assert.equal(Schema.is(Survey)({ ...initial, checkoutId: 'not-a-digest' }), false);
  assert.equal(Schema.is(Survey)({ ...initial, head: 'main' }), false);
  assert.equal(Schema.is(Survey)({ ...initial, tips: [{ ...initial.tips[0], checkoutId: 'main' }] }), false);
  git('mv', 'z', 'old');
  git('rm', '-q', 'zz');
  git('commit', '-qm', 'move original');
  const movedAt = Number(git('log', '-1', '--format=%ct').toString()) * 1000;
  const residents = [-5000, 5000].map((offset, id): Actor => ({
    ...standing, id: String(id), checkout: { id: initial.checkoutId, name: 'resident', branch: initial.branch },
    files: [{ id: String(id), kind: 'file_change', status: 'completed', path: 'z',
      at: new Date(movedAt + offset).toISOString(), checkoutId: initial.checkoutId }],
  }));
  const destinations = (survey: typeof Survey.Type) => {
    const homes = currentHomes(residents, survey);
    return residents.map(actor => [...homes.get(actor.id)?.paths ?? []]);
  };
  assert.deepEqual(destinations(initial), [['z'], ['z']]);
  await writeFile(join(root, 'z'), 'replacement');
  git('add', 'z');
  git('commit', '-qm', 'reuse source');
  git('mv', 'z', 'new');
  git('commit', '-qm', 'move replacement');

  const filtered = await read({ search: 'new' });
  assert.deepEqual(filtered.entries.map(entry => entry.path), ['new']);
  assert.deepEqual(filtered.changes, [
    { from: 'z', to: 'new' },
    { from: 'z', to: 'old', before: movedAt },
  ]);
  assert.deepEqual(destinations(filtered), [['old'], ['new']]);
  assert.deepEqual(destinations(await read()), [['old'], ['new']]);
  assert.deepEqual((await read({ search: 'old' })).changes, filtered.changes);

  // Leave room for only half of the reused name's history in the unfiltered survey.
  await mkdir(join(root, 'batch'));
  for (let i = 0; i < 47; i++) await writeFile(join(root, 'batch', String(i)), String(i));
  git('add', 'batch');
  git('commit', '-qm', 'seed batch');
  git('rm', '-qr', 'batch');
  const capped = await read();
  assert.equal(capped.partial, true);
  assert.equal(capped.changes.length, 48);
  assert.ok(!capped.changes.some(change => change.from === 'z'));
  assert.deepEqual((await read({ search: 'new' })).changes, filtered.changes);
});

test('detached worktree landings keep searchable suffixes without exposing their parent directory', async t => {
  const { temp, git, read, environmentId } = await surveyFixture(t);
  git('commit', '--allow-empty', '-qm', 'seed');
  const parent = join(temp, 'private-neighborhood');
  await mkdir(parent);
  const prefix = 'shore-'.repeat(21);
  const names = [prefix + 'willow', prefix + 'maple'];
  for (const name of names) git('worktree', 'add', '-q', '--detach', join(parent, name));

  const survey = await read();
  const { gates } = checkoutLandings(survey, [], new Map());
  assert.equal(gates.length, 3);
  for (const name of names) {
    const checkout = checkoutAt(join(parent, name), environmentId, null);
    const gate = gates.find(row => row.id === JSON.stringify(['checkout', checkout.id]));
    assert.equal(gate?.label, 'Linked worktree · Detached · ' + name);
    const page = await read({ branches: true, search: name.slice(prefix.length).toUpperCase() });
    assert.deepEqual(page.tips.map(tip => [tip.checkoutId, tip.name, tip.worktree]), [[checkout.id, null, name]]);
  }
  assert.deepEqual((await read({ branches: true, search: 'private-neighborhood' })).tips, []);
});

test('directory census follows Git renames and linked worktrees without reading foreign paths', async (t) => {
  const { temp, root, git, environmentId, query, read } = await surveyFixture(t);
  assert.equal((await read()).head, null);
  await mkdir(join(root, 'src'));
  await writeFile(join(root, '.gitignore'), 'hidden/\n');
  await mkdir(join(root, 'hidden'));
  await writeFile(join(root, 'hidden/secret'), 'secret');
  await writeFile(join(root, 'src/old.ts'), 'export const named = 123;');
  await writeFile(join(root, 'src/drop.rs'), 'fn main(){}');
  git('add', '.');
  git('commit', '-qm', 'seed');
  const linked = join(temp, 'linked');
  git('worktree', 'add', '-q', '-b', 'feature', linked);
  git('branch', 'forgotten');
  await mkdir(join(root, 'app'));
  git('mv', 'src/old.ts', 'app/new.ts');
  git('rm', '-q', 'src/drop.rs');
  const moved = await read();
  assert.deepEqual(
    moved.entries.map((r) => r.path),
    ['.gitignore', 'app'],
  );
  const movedChanges = [...moved.changes].sort((a, b) => a.from.localeCompare(b.from));
  assert.deepEqual(
    movedChanges,
    [
      { from: 'src/drop.rs', to: null },
      { from: 'src/old.ts', to: 'app/new.ts' },
    ],
  );
  git('commit', '-qm', 'refactor');
  assert.deepEqual(
    (await read()).changes.slice().sort((a, b) => a.from.localeCompare(b.from)),
    movedChanges,
  );
  assert.equal((await read({ directory: 'app' })).entries[0]?.path, 'app/new.ts');
  const other = await read({ directory: 'src' }, linked);
  assert.equal(other.branch, 'feature');
  assert.equal(other.count, 2);
  assert.equal(other.tips[0]?.behind, 1);
  assert.equal(
    other.checkoutId,
    checkoutAt(linked, environmentId, 'feature').id,
  );
  assert.notEqual(other.checkoutId, moved.checkoutId);
  const work = await read({ branches: true });
  assert.equal(work.tips.find((r) => r.name === 'forgotten')?.worktree, null);
  assert.equal(work.tips.find((r) => r.name === 'feature')?.checkoutId, other.checkoutId);
  const tree = (await read()).tips.find((row) => row.name === 'feature');
  assert.equal(tree?.behind, 1);
  git('commit', '--allow-empty', '-qm', 'unrelated');
  const retained = await read();
  assert.deepEqual(
    retained.changes.slice().sort((a, b) => a.from.localeCompare(b.from)),
    movedChanges,
  );
  assert.equal(retained.entries[0]?.changed, 0);
  git('mv', 'app/new.ts', 'app/reader.ts');
  git('commit', '-qm', 'second move');
  const movedAt = Number(git('log', '-1', '--format=%ct').toString()) * 1000;
  git('mv', 'app/reader.ts', 'app/index.ts');
  assert.equal((await read()).changes.find((c) => c.from === 'src/old.ts')?.to, 'app/index.ts');
  git('commit', '-qm', 'third move');
  await writeFile(join(root, 'app/new.ts'), 'export const different = 987;');
  git('add', 'app/new.ts');
  git('commit', '-qm', 'reuse name');
  const reused = await read();
  assert.equal(reused.changes.find((c) => c.from === 'src/old.ts')?.to, 'app/index.ts');
  assert.ok(movedAt > 0);
  const resident = (id: string, delta: number): Actor => ({
    ...standing, id, checkout: { id: reused.checkoutId, name: 'resident', branch: reused.branch },
    files: [{ id, kind: 'file_change', status: 'completed', path: 'app/new.ts',
      at: new Date(movedAt + delta).toISOString(), checkoutId: reused.checkoutId }],
  });
  const original = resident('original', -5000);
  const newcomer = resident('newcomer', 5000);
  const sameSecond = resident('ambiguous', 250);
  const people = [newcomer, original, sameSecond];
  const homes = currentHomes(people, reused);
  assert.deepEqual([...homes.get(original.id)?.paths ?? []], ['app/index.ts']);
  assert.deepEqual([...homes.get(newcomer.id)?.paths ?? []], ['app/new.ts']);
  assert.equal(homes.get(sameSecond.id)?.paths.size, 0);
  assert.deepEqual(neighbors(newcomer, 'app/new.ts', people, homes), []);
  git('rm', '-q', 'app/new.ts');
  const removed = await read();
  assert.equal(removed.changes.find((c) => c.from === 'src/old.ts')?.to, 'app/index.ts');
  assert.deepEqual([...currentHomes(people, removed).get(original.id)?.paths ?? []], ['app/index.ts']);
  assert.equal(currentHomes(people, removed).get(newcomer.id)?.paths.size, 0);
  await rm(linked, { recursive: true, force: true });
  assert.equal((await read({ branches: true })).tips.find((r) => r.name === 'feature')?.prunable, true);
  for (let i = 0; i < 25; i++) await writeFile(join(root, 'app', i + '.txt'), 'new');
  assert.equal((await read({ directory: 'app', offset: 24 })).entries.length, 2);
  await mkdir(join(root, 'aaa'));
  await writeFile(join(root, 'aaa/earlier.txt'), 'new');
  const towns = await read();
  assert.deepEqual(towns.largest.map(child => child.ordinal === undefined ? undefined : towns.entries[child.ordinal]?.path), ['app', 'aaa']);
  assert.deepEqual(towns.largest.map(({path, files}) => [path, files]), [['app', 26], ['aaa', 1]]);
  assert.equal(towns.entries[0]?.path, '.gitignore');
  assert.deepEqual((await read({ search: 'APP/21' })).entries.map(e => e.path), ['app/21.txt']);
  assert.deepEqual((await read({ search: 'FORGOT', branches: true })).tips.map(e => e.name), ['forgotten']);
  assert.equal((await read({ search: 'src/old.ts' })).changes[0]?.to, 'app/index.ts');
  assert.equal((await read({ search: 'hidden' })).count, 0);
  await mkdir(join(root, 'app/inner'));
  await writeFile(join(root, 'app/inner/0.txt'), 'new');
  const street = await read({ directory: 'app', filesOnly: true });
  assert.equal(street.total, 27);
  assert.equal(street.entries.length, 12);
  assert.equal(street.entries[0]?.path, 'app/0.txt');
  assert.ok(street.entries.every(e => !e.folder && e.files === 1));
  const last = await read({ directory: 'app', filesOnly: true, offset: 24 });
  assert.equal(last.entries.at(-1)?.path, 'app/inner/0.txt');
  assert.equal((await read({ filesOnly: true })).entries[0]?.path, '.gitignore');
  assert.deepEqual(await query({ filesOnly: 'true' }), { state: 'unavailable', cause: 'invalid-input', retryable: false });
  assert.deepEqual(await query({ directory: '../private' }), { state: 'unavailable', cause: 'invalid-input', retryable: false });
  // A mass move can overflow the first 48 transitions. Search must select
  // matching evidence before that limit and rank an exact address first.
  await mkdir(join(root, 'old'));
  for (let i = 0; i < 56; i++) await writeFile(join(root, 'old', i + '.ts'), 'export const value = ' + i);
  git('add', 'old');
  git('commit', '-qm', 'large directory');
  git('mv', 'old', 'new');
  git('commit', '-qm', 'move directory');
  const mass = await read();
  assert.equal(mass.changes.length, 48);
  assert.equal(mass.partial, true);
  const late = Array.from({ length: 56 }, (_, i) => i + '.ts').find(name =>
    !mass.changes.some(c => c.from === 'old/' + name));
  assert.ok(late);
  assert.deepEqual((await read({ search: 'old/' + late })).changes, [{ from: 'old/' + late, to: 'new/' + late }]);
  await mkdir(join(root, 'aaa/new'));
  await writeFile(join(root, 'aaa/new', late), 'another file');
  const exact = await read({ search: 'new/' + late });
  assert.equal(exact.entries[0]?.path, 'new/' + late);
  assert.equal(exact.changes[0]?.from, 'old/' + late);
  const foreign = join(temp, 'foreign');
  git('init', '-q', foreign);
  assert.deepEqual(await query({}, foreign), { state: 'unavailable', cause: 'missing', retryable: false });
});

test('locating a working file returns its real street without reordering the directory', async t => {
  const { root, read, query } = await surveyFixture(t);
  await mkdir(join(root, 'lib'));
  for (let i = 10; i < 39; i++) await writeFile(join(root, 'lib', i + '.ts'), '');
  const page = await read({ directory: 'lib', locate: 'lib/36.ts' });
  const expected = await read({ directory: 'lib', offset: 24 });
  assert.deepEqual(page.entries.map(e => e.path), expected.entries.map(e => e.path));
  const at = page.entries.findIndex(entry => entry.path === 'lib/36.ts');
  assert.equal(page.entries[at]?.ordinal, 24 + at);
  for (const locate of ['lib/absent.ts', 'lib/nested/x.ts', '../outside', 'other/36.ts'])
    assert.equal(failure(await query({ directory: 'lib', locate })).state, 'unavailable');
});
