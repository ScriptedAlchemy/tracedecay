import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { createReader } from '../engine.mjs';

const addon = resolve(import.meta.dirname, '../../../bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node');

test('compare the fork and native static evidence before and after the same saved edit',
  { skip: !process.env.T3_ROOT || !existsSync(addon), timeout: 60000 }, async t => {
    const app = resolve(process.env.T3_ROOT, 'apps/server');
    const load = name => import(pathToFileURL(join(app, 'src', name + '.ts')));
    const require = createRequire(join(app, 'package.json'));
    const NodeServices = await import(pathToFileURL(require.resolve('@effect/platform-node/NodeServices')));
    const Intelligence = await load('project/knowledge/CodeIntelligence');
    const { ProjectCodeWorker } = await load('project/knowledge/ProjectCodeWorker');
    const { WorkspacePaths } = await load('workspace/WorkspacePaths');
    const { WorkspaceEntries } = await load('workspace/WorkspaceEntries');
    const { VcsDriver } = await load('vcs/VcsDriver');
    const { ProjectStoreV2 } = await load('orchestration-v2/ProjectStore');
    const { ProjectionStoreV2 } = await load('orchestration-v2/ProjectionStore');
    const config = await load('config');
    const settings = await load('serverSettings');
    const projectId = 'compare';
    const root = await mkdtemp(join(tmpdir(), 'td-comparison-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, {
      cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    }).trim();
    const path = 'src/defs.ts';
    const paths = [path, 'src/use.ts', 'src/defs.test.ts'];
    await mkdir(join(root, 'src'));
    const edit = version => writeFile(join(root, path), 'export function greet() { return ' + version + '; }\n');
    await edit(1);
    await writeFile(join(root, paths[1]), 'import { greet } from "./defs";\nexport function caller() { return greet(); }\n');
    await writeFile(join(root, paths[2]), 'import { caller } from "./use";\nexport function checksCaller() { return caller(); }\n');
    git('init', '-q');
    git('add', 'src');
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    const head = git('rev-parse', 'HEAD');
    const reader = createReader({ workspaceRoot: root, projectId }, addon);
    t.after(() => reader.close());

    const dependencies = Layer.mergeAll(
      Layer.succeed(ProjectCodeWorker, null),
      Layer.mock(ProjectStoreV2)({ get: () => Effect.succeedSome({ projectId, workspaceRoot: root, deletedAt: null }) }),
      Layer.mock(ProjectionStoreV2)({}),
      Layer.mock(WorkspacePaths)({
        normalizeWorkspaceRoot: path => Effect.succeed(path),
        resolveRelativePathWithinRoot: ({ relativePath }) => Effect.succeed({ relativePath, absolutePath: join(root, relativePath) }),
      }),
      Layer.mock(WorkspaceEntries)({ refresh: () => Effect.void }),
      Layer.mock(VcsDriver)({
        checkpoints: {}, isInsideWorkTree: () => Effect.succeed(true),
        listWorkspaceFiles: () => Effect.succeed({ paths, truncated: false }),
      }),
      settings.layerTest({ autoCodeIndexEnabled: true }),
      config.layerTest(app, { prefix: 'td-fork-comparison-' }),
    );

    const results = await Effect.runPromise(Effect.gen(function* () {
      const fork = yield* Intelligence.CodeIntelligence;
      const probe = Effect.gen(function* () {
        const start = performance.now();
        yield* fork.refresh({ projectId });
        const affected = yield* fork.query({ projectId, query: {
          operation: 'affected', filePath: path, lineRanges: [{ start: 1, end: 1 }],
        } });
        const mid = performance.now();
        const native = yield* Effect.promise(() => reader.query(null, { path, symbol: 'greet' }));
        const finish = performance.now();
        const name = id => affected.nodes.find(node => node.id === id)?.name;
        const group = affected.symbolGroups?.find(row => name(row.symbol) === 'greet');
        assert.equal(native.head, head);
        assert.equal(affected.index.indexedCommit, head);
        assert.equal(native.selection, 'symbol');
        assert.ok(group);
        const digest = affected.sourceDigests.find(row => row.path === path);
        assert.equal(digest.verified, true);
        assert.equal(digest.digest, native.digest);
        assert.ok(group.callers.map(name).includes('caller'));
        assert.deepEqual(native.callers.map(row => row.name), ['caller']);
        assert.deepEqual(group.tests.map(name), ['checksCaller']);
        assert.deepEqual(native.tests.map(row => row.name), ['checksCaller']);
        t.diagnostic(JSON.stringify({
          fork: { generation: affected.index.generation, coverage: affected.coverage.state,
            ms: Math.round(mid - start), digest, callers: group.callers.map(name), tests: group.tests.map(name) },
          native: { generation: native.generation, ms: Math.round(finish - mid), digest: native.digest,
            coverage: native.coverage, callers: native.callers.map(row => row.name), tests: native.tests.map(row => row.name) },
        }));
        return { native, fork: affected.index.generation };
      });
      const before = yield* probe;
      yield* Effect.promise(() => edit(2));
      return [before, yield* probe];
    }).pipe(Effect.provide(Intelligence.layer.pipe(Layer.provide(dependencies))), Effect.provide(NodeServices.layer), Effect.scoped));
    assert.notEqual(results[0].fork, results[1].fork);
    assert.notEqual(results[0].native.digest, results[1].native.digest);
    assert.notEqual(results[0].native.generation, results[1].native.generation);
  });
