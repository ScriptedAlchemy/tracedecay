import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, copyFile, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { bundleWorker } from '../bundleWorker.mjs';
import { nativeAddon } from './engineResources.mjs';

const addon = createRequire(import.meta.url)(nativeAddon);
const input = { projectCode: { operation: 'symbols', filePath: 'lib.rs' } };
let stage, entry, api, env;

before(async () => {
  stage = await realpath(await mkdtemp(join(tmpdir(), 'td-portable-engine-')));
  env = { HOME: stage, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  entry = join(stage, 'engine.mjs');
  await writeFile(entry, await bundleWorker());
  const staged = join(stage, 'engine.node');
  await copyFile(nativeAddon, staged);
  await chmod(staged, 0o400);
  api = await import(pathToFileURL(entry).href);
});
after(() => stage && rm(stage, { recursive: true, force: true }));

async function project(name) {
  const workspaceRoot = await mkdtemp(join(stage, 'project-'));
  execFileSync('git', ['init', '-q', '--template=', workspaceRoot], { env });
  await writeFile(join(workspaceRoot, 'lib.rs'), 'pub fn ' + name + '() {}');
  return { workspaceRoot, projectId: name };
}

test('one owner admits only one read, aliases share its generation and other projects remain live', async t => {
  const first = await project('first');
  const second = await project('second');
  const a = api.createWorker(first, addon);
  const b = api.createWorker(second, addon);
  t.after(a.close);
  t.after(b.close);
  const alias = join(stage, 'alias');
  await symlink(first.workspaceRoot, alias, 'dir');
  const [initial, refused, other] = await Promise.all([
    a.query({ input }), a.query({ repositoryRoot: alias, input }), b.query({ input }),
  ]);
  assert.deepEqual(refused, { state: 'unavailable' });
  assert.equal(initial.nodes[0].name, 'first');
  assert.equal(other.nodes[0].name, 'second');
  await writeFile(join(first.workspaceRoot, 'lib.rs'), 'pub fn edited() {}');
  const edited = await a.query({ repositoryRoot: alias, input });
  assert.equal(edited.nodes[0].name, 'edited');
  assert.equal(edited.index.generation, initial.index.generation + 1);
  assert.deepEqual((await a.query({ input })).index, edited.index);
  await rename(first.workspaceRoot, join(stage, 'moved'));
  await rename((await project('replacement')).workspaceRoot, first.workspaceRoot);
  assert.deepEqual(await a.query({ input }), { state: 'unavailable' });
  a.close();
  assert.deepEqual(await b.query({ input }), other);
});

test('a temporary sample uses the retained engine and leaves its navigation generation intact', async t => {
  const repo = await project('target');
  const reader = api.createReader(repo, nativeAddon);
  t.after(reader.close);
  const index = t.mock.method(addon.CodeEngine.prototype, 'index');
  const before = await reader.query(null, input);
  const proof = await reader.query(null, { codeLineage: { filePath: 'lib.rs', postimages: [] } });
  assert.equal(proof.state, 'verified');
  assert.equal(proof.symbols[0].name, 'target');
  assert.deepEqual(await reader.query(null, input), before);
  assert.equal(index.mock.callCount(), 2);
  assert.equal(index.mock.calls[1].this, index.mock.calls[0].this);
});

test('closing the portable reader drains an active sample before releasing the caller', async t => {
  const repo = await project('target');
  const reader = api.createReader(repo, nativeAddon);
  t.after(reader.close);
  assert.equal((await reader.query(null, input)).nodes[0].name, 'target');
  const { index } = addon.CodeEngine.prototype;
  let settled = false;
  const close = t.mock.method(addon.CodeEngine.prototype, 'close');
  t.mock.method(addon.CodeEngine.prototype, 'index', function (...args) {
    const job = index.apply(this, args).finally(() => { settled = true; });
    reader.close();
    return job;
  });
  await assert.rejects(reader.query(null, { codeLineage: { filePath: 'lib.rs', postimages: [] } }),
    { name: 'AbortError' });
  assert.equal(settled, true);
  assert.equal(close.mock.callCount(), 1);
});

test('the portable worker drains replies and exits cleanly on EOF or termination', { timeout: 30000 }, async t => {
  const repo = await project('portable');
  for (const stop of ['EOF', 'SIGTERM']) {
    const child = spawn(process.execPath, [entry], { cwd: stage, env });
    const exit = once(child, 'exit');
    t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
    let stderr = '';
    child.stderr.on('data', bytes => { stderr += bytes; });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    child.stdin.write(JSON.stringify({ format: 1, project: repo }) + '\n');
    child.stdin.write(JSON.stringify({ id: 1, input }) + '\n' + JSON.stringify({ id: 2, input }) + '\n');
    for (const id of [1, 2]) {
      const line = await lines.next();
      assert.equal(line.done, false, stderr);
      const frame = JSON.parse(line.value);
      assert.equal(frame.id, id);
      assert.equal(frame.value.nodes[0].name, 'portable');
    }
    if (stop === 'EOF') child.stdin.end();
    else child.kill(stop);
    assert.deepEqual(await exit, [0, null], stderr);
    assert.equal(stderr, '');
  }
});
