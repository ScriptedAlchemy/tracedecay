import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as HttpServer from 'effect/http/HttpServer';
import * as NetAddress from 'effect/net/NetAddress';
import * as McpSchema from 'effect/ai/McpSchema';
import * as McpServer from 'effect/ai/McpServer';

import { hostCode, symbol } from './hostCodeFixture.mjs';
import { serverImports } from './fixtureHost.mjs';

test(
  'emitted feature reads through authenticated, checkout-bound in-process MCP',
  { skip: !process.env.T3_ROOT, timeout: 60000 },
  async t => {
    const { host, scope, workspaceRoot, createThread } = await hostCode(t);
    const otherThread = 'sibling-thread';
    await host.run(createThread({ ...scope, threadId: otherThread }), host.infrastructure);
    const { load } = serverImports();
    const Mcp = await load('mcp/McpHttpServer');
    const { McpInvocationContext } = await load('mcp/McpInvocationContext');
    const { McpSessionRegistry, layer: registryLayer } = await load('mcp/McpSessionRegistry');
    const { ServerEnvironment } = await load('environment/ServerEnvironment');
    const { ThreadManagementService } = await load('orchestration-v2/ThreadManagementService');
    await host.run(
      Effect.gen(function* () {
        const runtime = yield* host.Runtime.FeatureRuntime;
        const tool = runtime.tools.find(tool => tool.declaration.localId === 'code-query');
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
          response.value.nodes.map(row => row.name),
          ['greet', 'separate'],
        );

        const projections = yield* host.Projection.ProjectionStoreV2;
        const mcp = yield* Layer.build(
          Mcp.layerFeatureToolkit.pipe(
            Mcp.withFeatureRuntime,
            Layer.provideMerge(Mcp.layerInProcessMcpServer),
            Layer.provide(
              Layer.mock(ThreadManagementService)({
                getThreadShell: id => projections.getThreadShell(id).pipe(Effect.orDie),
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
                Layer.succeed(HttpServer.HttpServer, {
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
        const call = (invocation, target = threadId) =>
          server
            .callTool({ name: tool.name, arguments: { threadId: target, input } })
            .pipe(
              Effect.provideService(McpSchema.McpServerClient, client),
              Effect.provideService(McpInvocationContext, invocation),
            );
        const request = { threadId, providerInstanceId: 'codex' };
        const tokenOf = issue => issue.config.authorizationHeader.slice('Bearer '.length);
        const ordinary = yield* registry.resolve(tokenOf(yield* registry.issue(request)));
        const readOnly = {
          environmentId,
          capabilities: new Set(['orchestration', 'worktree']),
          issuedAt: 0,
          requestNamespace: 'old-comparison',
          thread: undefined,
          client: { sessionId: 'fixture', label: 'Fixture', access: 'read-only' },
        };
        const deny = (label, invocation, target) =>
          Effect.gen(function* () {
            const outcome = yield* call(invocation, target).pipe(Effect.exit);
            if (outcome._tag === 'Failure') {
              assert.equal(label, 'inbound paired', String(outcome.cause));
              assert.ok(Cause.squash(outcome.cause) instanceof McpSchema.InvalidParams);
            } else {
              assert.equal(outcome.value.isError, true, label);
              const text = outcome.value.content.find(row => row.type === 'text').text;
              assert.ok(['unavailable', 'capability_denied'].includes(JSON.parse(text).code), text);
            }
          });
        let active = true;
        let checksUntilRevocation = Infinity;
        let root = workspaceRoot;
        const issued = yield* registry.issue({
          ...request,
          featureRead: {
            runtimeGeneration: 'fixture-provider-generation',
            prepare: () =>
              Effect.sync(() =>
                active
                  ? checkout =>
                      Effect.sync(
                        () =>
                          --checksUntilRevocation > 0 &&
                          active &&
                          checkout.threadId === threadId &&
                          checkout.projectId === projectId &&
                          checkout.workspaceRoot === root &&
                          checkout.worktreePath === null,
                      )
                  : undefined,
              ),
          },
        });
        const provider = yield* registry.resolve(tokenOf(issued));
        assert.ok(provider);
        assert.ok(ordinary);
        yield* deny('prior read-only client', readOnly);
        yield* deny('outside full-access client', {
          ...provider,
          client: { ...readOnly.client, access: 'full-access' },
        });
        yield* deny('inbound paired', {
          ...provider,
          linkedEnvironments: true,
          client: { ...readOnly.client, linked: true },
        });
        yield* deny('ordinary provider', ordinary);
        yield* deny('missing caller', { ...provider, thread: undefined });
        yield* deny('unrelated thread', provider, otherThread);
        root = workspaceRoot + '-moved';
        yield* deny('different checkout', provider);
        root = workspaceRoot;
        // The grant can expire while the project worker is reading the checkout.
        checksUntilRevocation = 2;
        yield* deny('withdrawn during read', provider);
        assert.equal(checksUntilRevocation, 0);
        checksUntilRevocation = Infinity;
        const succeeded = yield* call(provider);
        assert.notEqual(succeeded.isError, true, JSON.stringify(succeeded.content));
        const value = JSON.parse(succeeded.content.find(row => row.type === 'text').text).value;
        assert.deepEqual(
          value.nodes.map(node => node.name),
          ['greet', 'separate'],
        );
        assert.equal(value.checkoutPath, workspaceRoot);
        active = false;
        yield* deny('settled run', provider);
        active = true;
        yield* registry.revokeProviderSession(issued.config.providerSessionId);
        yield* deny('revoked bearer context', provider);
      }),
    );
  },
);
