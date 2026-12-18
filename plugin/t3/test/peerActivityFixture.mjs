import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { OrchestratorMcpFailure } from '@t3tools/contracts';
import { FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import { FEATURE_PLUGIN_API_VERSION } from '@t3tools/plugin-api/feature-release';
import * as Context from 'effect/Context';
import * as Digest from 'effect/crypto/Digest';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import * as DateTime from 'effect/DateTime';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { McpSchema, McpServer } from 'effect/ai';
import effectPackage from 'effect/package.json' with { type: 'json' };
import { comparePeerActivity, comparePeerActivityTool, peerActivity, readActivity, threadActivity,
  threadActivityTool } from '../src/peerActivity.ts';

const here = 'fixture-here';
const there = 'fixture-there';
const threadId = 'thread:collision';
const pluginId = 'tracedecay/workspace';
export const target = { environmentId: there, threadId };

const caller = {
  environmentId: here, capabilities: new Set(['orchestration']),
  issuedAt: 0, requestNamespace: 'fixture:provider', linkedEnvironments: true,
  thread: { threadId, providerSessionId: 'fixture:provider', providerInstanceId: 'codex' },
};
const linkedCaller = {
  ...caller, environmentId: there, requestNamespace: 'fixture:link', thread: undefined,
  client: { sessionId: 'fixture:link', label: 'Fixture here', access: 'read-only', linked: true },
};
const info = { name: 'tracedecay-peer-test', version: '1' };
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1, protocolVersion: '2025-06-18', clientCapabilities: {}, clientInfo: info,
  initializePayload: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: info },
  getClient: Effect.die('Unexpected client request'),
});
const textOf = result => result.content.map(part => part.type === 'text' ? part.text : '').join('');
export const decode = result => JSON.parse(textOf(result));

// Load the host once, outside the timeout for each peer operation.
const load = name => import(pathToFileURL(resolve(process.env.T3_ROOT, 'apps/server/src', name + '.ts')));
const [Environment, Projection, Project, Threads, Evidence, Runtime, State, DomainStore, Domains,
  Tasks, DomainCommit, Mcp, Invocation, Access, Forwarding, Links, PeerClient, Names] = process.env.T3_ROOT ? await Promise.all([
  'environment/ServerEnvironment', 'orchestration-v2/ProjectionStore', 'orchestration-v2/ProjectStore',
  'orchestration-v2/ThreadManagementService', 'plugins/FeatureEvidenceHost', 'plugins/FeatureRuntime',
  'plugins/FeatureStateStore', 'plugins/DomainStore', 'plugins/DomainRegistry', 'plugins/TaskRegistry',
  'plugins/DomainCommit', 'mcp/McpHttpServer', 'mcp/McpInvocationContext', 'mcp/McpToolAccess.testkit',
  'peer/PeerForwarding', 'peer/PeerLinks', 'peer/PeerMcpClient', 'plugins/featureToolNames',
].map(load)) : [];

export function peerFixture(options = {}) {
  return Effect.gen(function* () {
    const shell = Access.liveThreadShell(threadId);
    const otherThread = Access.liveThreadShell('thread:other');
    const state = { caller: shell, linked: true };
    const requests = [];
    const remoteReads = [];
    const started = yield* Deferred.make();
    const resume = yield* Deferred.make();
    const interrupted = yield* Deferred.make();
    const remoteFailure = new OrchestratorMcpFailure({ code: 'capability_denied', message: 'Fixture denied.' });
    const epoch = DateTime.makeUnsafe('2026-01-01T00:00:00Z');
    const link = {
      environmentId: there, label: 'Fixture there', access: 'read-only', urls: [], linkedAt: epoch,
      expiresAt: DateTime.add(epoch, { years: 20 }), lastReachedAt: null, lastError: null,
    };
    const links = Layer.mock(Links.PeerLinks)({
      disabled: options.disableOrigin ? 'Denied by policy' : undefined,
      names: Effect.die('A targeted comparison must not enumerate linked environments'),
      get: id => Effect.sync(() => state.linked && id === there ? Option.some(link) : Option.none()),
    });
    const threads = Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: id => Effect.sync(() => id === threadId ? state.caller : null),
    });

    const buildRuntime = environmentId => {
      const remote = environmentId === there;
      const remoteDefinition = {
        ...readActivity,
        version: options.version ?? readActivity.version,
        output: options.malformed ? Schema.Unknown : readActivity.output,
      };
      const definition = remote ? remoteDefinition : readActivity;
      const release = {
        format: 29, pluginId, releaseId: remote ? 'fixture-remote-release' : 'fixture-local-release',
        hostApiVersion: FEATURE_PLUGIN_API_VERSION, effectVersion: effectPackage.version, reactVersion: '19.3.0',
        evidence: { version: '3' }, operations: [definition, comparePeerActivity],
        tools: [threadActivityTool, comparePeerActivityTool], contributions: [],
        artifacts: { node: { entry: 'https://example.invalid/mf-manifest.json', expose: './feature' } },
      };
      const read = remote && options.malformed
        ? implementFeatureOperation(definition, () => Effect.succeed(options.malformed))
        : remote ? implementFeatureOperation(definition, input => Effect.sync(() => {
          remoteReads.push(environmentId);
        }).pipe(Effect.andThen(threadActivity.handle(input)))) : threadActivity;
      const evidence = Layer.succeed(Evidence.FeatureEvidenceHost, {
        bind: ({ scope }) => {
          assert.equal(scope.environmentId, environmentId);
          assert.equal(scope.projectId, shell.projectId);
          const revision = remote ? 'core:2:51' : 'core:2:12';
          return {
            readWorkspace: Effect.succeed({ scope, revision,
              threadArchived: false, threadDeleted: false, projectArchived: false, projectDeleted: false }),
            query: input => Effect.gen(function* () {
              assert.equal(input.revision, revision);
              assert.ok(input.kind === 'message' || input.kind === 'run');
              if (options.staleEvidence && !remote && input.kind === 'run')
                return yield* new FeatureEvidenceError({ reason: 'stale' });
              const total = input.kind === 'message' ? (remote ? 101 : 3) : (remote ? 2 : 1);
              const count = Math.min(input.limit, total);
              return {
                revision, completeness: count < total ? 'more' : 'complete', nextCursor: count < total ? 'next' : null,
                items: Array.from({ length: count }, (_, id) => ({ id, text: 'synthetic private text' })),
              };
            }),
          };
        },
      });
      return Layer.build(Runtime.layerFromSelectionWithDomains(
        { format: 1, plugins: [{ enabled: true, release }] },
        () => Promise.resolve({
          featurePlugin: { ...release, target: 'node', activate: Effect.succeed([read, peerActivity]) },
        }),
      ).pipe(Layer.provide(Layer.mergeAll(
        Layer.succeed(Environment.ServerEnvironmentIdentity, { getEnvironmentId: Effect.succeed(environmentId) }),
        Layer.mock(Projection.ProjectionStoreV2)({
          findThread: id => Effect.succeed(id === threadId ? Access.idleThreadProjection(shell).thread
            : !remote && id === otherThread.id ? Access.idleThreadProjection(otherThread).thread : null),
        }),
        Layer.mock(Project.ProjectStoreV2)({
          get: id => Effect.succeed(id === shell.projectId ? Option.some({
            projectId: id, title: 'Fixture project', workspaceRoot: '/fixture-only',
            archivedAt: null, deletedAt: null,
          }) : Option.none()),
        }),
        evidence, Layer.mock(State.FeatureStateStore)({ reserve: () => Effect.void }),
        Layer.mock(DomainStore.DomainStore)({}), Domains.layer, Tasks.layer, SecureRandom.layerWebCrypto,
      )))).pipe(Effect.map(context => Context.get(context, Runtime.FeatureRuntime)));
    };
    const register = runtime => Mcp.layerFeatureToolkit.pipe(
      Mcp.withFeatureRuntime,
      Layer.provide(Layer.succeed(Runtime.FeatureRuntime, runtime)),
      Layer.provide(SecureRandom.layerWebCrypto),
      Layer.provide(Layer.mock(DomainCommit.DomainCommit)({})),
      Layer.provideMerge(Mcp.layerInProcessMcpServer),
    );
    const call = (server, scope, name, args) => server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(Invocation.McpInvocationContext, scope),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
    const remoteRuntime = yield* buildRuntime(there);
    const remoteContext = yield* Layer.build(register(remoteRuntime).pipe(Layer.provide(threads)));
    const remoteServer = Context.get(remoteContext, McpServer.McpServer);
    const client = Layer.succeed(PeerClient.PeerMcpClient, {
      call: input => Effect.gen(function* () {
        requests.push({ environmentId: input.environmentId, tool: input.tool, arguments: input.arguments });
        if (options.offline) return yield* new OrchestratorMcpFailure({
          code: 'orchestration_error', message: 'Fixture disconnected.',
        });
        if (options.pause) {
          yield* Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          );
        }
        const scope = options.denied ? { ...linkedCaller, capabilities: new Set() } : linkedCaller;
        const result = yield* call(remoteServer, scope, input.tool, input.arguments)
          .pipe(Effect.mapError(() => remoteFailure));
        if (result.isError) return yield* remoteFailure;
        return yield* Schema.decodeEffect(Schema.fromJsonString(input.success))(textOf(result))
          .pipe(Effect.mapError(() => remoteFailure));
      }),
    });
    const forwarding = Forwarding.layer.pipe(Layer.provide(Layer.mergeAll(client, Digest.layerWebCrypto, threads, links)));
    const localRuntime = yield* buildRuntime(here);
    const localContext = yield* Layer.build(register(localRuntime).pipe(Layer.provide(Layer.mergeAll(forwarding, links, threads))));
    const localServer = Context.get(localContext, McpServer.McpServer);
    const compare = Names.toolName(pluginId, comparePeerActivityTool.localId);
    const activity = Names.toolName(pluginId, threadActivityTool.localId);
    return {
      state, requests, remoteReads, started, resume, interrupted, activity, here, shell, otherThread,
      run: (input = target, argumentsOverride = {}) =>
        call(localServer, caller, compare, { input, ...argumentsOverride }),
      incoming: (tool = compare, input = target) => call(remoteServer, linkedCaller, tool, { threadId, input }),
    };
  });
}
