import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { after } from 'node:test';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { AuthFilesystemReadScope, AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from '@t3tools/contracts';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import { traceDecayRelease } from '../src/release.ts';
import { identity } from '../src/schema.ts';
import { readPages } from '../src/readPages.ts';

const dist = process.env.TRACEDECAY_TEST_DIST ?? resolve(import.meta.dirname, '../dist');
let server;
let manifest;
after(async () => {
  if (server?.listening) await new Promise(resolve => server.close(resolve));
});
async function serve() {
  server = createServer(async (request, response) => {
    const name = request.url.split('?')[0].slice(1);
    if (/^[\w.-]+\.(?:js|json)$/.test(name)) {
      const bytes = await readFile(join(dist, 'node', name)).catch(() => undefined);
      if (bytes) {
        response.setHeader('content-type', name.endsWith('.json') ? 'application/json' : 'text/javascript');
        response.end(bytes);
        return;
      }
    }
    response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port + '/mf-manifest.json';
}

export function serverImports() {
  const app = resolve(process.env.T3_ROOT, 'apps/server');
  const load = name => import(pathToFileURL(join(app, 'src', name + '.ts')));
  const require = createRequire(join(app, 'package.json'));
  return { load, require };
}

export async function currentFixtureHost(t, projectId, retainedRoot) {
  const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
  if (!store) return fixtureHost(t, projectId, undefined, retainedRoot);
  const { environment } = JSON.parse(await readFile(join(store, 'selection.json'), 'utf8'));
  const { plugins } = JSON.parse(environment.T3CODE_FEATURE_PLUGINS);
  const selected = plugins.find(({ release }) => release.pluginId === identity.pluginId);
  assert.equal(selected?.enabled, true);
  assert.equal(selected.release.releaseId, identity.releaseId);
  return fixtureHost(t, projectId, selected.release, retainedRoot);
}

export async function fixtureHost(t, projectId, packaged, retainedRoot, configureInfrastructure = layer => layer) {
  const { load, require } = serverImports();
  const platform = name => import(pathToFileURL(require.resolve('@effect/platform-node/' + name)));
  const NodeServices = await platform('NodeServices');
  const NodeCrypto = await platform('NodeCrypto');
  const { featureNodeShares } = await load('plugins/featureShares');
  const { loadNodePluginArtifact } = await load('plugins/nodeArtifact');
  const { ServerEnvironmentIdentity } = await load('environment/ServerEnvironment');
  const Sqlite = await load('persistence/Sqlite');
  const Projection = await load('orchestration-v2/ProjectionStore');
  const Sink = await load('orchestration-v2/EventSink');
  const { ContextCoordinator, layer: coordinator } = await load('plugins/ContextCoordinator');
  const { ContextDeliveryStore, layer: deliveries } = await load('plugins/ContextDeliveryStore');
  const { layer: registry } = await load('plugins/ContextRegistry');
  const Domain = await load('plugins/DomainCommit');
  const Runtime = await load('plugins/FeatureRuntime');
  const Resources = await load('plugins/FeatureWorkerResources');
  const Processes = await load('processRunner');
  const Workers = await load('plugins/FeatureProjectWorkers');
  const Evidence = await load('plugins/FeatureEvidenceHost');
  const { PullRequestService } = await load('pullRequest/PullRequestService');
  const Storage = await load('plugins/FeatureProjectStorageStore');
  // A distribution test can own this directory across separate host processes.
  const root = retainedRoot ?? await mkdtemp(join(tmpdir(), 'tracedecay-host-'));
  if (!retainedRoot) t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'repo', 'src'), { recursive: true });
  const workspaceRoot = await realpath(join(root, 'repo'));
  const resources = packaged?.projectWorkers[0].resources ?? JSON.parse(await readFile(join(dist, 'resources.json'), 'utf8'));
  const release = packaged ?? traceDecayRelease(await (manifest ??= serve()), '/federation/tracedecay/mf-manifest.json', resources);
  const environmentId = 'fixture-environment';
  const principal = { sessionId: 'fixture', scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope, AuthFilesystemReadScope] };
  const stores = Layer.mergeAll(...await Promise.all([
    'plugins/DomainStore', 'plugins/FeatureStateStore', 'orchestration-v2/EffectOutbox',
    'orchestration-v2/CommandReceiptStore', 'orchestration-v2/EventStore',
    'orchestration-v2/ProjectStore', 'orchestration-v2/ThreadViewers', 'workspace/TaskFolderStore',
    'orchestration-v2/TurnItemPositionStore', 'persistence/OrchestrationEventStore',
  ].map(async name => (await load(name)).layer)), Projection.layer)
    .pipe(Layer.provideMerge(Sqlite.layerFromPath(join(root, 'host.sqlite'))));
  const linkKey = { host: 'github.com', repository: 'example/fixture', number: 7 };
  let providerReads = 0;
  const provider = Layer.mock(PullRequestService)({
    detail: request => Effect.sync(() => {
      assert.deepEqual(request, { ...linkKey, projectId, allowStale: false });
      return {
        provider: 'github',
        capabilities: {
          diff: true, comment: false, actions: [], mergeMethods: [], search: true,
          review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
          reviewers: { request: false, listCandidates: false },
        },
        viewerPermissions: { actions: [], comment: false, resolve: false, verdicts: [], requestReviewers: false },
        projectId, projectTitle: 'Fixture', workspaceRoot, repository: linkKey.repository,
        number: linkKey.number, title: 'Linked fixture', body: '', author: null,
        url: 'https://github.com/example/fixture/pull/7',
        state: 'open', isDraft: false, mergeability: 'unknown', additions: 1, deletions: 0,
        changedFiles: 1, headBranch: 'main', baseBranch: 'main',
        createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
        observedAt: 122, mergedAt: null, closedAt: null, reviewers: [], labels: [], checks: [],
        mergeCapabilities: { merge: false, squash: false, rebase: false },
      };
    }),
    activity: request => Effect.sync(() => {
      assert.deepEqual(request, { ...linkKey, projectId, allowStale: false });
      return { comments: [], commentCount: 0, commentsTruncated: false, reviewThreads: [], commits: [] };
    }),
    checks: request => Effect.sync(() => {
      assert.deepEqual(request, { ...linkKey, projectId, allowStale: false });
      providerReads++;
      return {
        state: 'open', observedAt: 123, workflowApprovalsRequired: 1, checks: [
          { name: 'unit', status: 'failure', description: 'private details', url: null },
          { name: 'publish', status: 'action-required', description: null, url: null },
          { name: 'build', status: 'pending', description: null, url: null },
          { name: 'unknown', status: 'failure', description: null, url: null, placeholder: true },
        ],
      };
    }),
  });
  let issueReads = 0;
  const { IssueService } = await load('issue/IssueService');
  const issues = Layer.mock(IssueService)({
    list: request => Effect.sync(() => {
      assert.deepEqual(request, { projectId, state: 'open', sort: 'updated', limit: 24 });
      issueReads++;
      const entry = { projectId, tracker: 'github', host: 'github.com', scope: 'example/fixture',
        key: '7', displayKey: '#7', title: 'Orchard', state: { category: 'open', name: 'Open' } };
      return { entries: [entry, { ...entry, key: '8', displayKey: '#8' }],
        errors: [], nextCursors: { orchard: 'private' }, trackers: [{ configured: true }] };
    }),
  });
  const services = Layer.mergeAll(deliveries, registry, provider, issues, Layer.succeed(ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  })).pipe(Layer.provideMerge(stores));
  const base = (await load('plugins/FinalizationContributions')).layer.pipe(Layer.provideMerge(services));
  const cacheRoot = join(root, 'cache');
  const infrastructure = configureInfrastructure(Layer.mergeAll(
    (await load('plugins/DomainRegistry')).layer, (await load('plugins/TaskRegistry')).layer,
    Storage.layer, Sink.layerFromStoresWithFeatures, Evidence.layer, coordinator,
    Workers.layerFromCacheRoot(cacheRoot).pipe(
      Layer.provide(Resources.layerFromRoot(packaged ? join(root, 'no-development-resources') : join(dist, 'resources')).pipe(Layer.provide(Processes.streamLayer)))),
  ).pipe(Layer.provideMerge(base)), Workers);
  const runtime = enabled => Runtime.layerFromSelectionWithDomains({ format: 1, plugins: [{ enabled, release }] },
    selected => loadNodePluginArtifact({ pluginId: selected.pluginId, releaseId: selected.releaseId,
      artifact: selected.artifacts.node }, featureNodeShares)).pipe(Layer.provideMerge(infrastructure));
  let platformServices = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, SecureRandom.layerWebCrypto);
  if (packaged) {
    const ArtifactStore = await load('plugins/ArtifactStore');
    const Config = await load('config');
    platformServices = ArtifactStore.layer.pipe(
      Layer.provide(Config.layerTest(workspaceRoot, join(root, 'test-home'))),
      Layer.provideMerge(platformServices),
    );
  }
  let selected = runtime(true);
  if (packaged) {
    const { ProviderDriverCatalog } = await load('provider/ProviderDriverCatalog');
    selected = Runtime.layerWithDomains.pipe(
      Layer.provide(Layer.mock(ProviderDriverCatalog)({ providerPlugins: [] })),
      Layer.provideMerge(infrastructure),
    );
  }
  const host = Domain.layer.pipe(Layer.provideMerge(selected));
  const run = (program, services = host) => Effect.runPromise(program.pipe(
    Effect.provide(Layer.fresh(services)), Effect.provide(platformServices), Effect.scoped));
  const now = DateTime.makeUnsafe('2026-12-01T00:00:00Z');
  const iso = DateTime.formatIso(now);
  const createProjectAt = (projectId, workspaceRoot, trackedFolders = []) => Effect.gen(function* () {
    const commandId = 'create-' + projectId;
    const sink = yield* Sink.EventSinkV2;
    yield* sink.commitProjectCommand({
      commandId, projectId, commandType: 'project.create', acceptedAt: now,
      event: {
        eventId: 'created-' + projectId, aggregateKind: 'project', aggregateId: projectId, commandId,
        causationEventId: null, correlationId: null, metadata: {}, occurredAt: iso, type: 'project.created',
        payload: { projectId, title: 'Fixture', workspaceRoot, trackedFolders, defaultModelSelection: null, scripts: [],
          createdAt: iso, updatedAt: iso },
      },
    });
  });
  const createProject = createProjectAt(projectId, workspaceRoot);
  const threadCreated = ({ projectId, threadId }, metadata = {}) => ({
    id: 'created-' + threadId, type: 'thread.created', threadId, occurredAt: now,
    payload: { id: threadId, projectId, title: 'Fixture', createdBy: 'user', creationSource: 'web',
      providerInstanceId: 'codex', modelSelection: { instanceId: 'codex', model: 'default' },
      runtimeMode: 'approval-required', interactionMode: 'default', branch: 'main', worktreePath: null,
      issues: [], pullRequests: [], activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null, createdAt: now, updatedAt: now, archivedAt: null, deletedAt: null,
      settledOverride: null, settledAt: null, lastVisitedAt: null, ...metadata },
  });
  let inspections = 0;
  const inspectImpact = (scope, input) => Effect.gen(function* () {
    const runtime = yield* Runtime.FeatureRuntime;
    assert.equal(runtime.catalog[0]?.available, true);
    const result = yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation,
      operationId: 'impact', operationVersion: '1', requestId: 'read-' + (++inspections),
      scope, input, deadlineMs: 30000 }, principal);
    return result.value;
  });
  let reads = 0;
  const readRoster = firstPage => Effect.gen(function* () {
    const runtime = yield* Runtime.FeatureRuntime;
    const execute = Effect.runPromiseWith(yield* Effect.context());
    let first;
    const outcome = yield* Effect.promise(signal => readPages({
      signal,
      readPage: async input => {
        if (firstPage) {
          const saved = firstPage;
          firstPage = undefined;
          return saved;
        }
        const response = await execute(runtime.invoke({ ...identity, generation: runtime.catalog[0].generation,
          operationId: 'squad', operationVersion: '1', requestId: 'roster-' + (++reads),
          scope: { type: 'project', environmentId, projectId }, input }, principal).pipe(
            Effect.map(({ value }) => ({ ok: true, value })),
            Effect.catch(error => Effect.succeed({ ok: false, code: error.code,
              retryable: error.retryable, pluginError: error.pluginError })),
          ), { signal });
        if (!input.cursor && response.ok) first = response;
        return response;
      },
    }));
    return { outcome, first };
  });
  return { run, infrastructure, selected, disabled: runtime(false), createProject, createProjectAt, threadCreated,
    readRoster, inspectImpact, workspaceRoot, cacheRoot, resources, Storage,
    Sink, Domain, Runtime, Projection, Workers, Evidence, ContextCoordinator, ContextDeliveryStore,
    principal, environmentId, linkKey,
    issueReads: () => issueReads, providerReads: () => providerReads };
}
