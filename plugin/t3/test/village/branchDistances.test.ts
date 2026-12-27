import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, test } from '@rstest/core';
import * as Schema from 'effect/Schema';
import { createReader } from '../../engine.mjs';
import { Survey } from '../../src/schema.ts';
import { nativeAddon } from '../engineResources.mjs';

/** Counts the times that Git walks history to compare two commits. */
let comparisons = 0;
const { execFile } = childProcess;
childProcess.execFile = new Proxy(execFile, {
  apply(target, self, call) {
    if ((call[1] as string[]).some(arg => arg === 'merge-base' || arg.includes('%(ahead-behind:'))) comparisons++;
    return Reflect.apply(target, self, call);
  },
});
syncBuiltinESMExports();
afterAll(() => {
  childProcess.execFile = execFile;
  syncBuiltinESMExports();
});

test('a map compares branches again only when a commit or its history changes', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'td-distances-')));
  t.onTestFinished(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'main'), side = join(temp, 'side'), grafts = join(root, '.git/info/grafts');
  await mkdir(root);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', ...args], {
    cwd, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  // Equal commits made in one second would be the same commit.
  let step = 0;
  const commit = (cwd: string) => git(cwd, 'commit', '--allow-empty', '-qm', 'step ' + ++step);
  git(root, 'init', '-q', '-b', 'main');
  commit(root);
  git(root, 'worktree', 'add', '-q', '-b', 'side', side);
  commit(root);
  commit(root);
  commit(side);
  const reader = createReader({ workspaceRoot: root }, nativeAddon);
  t.onTestFinished(() => reader.close());
  /** What the map says about the side branch, and whether Git compared commits for it. */
  const read = async () => {
    const before = comparisons;
    const reply = await reader.query(null, { survey: { environmentId: 'fixture', directory: '', offset: 0, branches: false } });
    const tip = Schema.decodeUnknownSync(Survey)(reply).tips.find(row => row.name === 'side');
    return [tip?.ahead, tip?.behind, comparisons > before];
  };
  assert.deepEqual(await read(), [1, 2, true]);
  await writeFile(join(root, 'edited.ts'), '');
  assert.deepEqual(await read(), [1, 2, false]);
  commit(side);
  assert.deepEqual(await read(), [2, 2, true]);
  commit(root);
  assert.deepEqual(await read(), [2, 3, true]);

  // The same two commits, with other parents. Neither these distances nor the earlier ones are kept.
  git(root, 'replace', '--graft', 'main', 'main~2');
  assert.deepEqual(await read(), [2, 2, true]);
  assert.deepEqual(await read(), [2, 2, true]);
  git(root, 'replace', '-d', git(root, 'rev-parse', 'main'));
  assert.deepEqual(await read(), [2, 3, true]);
  assert.deepEqual(await read(), [2, 3, false]);
  await mkdir(join(root, '.git/info'), { recursive: true });
  await writeFile(grafts, git(root, 'rev-parse', 'main', 'main~3').replace('\n', ' ') + '\n');
  assert.deepEqual(await read(), [2, 1, true]);
  await rm(grafts);
  assert.deepEqual(await read(), [2, 3, true]);
  await writeFile(join(root, '.git/shallow'), git(root, 'rev-parse', 'main~1') + '\n');
  assert.deepEqual(await read(), [null, null, true]);
  await rm(join(root, '.git/shallow'));
  assert.deepEqual(await read(), [2, 3, true]);
});
