import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, type TestContext } from '@rstest/core';
import type { FeatureCheckoutBytesQuery } from '@t3tools/plugin-api/feature-project-workers';
import type { Service } from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { createReader, createWorker } from '../../engine.ts';
import { places, survey } from './replies.ts';
import { HostSources, type SourceHost, type SourceQuery } from '../../src/core/hostFiles.ts';
import type { Places } from '../../src/core/survey.ts';
import { nativeAddon } from '../engineResources.mjs';
import { loadNativeEngine, type NativeEngine } from '../nativeFixture.ts';

const path = 'lib.rs';
const original = 'pub fn original() {}\n';
const restored = 'pub fn restored() {}\n';
type CheckoutFiles = {
  readCheckoutBytes: (root: string, query: FeatureCheckoutBytesQuery) => Effect.Effect<readonly { state: string }[]>;
};

async function checkout(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-restored-change-')));
  const file = join(root, path);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  git('init', '-qb', 'main', '--template=');
  await writeFile(file, original);
  git('add', path);
  git('commit', '-qm', 'Fixture');
  const head = git('rev-parse', 'HEAD');
  const environmentId = 'restored-change';
  const project = { projectId: 'restored-change', workspaceRoot: root };
  const reader = createReader(project, nativeAddon);
  t.onTestFinished(() => reader.close());
  await reader.ready;
  const listed = survey(await reader.query(null, { survey: { environmentId, directory: '', offset: 0, branches: false } }));
  assert.ok(listed.checkoutId);
  const input = { worldPlaces: { environmentId, checkoutId: listed.checkoutId, head, path, change: true } };
  return { file, input, project, reader };
}

function restoreDuringInspection(t: TestContext, file: string) {
  const prototype: NativeEngine = loadNativeEngine(nativeAddon).prototype;
  const { index } = prototype;
  t.onTestFinished(() => { prototype.index = index; });
  prototype.index = async function (files, head) {
    prototype.index = index;
    assert.deepEqual(files.map(({ path, source }) => ({ path, source })), [{ path, source: original }]);
    await writeFile(file, restored);
    return index.call(this, files, head);
  };
}

test('a standalone change is stale when the file returns during declaration inspection', async t => {
  const { file, input, reader } = await checkout(t);
  await unlink(file);
  const read = () => reader.query(null, input).then(places);
  const deleted = await read();
  assert.equal(deleted.state, 'change');
  assert.equal(deleted.after, null);

  restoreDuringInspection(t, file);
  const interrupted = await read();
  assert.equal(await readFile(file, 'utf8'), restored);
  assert.equal(interrupted.state, 'stale');

  const fresh = await read();
  assert.equal(fresh.state, 'change');
  assert.ok(fresh.after);
  assert.ok(fresh.rows.some((row: { kind: string; text: string }) => row.kind === '+' && row.text === restored.trimEnd()));
});

test.skipIf(!process.env.T3_ROOT)('T3 rechecks a missing file before publishing a change', async t => {
  const { file, input, project } = await checkout(t);
  const root = project.workspaceRoot;
  const { serverImports } = await import('../fixtureHost.mjs');
  const { load, require } = serverImports();
  const [files, paths, known, entries, config, node] = await Promise.all([
    load('workspace/WorkspaceFileSystem'), load('workspace/WorkspacePaths'), load('workspace/KnownWorkspaces'),
    load('workspace/WorkspaceEntries'), load('config'), import(pathToFileURL(require.resolve('@effect/platform-node/NodeServices')).href),
  ]);
  const workspaceFiles = files.WorkspaceFileSystem as Service<CheckoutFiles, CheckoutFiles>;
  // The worker binds the checkout before it calls the byte reader.
  const host = files.layer.pipe(Layer.provide(Layer.mergeAll(
    paths.layer, Layer.mock(known.KnownWorkspaces)({}), Layer.mock(entries.WorkspaceEntries)({}),
    config.layerTest(root, join(root, '.git', 'host')),
  )), Layer.provide(node.layer)) as Layer.Layer<CheckoutFiles, unknown>;
  const worker = createWorker(project, createRequire(import.meta.url)(nativeAddon), null);
  t.onTestFinished(() => worker.close());
  await unlink(file);
  await Effect.runPromise(Effect.gen(function* () {
    const fs = yield* workspaceFiles;
    const reads: string[] = [];
    const read = (query: SourceQuery) => fs.readCheckoutBytes(root, query as FeatureCheckoutBytesQuery).pipe(Effect.tap(rows => Effect.sync(() => {
      reads.push(...rows.map(row => row.state));
    })));
    const request = worker.read({ worktreePath: null, input }) as Effect.Effect<typeof Places.Type, unknown>;
    const query = request.pipe(Effect.provideService(HostSources, { root, read } as SourceHost));
    const deleted = yield* query;
    assert.equal(deleted.state, 'change');
    assert.equal(deleted.after, null);
    assert.deepEqual(reads.splice(0), ['missing', 'missing']);

    restoreDuringInspection(t, file);
    const interrupted = yield* query;
    assert.deepEqual(reads, ['missing', 'changed']);
    assert.equal(interrupted.state, 'stale');
  }).pipe(Effect.provide(host)));
});
