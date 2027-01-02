import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { AuthFilesystemReadScope, AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from '@t3tools/contracts';
import * as Context from 'effect/Context';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schedule from 'effect/Schedule';
import * as Stream from 'effect/Stream';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import { traceDecayRelease } from '../src/release.ts';
import { identity } from '../src/schema.ts';
import { readPages } from '../src/readPages.ts';

const dist = process.env.TD_BUILD_DIST ?? resolve(import.meta.dirname, '../dist');

// These tests check removal of temporary stages. On macOS the host normally
// keeps native code across restarts. Occupy its cache path in this fresh
// profile so the host exercises its temporary staging fallback.
/** @param {string} cacheRoot */
export async function useTemporaryWorkerStages(cacheRoot) {
  if (process.platform !== 'darwin') return;
  const state = dirname(cacheRoot);
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'plugin-worker-stages'), '', { flag: 'wx' });
}

let manifest;
async function serve() {
  const server = createServer(async (request, response) => {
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
  server.unref();
  return 'http://127.0.0.1:' + server.address().port + '/mf-manifest.json';
}

// T3's recorded fixtures check their own output with Rstest's assert, which has no methods outside
// the Rstest runner. Give them the Chai assert that it wraps.
let testkitAssert;
function provideTestkitAssert(require) {
  if (testkitAssert) return;
  const vitest = createRequire(resolve(import.meta.dirname, '../../../dashboard/package.json')).resolve('vitest/package.json');
  const chai = pathToFileURL(createRequire(vitest).resolve('chai')).href;
  const rstest = pathToFileURL(require.resolve('effect-rstest')).href;
  const source = `export * from ${JSON.stringify(rstest)}; export { assert } from ${JSON.stringify(chai)};`;
  testkitAssert = registerHooks({
    resolve: (specifier, context, next) => specifier === 'effect-rstest'
      ? { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true } : next(specifier, context),
  });
}

export function serverImports() {
  const app = resolve(process.env.T3_ROOT, 'apps/server');
  const load = name => import(pathToFileURL(join(app, 'src', name + '.ts')).href);
  const require = createRequire(join(app, 'package.json'));
  const testkit = name => {
    provideTestkitAssert(require);
    return import(pathToFileURL(join(app, 'testkit', name + '.ts')));
  };
  return { load, testkit, require };
}

// Provide this inside host.run so reads use the same projects and worktrees as the plugin.
export async function workspaceFiles() {
  const { load } = serverImports();
  const [files, paths, workspaces, entries, settings, gitDriver] = await Promise.all([
    load('workspace/WorkspaceFileSystem'), load('workspace/WorkspacePaths'),
    load('workspace/KnownWorkspaces'), load('workspace/WorkspaceEntries'), load('serverSettings'),
    load('vcs/GitVcsDriver'),
  ]);
  const layer = files.layer.pipe(Layer.provide(Layer.merge(
    entries.layer.pipe(Layer.provideMerge(paths.layer)),
    workspaces.layer.pipe(Layer.provide(Layer.merge(settings.layerTest(), gitDriver.layer))),
  )));
  return { WorkspaceFileSystem: files.WorkspaceFileSystem, layer };
}

export async function currentFixtureHost(t, projectId, retainedRoot, configureInfrastructure) {
  const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
  if (!store) return fixtureHost(t, projectId, undefined, retainedRoot, configureInfrastructure);
  const { environment } = JSON.parse(await readFile(join(store, 'selection.json'), 'utf8'));
  const { plugins } = JSON.parse(environment.T3CODE_FEATURE_PLUGINS);
  const selected = plugins.find(({ release }) => release.pluginId === identity.pluginId);
  assert.equal(selected?.enabled, true);
  assert.equal(selected.release.releaseId, identity.releaseId);
  return fixtureHost(t, projectId, selected.release, retainedRoot, configureInfrastructure);
}

export async function fixtureHost(t, projectId, packaged, retainedRoot, configureInfrastructure = layer => layer, observeCheckoutReads) {
  const { load, require } = serverImports();
  const platform = name => import(pathToFileURL(require.resolve('@effect/platform-node/' + name)).href);
  const NodeServices = await platform('NodeServices');
  const NodeCrypto = await platform('NodeCrypto');
  const Config = await load('config');
  const Host = await load('plugins/FeatureHostLayers');
  const { layerTest: layerNativeInput } = await load('plugins/NativeInputAccess');
  const { ServerEnvironmentIdentity } = await load('environment/ServerEnvironment');
  const Sqlite = await load('persistence/Sqlite');
  const Projection = await load('orchestration-v2/ProjectionStore');
  const Sink = await load('orchestration-v2/EventSink');
  const { ContextCoordinator, layer: coordinator } = await load('plugins/ContextCoordinator');
  const { ContextDeliveryStore } = await load('plugins/ContextDeliveryStore');
  const Domain = await load('plugins/DomainCommit');
  const Runtime = await load('plugins/FeatureRuntime');
  const VcsProcess = await load('vcs/VcsProcess');
  const Workers = await load('plugins/FeatureProjectWorkers');
  const Evidence = await load('plugins/FeatureEvidenceHost');
  const { PullRequestService } = await load('pullRequest/PullRequestService');
  const Storage = await load('plugins/FeatureProjectStorageStore');
  // A distribution test can own this directory across separate host processes.
  const root = retainedRoot ?? await mkdtemp(join(tmpdir(), 'tracedecay-host-'));
  if (!retainedRoot) t.onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 10 }));
  await mkdir(join(root, 'repo', 'src'), { recursive: true });
  const workspaceRoot = await realpath(join(root, 'repo'));
  // A cached host gets both the release and its resource roots from Runtime.layerInstalled.
  let resources, release;
  if (packaged !== 'cached') {
    resources = packaged ? packaged.projectWorkers[0].resources ?? [] : JSON.parse(await readFile(join(dist, 'resources.json'), 'utf8'));
    release = packaged ?? traceDecayRelease(await (manifest ??= serve()), '/federation/tracedecay/mf-manifest.json', resources);
  }
  const environmentId = 'fixture-environment';
  const principal = { sessionId: 'fixture', scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope, AuthFilesystemReadScope] };
  const stores = Layer.mergeAll(...await Promise.all([
    'plugins/FeatureStateStore', 'orchestration-v2/EffectOutbox',
    'orchestration-v2/CommandReceiptStore', 'orchestration-v2/EventStore',
    'orchestration-v2/ProjectStore', 'orchestration-v2/ThreadViewers', 'workspace/TaskFolderStore',
    'orchestration-v2/TurnItemPositionStore', 'persistence/OrchestrationEventStore',
  ].map(async name => (await load(name)).layer)), Projection.layer)
    .pipe(Layer.provideMerge(Sqlite.layerFromPath(join(root, 'host.sqlite'))));
  const linkKey = { host: 'github.com', repository: 'example/fixture', number: 7 };
  let providerReads = 0;
  const provider = Layer.mock(PullRequestService)({
    // The project has no open pull request.
    repositoryFolders: () => Effect.succeed({ repositories: [], wasListed: () => true }),
    list: () => Effect.succeed({ entries: [], errors: [], providers: [{ provider: 'github', configured: true }], truncated: false }),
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
  const services = Layer.mergeAll(provider, issues, Layer.succeed(ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  })).pipe(Layer.provideMerge(stores));
  // No plugin may control the desktop, as in a fresh profile.
  const base = Host.layerEvents.pipe(Layer.provide(layerNativeInput(undefined)), Layer.provideMerge(services));
  const home = join(await realpath(root), 'test-home');
  const cacheRoot = join(home, 'userdata', 'plugin-project-cache');
  const files = await workspaceFiles();
  const checkoutBytes = Layer.effect(Workers.CheckoutBytes, Effect.map(files.WorkspaceFileSystem, fs =>
    observeCheckoutReads ? observeCheckoutReads(fs.readCheckoutBytes) : fs.readCheckoutBytes)).pipe(Layer.provide(files.layer));
  const servicesForDomains = Layer.mergeAll(
    (await load('plugins/DomainRegistry')).layer, (await load('plugins/TaskRegistry')).layer,
    Host.layerProjects.pipe(Layer.provide(checkoutBytes)), Sink.layerFromStoresWithDomains, coordinator,
  ).pipe(Layer.provideMerge(base));
  const infrastructure = configureInfrastructure(Domain.layer.pipe(Layer.provideMerge(servicesForDomains)), Workers);
  const platformServices = Layer.merge(Config.layerTest(workspaceRoot, home), VcsProcess.layer).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, SecureRandom.layerWebCrypto)),
  );
  // T3 publishes its catalog without a plugin that needs more than ten seconds to start, and adds the
  // plugin when that start ends. Tests read the catalog after the start has succeeded or failed.
  const settled = Layer.tap(services => Context.get(services, Runtime.FeatureRuntime).catalogChanges.pipe(
    Stream.filter(catalog => catalog.every(({ startup }) => startup?.status !== 'starting')), Stream.runHead));
  const runtime = enabled => Runtime.layerFromSelection({ format: 1, plugins: [{ enabled, release }] }).pipe(
    Layer.provide(Layer.succeed(Runtime.FeatureResourceRoots, new Map([[release.pluginId, join(dist, 'resources')]]))),
    Layer.provideMerge(infrastructure),
    settled,
  );
  let selected;
  if (packaged) {
    const Installer = await load('plugins/FeaturePluginInstaller');
    const { readFeaturePin } = await import('@t3tools/plugin-api/installation');
    const { ProviderDriverCatalog } = await load('provider/ProviderDriverCatalog');
    const installed = Layer.unwrap(Effect.gen(function* () {
      const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
      const pin = process.env.TD_QUALIFY_SHA256;
      if (packaged === 'cached') assert.equal(store, undefined);
      assert.ok(pin, 'The installed host needs the TD_QUALIFY_SHA256 companion pin.');
      assert.equal(process.env.T3CODE_FEATURE_PLUGINS, undefined, 'A configured plugin would bypass the installation.');
      const { stateDir } = yield* Config.ServerConfig;
      // A restart must verify the existing installation without repairing it from the source.
      const current = yield* readFeaturePin(stateDir);
      if (store && (current === 'none' || current.lockSha256 !== pin)) {
        const installer = yield* Installer.FeaturePluginInstaller.pipe(Effect.provide(Installer.layer(stateDir)));
        const active = yield* installer.enable(dirname(store), pin);
        assert.equal(active.lockSha256, pin);
        assert.deepEqual(active.plugins.map(({ enabled, release }) => [enabled, release.pluginId, release.releaseId,
          release.artifacts.web.entry]), [[true, packaged.pluginId, packaged.releaseId, packaged.artifacts.web.entry]]);
      } else {
        assert.notEqual(current, 'none', 'The profile has no active feature selection.');
        assert.equal(current.lockSha256, pin, 'The profile selects a different companion pin.');
        assert.equal(current.enabled, true, 'The selected companion is disabled.');
      }
      return Runtime.layerInstalled;
    }));
    selected = Runtime.layer.pipe(
      Layer.provide(Layer.mock(ProviderDriverCatalog)({ providerPlugins: [] })),
      Layer.provideMerge(installed),
      Layer.provideMerge(infrastructure),
      settled,
    );
  } else {
    selected = runtime(true);
  }
  // A T3 server's socket holds the event loop. A script has none, and T3 can close SQLite while waiting
  // only on an unreferenced worker. Node would then end the script with code 13.
  const run = async (program, services = selected) => {
    const hold = setInterval(() => {}, 1000);
    try {
      return await Effect.runPromise(program.pipe(
        Effect.provide(Layer.fresh(services)), Effect.provide(platformServices), Effect.scoped));
    } finally {
      clearInterval(hold);
    }
  };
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
  /** An open panel on each project. The worker reads threads only for those who ask. */
  const keepReading = (...projectIds) => Effect.gen(function* () {
    const runtime = yield* Runtime.FeatureRuntime;
    for (const id of projectIds) yield* Effect.suspend(() => runtime.invoke({ ...identity, generation: runtime.catalog[0].generation,
      operationId: 'roster', operationVersion: '1', requestId: 'panel-' + (++reads),
      scope: { type: 'project', environmentId, projectId: id }, input: {}, deadlineMs: 10000 }, principal)).pipe(
        Effect.ignore, Effect.repeat(Schedule.spaced('1 second')), Effect.forkScoped);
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
          operationId: 'roster', operationVersion: '1', requestId: 'roster-' + (++reads),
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
  return { run, infrastructure, selected, disabled: release && runtime(false), createProject, createProjectAt, threadCreated,
    readRoster, keepReading, inspectImpact, workspaceRoot, cacheRoot, resources, Storage,
    Sink, Domain, Runtime, Projection, Workers, Evidence, ContextCoordinator, ContextDeliveryStore,
    principal, environmentId, linkKey,
    issueReads: () => issueReads, providerReads: () => providerReads };
}
