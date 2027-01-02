import assert from 'node:assert/strict';
import { OrchestratorMcpFailure } from '@t3tools/contracts';
import { FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import { featureHostCompatibility } from '@t3tools/plugin-api/feature-sharing';
import * as Context from 'effect/Context';
import * as DateTime from 'effect/DateTime';
import * as Digest from 'effect/crypto/Digest';
import * as SecureRandom from 'effect/crypto/SecureRandom';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { McpSchema, McpServer } from 'effect/ai';
import { identity } from '../src/schema.ts';
import { comparePeerActivity, comparePeerActivityTool, peerActivity, readActivity, threadActivity,
  threadActivityTool } from '../src/peerActivity.ts';
import { serverImports } from './fixtureHost.mjs';

const there = 'fixture-there';
const threadId = 'thread:collision';
export const target = { environmentId: there, threadId };

const caller = {
  capabilities: new Set(['orchestration']),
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
const [Environment, Projection, Project, Threads, Evidence, Runtime, State, Mcp, Invocation, Access,
  Forwarding, Links, PeerClient, ToolFailures, Sqlite] = process.env.T3_ROOT ? await Promise.all([
  'environment/ServerEnvironment', 'orchestration-v2/ProjectionStore', 'orchestration-v2/ProjectStore',
  'orchestration-v2/ThreadManagementService', 'plugins/FeatureEvidenceHost', 'plugins/FeatureRuntime',
  'plugins/FeatureStateStore', 'mcp/McpHttpServer', 'mcp/McpInvocationContext', 'mcp/McpToolAccess.testkit',
  'peer/PeerForwarding', 'peer/PeerLinks', 'peer/PeerMcpClient', 'mcp/ToolFailures', 'persistence/Sqlite',
].map(serverImports().load)) : [];

export function peerFixture(options = {}) {
  return Effect.gen(function* () {
    const here = options.origin?.environmentId ?? 'fixture-here';
    const sqliteLayer = yield* Sqlite.SqliteClientLayer;
    const shell = { ...Access.liveThreadShell(threadId), ...(options.origin && { projectId: options.origin.projectId }) };
    const otherThread = Access.liveThreadShell('thread:other');
    const state = { caller: shell, linked: true, expired: false, pairing: 'fixture:pairing', localSession: true, remoteSession: true };
    const localScope = { ...caller, environmentId: here, isSessionCurrent: Effect.sync(() => state.localSession) };
    const remoteScope = { ...linkedCaller, isSessionCurrent: Effect.sync(() => state.remoteSession) };
    const requests = [];
    const remoteReads = [];
    const started = yield* Deferred.make();
    const resume = yield* Deferred.make();
    const interrupted = yield* Deferred.make();
    const pause = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(resume)),
      Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
    );
    // T3's peer client hands a remote refusal on in these two forms, and the host reads the cause from them.
    const decodeRefusal = Schema.decodeUnknownOption(Schema.fromJsonString(
      Schema.Struct({ code: OrchestratorMcpFailure.fields.code, message: Schema.String })));
    const refusal = text => Option.match(decodeRefusal(text), {
      onNone: () => ToolFailures.orchestrationFailure('peer_refusal', text),
      onSome: refused => ToolFailures.atStage(new OrchestratorMcpFailure(refused), 'peer_refusal'),
    });
    const links = Layer.mock(Links.PeerLinks)({
      disabled: options.disableOrigin ? 'Denied by policy' : undefined,
      list: Effect.die('A targeted comparison must not enumerate linked environments'),
      get: id => Effect.sync(() => state.linked && id === there
        ? Option.some({ expiresAt: DateTime.makeUnsafe(state.expired ? '2020-01-01T00:00:00Z' : '2100-01-01T00:00:00Z') })
        : Option.none()),
      currentPairing: id => Effect.sync(() => state.linked && !state.expired && id === there ? state.pairing : undefined),
    });
    const threads = Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: id => Effect.sync(() => id === threadId ? state.caller : null),
    });

    const buildRuntime = environmentId => {
      const remote = environmentId === there;
      const definition = remote ? {
        ...readActivity,
        localId: options.operationId ?? readActivity.localId,
        version: options.version ?? readActivity.version,
        output: options.malformed ? Schema.Unknown : readActivity.output,
      } : readActivity;
      const release = {
        format: 29, ...identity, ...featureHostCompatibility,
        ...(remote && options.releaseId && { releaseId: options.releaseId }),
        evidence: { version: '3' },
        operations: [definition, comparePeerActivity].map(({ localId, version, scope, access }) =>
          ({ localId, version, scope, access })),
        tools: [{ ...threadActivityTool, operationId: definition.localId }, comparePeerActivityTool], contributions: [],
        artifacts: { node: { entry: 'https://example.invalid/mf-manifest.json', expose: './feature' } },
      };
      const read = remote ? implementFeatureOperation(definition, input => Effect.gen(function* () {
        remoteReads.push(environmentId);
        const invocation = yield* FeatureInvocation;
        assert.deepEqual(invocation.scope, { ...target, projectId: shell.projectId });
        for (const method of ['listPeers', 'readPeer', 'queryProjectWorker', 'readDescendantTool'])
          assert.equal(invocation[method], undefined, method);
        const result = yield* threadActivity.handle(input);
        if (options.pause) yield* pause;
        return options.malformed ?? result;
      })) : threadActivity;
      const evidence = Layer.succeed(Evidence.FeatureEvidenceHost, {
        bind: ({ scope }) => {
          assert.equal(scope.environmentId, environmentId);
          assert.equal(scope.projectId, shell.projectId);
          const revision = remote ? 'core:2:51' : 'core:2:12';
          return {
            readWorkspace: Effect.succeed({ scope, revision,
              threadArchived: false, threadDeleted: false, projectArchived: false, projectDeleted: false }),
            query: input => Effect.gen(function* () {
              assert.deepEqual(input, { kind: input.kind, revision, limit: 100 });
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
      return Layer.build(Runtime.layerFromSelection(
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
        sqliteLayer({ filename: ':memory:' }),
        SecureRandom.layerWebCrypto,
      )))).pipe(Effect.map(context => Context.get(context, Runtime.FeatureRuntime)));
    };
    const register = runtime => Mcp.layerFeatureToolkit.pipe(
      Layer.provide(Layer.succeed(Runtime.FeatureRuntime, runtime)),
      Layer.provide(SecureRandom.layerWebCrypto),
      Layer.provideMerge(Mcp.layerInProcessMcpServer),
    );
    const call = (server, scope, name, args) => server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(Invocation.McpInvocationContext, scope),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
      // Don't lend the origin's forwarding services to a call on the receiving server.
      Effect.updateContext(Context.omit(Threads.ThreadManagementService, Links.PeerLinks, Forwarding.PeerForwarding)),
    );
    const remoteRuntime = yield* buildRuntime(there);
    assert.equal(remoteRuntime.catalog[0].available, true);
    assert.equal(remoteRuntime.catalog[0].releaseId, options.releaseId ?? identity.releaseId);
    const remoteContext = yield* Layer.build(register(remoteRuntime).pipe(Layer.provide(threads)));
    const remoteServer = Context.get(remoteContext, McpServer.McpServer);
    const client = Layer.succeed(PeerClient.PeerMcpClient, {
      call: input => Effect.gen(function* () {
        requests.push({ environmentId: input.environmentId, tool: input.tool, arguments: input.arguments });
        if (options.offline) return yield* PeerClient.PeerTransportFailure.from({ kind: 'replyLost' });
        assert.equal(input.sender, undefined);
        assert.equal(input.environmentId, there);
        if (!(yield* input.admit(options.resolvedPairing ?? state.pairing))) return yield* new OrchestratorMcpFailure({
          code: 'capability_denied', message: 'The linked read is no longer authorized.',
        });
        const scope = options.denied ? { ...remoteScope, capabilities: new Set() } : remoteScope;
        const result = yield* call(remoteServer, scope, input.tool, input.arguments)
          .pipe(Effect.mapError(({ message }) => new OrchestratorMcpFailure({ code: 'invalid_request', message })));
        if (result.isError) return yield* refusal(textOf(result));
        if (options.malformed) assert.deepEqual(result.structuredContent.value, options.malformed);
        return yield* Schema.decodeEffect(input.success)(result.structuredContent)
          .pipe(Effect.mapError(() => ToolFailures.orchestrationFailure('peer_response', 'The answer did not match.')));
      }),
    });
    const environment = Layer.succeed(Environment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(here),
      getDescriptor: Effect.die('A targeted comparison must not request the local environment descriptor'),
    });
    const forwarding = Forwarding.layer.pipe(Layer.provide(Layer.mergeAll(client, Digest.layerWebCrypto, threads, links, environment)));
    const localRuntime = options.origin?.runtime ?? (yield* buildRuntime(here));
    assert.equal(localRuntime.catalog[0].available, true);
    assert.equal(localRuntime.catalog[0].releaseId, identity.releaseId);
    const localContext = yield* Layer.build(register(localRuntime).pipe(Layer.provide(Layer.mergeAll(forwarding, links, threads))));
    const localServer = Context.get(localContext, McpServer.McpServer);
    const toolName = tool => localRuntime.tools.find(binding =>
      binding.pluginId === identity.pluginId && binding.declaration.localId === tool.localId).name;
    const compare = toolName(comparePeerActivityTool);
    const activity = toolName(threadActivityTool);
    return {
      state, requests, remoteReads, started, resume, interrupted, activity, here, shell, otherThread,
      run: (input = target, argumentsOverride = {}) =>
        call(localServer, localScope, compare, { input, ...argumentsOverride }),
      receiveActivity: peerOperation => call(localServer, { ...remoteScope, environmentId: here }, activity,
        { threadId, environmentId: here, input: {}, peerOperation }),
      incoming: (tool = compare, input = target, overrides = {}) =>
        call(remoteServer, remoteScope, tool, { threadId, input, ...overrides }),
    };
  });
}
