import { rs } from '@rstest/core';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthOrchestrationReadScope, OrchestrationV2DomainEvent, OrchestrationV2ThreadProjectionJson } from '@t3tools/contracts';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { installDistribution } from '../distribution.ts';
import { packageRelease } from '../package.ts';
import { fixtureHost, workspaceFiles } from './fixtureHost.mjs';

const path = 'src/library.ts';
const library = `export class Writer {
  run() { return "write"; }
}

export class Reader {
  run() { return "read"; }
}
`;
// Each cross-file import also carries one call.
const imports = [['app/index.ts', 'src/consumer.ts'], ['src/consumer.ts', path]];
const planted = { paths: [path, 'src/consumer.ts', 'app/index.ts'], links: imports, calls: imports };
const sha256 = text => createHash('sha256').update(text).digest('hex');

/** Builds the events of one running turn in a thread. */
function turn(threadId, name) {
  const runId = name + '-run';
  const rootNodeId = name + '-turn';
  const start = DateTime.makeUnsafe('2026-12-12T08:00:00Z');
  const next = DateTime.add(start, { seconds: 5 });
  const decode = Schema.decodeUnknownSync(OrchestrationV2DomainEvent);
  let sequence = 0;
  const event = (type, payload, occurredAt) => decode({
    id: name + '-event-' + ++sequence, threadId, runId, type, payload, occurredAt,
  });
  const node = (id, parentNodeId, kind, status, startedAt, completedAt = null, runtimeRequestId = null) => event('node.updated', {
    id, threadId, runId, rootNodeId, parentNodeId, kind, status, countsForRun: true,
    providerThreadId: null, providerTurnId: null, nativeItemRef: null,
    runtimeRequestId,
    checkpointScopeId: null, startedAt, completedAt,
  }, completedAt ?? startedAt);
  const began = [
    event('run.created', {
      id: runId, threadId, ordinal: 1, providerInstanceId: 'codex',
      modelSelection: { instanceId: 'codex', model: 'default' },
      providerThreadId: null, userMessageId: name + '-question', rootNodeId, activeAttemptId: null,
      status: 'running', requestedAt: start, startedAt: start, completedAt: null,
      checkpointId: null, contextHandoffId: null,
    }, start),
    node(rootNodeId, null, 'root_turn', 'running', start),
  ];
  const item = (id, owner, ordinal, status, startedAt, details) => {
    const nodeId = 'node-' + id;
    const completedAt = status === 'completed' ? next : null;
    const kind = details.type === 'approval_request' ? details.type : 'tool_call';
    return [
      node(nodeId, owner, kind, status, startedAt, completedAt, details.requestId),
      event('turn-item.updated', {
        id, threadId, runId, nodeId, providerThreadId: null, providerTurnId: null, nativeItemRef: null,
        parentItemId: null, ordinal, title: null, status, startedAt, completedAt,
        updatedAt: completedAt ?? startedAt, ...details,
      }, completedAt ?? startedAt),
    ];
  };
  const edit = (id, ordinal, path) => item(id, rootNodeId, ordinal, 'running', next, {
    type: 'file_change', fileName: path, changes: [{ operation: 'update', path }],
  });
  return { runId, rootNodeId, start, next, event, node, item, edit, began };
}

/** A thread at work on one file. */
export function editing(threadId, path) {
  const { began, edit } = turn(threadId, threadId);
  return [...began, ...edit(threadId + '-edit', 1, path)];
}

/** What the reviewer's request says. Its card shows this and no identifier. */
export const asks = 'Check the library changes';
function activity(threadId, requestId) {
  const { runId, rootNodeId, start, next, event, node, item, edit, began } = turn(threadId, 'library');
  const delegate = (id, parentNodeId, title, status, at) => [
    node(id, parentNodeId, 'subagent', status, at),
    event('subagent.updated', {
      id, threadId, runId, parentNodeId, origin: 'provider_native', createdBy: 'agent',
      driver: 'codex', providerInstanceId: 'codex', providerThreadId: null, childThreadId: null,
      nativeTaskRef: null, title, prompt: 'Check the library', model: null,
      status, result: null, startedAt: at, completedAt: null, updatedAt: at,
    }, at),
  ];
  const approval = (id, owner, ordinal, requestId, reason) => [
    ...item(id, owner, ordinal, 'waiting', next, {
      type: 'approval_request', requestId, requestKind: 'command', reason,
    }),
    event('runtime-request.updated', {
      id: requestId, nodeId: 'node-' + id, providerTurnId: null, nativeRequestRef: null,
      kind: 'command', status: 'pending', createdAt: next, resolvedAt: null,
      responseCapability: { type: 'live', providerSessionId: 'fixture-session' },
    }, next),
  ];
  const search = { type: 'file_search', pattern: 'Reader' };
  return {
    initial: [
      ...began,
      ...delegate('tester', rootNodeId, 'Tester', 'running', start),
      ...item('search', rootNodeId, 1, 'running', start, search),
    ],
    advanced: [
      ...item('search', rootNodeId, 1, 'completed', start, { ...search, results: [{ fileName: path }] }),
      ...edit('edit', 2, path),
      ...item('test', 'tester', 3, 'running', next, { type: 'command_execution', input: 'node --test' }),
      ...delegate('reviewer', 'tester', 'Reviewer', 'waiting', next),
      ...approval('build', rootNodeId, 4, 'build-first', 'Check the build'),
      ...approval('review', 'reviewer', 5, requestId, asks),
    ],
  };
}

export async function withVillageHost(t, visit, { links = {}, claimLinkedWorktree = false } = {}) {
  const { T3_ROOT, TD_BUILD_DIST } = process.env;
  assert.ok(T3_ROOT && TD_BUILD_DIST, 'Set T3_ROOT and TD_BUILD_DIST to the paired host and native build');
  const root = await mkdtemp(join(tmpdir(), 'td-journey-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'release');
  const destination = join(root, 'installed');
  const { companion } = await packageRelease(T3_ROOT, directory, { dist: TD_BUILD_DIST });
  await installDistribution(T3_ROOT, destination, { directory, pin: companion.sha256 });
  await rm(directory, { recursive: true });
  console.log('Installed native distribution with verified companion', companion.sha256);
  const store = join(destination, 'plugin-artifacts');
  for (const [key, value] of Object.entries({
    T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE: store, TD_QUALIFY_SHA256: companion.sha256,
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.onTestFinished(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const { environment } = JSON.parse(await readFile(join(store, 'selection.json'), 'utf8'));
  const { plugins } = JSON.parse(environment.T3CODE_FEATURE_PLUGINS);
  const { release } = plugins.find(row => row.enabled && row.release.pluginId === 'tracedecay/workspace');
  const { pluginId, releaseId, hostApiVersion } = release;
  const lock = JSON.parse(await readFile(join(store, 'lock.json'), 'utf8'));
  const { inventorySha256 } = lock.plugins.find(row => row.pluginId === pluginId);
  assert.equal(release.artifacts.web.entry, '/federation/installed/' + inventorySha256 + '/web/mf-manifest.json');
  console.log('Installed web inventory ' + inventorySha256);
  const projectId = 'library';
  const threadId = 'lead';
  const host = await fixtureHost(t, projectId, release);
  const files = await workspaceFiles();
  const { environmentId, workspaceRoot } = host;
  const otherRoot = join(workspaceRoot, '..', 'other');
  // T3 withholds a worktree claimed by another project from this one, and reads verified source in it.
  const otherProjectRoot = claimLinkedWorktree ? otherRoot : join(workspaceRoot, '..', 'other-project');
  if (!claimLinkedWorktree) await mkdir(otherProjectRoot);
  const scope = { environmentId, projectId, threadId };
  const request = { kind: 'runtime-request', environmentId, threadId, requestId: 'library-review' };
  const events = activity(threadId, request.requestId);
  const git = (...args) => execFileSync('git', args, {
    cwd: workspaceRoot, encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trimEnd();
  git('init', '-qb', 'main', '--template=');
  await writeFile(join(workspaceRoot, path), library);
  await writeFile(join(workspaceRoot, 'src/consumer.ts'),
    'import { Reader } from "./library";\nexport function read() { return new Reader().run(); }\n');
  await mkdir(join(workspaceRoot, 'app'));
  await writeFile(join(workspaceRoot, 'app/index.ts'),
    'import { read } from "../src/consumer";\nexport function check() { return read(); }\n');
  git('add', 'src', 'app');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Library fixture');
  git('worktree', 'add', '-q', '--detach', otherRoot, 'HEAD');
  const gitPath = (checkout, option) => git('-C', checkout, 'rev-parse', '--path-format=absolute', option);
  assert.equal(gitPath(otherRoot, '--git-common-dir'), gitPath(workspaceRoot, '--git-common-dir'));
  assert.notEqual(gitPath(otherRoot, '--show-toplevel'), gitPath(workspaceRoot, '--show-toplevel'));
  for (const file of planted.paths) {
    assert.deepEqual(await readFile(join(otherRoot, file)), await readFile(join(workspaceRoot, file)), file);
  }
  const target = {
    path, revision: git('rev-parse', 'HEAD'), line: 6, name: 'run', qualifiedName: path + '::Reader::run', sha256: sha256(library), checkoutDigest: sha256(workspaceRoot),
  };

  return host.run(Effect.gen(function* () {
    const source = yield* files.WorkspaceFileSystem;
    const sink = yield* host.Sink.EventSinkV2;
    yield* host.createProject;
    yield* host.createProjectAt('other', otherProjectRoot);
    yield* sink.write({ events: [host.threadCreated(scope, { title: 'Lead', ...links }), ...events.initial] });
    const runtime = yield* host.Runtime.FeatureRuntime;
    const active = runtime.catalog.find(row => row.pluginId === pluginId);
    assert.equal(active?.available, true);
    assert.equal(active.releaseId, releaseId);
    assert.equal(active.hostApiVersion, hostApiVersion);
    const checkout = {
      pluginId, releaseId, hostApiVersion, generation: active.generation, operationId: 'checkout-map',
      operationVersion: '1', scope, input: { directory: '', offset: 0, branches: false },
    };
    const mismatch = yield* runtime.invoke({
      ...checkout, requestId: 'other-project', scope: { ...scope, projectId: 'other' },
    }, host.principal).pipe(Effect.flip);
    assert.equal(mismatch.code, 'invalid-scope');
    const denied = yield* runtime.invoke({ ...checkout, requestId: 'denied' },
      { sessionId: 'viewer', scopes: [AuthOrchestrationReadScope] }).pipe(Effect.flip);
    assert.equal(denied.code, 'plugin-error');
    assert.deepEqual(denied.pluginError, { state: 'forbidden' });
    const projection = yield* host.Projection.ProjectionStoreV2;
    const execute = Effect.runPromiseWith(yield* Effect.context());
    let reads = 0;
    const read = async (localId, input, project = projectId, principal = host.principal) => {
      const operation = release.operations.find(row => row.localId === localId);
      assert.equal(operation?.access, 'read', localId);
      const result = await execute(runtime.invoke({
        pluginId, releaseId, hostApiVersion, generation: active.generation,
        operationId: localId, operationVersion: operation.version, requestId: 'village-' + ++reads,
        scope: operation.scope === 'project' ? { type: 'project', environmentId, projectId: project } : scope,
        input, deadlineMs: 30000,
      }, principal));
      return result.value;
    };
    const readProjection = async () => Schema.encodeSync(OrchestrationV2ThreadProjectionJson)(
      await execute(projection.getThreadProjection(threadId)),
    );
    const readRequest = () => execute(projection.getRuntimeRequest(threadId, request.requestId));
    const requestStatus = async () => (await readRequest())?.status;
    // The worker may read one thread for 30 seconds before it gives up, and `busy` is its answer until the first is saved.
    const waitForThreads = matches => rs.waitFor(async () => {
      const { outcome } = await execute(host.readRoster());
      assert.equal(outcome.status, 'complete');
      assert.ok(matches(outcome.threads));
    }, { timeout: 60_000 });
    const waitForRoster = matches => waitForThreads(threads => threads.some(matches));
    const advance = async () => {
      await execute(sink.write({ events: events.advanced }));
      await waitForRoster(row => row.requests.some(entry => entry.owner.requestId === request.requestId));
    };
    const addNeighbour = async (id, title) => {
      await execute(sink.write({ events: [host.threadCreated({ projectId, threadId: id }, { title })] }));
      await waitForRoster(row => row.threadId === id && row.actors.some(actor => actor.name === title));
    };
    const renameNeighbour = async (id, title) => {
      const thread = await execute(projection.getThread(id));
      await execute(sink.write({ events: [{
        id: 'neighbour-renamed', type: 'thread.metadata-updated', threadId: id,
        occurredAt: DateTime.makeUnsafe('2026-12-12T08:00:15Z'),
        payload: { ...thread, title },
      }] }));
      await waitForRoster(row => row.threadId === id && row.actors.some(actor => actor.name === title));
    };
    const archiveNeighbour = async id => {
      const thread = await execute(projection.getThread(id));
      const archivedAt = DateTime.makeUnsafe('2026-12-12T08:00:20Z');
      await execute(sink.write({ events: [{
        id: 'neighbour-archived', type: 'thread.archived', threadId: id, occurredAt: archivedAt,
        payload: { ...thread, archivedAt },
      }] }));
      await waitForThreads(threads => threads.every(row => row.threadId !== id));
    };
    const moveToLinkedWorktree = async () => {
      const thread = await execute(projection.getThread(threadId));
      await execute(sink.write({ events: [{
        id: 'library-moved', type: 'thread.metadata-updated', threadId,
        occurredAt: DateTime.makeUnsafe('2026-12-12T08:00:15Z'),
        payload: { ...thread, worktreePath: otherRoot },
      }] }));
      const moved = await readProjection();
      assert.equal(moved.thread.worktreePath, otherRoot);
      return moved;
    };
    const expire = async () => {
      const resolvedAt = DateTime.makeUnsafe('2026-12-12T08:00:10Z');
      const expired = Schema.decodeUnknownSync(OrchestrationV2DomainEvent)({
        id: 'library-expired', type: 'runtime-request.updated', threadId, runId: 'library-run', occurredAt: resolvedAt,
        payload: { ...await readRequest(), status: 'expired', resolvedAt },
      });
      await execute(sink.write({ events: [expired] }));
      await waitForRoster(row => row.requests.length === 1 && row.requests[0].owner.requestId === 'build-first');
    };
    return yield* Effect.promise(async () => {
      await waitForRoster(row => row.operations.some(entry => entry.kind === 'file_search'));
      const { analysis } = await read('impact', { path, symbol: target.qualifiedName });
      assert.equal(analysis.state, 'ready');
      assert.equal(analysis.digest, target.sha256);
      assert.equal(analysis.worktree, target.checkoutDigest);
      assert.equal(analysis.selection, 'symbol');
      assert.deepEqual(analysis.symbols, [{ path, line: target.line, name: target.name, sha256: target.sha256 }]);
      return visit({
        scope, workspaceRoot, otherRoot, otherProjectRoot, destination, release, entry: active, read, advance, expire,
        writeActivity: events => execute(sink.write({ events })),
        addNeighbour, renameNeighbour, archiveNeighbour,
        target, planted, request, requestStatus, readProjection, moveToLinkedWorktree, permissions: host.principal.scopes,
        readFileAt: input => execute(source.readFile(input)),
        membership: ids => execute(projection.getThreadLinkMetadata(ids)),
      });
    });
  }).pipe(Effect.provide(files.layer)));
}
