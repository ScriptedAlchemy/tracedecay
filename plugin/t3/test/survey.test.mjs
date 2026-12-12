import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import * as Schema from 'effect/Schema';
import { createReader } from '../engine.mjs';
import { Survey } from '../src/schema.ts';
import { threadCheckout } from '../src/threadWork.ts';

test('directory census follows Git renames and linked worktrees without reading foreign paths', async (t) => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-survey-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'main');
  await mkdir(root);
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', ...args], {
      cwd: root,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
  git('init', '-q', '-b', 'main');
  const reader = createReader(
    { workspaceRoot: root },
    resolve(
      import.meta.dirname,
      '../../../bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node',
    ),
  );
  t.after(() => reader.close());
  const environmentId = 'fixture';
  const query = (args = {}, path = null) =>
    reader.query(path, { survey: { environmentId, directory: '', offset: 0, branches: false, ...args } });
  async function read(args, path) {
    const reply = await query(args, path);
    const bytes = JSON.stringify(reply);
    assert.ok(Buffer.byteLength(bytes) < 65500);
    assert.ok(!bytes.includes(temp));
    return Schema.decodeUnknownSync(Survey)(reply);
  }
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
    ['app', '.gitignore'],
  );
  assert.deepEqual(
    moved.changes.sort((a, b) => a.from.localeCompare(b.from)),
    [
      { from: 'src/drop.rs', to: null },
      { from: 'src/old.ts', to: 'app/new.ts' },
    ],
  );
  git('commit', '-qm', 'refactor');
  assert.deepEqual(
    (await read()).changes.slice().sort((a, b) => a.from.localeCompare(b.from)),
    moved.changes,
  );
  assert.equal((await read({ directory: 'app' })).entries[0].path, 'app/new.ts');
  const other = await read({ directory: 'src' }, linked);
  assert.equal(other.branch, 'feature');
  assert.equal(other.count, 2);
  assert.equal(other.tips[0].behind, 1);
  assert.equal(
    other.checkoutId,
    threadCheckout({ cwd: linked, scope: { environmentId }, branch: 'feature' }).id,
  );
  assert.notEqual(other.checkoutId, moved.checkoutId);
  const work = await read({ branches: true });
  assert.equal(work.tips.find((r) => r.name === 'forgotten').worktree, null);
  assert.equal(work.tips.find((r) => r.name === 'feature').checkoutId, other.checkoutId);
  const tree = (await read()).tips.find((row) => row.name === 'feature');
  assert.equal(tree?.behind, 1);
  git('commit', '--allow-empty', '-qm', 'unrelated');
  const retained = await read();
  assert.deepEqual(
    retained.changes.slice().sort((a, b) => a.from.localeCompare(b.from)),
    moved.changes,
  );
  assert.equal(retained.entries[0].changed, 0);
  git('mv', 'app/new.ts', 'app/reader.ts');
  git('commit', '-qm', 'second move');
  git('mv', 'app/reader.ts', 'app/index.ts');
  assert.equal((await read()).changes.find((c) => c.from === 'src/old.ts')?.to, 'app/index.ts');
  git('commit', '-qm', 'third move');
  await writeFile(join(root, 'app/new.ts'), 'export const different = 987;');
  git('add', 'app/new.ts');
  git('commit', '-qm', 'reuse name');
  const reused = await read();
  assert.equal(reused.changes.find((c) => c.from === 'src/old.ts')?.to, 'app/index.ts');
  assert.equal(
    reused.changes.some((c) => c.from === 'app/new.ts'),
    false,
  );
  git('rm', '-q', 'app/new.ts');
  assert.equal((await read()).changes.find((c) => c.from === 'src/old.ts')?.to, 'app/index.ts');
  await rm(linked, { recursive: true, force: true });
  assert.equal((await read({ branches: true })).tips.find((r) => r.name === 'feature').prunable, true);
  for (let i = 0; i < 25; i++) await writeFile(join(root, 'app', i + '.txt'), 'new');
  assert.equal((await read({ directory: 'app', offset: 24 })).entries.length, 2);
  assert.deepEqual(await query({ directory: '../private' }), { state: 'unavailable' });
  const foreign = join(temp, 'foreign');
  git('init', '-q', foreign);
  assert.deepEqual(await query({}, foreign), { state: 'unavailable' });
});
