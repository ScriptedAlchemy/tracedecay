import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Logger from 'effect/Logger';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as Sink from 'effect/Sink';
import * as Stdio from 'effect/Stdio';
import * as Stream from 'effect/Stream';
import * as McpProtocol from 'effect/ai/McpProtocol';
import { CallToolResult, Tool as McpTool, ToolJson } from 'effect/ai/McpSchema';
import * as McpServer from 'effect/ai/McpServer';
import * as Tool from 'effect/ai/Tool';
import * as Toolkit from 'effect/ai/Toolkit';
import { resolveCheckout } from './checkoutRoot.ts';
import { SourceLookupQuery } from './codeSource.ts';
import { deadlineState } from './deadline.ts';
import { ImpactQuery } from './impact.ts';
import { ProjectCodeQuery } from './projectCode.ts';
import { FrameReadError, FrameWriteError, readFrames, replyFor, writeFrames } from './stdioFrames.ts';
import { surveyInput } from './survey.ts';

const toolkit = Toolkit.make(
  Tool.make('tracedecay_code_source', {
    description: 'Resolve a symbol by name, optionally narrowed by file and line, and read its current source. ' +
      'Replaces tracedecay_find_exact_symbol and tracedecay_source_body.',
    parameters: SourceLookupQuery,
  }),
  Tool.make('tracedecay_project_code', {
    description: 'Query the checkout code graph. Operation impact replaces tracedecay_impact with incoming ' +
      'dependencies (including imports) at depth 1–4, default 3. Operation tests replaces tracedecay_test_map ' +
      'with static call chains, default 3 hops.',
    parameters: ProjectCodeQuery,
  }),
  Tool.make('tracedecay_file_impact', {
    description: 'Read a file’s symbols, direct callers, reaching tests and saved decisions, optionally for one ' +
      'symbol. This is not node-depth impact. Use tracedecay_project_code with operation impact for that walk.',
    parameters: ImpactQuery,
  }),
  Tool.make('tracedecay_survey', {
    description: 'List, search or locate checkout paths and report changes in the selected Git checkout.',
    parameters: surveyInput,
  }),
);

const strict = { onExcessProperty: 'error' } as const;
const tools = Object.values(toolkit.tools).map(tool => {
  const { schema, definitions } = Schema.toJsonSchemaDocument(tool.parametersSchema, strict);
  // ProjectCodeQuery is a union of structs. MCP also requires the object type
  // at the document root, outside the per-operation alternatives.
  const inputSchema = Schema.decodeUnknownSync(ToolJson)({
    type: 'object', ...schema,
    ...(Object.keys(definitions).length > 0 && { $defs: definitions }),
  });
  return new McpTool({
    name: tool.name, description: Tool.getDescription(tool), inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  });
});

type Query<Input> = (input: Input) => Effect.Effect<unknown, unknown>;
type Queries = {
  source: Query<typeof SourceLookupQuery.Type>;
  projectCode: Query<typeof ProjectCodeQuery.Type>;
  fileImpact: Query<typeof ImpactQuery.Type>;
  survey: Query<typeof surveyInput.Type>;
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function toolResult(value: unknown, isError: boolean) {
  return new CallToolResult({
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: value,
    isError,
  });
}

function refusalReason(value: unknown) {
  const answer = record(value);
  const state = answer?.state;
  if (typeof state === 'string' && state !== 'source' && state !== 'ready') return state;
  const analysis = record(answer?.analysis);
  if (typeof analysis?.state === 'string' && analysis.state !== 'ready') return analysis.state;
  const selection = record(answer?.selection);
  if (selection?.state === 'ambiguous' || selection?.state === 'not-found') return selection.state;
  if (analysis?.selection === 'symbol_not_found') return 'not-found';
  if (analysis?.selection === 'symbol_ambiguous') return 'ambiguous';
  return undefined;
}

export function makeMcpSurface({ checkoutPath, queries }: { checkoutPath: string; queries: Queries }) {
  const errorResult = (input: unknown, reason: string, evidence?: Record<string, unknown>) => toolResult({
    ...evidence, checkoutPath, input, reason,
    recovery: 'Start the server in the intended checkout: standalone.mjs <checkout> --mcp',
  }, true);

  const handler = <Input>(schema: Schema.Decoder<Input>, query: Query<Input>) => (input: unknown) => Effect.gen(function* () {
    const checkout = yield* Effect.result(resolveCheckout(checkoutPath));
    if (Result.isFailure(checkout)) return errorResult(input, checkout.failure.reason, {
      diagnostic: checkout.failure.diagnostic,
    });
    const decoded = yield* Effect.result(Schema.decodeUnknownEffect(schema, strict)(input));
    if (Result.isFailure(decoded)) return errorResult(input, 'invalid-input', { detail: decoded.failure.message });
    const value = yield* query(decoded.success);
    const reason = refusalReason(value);
    return reason ? errorResult(input, reason, record(value)) : toolResult(value, false);
  }).pipe(
    Effect.catch(error => {
      const deadline = deadlineState(error);
      if (deadline) return Effect.succeed(errorResult(input, deadline.state, deadline));
      const detail = record(error);
      const reason = typeof detail?.reason === 'string' ? detail.reason : 'internal-error';
      const diagnostic = record(detail?.diagnostic);
      return Effect.succeed(errorResult(input, reason, diagnostic && { diagnostic }));
    }),
    Effect.catchDefect(() => Effect.succeed(errorResult(input, 'internal-error'))),
  );

  const handlers = new Map<string, (input: unknown) => Effect.Effect<CallToolResult>>([
    [toolkit.tools.tracedecay_code_source.name, handler(SourceLookupQuery, input => queries.source(input))],
    [toolkit.tools.tracedecay_project_code.name, handler(ProjectCodeQuery, input => queries.projectCode(input))],
    [toolkit.tools.tracedecay_file_impact.name, handler(ImpactQuery, input => queries.fileImpact(input))],
    [toolkit.tools.tracedecay_survey.name, handler(surveyInput, input => queries.survey(input))],
  ]);
  return {
    tools,
    call: (name: string, input: unknown) => handlers.get(name)?.(input) ??
      Effect.succeed(errorResult({ name, arguments: input }, 'unknown-tool')),
  };
}

type McpSurface = ReturnType<typeof makeMcpSurface>;
type Streams = { input: AsyncIterable<Uint8Array>; output: Parameters<typeof writeFrames>[0] };

export const serveMcpStdio = Effect.fn('TraceDecay.serveMcpStdio')(function* (surface: McpSurface, { input, output }: Streams) {
  const drained = yield* Deferred.make<void, FrameReadError | FrameWriteError>();
  const write = writeFrames(output);
  // Effect's stdio parser assumes well-formed NDJSON and can retry stream
  // failures. Apply the shared byte limit and JSON-RPC validation first and
  // let the outer scope terminate on an I/O failure.
  const stdin = readFrames(input).pipe(
    Stream.filterMapEffect(frame => {
      if (frame.kind === 'request' || (frame.kind === 'notification' &&
          (frame.method === 'notifications/initialized' || frame.method === 'notifications/cancelled'))) {
        const { kind, ...message } = frame;
        return Effect.succeed(Result.succeed(Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')));
      }
      const reply = replyFor(frame);
      const skip = Result.fail(undefined);
      return reply ? Effect.as(write(reply), skip) : Effect.succeed(skip);
    }),
    Stream.catch(error => Stream.fromEffectDrain(Deferred.fail(drained, error))),
  );
  const stdout = Sink.forEach((chunk: string | Uint8Array) =>
    write(JSON.parse(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))).pipe(
      Effect.catch(error => Effect.andThen(Deferred.fail(drained, error), Effect.never)),
    ),
  ).pipe(Sink.onExit(exit => exit._tag === 'Success' ? Deferred.succeed(drained, undefined) : Effect.void));

  const server = McpServer.layerStdio({
    name: 'TraceDecay', version: '1.0.0',
    protocols: [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18, McpProtocol.v2025_03_26, McpProtocol.v2024_11_05],
    registrations: McpServer.toolSource({ list: Effect.succeed(surface.tools), call: surface.call }),
  }).pipe(Layer.provide(Layer.succeed(Stdio.Stdio, Stdio.make({
    args: Effect.succeed([]), stdin, stdout: () => stdout, stderr: () => Sink.drain,
  }))));
  yield* Effect.raceFirst(Layer.launch(server), Deferred.await(drained)).pipe(
    Effect.provideService(Logger.CurrentLoggers, new Set([Logger.withConsoleError(Logger.formatSimple)])),
  );
});
