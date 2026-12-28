import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { watch } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PluginOperationError, type PluginOperationResult } from '@t3tools/contracts';
import { decodeFeaturePluginSelection } from '@t3tools/plugin-api/feature-release';
import * as Cause from 'effect/Cause';
import * as Exit from 'effect/Exit';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Schema from 'effect/Schema';
import { ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { readImpact } from '../../src/impact.ts';
import { fixtureHost, serverImports, useTemporaryWorkerStages } from '../fixtureHost.mjs';
import { installedTest } from '../installedRestart.mjs';

const test = installedTest(import.meta.filename);
const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
const pluginId = 'tracedecay/workspace';
const projectId = 'installed-lifecycle';
const path = 'src/worker.ts';

const WorkerStatus = Schema.Struct({
  projectId: Schema.String, workerId: Schema.String, status: Schema.String,
  generation: Schema.String,
});

function nativeWorker(workers: { statuses(): unknown }) {
  const entries = Schema.decodeUnknownSync(Schema.Array(WorkerStatus))(workers.statuses()).filter(row => row.projectId === projectId && row.workerId === 'project');
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.ok(entry);
  assert.equal(entry.status, 'running');
  return entry;
}

const Record = Schema.Struct({
  kind: Schema.String, pid: Schema.Number, elapsedMs: Schema.Number,
  overlapRejected: Schema.optionalKey(Schema.Boolean), filename: Schema.optionalKey(Schema.String),
  canceled: Schema.optionalKey(Schema.Boolean), addonPresent: Schema.optionalKey(Schema.Boolean),
});
const decodeRecord = Schema.decodeUnknownSync(Record);

async function records(file: string) {
  return (await readFile(file, 'utf8')).trim().split('\n').filter(Boolean).map(line => decodeRecord(JSON.parse(line)));
}

function waitForStart(file: string, signal: AbortSignal) {
  return new Promise<typeof Record.Type>((resolve, reject) => {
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
function observeNative(file: string, load: NodeJS.Require) {
  type Native = {
    index(files: readonly { source: string }[], ...args: unknown[]): Promise<unknown>;
    facts(): unknown;
    cancel(): unknown;
    close(): unknown;
  };
  type LoadedModule = { exports: { CodeEngine?: { prototype: Native } } };
  type Extension = (module: LoadedModule, filename: string) => void;
  const { appendFileSync, existsSync } = load('node:fs');
  const Module: { _extensions: { '.node': Extension } } = load('node:module');
  const original = Module._extensions['.node'];
  const log = (kind: string, fields: object = {}) => appendFileSync(file, JSON.stringify({
    kind, pid: process.pid, elapsedMs: performance.now(), ...fields,
  }) + '\n');
  Module._extensions['.node'] = function (module, filename) {
    original(module, filename);
    const methods = module.exports.CodeEngine?.prototype;
    if (!methods || !filename.endsWith('/engine.node')) return;
    const { index, cancel, close } = methods;
    const observed = new WeakSet();
    methods.index = function (this: Native, files, ...args) {
      const work = index.call(this, files, ...args);
      if (!files.some(file => file.source.includes('nativeLifecycleProbe'))) return work;
      observed.add(this);
      let overlapRejected = false;
      try { this.facts(); } catch (error) { overlapRejected = error instanceof Error && /in-flight job/.test(error.message); }
      log('index-start', { overlapRejected, filename });
      return work.then(result => { log('index-completed'); return result; }, error => {
        const message = error instanceof Error ? error.message : String(error);
        log(/cancel/i.test(message) ? 'index-canceled' : 'index-failed', { error: message });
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
}, async (t, { root, previous: observations }) => {
  assert.ok(store);
  const readJson = async (name: string): Promise<unknown> => JSON.parse(await readFile(join(store, name), 'utf8'));
  const selection = Schema.decodeUnknownSync(Schema.Struct({
    environment: Schema.Struct({ T3CODE_FEATURE_PLUGINS: Schema.String }),
  }))(await readJson('selection.json'));
  const selected = decodeFeaturePluginSelection(JSON.parse(selection.environment.T3CODE_FEATURE_PLUGINS)).plugins
    .find(row => row.release.pluginId === pluginId);
  assert.ok(selected);
  const { release } = selected;
  const install = Schema.decodeUnknownSync(Schema.Struct({
    plugins: Schema.Array(Schema.Struct({ pluginId: Schema.String, inventorySha256: Schema.String })),
  }))(await readJson('lock.json'));
  const lock = install.plugins.find(row => row.pluginId === pluginId);
  assert.ok(lock);
  const saved = observations == null ? undefined : Schema.decodeUnknownSync(Schema.Struct({
    activation: Schema.String, worker: Schema.String, digest: Schema.String,
  }))(observations);
  const host = await fixtureHost(t, projectId, release, root);
  if (!saved) await useTemporaryWorkerStages(host.cacheRoot);
  const scope = { environmentId: host.environmentId, projectId, threadId: 'lifecycle' };
  const stageParent = join(root, 'staging');
  const { workerStagingRootName } = await serverImports().load('plugins/FeatureWorkerStaging');
  const stageRoot = join(stageParent, workerStagingRootName);
  const originalTmp = process.env.TMPDIR;
  process.env.TMPDIR = stageParent;
  t.onTestFinished(() => {
    if (originalTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmp;
  });

  let sequence = 0;
  type Runtime = {
    catalog: readonly { generation: string }[];
    invoke(input: object, principal: unknown): Effect.Effect<PluginOperationResult, PluginOperationError>;
  };
  const invoke = <A>(runtime: Runtime, operationId: string, input: object, is: (value: unknown) => value is A,
    generation = runtime.catalog[0]?.generation) => {
    assert.ok(generation);
    return runtime.invoke({ pluginId, releaseId: release.releaseId, hostApiVersion: release.hostApiVersion,
      generation, operationId, operationVersion: '1', requestId: 'lifecycle-' + ++sequence,
      scope, input, deadlineMs: 30_000,
    }, host.principal).pipe(Effect.map(({ value }) => {
      assert.ok(is(value));
      return value;
    }));
  };
  const isCodeQuery = Schema.is(ProjectCodeQueryResult);
  const isImpact = Schema.is(readImpact.output);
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
      assert.equal((yield* invoke(reloaded, 'code-query', query, isCodeQuery, saved.activation).pipe(Effect.flip)).code, 'incompatible');
      const report = yield* invoke(reloaded, 'impact', { path }, isImpact);
      assert.equal(report.analysis.state, 'ready');
      assert.notEqual(report.analysis.digest, saved.digest);
      assert.equal(report.projectRevision, 1);
      assert.equal(report.decisions[0]?.note, note);
      assert.equal(report.decisions[0]?.source, 'changed');
      assert.equal((yield* invoke(reloaded, 'code-query', query, isCodeQuery)).nodes[0]?.name, 'run');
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
  await writeFile(preload, '(' + observeNative.toString() + ')(' + JSON.stringify(file) + ', require);');
  const executable = process.execPath;
  const wrapper = join(root, 'node');
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(wrapper, '#!/bin/sh\nexec ' + quote(executable) + ' --require ' + quote(preload) + ' "$@"\n', { mode: 0o700 });
  process.execPath = wrapper;
  t.onTestFinished(() => { process.execPath = executable; });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: host.workspaceRoot,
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
    const before = (yield* invoke(previous, 'impact', { path }, isImpact)).analysis;
    assert.equal(before.state, 'ready');
    assert.equal((yield* invoke(previous, 'code-query', query, isCodeQuery)).nodes[0]?.name, 'run');
    const entry = nativeWorker(workers);
    assert.equal((yield* Effect.promise(() => readdir(stageRoot))).length, 1);
    const remember = release.domains?.find(domain => domain.localId === 'knowledge')?.commands.find(command => command.localId === 'remember');
    assert.ok(remember);
    yield* (yield* host.Domain.DomainCommit).execute({
      pluginId, releaseId: release.releaseId, hostApiVersion: release.hostApiVersion, scope,
      generation: previous.catalog[0].generation, domainId: 'knowledge', commandName: 'remember',
      commandVersion: remember.version, commandId: 'lifecycle-remember', requestId: 'lifecycle-save',
      input: { path, note, digest: before.digest, worktree: before.worktree, projectRevision: 0 },
    }, host.principal);
    yield* Effect.promise(() => writeFile(join(host.workspaceRoot, path), large));
    const pending = yield* invoke(previous, 'code-query', query, isCodeQuery).pipe(Effect.exit, Effect.forkDetach);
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
  const [start, cancel, end, close] = original;
  assert.ok(start && cancel && end && close && started.filename);
  assert.equal(cancel.canceled, true);
  assert.equal(cancel.addonPresent, true);
  await assert.rejects(readFile(started.filename), { code: 'ENOENT' });
  const indexing: Fiber.Fiber<Exit.Exit<typeof ProjectCodeQueryResult.Type, PluginOperationError>> = pending;
  const result = await Effect.runPromise(Fiber.join(indexing));
  assert.equal(result._tag, 'Failure');
  assert.ok(result.cause.reasons.some(reason => Cause.isFailReason(reason) && reason.error.code === 'unavailable'), String(result.cause));
  console.log('native cancel', JSON.stringify(original));
  if (process.env.TD_PARITY_BENCH === '1') {
    console.log('lifecycle timings ' + JSON.stringify({ hostFinalizationMs,
      startToCancelMs: cancel.elapsedMs - start.elapsedMs,
      cancelToCloseMs: close.elapsedMs - cancel.elapsedMs,
      cancelToNativeRejectionMs: end.elapsedMs - cancel.elapsedMs }));
  }

  await host.run(Effect.gen(function* () {
    const disabled = yield* host.Runtime.FeatureRuntime;
    const workers = yield* host.Workers.FeatureProjectWorkers;
    assert.equal(disabled.catalog[0].available, false);
    assert.deepEqual(workers.statuses(), []);
    assert.equal((yield* invoke(previous, 'code-query', query, isCodeQuery).pipe(Effect.flip)).code, 'unavailable');
    assert.equal((yield* invoke(disabled, 'code-query', query, isCodeQuery, previous.catalog[0].generation).pipe(Effect.flip)).code, 'unavailable');
  }), host.disabled);

  return { activation: previous.catalog[0].generation, worker: generation, digest: before.digest };
});
