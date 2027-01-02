import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as Context from 'effect/Context';
import * as McpSchema from 'effect/ai/McpSchema';
import * as McpServer from 'effect/ai/McpServer';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { factsDomain } from '../src/facts/definition.ts';
import { identity } from '../src/schema.ts';
import { serverImports } from './fixtureHost.mjs';

const clientInfo = { name: 'facts-fixture', version: '1' };
const protocolVersion = '2025-06-18';

/** The panel's route into T3: a signed-in client that runs a declared domain command. */
export const panel = (host, scope) => (command, input, commandId) => Effect.gen(function* () {
  const { catalog } = yield* host.Runtime.FeatureRuntime;
  return yield* (yield* host.Domain.DomainCommit).execute({
    ...identity, generation: catalog[0].generation, scope, domainId: factsDomain.localId, requestId: 'request-' + commandId,
    commandId, commandName: command.localId, commandVersion: command.version, input,
  }, host.principal);
});

/** T3's own MCP server with the tools it registers for the plugin. */
export const mcpServer = host => Effect.gen(function* () {
  const { load } = serverImports();
  const [Mcp, { ThreadManagementService }] = yield* Effect.promise(() => Promise.all([
    load('mcp/McpHttpServer'), load('orchestration-v2/ThreadManagementService')]));
  const runtime = yield* host.Runtime.FeatureRuntime;
  const projections = yield* host.Projection.ProjectionStoreV2;
  return Context.get(yield* Layer.build(Mcp.layerFeatureToolkit.pipe(
    Layer.provide(Layer.succeed(host.Runtime.FeatureRuntime, runtime)),
    Layer.provideMerge(Mcp.layerInProcessMcpServer),
    Layer.provide(Layer.mock(ThreadManagementService)({
      getThreadShell: id => projections.getThreadShell(id).pipe(Effect.orDie),
    })),
  )), McpServer.McpServer);
});

/** An agent's route: T3's MCP server, with the credential T3 gives the thread's provider session. */
export const agents = host => Effect.gen(function* () {
  const { McpInvocationContext } = yield* Effect.promise(() => serverImports().load('mcp/McpInvocationContext'));
  const runtime = yield* host.Runtime.FeatureRuntime;
  const server = yield* mcpServer(host);
  const client = McpSchema.McpServerClient.of({
    clientId: 1, protocolVersion, clientCapabilities: {}, clientInfo,
    initializePayload: { protocolVersion, capabilities: {}, clientInfo }, getClient: Effect.die('Unexpected client callback'),
  });
  return threadId => (localId, input, commandId) => server.callTool({
    name: runtime.tools.find(tool => tool.declaration.localId === localId).name,
    arguments: { input, ...(commandId && { commandId }) },
  }).pipe(
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provideService(McpInvocationContext, {
      environmentId: host.environmentId, capabilities: new Set(['orchestration', 'project-code']), issuedAt: 0,
      requestNamespace: 'facts', thread: { threadId, providerSessionId: 'session-' + threadId, providerInstanceId: 'codex' },
    }),
    Effect.map(({ isError, content }) => {
      const body = JSON.parse(content.find(row => row.type === 'text').text);
      return isError ? { ...body, error: body.code } : body;
    }),
  );
});

export function database(host) {
  const file = join(dirname(host.workspaceRoot), 'host.sqlite');
  const open = (use, options = {}) => { const db = new DatabaseSync(file, options); try { return use(db); } finally { db.close(); } };
  const rows = (sql, ...args) => open(db => db.prepare(sql).all(...args), { readOnly: true });
  return {
    rows, write: (sql, ...args) => open(db => db.prepare(sql).run(...args)),
    facts: projectId => rows(`SELECT record_key AS key, value_json AS value FROM plugin_project_records
      WHERE collection_id = 'facts' AND project_id = ? ORDER BY record_key`, projectId).map(row => ({ ...row })),
    /** Every row of every table, for text that must be gone from all of them. */
    dump: () => rows("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'shadow')")
      .map(({ name }) => JSON.stringify(rows(`SELECT * FROM main."${name.replaceAll('"', '""')}"`))).join('\n'),
  };
}

export const items = answer => {
  assert.ok(answer.value, JSON.stringify(answer));
  return answer.value.items;
};
