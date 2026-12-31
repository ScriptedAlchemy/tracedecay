import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from '@rstest/core';
import { createReader } from '../../engine.ts';
import { analysis, citedFiles, failure } from '../code/replies.ts';
import { nativeAddon } from '../engineResources.mjs';

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const code = 'export function kept() {}\n';

// Impact saves the digest that this check later compares, so both have to answer for the same files with the same bytes.
test('a cited file has the digest that impact gives it, or names its manifest where impact does, and nothing where impact has none', async t => {
  const top = await realpath(await mkdtemp(join(tmpdir(), 'td-cited-files-')));
  t.onTestFinished(() => rm(top, { recursive: true, force: true }));
  const root = join(top, 'project'), linked = join(top, 'linked');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const write = async (path: string, contents: string | Uint8Array) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), contents);
  };
  const readable: Record<string, string> = {
    'src/kept.ts': code, 'src/[id].ts': code, 'src/broken.ts': 'export function ((( {{{', 'src/empty.py': '',
    // Impact gives these the digest of their manifest.
    'api/service.gen.go': 'package api\nfunc Serve() {}\n', 'api/generated/model.rs': 'pub fn model() {}\n',
  };
  await mkdir(root);
  git(root, 'init', '-q', '--template=');
  for (const [path, contents] of Object.entries(readable)) await write(path, contents);
  await write('go.mod', 'module example.invalid/api\n\ngo 1.22\n');
  await write('Cargo.toml', '[package]\nname = "api"\n');
  await write('.gitignore', 'ignored.ts\n');
  for (const path of ['src/gone.ts', 'held/tracked.ts']) await write(path, code);
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'start');
  git(root, 'worktree', 'add', '-q', '--detach', linked);
  await rm(join(root, 'src/gone.ts'));
  await write('src/untracked.ts', readable['src/untracked.ts'] = code);
  for (const path of ['ignored.ts', 'nested/inside.ts', 'src/notes.md', 'src/view.vue']) await write(path, code);
  for (const path of ['nested', 'held']) git(join(root, path), 'init', '-q', '--template=');
  await write('t3.json', '{"ignoreRepositories":["held"]}');
  await write('src/latin.ts', Buffer.from([0x2f, 0x2f, 0xe9, 0x0a]));
  await write('src/large.ts', '//' + 'x'.repeat(1024 * 1024));
  await symlink('kept.ts', join(root, 'src/link.ts'));
  await symlink('src', join(root, 'alias'));

  const open = () => {
    const reader = createReader({ projectId: 'cited-files', workspaceRoot: root }, nativeAddon);
    t.onTestFinished(() => reader.close());
    return reader;
  };
  const reader = open();
  const withheld = ['src/gone.ts', 'src/never.ts', 'ignored.ts', 'nested/inside.ts', 'held/tracked.ts', 'src/notes.md', 'src/view.vue',
    'src/latin.ts', 'src/large.ts', 'src/link.ts', 'alias/kept.ts', 'src'];
  const paths = [...Object.keys(readable), ...withheld];
  for (const worktree of [null, linked]) {
    const cited: Record<string, string> = {}, own: Record<string, string> = {}, analysed: Record<string, string> = {};
    for (let at = 0; at < paths.length; at += 8) {
      const answer = citedFiles(await reader.query(worktree, { citedFiles: paths.slice(at, at + 8) }));
      assert.equal(answer.state, 'cited-files', JSON.stringify(answer));
      for (const file of answer.files) {
        own[file.path] = answer.worktree + file.digest;
        cited[file.path] = answer.worktree + (file.path.startsWith('api/') ? file.manifest : file.digest);
      }
    }
    for (const path of paths) {
      const found = analysis(await reader.query(worktree, { path }));
      if (found.state === 'ready') analysed[path] = found.worktree + found.digest;
    }
    assert.deepEqual(cited, analysed);
    if (worktree === null) assert.deepEqual(own, Object.fromEntries(Object.entries(readable).map(([path, contents]) => [path, sha256(root) + sha256(contents)])));
    else assert.ok('src/gone.ts' in cited && !('src/untracked.ts' in cited), 'a linked worktree answers for its own files');
  }
  for (const refused of [[], ['../outside.ts'], Array(9).fill('src/kept.ts')])
    assert.equal(failure(await reader.query(null, { citedFiles: refused })).cause, 'invalid-input');
  // A host of another release can ask what this reader does not know. The reader refuses it and stays.
  assert.deepEqual(await reader.query(null, { laterQuestion: ['src/kept.ts'] }), { state: 'invalid-path' });
  assert.equal(analysis(await reader.query(null, { path: 'src/kept.ts' })).state, 'ready');

  // The engine gives up on this one, although it reads the language.
  await write('src/nested.swift', '/*'.repeat(5000));
  const fresh = open();
  assert.equal(analysis(await fresh.query(null, { path: 'src/nested.swift' })).state, 'unindexed');
  assert.deepEqual(citedFiles(await fresh.query(null, { citedFiles: ['src/nested.swift', 'src/kept.ts'] })).files, [{ path: 'src/kept.ts', digest: sha256(code) }]);
});
