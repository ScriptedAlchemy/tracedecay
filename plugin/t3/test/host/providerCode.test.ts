import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as HttpServer from 'effect/http/HttpServer';
import * as NetAddress from 'effect/net/NetAddress';
import * as McpSchema from 'effect/ai/McpSchema';
import * as McpServer from 'effect/ai/McpServer';

import { hostCode, installedHostCode, symbol } from '../hostCodeFixture.mjs';
import { serverImports } from '../fixtureHost.mjs';

type Invocation = { capabilities: Set<string>; thread?: { providerSessionId: string } | undefined; [key: string]: unknown };
type Issue = { config: { authorizationHeader: string; providerSessionId: string } };
type Registry = {
  issue(request: object): Effect.Effect<Issue>;
  resolve(token: string): Effect.Effect<(Invocation & { thread: { providerSessionId: string } }) | undefined>;
  revokeProviderSession(id: string): Effect.Effect<void>;
};

test.skipIf(!process.env.T3_ROOT)(
  'feature MCP reads require a current session and project-code access to the selected checkout',
  { timeout: 60000 },
  async t => {
    const fixture = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE ? installedHostCode : hostCode;
    const { host, scope, workspaceRoot, createThread } = await fixture(t);
    const otherThread = 'sibling-thread';
    await host.run(createThread({ ...scope, threadId: otherThread }), host.infrastructure);
    const { load } = serverImports();
    const Mcp = await load('mcp/McpHttpServer');
    const { McpInvocationContext } = await load('mcp/McpInvocationContext');
    const { McpSessionRegistry, layer: registryLayer }: {
      McpSessionRegistry: Context.Key<Registry, Registry>; layer: Layer.Layer<Registry, never, unknown>;
    } = await load('mcp/McpSessionRegistry');
    const { ServerEnvironment } = await load('environment/ServerEnvironment');
    const { ThreadManagementService } = await load('orchestration-v2/ThreadManagementService');
    await host.run(
      Effect.gen(function* () {
        const runtime = yield* host.Runtime.FeatureRuntime;
        const tool = runtime.tools.find((tool: { declaration: { localId: string } }) => tool.declaration.localId === 'code-query');
        assert.ok(tool);
        const { threadId, environmentId, projectId } = scope;
        const input = { operation: 'symbols', filePath: symbol.filePath };
        const response = yield* runtime.invokeTool(
          {
            name: tool.name,
            environmentId,
            threadId,
            input,
            requestId: 'direct-proof',
          },
          host.principal,
        );
        assert.deepEqual(
          response.value.nodes.map((row: { name: string }) => row.name),
          ['greet', 'separate'],
        );

        const projections = yield* host.Projection.ProjectionStoreV2;
        const mcp = yield* Layer.build(
          Mcp.layerFeatureToolkit.pipe(
            Layer.provide(Layer.succeed(host.Runtime.FeatureRuntime, runtime)),
            Layer.provideMerge(Mcp.layerInProcessMcpServer),
            Layer.provide(
              Layer.mock(ThreadManagementService)({
                getThreadShell: (id: string) => projections.getThreadShell(id).pipe(Effect.orDie),
              }),
            ),
          ),
        );
        const server = Context.get(mcp, McpServer.McpServer);
        const registry = Context.get(
          yield* Layer.build(
            registryLayer.pipe(
              Layer.provide(
                Layer.succeed(ServerEnvironment, {
                  getEnvironmentId: Effect.succeed(environmentId),
                }),
              ),
              Layer.provide(
                Layer.mock(HttpServer.HttpServer)({
                  address: NetAddress.inetAddressFromIpStringUnsafe('127.0.0.1', 43123),
                }),
              ),
            ),
          ),
          McpSessionRegistry,
        );
        const clientInfo = { name: 'feature-read-fixture', version: '1' };
        const protocolVersion = '2025-06-18';
        const client = McpSchema.McpServerClient.of({
          clientId: 1,
          protocolVersion,
          clientCapabilities: {},
          clientInfo,
          initializePayload: { protocolVersion, capabilities: {}, clientInfo },
          getClient: Effect.die('Unexpected callback'),
        });
        const call = (invocation: Invocation, target: object = {}) =>
          server
            .callTool({ name: tool.name, arguments: { threadId, projectId, input, ...target } })
            .pipe(
              Effect.provideService(McpSchema.McpServerClient, client),
              Effect.provideService(McpInvocationContext, invocation),
            );
        const request = { threadId, providerInstanceId: 'codex' };
        const tokenOf = (issue: Issue) => issue.config.authorizationHeader.slice('Bearer '.length);
        const ordinary = yield* registry.resolve(tokenOf(yield* registry.issue(request)));
        const readOnly = {
          environmentId,
          capabilities: new Set(['orchestration', 'worktree']),
          issuedAt: 0,
          requestNamespace: 'external',
          thread: undefined,
          client: { sessionId: 'fixture', label: 'Fixture', access: 'read-only' },
        };
        const deny = (label: string, invocation: Invocation, code: string, target?: object) =>
          Effect.gen(function* () {
            const outcome = yield* call(invocation, target).pipe(Effect.exit);
            if (outcome._tag === 'Failure') {
              assert.equal(label, 'inbound paired', String(outcome.cause));
              assert.ok(Cause.squash(outcome.cause) instanceof McpSchema.InvalidParams);
            } else {
              assert.equal(outcome.value.isError, true, label);
              const text = outcome.value.content.find(row => row.type === 'text')?.text ?? '';
              assert.equal(JSON.parse(text).code, code, label);
              assert.ok(!text.includes(workspaceRoot));
            }
          });
        const issued = yield* registry.issue({ ...request, capabilities: new Set(['project-code']) });
        const scopeOfSession = registry.resolve(tokenOf(issued));
        const session = yield* scopeOfSession;
        assert.ok(session);
        assert.ok(ordinary);
        const provider = {
          ...session,
          isSessionCurrent: Effect.map(scopeOfSession, current =>
            current?.thread.providerSessionId === session.thread.providerSessionId &&
            current.capabilities.has('project-code')),
        };
        yield* deny('read-only client', readOnly, 'unavailable');
        yield* deny('full access without a file grant', {
          ...readOnly, client: { ...readOnly.client, access: 'full-access' },
        }, 'unavailable');
        yield* deny('inbound paired', {
          ...readOnly, capabilities: provider.capabilities, linkedEnvironments: true,
          client: { ...readOnly.client, linked: true },
        }, 'capability_denied');
        yield* deny('ordinary provider', ordinary, 'unavailable');
        yield* deny('missing caller', { ...provider, thread: undefined }, 'capability_denied');
        yield* deny('unrelated thread', provider, 'unavailable', { threadId: otherThread });
        yield* deny('different project', provider, 'invalid-scope', { projectId: 'other' });
        let checks = 0;
        yield* deny('withdrawn during read', {
          ...provider, isSessionCurrent: Effect.sync(() => ++checks === 1),
        }, 'capability_denied');
        assert.equal(checks, 2);
        const authorizedClient = { ...readOnly, capabilities: new Set([...readOnly.capabilities, 'project-code']) };
        for (const caller of [provider, authorizedClient]) {
          const succeeded = yield* call(caller);
          assert.notEqual(succeeded.isError, true, JSON.stringify(succeeded.content));
          const value = JSON.parse(succeeded.content.find(row => row.type === 'text')?.text ?? '').value;
          assert.deepEqual(
            value.nodes.map((node: { name: string }) => node.name),
            ['greet', 'separate'],
          );
          assert.equal(value.checkoutPath, workspaceRoot);
        }
        yield* registry.revokeProviderSession(issued.config.providerSessionId);
        yield* deny('revoked provider session', provider, 'capability_denied');
      }),
    );
  },
);
