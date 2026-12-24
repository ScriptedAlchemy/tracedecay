import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { watch } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { fixtureHost, serverImports } from './fixtureHost.mjs';
import { installedTest } from './installedRestart.mjs';

const test = installedTest(import.meta.filename);
const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
const pluginId = 'tracedecay/workspace';
const projectId = 'installed-lifecycle';
const path = 'src/worker.ts';

function nativeWorker(workers) {
  const entries = workers.statuses().filter(row => row.projectId === projectId && row.workerId === 'project');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, 'running');
  return entries[0];
}

async function records(file) {
  return (await readFile(file, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function waitForStart(file, signal) {
  return new Promise((resolve, reject) => {
    const watcher = watch(file, { signal }, inspect);
    watcher.once('error', reject);
    function inspect() {
      records(file).then(rows => {
        const match = rows.find(row => row.kind === 'index-start');
        if (match) {
          watcher.close();
          resolve(match);
        }
      }, reject);
    }
    inspect();
  });
}

// This preload observes the real native methods without modifying either verified artifact.
function observeNative(file) {
  const { appendFileSync, existsSync } = require('node:fs');
  const Module = require('node:module');
  const original = Module._extensions['.node'];
  const log = (kind, fields) => appendFileSync(file, JSON.stringify({
    kind, pid: process.pid, elapsedMs: performance.now(), ...fields,
  }) + '\n');
  Module._extensions['.node'] = function (module, filename) {
    original(module, filename);
    const methods = module.exports.CodeEngine?.prototype;
    if (!methods || !filename.endsWith('/engine.node')) return;
    const { index, cancel, close } = methods;
    const observed = new WeakSet();
    methods.index = function (files, ...args) {
      const work = index.call(this, files, ...args);
      if (!files.some(file => file.source.includes('nativeLifecycleProbe'))) return work;
      observed.add(this);
      let overlapRejected = false;
      try { this.facts(); } catch (error) { overlapRejected = /in-flight job/.test(error.message); }
      log('index-start', { overlapRejected, filename });
      return work.then(result => { log('index-completed'); return result; }, error => {
        log(/cancel/i.test(error.message) ? 'index-canceled' : 'index-failed', { error: error.message });
        throw error;
      });
    };
    methods.cancel = function () {
      const canceled = cancel.call(this);
      if (observed.has(this)) log('cancel', { canceled, addonPresent: existsSync(filename) });
      return canceled;
    };
    methods.close = function () {
      if (observed.delete(this)) log('close');
      return close.call(this);
    };
  };
}

test('disable and reload during installed native indexing preserves durable knowledge', {
  skip: (!store || !process.env.T3_ROOT) && 'Requires an installed TraceDecay distribution and T3_ROOT.',
  phases: 2, timeout: 45_000,
}, async (t, { root, previous: saved }) => {
  const { environment } = JSON.parse(await readFile(join(store, 'selection.json'), 'utf8'));
  const { release } = JSON.parse(environment.T3CODE_FEATURE_PLUGINS).plugins.find(row => row.release.pluginId === pluginId);
  const lock = JSON.parse(await readFile(join(store, 'lock.json'), 'utf8')).plugins.find(row => row.pluginId === pluginId);
  const host = await fixtureHost(t, projectId, release, root);
  const scope = { environmentId: host.environmentId, projectId, threadId: 'lifecycle' };
  const stageParent = join(root, 'staging');
  const { workerStagingRootName } = await serverImports().load('plugins/FeatureWorkerStaging');
  const stageRoot = join(stageParent, workerStagingRootName);
  const originalTmp = process.env.TMPDIR;
  process.env.TMPDIR = stageParent;
  t.after(() => {
    if (originalTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmp;
  });

  let sequence = 0;
  const invoke = (runtime, operationId, input, generation = runtime.catalog[0].generation) =>
    runtime.invoke({ pluginId, releaseId: release.releaseId, hostApiVersion: release.hostApiVersion,
      generation, operationId, operationVersion: '1', requestId: 'lifecycle-' + ++sequence,
      scope, input, deadlineMs: 30_000,
    }, host.principal).pipe(Effect.map(result => result.value));
  const query = { operation: 'symbols', filePath: path };
  const note = 'Retain the captured decision when the worker is disabled';
  const edited = 'export function run() { return false; }\n';
  if (saved) {
    await writeFile(join(host.workspaceRoot, path), edited);
    await host.run(Effect.gen(function* () {
      const reloaded = yield* host.Runtime.FeatureRuntime;
      const workers = yield* host.Workers.FeatureProjectWorkers;
      assert.equal(reloaded.catalog[0].available, true);
      assert.notEqual(reloaded.catalog[0].generation, saved.activation);
      assert.equal((yield* invoke(reloaded, 'code-query', query, saved.activation).pipe(Effect.flip)).code, 'incompatible');
      const report = yield* invoke(reloaded, 'impact', { path });
      assert.equal(report.analysis.state, 'ready');
      assert.notEqual(report.analysis.digest, saved.digest);
      assert.equal(report.projectRevision, 1);
      assert.equal(report.decisions[0].note, note);
      assert.equal(report.decisions[0].source, 'changed');
      assert.equal((yield* invoke(reloaded, 'code-query', query)).nodes[0].name, 'run');
      assert.notEqual(nativeWorker(workers).generation, saved.worker);
      assert.equal((yield* Effect.promise(() => readdir(stageRoot))).length, 1);
    }));
    assert.deepEqual(await readdir(stageRoot), []);
    console.log('disable and reload verified', release.releaseId, lock.inventorySha256);
    return;
  }

  const file = join(root, 'native.ndjson');
  const preload = join(root, 'observe.cjs');
  await mkdir(stageParent);
  await writeFile(file, '');
  await writeFile(preload, '(' + observeNative.toString() + ')(' + JSON.stringify(file) + ');');
  const executable = process.execPath;
  const wrapper = join(root, 'node');
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(wrapper, '#!/bin/sh\nexec ' + quote(executable) + ' --require ' + quote(preload) + ' "$@"\n', { mode: 0o700 });
  process.execPath = wrapper;
  t.after(() => { process.execPath = executable; });
  const git = (...args) => execFileSync('git', args, { cwd: host.workspaceRoot,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-qb', 'main', '--template=');
  await writeFile(join(host.workspaceRoot, path), 'export function run() { return true; }\n');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  await host.run(Effect.gen(function* () {
    yield* host.createProject;
    yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated(scope)] });
  }), host.infrastructure);

  const large = edited + 'export function nativeLifecycleProbe() {}\n' +
    Array.from({ length: 5800 }, (_, i) => 'export function fn' + i + '(value: number) { return value + ' + i + '; }\n').join('');

  const { pending, previous, generation, started, before, finalizingAt } = await host.run(Effect.gen(function* () {
    const previous = yield* host.Runtime.FeatureRuntime;
    const workers = yield* host.Workers.FeatureProjectWorkers;
    assert.equal(previous.catalog[0].available, true);
    const before = (yield* invoke(previous, 'impact', { path })).analysis;
    assert.equal(before.state, 'ready');
    assert.equal((yield* invoke(previous, 'code-query', query)).nodes[0].name, 'run');
    const entry = nativeWorker(workers);
    assert.equal((yield* Effect.promise(() => readdir(stageRoot))).length, 1);
    const remember = release.domains.find(domain => domain.localId === 'knowledge').commands.find(command => command.localId === 'remember');
    yield* (yield* host.Domain.DomainCommit).execute({
      pluginId, releaseId: release.releaseId, hostApiVersion: release.hostApiVersion, scope,
      generation: previous.catalog[0].generation, domainId: 'knowledge', commandName: 'remember',
      commandVersion: remember.version, commandId: 'lifecycle-remember', requestId: 'lifecycle-save',
      input: { path, note, digest: before.digest, worktree: before.worktree, projectRevision: 0 },
    }, host.principal);
    yield* Effect.promise(() => writeFile(join(host.workspaceRoot, path), large));
    const pending = yield* invoke(previous, 'code-query', query).pipe(Effect.exit, Effect.forkDetach);
    const started = yield* Effect.raceFirst(
      Effect.promise(signal => waitForStart(file, signal)),
      Fiber.join(pending).pipe(Effect.flatMap(exit => Effect.die(new Error('Native index did not start', { cause: exit })))),
    );
    assert.equal(pending.pollUnsafe(), undefined);
    return { pending, previous, generation: entry.generation, started, before, finalizingAt: performance.now() };
  }));
  const hostFinalizationMs = performance.now() - finalizingAt;

  assert.equal(started.overlapRejected, true);
  assert.deepEqual(await readdir(stageRoot), []);
  assert.throws(() => process.kill(started.pid, 0), { code: 'ESRCH' });
  const original = (await records(file)).filter(row => row.pid === started.pid);
  assert.deepEqual(original.map(row => row.kind), ['index-start', 'cancel', 'index-canceled', 'close']);
  assert.equal(original[1].canceled, true);
  assert.equal(original[1].addonPresent, true);
  await assert.rejects(readFile(started.filename), { code: 'ENOENT' });
  const result = await Effect.runPromise(Fiber.join(pending));
  assert.equal(result._tag, 'Failure');
  assert.ok(result.cause.reasons.some(reason => reason.error?.code === 'unavailable'), String(result.cause));
  console.log('native cancel', JSON.stringify(original));
  if (process.env.TD_PARITY_BENCH === '1') {
    const [start, cancel, end, close] = original;
    t.diagnostic('lifecycle timings ' + JSON.stringify({ hostFinalizationMs,
      startToCancelMs: cancel.elapsedMs - start.elapsedMs,
      cancelToCloseMs: close.elapsedMs - cancel.elapsedMs,
      cancelToNativeRejectionMs: end.elapsedMs - cancel.elapsedMs }));
  }

  await host.run(Effect.gen(function* () {
    const disabled = yield* host.Runtime.FeatureRuntime;
    const workers = yield* host.Workers.FeatureProjectWorkers;
    assert.equal(disabled.catalog[0].available, false);
    assert.deepEqual(workers.statuses(), []);
    assert.equal((yield* invoke(previous, 'code-query', query).pipe(Effect.flip)).code, 'unavailable');
    assert.equal((yield* invoke(disabled, 'code-query', query, previous.catalog[0].generation).pipe(Effect.flip)).code, 'unavailable');
  }), host.disabled);

  return { activation: previous.catalog[0].generation, worker: generation, digest: before.digest };
});
