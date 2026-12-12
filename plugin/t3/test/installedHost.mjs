import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { fixtureHost, serverImports } from './fixtureHost.mjs';

test('T3 selects and activates packaged Node, web and worker artifacts without a development origin',
  { timeout: 60000 }, async t => {
    const projectId = 'installed-project';
    const threadId = 'installed-thread';
    const root = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
    const selection = JSON.parse(await readFile(join(root, 'selection.json'), 'utf8'));
    const { release } = JSON.parse(selection.environment.T3CODE_FEATURE_PLUGINS).plugins[0];
    const manifest = JSON.parse(await readFile(join(root, '..', 'public', release.artifacts.web.entry), 'utf8'));
    assert.ok(manifest.exposes.some(entry => entry.path === './ui'));
    const { run, createProject, threadCreated, infrastructure, Sink, Runtime, environmentId, inspectImpact,
      workspaceRoot } = await fixtureHost(t, projectId, release);
    const { load } = serverImports();
    const { MemoryPolicy, rankBatch } = await load('project/knowledge/MemoryPolicy');
    const { ProjectCodeWorker } = await load('project/knowledge/ProjectCodeWorker');
    const scope = { projectId, threadId, environmentId };
    const git = (...args) => execFileSync('git', args, { cwd: workspaceRoot,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    git('init', '-q');
    const path = 'src/library.ts';
    await writeFile(join(workspaceRoot, path), 'export function checkout() { return true; }');
    await run(Effect.gen(function* () {
      yield* createProject;
      yield* (yield* Sink.EventSinkV2).write({ events: [threadCreated(scope)] });
    }), infrastructure);
    await run(Effect.gen(function* () {
      const runtime = yield* Runtime.FeatureRuntime;
      assert.equal(runtime.catalog[0]?.available, true);
      const worker = yield* ProjectCodeWorker;
      const result = yield* worker.query(projectId, null, { operation: 'symbols', filePath: path });
      assert.ok(result.nodes.some(row => row.name === 'checkout'));
      assert.equal((yield* inspectImpact(scope, { path })).analysis.state, 'ready');
      const memory = yield* MemoryPolicy;
      assert.deepEqual(yield* memory.plan(projectId, 'installed-command',
        { operation: 'recall', candidates: [] }), []);
      const [score] = yield* rankBatch(memory, projectId, {
        query: 'cache', tokens: ['cache'], now: 1000, candidates: [
          { content: 'cache', entities: ['cache'], trust: 1, updatedAt: 1000,
            retrievalCount: 0, fts: 1, jaccard: 1 },
        ],
      });
      assert.ok(score.scoreMillionths > 0);
      assert.equal(score.decay, 1);
      // The ranking call shares a worker with code queries.
      const repeated = yield* worker.query(projectId, null, { operation: 'symbols', filePath: path });
      assert.deepEqual(repeated.nodes, result.nodes);
    }));
  });
