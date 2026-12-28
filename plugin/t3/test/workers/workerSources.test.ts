import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { mkdtemp, realpath, rm, symlink, writeFile, type FileHandle } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, rs, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { capture, readSource, sample, stillSample, verified } from '../../src/core/workerSources.mjs';
import { nativeAddon } from '../engineResources.mjs';

const api = createRequire(import.meta.url)(nativeAddon);

async function checkout(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-worker-sources-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '--template=', root], {
    env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  return root;
}

function observeOpens(t: TestContext, opened: (handle: FileHandle) => void) {
  const open = fs.open;
  const observation = rs.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    opened(handle);
    return handle;
  });
  syncBuiltinESMExports();
  t.onTestFinished(() => { observation.mockRestore(); syncBuiltinESMExports(); });
}

test('interrupting an open waits for the real source descriptor to close', async t => {
  const root = await checkout(t);
  await writeFile(join(root, 'index.ts'), 'export const value = 1;');
  const abort = new AbortController();
  const opened: FileHandle[] = [];
  observeOpens(t, handle => { opened.push(handle); abort.abort(); });
  await assert.rejects(Effect.runPromise(readSource(root, 'index.ts'), { signal: abort.signal }), /interrupt/i);
  assert.equal(opened[0]?.fd, -1);
});

test('sampling and publication bound concurrent opens and withhold a changed source', async t => {
  const root = await checkout(t);
  const write = (name: string, content: string) => writeFile(join(root, name), content);
  await Promise.all(Array.from({ length: 75 }, (_, i) => write('f' + i + '.ts', 'export function f' + i + '() {}')));
  await symlink(join(root, 'f0.ts'), join(root, 'alias.ts'));
  type Snapshot = { files: { path: string }[] };
  const captureSources = capture(root, 'f0.ts', { api, terms: { literals: ['f74'], identifiers: ['f74'] } }) as Effect.Effect<Snapshot | null, unknown>;
  const snapshot = await Effect.runPromise(captureSources, { signal: t.signal });
  assert.ok(snapshot);
  assert.equal(snapshot.files.length, 64);
  assert.ok(snapshot.files.some(file => file.path === 'f74.ts'));
  assert.ok(!snapshot.files.some(file => file.path === 'alias.ts'));
  const active = new Set<FileHandle>();
  let peak = 0;
  observeOpens(t, handle => {
    active.add(handle);
    peak = Math.max(peak, active.size);
    assert.ok('once' in handle && typeof handle.once === 'function');
    handle.once('close', () => active.delete(handle));
  });
  const check = () => Effect.runPromise(
    verified(root, snapshot, (head: string | undefined, files: Snapshot['files']) => stillSample(root, head, files)) as Effect.Effect<Snapshot | null, unknown>,
    { signal: t.signal });
  assert.equal((await check())?.files.length, 64);
  assert.ok(peak > 0 && peak <= sample.concurrency);
  assert.equal(active.size, 0);
  await write('f74.ts', 'export function f75() {}');
  assert.equal(await check(), null);
  assert.equal(active.size, 0);
});

test('manifests follow the sampled sources, take unsaved text and share the byte limit', async t => {
  const root = await checkout(t);
  const write = (name: string, content: string) => writeFile(join(root, name), content);
  await write('a.ts', 'export const a = 1;');
  await write('b.ts', 'export const b = 1;');
  await write('package.json', '{ "name": "saved" }');
  await write('tsconfig.json', '{}');
  type Snapshot = { files: { path: string; source: string; size: number }[]; omitted: number };
  const sampled = async (options: object = {}) => {
    const snapshot = await Effect.runPromise(capture(root, 'b.ts', { api, ...options }) as Effect.Effect<Snapshot | null, unknown>, { signal: t.signal });
    assert.ok(snapshot);
    return snapshot;
  };
  const paths = ({ files }: Snapshot) => files.map(file => file.path);
  assert.deepEqual(paths(await sampled()), ['b.ts', 'a.ts', 'package.json', 'tsconfig.json']);
  const text = '{ "name": "unsaved" }';
  const edited = await sampled({ editorDocuments: new Map([['package.json', { text, size: text.length, digest: 'unsaved' }], ['tsconfig.json', null]]) });
  assert.deepEqual(paths(edited), ['b.ts', 'a.ts', 'package.json']);
  assert.equal(edited.files.at(-1)?.source, text);
  await write('package.json', JSON.stringify({ name: 'x'.repeat(sample.relevant.bytes - 30) }));
  const limited = await sampled();
  assert.deepEqual(paths(limited), ['b.ts', 'a.ts', 'tsconfig.json']);
  assert.equal(limited.omitted, 1);
});
