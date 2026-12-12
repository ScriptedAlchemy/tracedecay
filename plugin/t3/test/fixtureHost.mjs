import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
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

const dist = resolve(import.meta.dirname, '../dist');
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

export async function fixtureHost(t, projectId) {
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
  const Domain = await load('plugins/DomainCommit');
  const Runtime = await load('plugins/FeatureRuntime');
  const Resources = await load('plugins/FeatureWorkerResources');
  const Processes = await load('processRunner');
  const Workers = await load('plugins/FeatureProjectWorkers');
  const Evidence = await load('plugins/FeatureEvidenceHost');
  const { PullRequestService } = await load('pullRequest/PullRequestService');
  const Storage = await load('plugins/FeatureProjectStorageStore');
  const root = await mkdtemp(join(tmpdir(), 'tracedecay-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'repo');
  await mkdir(join(workspaceRoot, 'src'), { recursive: true });
  const resources = JSON.parse(await readFile(join(dist, 'resources.json'), 'utf8'));
  const release = traceDecayRelease(await (manifest ??= serve()), '/federation/tracedecay/mf-manifest.json', resources);
  const environmentId = 'fixture-environment';
  const principal = { sessionId: 'fixture', scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope, AuthFilesystemReadScope] };
  const stores = Layer.mergeAll(...await Promise.all([
    'plugins/DomainStore', 'plugins/FeatureStateStore', 'orchestration-v2/EffectOutbox',
    'orchestration-v2/CommandReceiptStore', 'orchestration-v2/EventStore',
    'orchestration-v2/ProjectStore', 'orchestration-v2/ThreadViewers',
    'orchestration-v2/TurnItemPositionStore', 'persistence/OrchestrationEventStore',
  ].map(async name => (await load(name)).layer)), Projection.layer)
    .pipe(Layer.provideMerge(Sqlite.layerFromPath(join(root, 'host.sqlite'))));
  const linkKey = { host: 'github.com', repository: 'example/fixture', number: 7 };
  let providerReads = 0;
  const provider = Layer.mock(PullRequestService)({
    checks: request => Effect.sync(() => {
      assert.deepEqual(request, { ...linkKey, projectId, allowStale: false });
      providerReads++;
      return {
        state: 'open', observedAt: 123, checks: [
          { name: 'build', status: 'pending', description: null, url: null },
          { name: 'unknown', status: 'failure', description: null, url: null, placeholder: true },
        ],
      };
    }),
  });
  const base = Layer.mergeAll(stores, provider, Layer.succeed(ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  }));
  const infrastructure = Layer.mergeAll(
    (await load('plugins/DomainRegistry')).layer, (await load('plugins/TaskRegistry')).layer,
    Storage.layer, Sink.layerFromStoresWithDomains, Evidence.layer,
    Workers.layerFromCacheRoot(join(root, 'cache')).pipe(
      Layer.provide(Resources.layerFromRoot(join(dist, 'resources')).pipe(Layer.provide(Processes.streamLayer)))),
  ).pipe(Layer.provideMerge(base));
  const runtime = Runtime.layerFromSelectionWithDomains({ format: 1, plugins: [{ enabled: true, release }] },
    selected => loadNodePluginArtifact({ pluginId: selected.pluginId, releaseId: selected.releaseId,
      artifact: selected.artifacts.node }, featureNodeShares)).pipe(Layer.provideMerge(infrastructure));
  const platformServices = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, SecureRandom.layerWebCrypto);
  const host = Domain.layer.pipe(Layer.provideMerge(runtime));
  const run = (program, services = host) => Effect.runPromise(program.pipe(
    Effect.provide(Layer.fresh(services)), Effect.provide(platformServices), Effect.scoped));
  const now = DateTime.makeUnsafe('2026-12-01T00:00:00Z');
  const iso = DateTime.formatIso(now);
  const createProject = Effect.gen(function* () {
    const sink = yield* Sink.EventSinkV2;
    yield* sink.commitProjectCommand({
      commandId: 'create-project', projectId, commandType: 'project.create', acceptedAt: now,
      event: {
        eventId: 'created-project', aggregateKind: 'project', aggregateId: projectId, commandId: 'create-project',
        causationEventId: null, correlationId: null, metadata: {}, occurredAt: iso, type: 'project.created',
        payload: { projectId, title: 'Fixture', workspaceRoot, defaultModelSelection: null, scripts: [],
          createdAt: iso, updatedAt: iso },
      },
    });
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
  return { run, infrastructure, createProject, readRoster, workspaceRoot, resources,
    Sink, Domain, Runtime, Projection, Workers, principal, environmentId, linkKey,
    providerReads: () => providerReads };
}
