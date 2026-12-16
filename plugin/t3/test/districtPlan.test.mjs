import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createReader } from '../engine.mjs';

test('Git streets use one census across locate, paging, nested folders and edits', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-geography-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'checkout');
  await mkdir(root);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=fixture', '-c',
    'user.email=test@example.invalid', ...args], { cwd: root, env: {
    PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  } });
  git('init', '-q', '-b', 'main');
  for (const folder of ['a', 'b']) {
    await mkdir(join(root, folder));
    for (let i = 0; i < 16; i++) await writeFile(join(root, folder, i + '.txt'), 'tracked');
  }
  git('add', '.');
  git('commit', '-qm', 'two streets');
  // Surveys require no index and must not invoke either engine method.
  const adapter = join(temp, 'unused.cjs');
  await writeFile(adapter, 'exports.CodeEngine = class { selectProjectCodeV1(){throw Error()} indexRetained(){throw Error()} }');
  const reader = createReader({ workspaceRoot: root }, adapter);
  t.after(() => reader.close());
  const page = (directory, offset = 0, extra = {}) => reader.query(null,
    { survey: { environmentId: 'local', directory, offset, branches: false, ...extra } });
  const rootPage = await page('');
  const first = await page('a');
  const next = await page('a', 12);
  const other = await page('b');
  const lots = [rootPage, first, next, other].flatMap(r => r.entries.map(e => e.parcel));
  assert.ok(lots.every(Number.isSafeInteger));
  assert.equal(new Set(lots).size, 30);
  const target = next.entries[0];
  assert.deepEqual((await page('a', 0, { locate: target.path })).entries, [{ ...target, ordinal: 12 }, ...next.entries.slice(1)]);
  await writeFile(join(root, target.path), 'edited');
  const edited = (await page('a', 12)).entries[0];
  assert.equal(edited.changed, 1);
  assert.equal(edited.parcel, target.parcel);
  await writeFile(join(root, 'a', 'new.txt'), 'untracked');
  const addition = (await page('a', 12)).entries.find(e => e.path === 'a/new.txt');
  assert.ok(Number.isSafeInteger(addition.parcel));
  assert.ok(!(await page('', 0, { search: 'new.txt' })).entries.some(e => 'parcel' in e));
});
