import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, { chmod, copyFile, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as Effect from 'effect/Effect';
import { bundleWorker } from '../bundleWorker.mjs';
import { folderMark } from '../src/core/repositoryMark.mjs';
import { queryCheckout } from '../src/core/standaloneIdentity.ts';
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
  await a.close();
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

test('checkout replacement during a temporary proof retires its engine and withholds every citation', async t => {
  const repo = await project('target');
  const replacement = await project('target');
  const reader = api.createReader(repo, nativeAddon);
  t.after(reader.close);
  assert.equal((await reader.query(null, input)).nodes[0].name, 'target');
  const { index } = addon.CodeEngine.prototype;
  const close = t.mock.method(addon.CodeEngine.prototype, 'close');
  t.mock.method(addon.CodeEngine.prototype, 'index', async function (...args) {
    const indexed = await index.apply(this, args);
    await rename(repo.workspaceRoot, repo.workspaceRoot + '-moved');
    await rename(replacement.workspaceRoot, repo.workspaceRoot);
    return indexed;
  }, { times: 1 });
  const proof = await reader.query(null, { codeLineage: { filePath: 'lib.rs', postimages: [] } });
  assert.deepEqual(proof, { checkoutPath: repo.workspaceRoot, filePath: 'lib.rs', state: 'unavailable',
    digest: null, symbolsComplete: false, symbols: [], postimages: [] });
  assert.equal(close.mock.callCount(), 1);
  assert.deepEqual(await reader.query(null, input), { state: 'unavailable' });
  await reader.close();
  assert.equal(close.mock.callCount(), 1);
});

test('closing the portable reader drains an active sample before releasing the caller', async t => {
  const repo = await project('target');
  const reader = api.createReader(repo, nativeAddon);
  t.after(reader.close);
  assert.equal((await reader.query(null, input)).nodes[0].name, 'target');
  const started = Promise.withResolvers();
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const events = [];
  for (const method of ['cancel', 'close']) {
    const original = addon.CodeEngine.prototype[method];
    t.mock.method(addon.CodeEngine.prototype, method, function () {
      events.push(method);
      return original.call(this);
    });
  }
  const { index } = addon.CodeEngine.prototype;
  t.mock.method(addon.CodeEngine.prototype, 'index', function (...args) {
    const job = index.apply(this, args);
    started.resolve();
    return job.finally(async () => {
      held.resolve();
      await release.promise;
      events.push('settled');
    });
  });
  const query = reader.query(null, { codeLineage: { filePath: 'lib.rs', postimages: [] } });
  const close = () => reader.close().then(() => events.push('returned'));
  const closing = [];
  try {
    await Promise.race([started.promise, query]);
    closing.push(close(), close());
    await Promise.race([held.promise, query, ...closing]);
    assert.deepEqual(events, ['cancel'], 'close must stay pending while the sample is held');
  } finally {
    release.resolve();
    await Promise.all([...closing, assert.rejects(query, { name: 'AbortError' })]);
  }
  assert.deepEqual(events, ['cancel', 'settled', 'close', 'returned', 'returned']);
});

test('closing the portable worker interrupts the Git read before publishing a map', async t => {
  const repo = await project('map');
  const directory = await mkdtemp(join(stage, 'map-'));
  await writeFile(join(directory, 'maps-0.json'), '[]');
  const worker = api.createWorker(repo, addon, undefined, { directory, retention: 'derived' });
  t.after(worker.close);
  const started = Promise.withResolvers();
  const { execFile } = childProcess;
  const launch = t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    if (!args.includes('--format=%(refname) %(objectname)')) return execFile(file, args, options, callback);
    const child = execFile(process.execPath, ['-e', 'setTimeout(() => {}, 2000)'], options, callback);
    child.once('spawn', () => started.resolve(child));
    return child;
  });
  syncBuiltinESMExports();
  try {
    const query = worker.query({ input: {
      survey: { environmentId: 'fixture', directory: '', offset: 0, branches: false },
      map: { revision: 0, member: 'project' },
    } });
    const child = await Promise.race([started.promise, query.then(() => assert.fail('missing map commit lookup'))]);
    await Promise.all([assert.rejects(query, { name: 'AbortError' }), worker.close()]);
    assert.ok(child.killed);
    assert.deepEqual(await fs.readdir(directory), ['maps-0.json']);
  } finally {
    launch.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a damaged saved map fails its own read and leaves the portable worker serving', { timeout: 30000 }, async t => {
  const repo = await project('survivor');
  const directory = await mkdtemp(join(stage, 'damaged-'));
  const digest = value => createHash('sha256').update(value).digest('hex');
  const { checkoutId, commonDirectory } = await Effect.runPromise(queryCheckout(repo.workspaceRoot));
  // Its digest holds, but the map of this development build ends after its name.
  const name = digest(JSON.stringify(['fixture', repo.projectId, checkoutId]));
  const allocation = JSON.stringify(['folders-are-neighbourhoods']);
  await writeFile(join(directory, 'bramblewick-land-v4.json'), JSON.stringify([[name, digest(name + allocation), allocation]]));
  await writeFile(join(directory, 'maps-0.json'), '[]');
  // This repository's own map, whose parts are no list of rows.
  const stamp = 'a'.repeat(24);
  const checkout = { id: await Effect.runPromise(folderMark(commonDirectory)), commits: [] };
  await writeFile(join(directory, 'maps-1.json'), JSON.stringify([['saved', { format: 1, layout: 1, stamp, salt: 'salt', members: [], checkout }]]));
  await writeFile(join(directory, `map-${stamp}.json`), '{}');

  const child = spawn(process.execPath, [entry], { cwd: stage, env });
  const exit = once(child, 'exit');
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  let stderr = '';
  child.stderr.on('data', bytes => { stderr += bytes; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = frame => child.stdin.write(JSON.stringify(frame) + '\n');
  const ask = async (id, input) => {
    send({ id, input });
    const line = await lines.next();
    assert.equal(line.done, false, stderr);
    const frame = JSON.parse(line.value);
    assert.equal(frame.id, id);
    return frame.value;
  };
  const survey = { environmentId: 'fixture', directory: '', offset: 0, branches: false };
  const open = revision => ({ survey, map: { revision, member: 'project' } });
  send({ format: 1, project: repo, cache: { directory, retention: 'derived' } });
  assert.deepEqual(await ask(1, open(0)), { state: 'unavailable' });
  assert.deepEqual(await ask(2, open(1)), { state: 'unavailable' });
  assert.equal((await ask(3, input)).nodes[0].name, 'survivor');
  // Without the damaged row the same read reaches the host, so the row is what failed it.
  await rm(join(directory, 'bramblewick-land-v4.json'));
  const { state, need } = await ask(4, open(0));
  assert.deepEqual({ state, need }, { state: 'map', need: 'save' });
  child.stdin.end();
  assert.deepEqual(await exit, [0, null], stderr);
  assert.equal(stderr, '');
});

test('closing on the last captured byte releases the file without opening a temporary engine', async t => {
  const repo = await project('target');
  const openEngine = t.mock.fn((...args) => new addon.CodeEngine(...args));
  const worker = api.createWorker(repo, { ...addon, CodeEngine: new Proxy(addon.CodeEngine, {
    construct: (_, args) => openEngine(...args),
  }) });
  t.after(worker.close);
  const environmentId = 'fixture';
  const { checkoutId, head } = await worker.query({ input: {
    survey: { environmentId, directory: '', offset: 0, branches: false },
  } });
  const frame = { input: { worldPlaces: { environmentId, checkoutId, head, path: 'lib.rs' } } };
  const { open } = fs;
  let sourceHandle;
  const capture = t.mock.method(fs, 'open', async (path, ...args) => {
    const handle = await open(path, ...args);
    if (path === join(repo.workspaceRoot, 'lib.rs')) {
      sourceHandle = handle;
      const { read } = handle;
      t.mock.method(handle, 'read', async (...args) => {
        const result = await read.apply(handle, args);
        if (result.bytesRead === 0) worker.close();
        return result;
      });
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(worker.query(frame), { name: 'AbortError' });
    assert.equal(sourceHandle.fd, -1);
    assert.equal(openEngine.mock.callCount(), 0);
  } finally {
    capture.mock.restore();
    syncBuiltinESMExports();
  }
  const fresh = api.createWorker(repo, addon);
  t.after(fresh.close);
  assert.equal((await fresh.query(frame)).state, 'page');
});

test('a failed or cancelled native update leaves the portable reader able to refresh', async t => {
  const repo = await project('target');
  const worker = api.createWorker(repo, addon);
  t.after(worker.close);
  const ask = (projectCode = input.projectCode) => worker.query({ input: { projectCode } });
  await writeFile(join(repo.workspaceRoot, 'peer.rs'), 'pub fn peer() {}');
  const first = await ask();
  assert.equal(first.nodes[0].name, 'target');
  await writeFile(join(repo.workspaceRoot, 'lib.rs'), 'pub fn edited() {}');
  const { indexRetained } = addon.CodeEngine.prototype;
  const invalidDigest = (engine, changed, retained, head) => indexRetained.call(engine, changed,
    retained.map(row => ({ ...row, digest: 'sha256:' + '0'.repeat(64) })), head);
  const cancelIndex = (engine, ...args) => {
    const pending = indexRetained.apply(engine, args);
    assert.equal(engine.cancel(), true);
    return pending;
  };
  for (const [fail, error] of [[invalidDigest, /do not match the active generation/], [cancelIndex, { code: 'Cancelled' }]]) {
    const update = t.mock.method(addon.CodeEngine.prototype, 'indexRetained', function (...args) {
      return fail(this, ...args);
    }, { times: 1 });
    assert.deepEqual(await ask(), { state: 'unavailable' });
    assert.equal(update.mock.callCount(), 1);
    await assert.rejects(update.mock.calls[0].result, error);
    update.mock.restore();
    const stale = await ask({ operation: 'freshness' });
    assert.equal(stale.index.state, 'stale');
    assert.equal(stale.index.generation, first.index.generation);
    assert.deepEqual(stale.index.changedPaths, ['lib.rs']);
  }
  const refreshed = await ask();
  assert.equal(refreshed.nodes[0].name, 'edited');
  assert.equal(refreshed.index.generation, first.index.generation + 1);
  assert.deepEqual(await ask(), refreshed);
});

test('the portable worker drains replies and exits cleanly on EOF or termination', { timeout: 30000 }, async t => {
  const repo = await project('portable');
  // T3 ends the input and then signals, so the signal can arrive while the engine closes.
  const signalOnClose = join(stage, 'signalOnClose.cjs');
  await writeFile(signalOnClose, `const { _extensions } = require('node:module'), load = _extensions['.node'];
_extensions['.node'] = (module, filename) => {
  load(module, filename);
  const { prototype } = module.exports.CodeEngine, { close } = prototype;
  prototype.close = function () { process.stderr.write('closing'); process.kill(process.pid, 'SIGTERM'); return close.call(this); };
};
`);
  // Windows has no signal that a process can handle here.
  for (const stop of ['EOF', 'SIGTERM', ...(process.platform === 'win32' ? [] : ['EOF, SIGTERM'])]) {
    const both = stop === 'EOF, SIGTERM';
    const child = spawn(process.execPath, [...(both ? ['--require', signalOnClose] : []), entry], { cwd: stage, env });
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
    if (stop === 'SIGTERM') child.kill(stop);
    else child.stdin.end();
    assert.deepEqual(await exit, [0, null], stderr);
    assert.equal(stderr, both ? 'closing' : '');
  }
});
