import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import { currentFixtureHost } from './fixtureHost.mjs';
import { installedTest } from './installedRestart.mjs';

const test = installedTest(import.meta.filename);
const path = 'src/shared.ts';
// Both projects use the same path, so only the project can tell their symbols apart.
const projects = [{ projectId: 'project-one', name: 'checkout' }, { projectId: 'project-two', name: 'refund' }];
const source = name => 'export function ' + name + '() { return 1; }\n';
const git = (cwd, ...args) => execFileSync('git', args, { cwd,
  env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });

test('two projects share one installed companion and keep separate workers across a restart', {
  skip: (!process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE || !process.env.T3_ROOT)
    && 'Requires an installed TraceDecay distribution and T3_ROOT.',
  phases: 2, timeout: 60_000,
}, async (t, { root, phase, previous }) => {
  const host = await currentFixtureHost(t, projects[0].projectId, root);
  const base = await realpath(root);
  const rows = projects.map(project => ({ ...project, directory: join(base, project.projectId),
    scope: { environmentId: host.environmentId, projectId: project.projectId, threadId: project.projectId + '-thread' } }));
  if (phase === 0) {
    for (const { directory, name } of rows) {
      await mkdir(join(directory, 'src'), { recursive: true });
      await writeFile(join(directory, path), source(name));
      git(directory, 'init', '-qb', 'main', '--template=');
      git(directory, 'add', '.');
      git(directory, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
    }
    await host.run(Effect.gen(function* () {
      const sink = yield* host.Sink.EventSinkV2;
      for (const { projectId, directory, scope } of rows) {
        yield* host.createProjectAt(projectId, directory);
        yield* sink.write({ events: [host.threadCreated(scope)] });
      }
    }), host.infrastructure);
  } else {
    // Only the first project changes while T3 is stopped.
    rows[0].name = 'afterRestart';
    await writeFile(join(rows[0].directory, path), source(rows[0].name));
  }

  const observed = await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const [{ pluginId, releaseId, hostApiVersion, generation, available }] = runtime.catalog;
    assert.equal(available, true);
    const query = (scope, input) => runtime.invoke({
      pluginId, releaseId, hostApiVersion, generation, operationId: 'code-query', operationVersion: '1',
      requestId: [scope.projectId, input.operation, input.text ?? 'outline'].join('-'), scope, input, deadlineMs: 30_000,
    }, host.principal).pipe(Effect.map(result => result.value));
    const digests = yield* Effect.forEach(rows, ({ scope, name, directory }) => Effect.gen(function* () {
      const outline = yield* query(scope, { operation: 'symbols', filePath: path });
      assert.equal(outline.checkoutPath, directory);
      assert.deepEqual(outline.nodes.map(node => node.name), [name]);
      const digest = createHash('sha256').update(yield* Effect.promise(() => readFile(join(directory, path)))).digest('hex');
      assert.deepEqual(outline.sourceDigests.find(row => row.path === path), { path, digest, verified: true });
      return digest;
    }), { concurrency: 'unbounded' });
    for (const [index, { scope, name, directory }] of rows.entries()) {
      // An empty search must not pass as isolation, so each project first finds its own symbol.
      const own = yield* query(scope, { operation: 'search', text: name, limit: 20 });
      assert.equal(own.checkoutPath, directory);
      assert.ok(own.matches.some(match => match.symbol.name === name && match.symbol.path === path),
        'A search missed the project\'s own symbol.');
      const searched = own.sourceDigests.find(row => row.path === path);
      assert.equal(searched?.verified, true);
      assert.equal(searched.digest, digests[index]);
      const peer = rows[1 - index].name;
      const search = yield* query(scope, { operation: 'search', text: peer, limit: 20 });
      assert.equal(search.checkoutPath, directory);
      assert.ok(!search.matches.some(match => match.symbol.name === peer), 'A search returned the other project\'s symbol.');
    }
    const statuses = (yield* host.Workers.FeatureProjectWorkers).statuses();
    const workers = rows.map(({ projectId }) => {
      const running = statuses.filter(row =>
        row.projectId === projectId && row.workerId === 'project' && row.status === 'running');
      assert.equal(running.length, 1, projectId);
      return running[0].generation;
    });
    assert.notEqual(workers[0], workers[1]);
    return { digests, workers };
  }));

  const installed = await readdir(join(base, 'test-home', 'userdata', 'feature-artifacts', 'installed'));
  assert.equal(installed.length, 1, 'Both projects must use one installed inventory.');
  if (!previous) return { ...observed, installed };
  assert.deepEqual(installed, previous.installed);
  assert.notEqual(observed.digests[0], previous.digests[0]);
  assert.equal(observed.digests[1], previous.digests[1]);
  for (const worker of observed.workers) assert.ok(!previous.workers.includes(worker));
});
