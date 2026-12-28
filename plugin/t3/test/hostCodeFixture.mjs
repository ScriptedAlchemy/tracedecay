import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import { identity } from '../src/schema.ts';
import { fixtureHost } from './fixtureHost.mjs';

const definition = 'export function greet() {\n  return "hello";\n}\nexport function separate() {}\n';
const caller = 'import { greet } from "./defs";\nexport function caller() { return greet(); }\n';
const reaching = 'import { caller } from "./use";\nexport function reaches() { caller(); }\n';
export const symbol = { name: 'greet', filePath: 'src/defs.ts' };
const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

export async function installedRelease(store) {
  const { environment } = JSON.parse(await readFile(join(store, 'selection.json'), 'utf8'));
  const { release } = JSON.parse(environment.T3CODE_FEATURE_PLUGINS).plugins.find(row => row.release.pluginId === identity.pluginId);
  assert.equal(release.releaseId, identity.releaseId);
  return release;
}

export async function installedHostCode(t, restart, observeCheckoutReads) {
  const release = await installedRelease(process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE);
  return hostCode(t, undefined, false, release, restart, observeCheckoutReads);
}

export async function hostCode(t, existingRoot, alias = false, packaged, restart, observeCheckoutReads) {
  const projectId = 'host-code';
  const host = await fixtureHost(t, projectId, packaged, restart?.root, undefined, observeCheckoutReads);
  const scratch = await realpath(restart?.root ?? await mkdtemp(join(tmpdir(), 'tracedecay-host-code-')));
  if (!restart) t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim();
  // An existing checkout is only ever read. Disposable fixtures are written for every other test.
  const workspaceRoot = existingRoot ?? join(scratch, alias ? 'alias' : 'repo');
  if (alias) {
    const actual = join(scratch, 'repo');
    await mkdir(actual);
    await symlink(actual, workspaceRoot, 'dir');
  }
  let head;
  let edit;
  if (restart?.phase) {
    head = git(workspaceRoot, 'rev-parse', 'HEAD');
  } else if (existingRoot === undefined) {
    await mkdir(join(workspaceRoot, 'src'), { recursive: true });
    edit = version => writeFile(join(workspaceRoot, symbol.filePath),
      definition.replace('"hello"', JSON.stringify(version)));
    await edit('hello');
    await writeFile(join(workspaceRoot, 'src/use.ts'), caller);
    await writeFile(join(workspaceRoot, 'src/reach.test.ts'), reaching);
    git(workspaceRoot, 'init', '-q', '-b', 'main');
    git(workspaceRoot, 'add', '.');
    git(workspaceRoot, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
      'commit', '-qm', 'start');
    head = git(workspaceRoot, 'rev-parse', 'HEAD');
  }
  const scope = { environmentId: host.environmentId, projectId, threadId: 'main-thread' };
  const createThread = (threadScope, metadata) => Effect.gen(function* () {
    yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated(threadScope, metadata)] });
  });
  if (!restart?.phase) await host.run(Effect.gen(function* () {
    yield* host.createProjectAt(projectId, workspaceRoot);
    yield* createThread(scope);
  }), host.infrastructure);

  let requests = 0;
  const query = (input, options = {}) => Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    if (!options.generation) assert.equal(runtime.catalog[0]?.available, true, 'TraceDecay failed to activate');
    const result = yield* runtime.invoke({
      ...identity, generation: options.generation ?? runtime.catalog[0].generation,
      operationId: 'code-query', operationVersion: '1', requestId: 'code-' + ++requests,
      scope: options.scope ?? scope, input, deadlineMs: 30000,
    }, options.principal ?? host.principal);
    return result.value;
  });
  const workerRunning = Effect.gen(function* () {
    const workers = yield* host.Workers.FeatureProjectWorkers;
    const running = workers.statuses().filter(row =>
      row.projectId === projectId && row.workerId === 'project' && row.status === 'running');
    assert.equal(running.length, 1);
    return running[0];
  });
  return { projectId, host, workspaceRoot, head, edit, git, scratch, scope, query, createThread, workerRunning };
}
