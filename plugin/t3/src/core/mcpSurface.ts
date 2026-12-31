import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Logger from 'effect/Logger';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { isOptional } from 'effect/SchemaAST';
import * as Sink from 'effect/Sink';
import * as Stdio from 'effect/Stdio';
import * as Stream from 'effect/Stream';
import * as McpProtocol from 'effect/ai/McpProtocol';
import { CallToolResult, Tool as McpTool, ToolJson } from 'effect/ai/McpSchema';
import * as McpServer from 'effect/ai/McpServer';
import * as Tool from 'effect/ai/Tool';
import * as Toolkit from 'effect/ai/Toolkit';
import { conversationReadRequest } from '../lcm/standaloneConversation.ts';
import { decisionReadRequest } from '../standaloneDecisions.ts';
import { SourceLookupQuery } from './codeSource.ts';
import { deadlineState } from './deadline.ts';
import { ImpactQuery } from './impact.ts';
import { codeText, hasCodeText } from './codeText.ts';
import { ProjectCodeQuery, projectCodeQuerySchema } from './projectCode.ts';
import { checkoutIdentity } from './standaloneIdentity.ts';
import { standaloneCommand, standaloneServerInfo } from './standaloneServerInfo.ts';
import { FrameReadError, FrameWriteError, readFrames, replyFor, writeFrames } from './stdioFrames.ts';
import { maxSurveyPage, standaloneSurveyInput } from './survey.ts';

// The answer's form belongs to this surface. The query that the reader gets has no such field.
const projectCodeInput = projectCodeQuerySchema({ format: Schema.optionalKey(Schema.Literals(['text', 'json'])) });

const toolkit = Toolkit.make(
  Tool.make('tracedecay_code_source', {
    description: 'Read current source by symbol name. Narrow ambiguous matches with a checkout-relative filePath and line.',
    parameters: SourceLookupQuery,
  }),
  Tool.make('tracedecay_project_code', {
    description: 'Start with search (text) or symbols (filePath or name). Use callers, impact or tests with a symbol ' +
      'for static candidates. An answer without users does not show that a symbol is unused, so read its limitations before you delete it. Operation dead-code reviews the whole checkout, or one filePath, for private functions and exports that nothing uses. Impact includes imports. Depth is 1–4, default 1 for callers and 3 for impact and tests. ' +
      'Format text is short and holds every relation and symbol. Format json holds every field. The server sets the default.',
    parameters: projectCodeInput,
  }),
  Tool.make('tracedecay_file_impact', {
    description: 'Read a file’s symbols, direct callers and reaching tests, optionally for one symbol. ' +
      'Includes decisions when history is enabled. This is not node-depth impact. Use tracedecay_project_code with operation impact for that walk.',
    parameters: ImpactQuery,
  }),
  Tool.make('tracedecay_decisions', {
    description: 'Recall saved project decisions or read context for a checkout path, with current citation status.',
    parameters: decisionReadRequest,
  }),
  Tool.make('tracedecay_history', {
    description: 'Recall messages or summaries, expand a cited exchange at its current revision, or read a session handoff.',
    parameters: conversationReadRequest,
  }),
  Tool.make('tracedecay_survey', {
    description: 'List, search or locate checkout paths and report changes. Start at offset 0. ' +
      'To continue, copy next into the same request and omit locate.',
    parameters: standaloneSurveyInput,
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
  survey: Query<typeof standaloneSurveyInput.Type>;
  history?: Query<typeof conversationReadRequest.Type>;
  decisions?: Query<typeof decisionReadRequest.Type>;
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

export type AnswerFormat = 'text' | 'json';
type Present<Input> = (value: unknown, input: Input) => CallToolResult;
const fullResult = (value: unknown) => toolResult(value, false);

// Structured content would hide the text: Claude Code shows a model only the structured part when an answer has both.
const projectCodeResult = (answers: AnswerFormat): Present<typeof projectCodeInput.Type> => (value, { format = answers }) => {
  if (format === 'json' || !record(value) || !hasCodeText(value as object)) return fullResult(value);
  return new CallToolResult({ content: [{ type: 'text', text: codeText(value as Parameters<typeof codeText>[0]) }], isError: false });
};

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

function recoveryFor(reason: string, evidence?: Record<string, unknown>) {
  const diagnostic = record(evidence?.diagnostic);
  if (diagnostic?.problem) return `Start the server in the intended checkout: ${standaloneCommand} <checkout> --mcp`;
  if (typeof diagnostic?.recovery === 'string') return diagnostic.recovery;
  switch (reason) {
    case 'unknown-tool': return 'Use tools/list to choose a supported tool. Graph operations use tracedecay_project_code.';
    case 'invalid-input': return 'Correct the arguments using the input schema in tools/list.';
    case 'deadline-exceeded': return 'Narrow the request or increase --deadline-ms.';
    case 'ambiguous': return 'Use tracedecay_project_code with a symbol narrowed by filePath and line.';
    case 'not-found':
    case 'missing': return 'Check the checkout-relative path or search for the symbol with tracedecay_project_code.';
    case 'unindexed': return 'Choose an indexed source file or use tracedecay_survey to inspect the checkout.';
    case 'stale':
    case 'changed': return 'Read the saved file again and retry with its current revision.';
    default: return 'Check the requested resource and checkout access before retrying.';
  }
}

// A failed union decode also reports errors from unrelated operations.
function projectInputError(input: unknown) {
  const args = record(input);
  if (args?.operation === 'symbols' && args.name === undefined && args.filePath === undefined)
    return 'The symbols operation requires name or filePath.';
  for (const branch of projectCodeInput.members) {
    if (!Schema.is(branch.fields.operation)(args?.operation)) continue;
    if (args?.operation === 'symbols' && args.name === undefined && 'filePath' in branch.fields &&
        isOptional(branch.fields.filePath.ast)) continue;
    const decoded = Schema.decodeUnknownResult(branch, strict)(input);
    if (Result.isFailure(decoded)) return decoded.failure.message;
  }
  return 'Choose an operation listed in the tracedecay_project_code input schema.';
}

/** Programs may parse code answers, so they are JSON unless whoever registered the server for a model asks for text. */
export function makeMcpSurface({ checkoutPath, queries, answers = 'json' }: { checkoutPath: string; queries: Queries; answers?: AnswerFormat }) {
  const errorResult = (input: unknown, reason: string, evidence?: Record<string, unknown>) => toolResult({
    ...evidence, checkoutPath, input, reason,
    recovery: recoveryFor(reason, evidence),
  }, true);

  const handler = <Input>(schema: Schema.Decoder<Input>, query: Query<Input>, explain?: (input: unknown) => string,
    present: Present<Input> = fullResult) => (input: unknown) => Effect.gen(function* () {
    const decoded = yield* Effect.result(Schema.decodeUnknownEffect(schema, strict)(input));
    if (Result.isFailure(decoded)) return errorResult(input, 'invalid-input', { detail: explain?.(input) ?? decoded.failure.message });
    const checkout = yield* Effect.result(checkoutIdentity(checkoutPath));
    if (Result.isFailure(checkout)) return errorResult(input, checkout.failure.reason, {
      diagnostic: checkout.failure.diagnostic,
    });
    const value = yield* query(decoded.success);
    const reason = refusalReason(value);
    return reason ? errorResult(input, reason, record(value)) : present(value, decoded.success);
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
    [toolkit.tools.tracedecay_code_source.name, handler(SourceLookupQuery, queries.source)],
    [toolkit.tools.tracedecay_project_code.name, handler(projectCodeInput, ({ format: _format, ...query }) => queries.projectCode(query),
      projectInputError, projectCodeResult(answers))],
    [toolkit.tools.tracedecay_file_impact.name, handler(ImpactQuery, queries.fileImpact)],
    [toolkit.tools.tracedecay_survey.name, handler(standaloneSurveyInput, input =>
      // Each page is a call for the agent and repeats the branches, so a page is as long as it can be.
      queries.survey(input.branches ? input : { limit: maxSurveyPage, ...input }))],
  ]);
  if (queries.history) handlers.set(toolkit.tools.tracedecay_history.name, handler(conversationReadRequest, queries.history));
  if (queries.decisions) handlers.set(toolkit.tools.tracedecay_decisions.name, handler(decisionReadRequest, queries.decisions));
  return {
    tools: tools.filter(tool => handlers.has(tool.name)),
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
    ...standaloneServerInfo,
    protocols: [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18, McpProtocol.v2025_03_26, McpProtocol.v2024_11_05],
    registrations: McpServer.toolSource({ list: Effect.succeed(surface.tools), call: surface.call }),
  }).pipe(Layer.provide(Layer.succeed(Stdio.Stdio, Stdio.make({
    args: Effect.succeed([]), stdin, stdout: () => stdout, stderr: () => Sink.drain,
  }))));
  yield* Effect.raceFirst(Layer.launch(server), Deferred.await(drained)).pipe(
    Effect.provideService(Logger.CurrentLoggers, new Set([Logger.withConsoleError(Logger.formatSimple)])),
  );
});
