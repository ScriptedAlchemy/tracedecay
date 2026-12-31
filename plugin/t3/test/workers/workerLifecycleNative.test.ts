import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import childProcess, { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, { chmod, copyFile, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, beforeAll, test, rs } from '@rstest/core';
import { pathToFileURL } from 'node:url';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { bundleWorker } from '../../bundleWorker.ts';
import { ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { folderMark } from '../../src/core/repositoryMark.ts';
import { queryCheckout } from '../../src/core/standaloneIdentity.ts';
import { Places, Survey } from '../../src/core/survey.ts';
import { WorkerResult } from '../../src/lineage/definition.ts';
import { nativeAddon } from '../engineResources.mjs';
import type { NativeEngine } from '../nativeFixture.ts';

type Engine = NativeEngine & {
  indexRetained(
    changed: Parameters<NativeEngine['index']>[0], retained: { path: string; digest: string }[], head?: string,
  ): ReturnType<NativeEngine['index']>;
};
const addon: { CodeEngine: { new (project: string, owner: string): Engine; readonly prototype: Engine } } = createRequire(import.meta.url)(nativeAddon);
const decodeCode = Schema.decodeUnknownSync(ProjectCodeQueryResult);
const input = { projectCode: { operation: 'symbols', filePath: 'lib.rs' } };
let stage: string;
let entry: string;
let api: Pick<typeof import('../../engine.ts'), 'createReader' | 'createWorker'>;
let env: NodeJS.ProcessEnv;

beforeAll(async () => {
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
afterAll(async () => { if (stage) await rm(stage, { recursive: true, force: true }); });

async function project(name: string) {
  const workspaceRoot = await mkdtemp(join(stage, 'project-'));
  execFileSync('git', ['init', '-q', '--template=', workspaceRoot], { env });
  await writeFile(join(workspaceRoot, 'lib.rs'), 'pub fn ' + name + '() {}');
  return { workspaceRoot, projectId: name };
}

// These process tests bypass T3. The repository has one source, supplied by the test host.
async function portableReply(lines: AsyncIterator<string>, send: (frame: object) => void, root: string) {
  for (;;) {
    const line = await lines.next();
    assert.equal(line.done, false);
    const frame = JSON.parse(line.value);
    if (!frame.read) return frame;
    if (frame.read.checkoutGit) {
      assert.equal(frame.read.checkoutGit.kind, 'snapshot');
      send({ id: frame.id, read: {
        state: 'ready', kind: 'snapshot', revision: 'fixture', head: { ref: null, oid: null },
        refs: [], defaultRef: null, shallow: false, partial: false, divergence: null, association: {},
        changes: [{ path: 'lib.rs', previousPath: null, index: '?', working: '?' }],
      } });
      continue;
    }
    const query = frame.read.checkoutBytes;
    if (!query) {
      send({ id: frame.id, read: { state: 'ready', kind: 'snapshot', files: ['lib.rs'], more: false, gaps: [],
        observedAt: new Date().toISOString() } });
      continue;
    }
    const bytes = await fs.readFile(join(root, 'lib.rs'));
    const version = createHash('sha256').update(bytes).digest('hex');
    type File = { path: string; version?: string };
    const results = query.files.map((file: File) => {
      if (file.path !== 'lib.rs') return { state: 'missing' };
      if (file.version === version) return { state: 'unchanged', version, size: bytes.length };
      if (query.validateOnly) return { state: 'changed' };
      send({ id: frame.id, read: { checkoutBytes: { data: bytes.toString('base64') } } });
      return { state: 'read', sha256: version, version, size: bytes.length };
    });
    send({ id: frame.id, read: { checkoutBytes: { state: 'ready', results } } });
  }
}

test('one owner admits only one read, aliases share its generation and other projects remain live', async t => {
  const first = await project('first');
  const second = await project('second');
  const a = api.createWorker(first, addon);
  const b = api.createWorker(second, addon);
  t.onTestFinished(a.close);
  t.onTestFinished(b.close);
  const alias = join(stage, 'alias');
  await symlink(first.workspaceRoot, alias, 'dir');
  const [initialReply, refused, other] = await Promise.all([
    a.query({ input }), a.query({ repositoryRoot: alias, input }), b.query({ input }),
  ]);
  assert.deepEqual(refused, { state: 'unavailable', cause: 'timeout', retryable: true });
  const initial = decodeCode(initialReply);
  assert.equal(initial.nodes[0]?.name, 'first');
  assert.equal(decodeCode(other).nodes[0]?.name, 'second');
  await writeFile(join(first.workspaceRoot, 'lib.rs'), 'pub fn edited() {}');
  const edited = decodeCode(await a.query({ repositoryRoot: alias, input }));
  assert.equal(edited.nodes[0]?.name, 'edited');
  assert.equal(edited.index.generation, initial.index.generation + 1);
  assert.deepEqual(decodeCode(await a.query({ input })).index, edited.index);
  await rename(first.workspaceRoot, join(stage, 'moved'));
  await rename((await project('replacement')).workspaceRoot, first.workspaceRoot);
  assert.deepEqual(await a.query({ input }), { state: 'unavailable', cause: 'missing', retryable: false });
  await a.close();
  assert.deepEqual(await b.query({ input }), other);
});

test('a temporary sample uses the retained engine and leaves its navigation generation intact', async t => {
  const repo = await project('target');
  const reader = api.createReader(repo, nativeAddon);
  t.onTestFinished(reader.close);
  const index = rs.spyOn(addon.CodeEngine.prototype, 'index');
  const before = await reader.query(null, input);
  const proof = Schema.decodeUnknownSync(WorkerResult)(await reader.query(null, { codeLineage: { filePath: 'lib.rs', postimages: [] } }));
  assert.equal(proof.state, 'verified');
  assert.equal(proof.symbols[0]?.name, 'target');
  assert.deepEqual(await reader.query(null, input), before);
  assert.equal(index.mock.calls.length, 2);
  assert.equal(index.mock.contexts[1], index.mock.contexts[0]);
});

test('checkout replacement during a temporary proof retires its engine and withholds every citation', async t => {
  const repo = await project('target');
  const replacement = await project('target');
  const reader = api.createReader(repo, nativeAddon);
  t.onTestFinished(reader.close);
  assert.equal(decodeCode(await reader.query(null, input)).nodes[0]?.name, 'target');
  const { index } = addon.CodeEngine.prototype;
  const close = rs.spyOn(addon.CodeEngine.prototype, 'close');
  rs.spyOn(addon.CodeEngine.prototype, 'index').mockImplementationOnce(async function (this: Engine, ...args) {
    const indexed = await index.apply(this, args);
    await rename(repo.workspaceRoot, repo.workspaceRoot + '-moved');
    await rename(replacement.workspaceRoot, repo.workspaceRoot);
    return indexed;
  });
  const proof = await reader.query(null, { codeLineage: { filePath: 'lib.rs', postimages: [] } });
  assert.deepEqual(proof, { checkoutPath: repo.workspaceRoot, filePath: 'lib.rs', state: 'unavailable', cause: 'stale', retryable: true,
    digest: null, symbolsComplete: false, symbols: [], postimages: [] });
  assert.equal(close.mock.calls.length, 1);
  assert.deepEqual(await reader.query(null, input), { state: 'unavailable', cause: 'missing', retryable: false });
  await reader.close();
  assert.equal(close.mock.calls.length, 1);
});

test('closing the portable reader drains an active sample before releasing the caller', async t => {
  const repo = await project('target');
  const reader = api.createReader(repo, nativeAddon);
  t.onTestFinished(reader.close);
  assert.equal(decodeCode(await reader.query(null, input)).nodes[0]?.name, 'target');
  const started = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const events: string[] = [];
  for (const method of ['cancel', 'close'] as const) {
    const original: (this: Engine) => boolean | void = addon.CodeEngine.prototype[method];
    rs.spyOn(addon.CodeEngine.prototype, method).mockImplementation(function (this: Engine) {
      events.push(method);
      return original.call(this);
    });
  }
  const { index } = addon.CodeEngine.prototype;
  rs.spyOn(addon.CodeEngine.prototype, 'index').mockImplementation(function (this: Engine, ...args) {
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
  const worker = api.createWorker(repo, addon, { directory, retention: 'derived' });
  t.onTestFinished(worker.close);
  const started = Promise.withResolvers<childProcess.ChildProcess>();
  const { execFile } = childProcess;
  const launch = rs.spyOn(childProcess, 'execFile').mockImplementation((file, args, options, callback) => {
    if (!args?.includes('--format=%(refname) %(objectname)')) return execFile(file, args, options, callback);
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
    launch.mockRestore();
    syncBuiltinESMExports();
  }
});

test('a damaged saved map fails its own read and leaves the portable worker serving', { timeout: 30000 }, async t => {
  const repo = await project('survivor');
  const directory = await mkdtemp(join(stage, 'damaged-'));
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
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
  t.onTestFinished(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  let stderr = '';
  child.stderr.on('data', bytes => { stderr += bytes; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (frame: object) => child.stdin.write(JSON.stringify(frame) + '\n');
  const ask = async (id: number, input: object) => {
    send({ id, input, checkoutGit: 1 });
    const frame = await portableReply(lines, send, repo.workspaceRoot);
    assert.equal(frame.id, id, stderr);
    return frame.value;
  };
  const survey = { environmentId: 'fixture', directory: '', offset: 0, branches: false };
  const open = (revision: number) => ({ survey, map: { revision, member: 'project' } });
  send({ format: 1, project: repo, cache: { directory, retention: 'derived' } });
  assert.deepEqual(await ask(1, open(0)), { state: 'unavailable', cause: 'internal', retryable: false });
  assert.deepEqual(await ask(2, open(1)), { state: 'unavailable', cause: 'internal', retryable: false });
  assert.equal((await ask(3, input)).nodes[0]?.name, 'survivor');
  // Without the damaged row the same read reaches the host, so the row is what failed it.
  await rm(join(directory, 'bramblewick-land-v4.json'));
  const { state, need } = await ask(4, open(0));
  assert.deepEqual({ state, need }, { state: 'map', need: 'save' });
  child.stdin.end();
  assert.deepEqual(await exit, [0, null], stderr);
  assert.equal(stderr, 'TraceDecay worker failed survey TypeError\n'.repeat(2));
});

test('closing on the last captured byte releases the file without opening a temporary engine', async t => {
  const repo = await project('target');
  const openEngine = rs.fn((...args: ConstructorParameters<typeof addon.CodeEngine>) => new addon.CodeEngine(...args));
  const worker = api.createWorker(repo, { ...addon, CodeEngine: new Proxy(addon.CodeEngine, {
    construct: (_, [project, owner]) => {
      assert.equal(typeof project, 'string');
      assert.equal(typeof owner, 'string');
      return openEngine(project, owner);
    },
  }) });
  t.onTestFinished(worker.close);
  const environmentId = 'fixture';
  const { checkoutId, head } = Schema.decodeUnknownSync(Survey)(await worker.query({ input: {
    survey: { environmentId, directory: '', offset: 0, branches: false },
  } }));
  const frame = { input: { worldPlaces: { environmentId, checkoutId, head, path: 'lib.rs' } } };
  const { open } = fs;
  let sourceHandle: Awaited<ReturnType<typeof open>> | undefined;
  const capture = rs.spyOn(fs, 'open').mockImplementation(async (path, ...args) => {
    const handle = await open(path, ...args);
    if (path === join(repo.workspaceRoot, 'lib.rs')) {
      sourceHandle = handle;
      const { read } = handle;
      rs.spyOn(handle, 'read').mockImplementation(async (...args) => {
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
    assert.equal(sourceHandle?.fd, -1);
    assert.equal(openEngine.mock.calls.length, 0);
  } finally {
    capture.mockRestore();
    syncBuiltinESMExports();
  }
  const fresh = api.createWorker(repo, addon);
  t.onTestFinished(fresh.close);
  assert.equal(Schema.decodeUnknownSync(Places)(await fresh.query(frame)).state, 'page');
});

test('a failed or cancelled native update leaves the portable reader able to refresh', async t => {
  const repo = await project('target');
  const worker = api.createWorker(repo, addon);
  t.onTestFinished(worker.close);
  const ask = (projectCode: object = input.projectCode) => worker.query({ input: { projectCode } });
  await writeFile(join(repo.workspaceRoot, 'peer.rs'), 'pub fn peer() {}');
  const first = decodeCode(await ask());
  assert.equal(first.nodes[0]?.name, 'target');
  await writeFile(join(repo.workspaceRoot, 'lib.rs'), 'pub fn edited() {}');
  const { indexRetained } = addon.CodeEngine.prototype;
  type Update = Parameters<Engine['indexRetained']>;
  const invalidDigest = (engine: Engine, changed: Update[0], retained: Update[1], head?: string) => indexRetained.call(engine, changed,
    retained.map(row => ({ ...row, digest: 'sha256:' + '0'.repeat(64) })), head);
  let cancellationAccepted: boolean | undefined;
  const cancelIndex = (engine: Engine, ...args: Update) => {
    const hook = createHook({
      init(_, type) {
        if (type !== 'PROMISE') return;
        hook.disable();
        // The addon creates this promise after admission and before queueing the update.
        cancellationAccepted = engine.cancel();
      },
    });
    hook.enable();
    try {
      return indexRetained.apply(engine, args);
    } finally {
      hook.disable();
    }
  };
  for (const [fail, error] of [[invalidDigest, /do not match the active generation/], [cancelIndex, { code: 'Cancelled' }]] as const) {
    const update = rs.spyOn(addon.CodeEngine.prototype, 'indexRetained').mockImplementationOnce(function (this: Engine, ...args: Update) {
      return fail(this, ...args);
    });
    assert.deepEqual(await ask(), { state: 'unavailable', cause: 'internal', retryable: false });
    assert.equal(update.mock.calls.length, 1);
    await assert.rejects(update.mock.results[0]!.value, error);
    update.mockRestore();
    const stale = decodeCode(await ask({ operation: 'freshness' }));
    assert.equal(stale.index.state, 'stale');
    assert.equal(stale.index.generation, first.index.generation);
    assert.deepEqual(stale.index.changedPaths, ['lib.rs']);
  }
  assert.equal(cancellationAccepted, true);
  const refreshedReply = await ask();
  const refreshed = decodeCode(refreshedReply);
  assert.equal(refreshed.nodes[0]?.name, 'edited');
  assert.equal(refreshed.index.generation, first.index.generation + 1);
  assert.deepEqual(await ask(), refreshedReply);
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
    t.onTestFinished(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
    let stderr = '';
    child.stderr.on('data', bytes => { stderr += bytes; });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const send = (frame: object) => child.stdin.write(JSON.stringify(frame) + '\n');
    send({ format: 1, project: repo });
    for (const id of [1, 2]) {
      send({ id, input });
      const frame = await portableReply(lines, send, repo.workspaceRoot);
      assert.equal(frame.id, id);
      assert.equal(frame.value.nodes[0]?.name, 'portable');
    }
    if (stop === 'SIGTERM') child.kill(stop);
    else child.stdin.end();
    assert.deepEqual(await exit, [0, null], stderr);
    assert.equal(stderr, both ? 'closing' : '');
  }
});
