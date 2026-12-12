import type { FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import type { OrchestrationV2ExecutionNode, ThreadId } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';

const item = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  nodeId: Schema.String,
  type: Schema.String,
  runId: Schema.NullOr(Schema.String),
  status: Schema.Literals(['running', 'pending', 'waiting']),
  input: Schema.optionalKey(Schema.Unknown),
  toolName: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const decode = Schema.decodeUnknownResult(Schema.fromJsonString(item));

// Keep the classification. Never store the input, query text or command output.
function activity({ type, input, toolName }: typeof item.Type) {
  if (type === 'web_search') return { kind: type, label: 'Searching the web' };
  if (type === 'file_search') return { kind: type, label: 'Searching files' };
  if (type === 'file_change') return { kind: type, label: 'Editing files' };
  if (type === 'command_execution' && typeof input === 'string') {
    const command = input.trim();
    if (
      /^(?:(?:npm|pnpm|yarn|bun|vp|cargo|go|bazel|deno) (?:run )?test|(?:npx |pnpm exec )?(?:vitest|jest|pytest)|node --test|python3? -m pytest)(?:\s|$)/.test(
        command,
      )
    )
      return { kind: 'test', label: 'Running tests' };
    if (/^(?:rg|grep|find|git grep|fd)\s/.test(command))
      return { kind: 'file_search', label: 'Searching files' };
    return { kind: 'command', label: 'Running a command' };
  }
  if (type === 'dynamic_tool') {
    if (['send_message', 't3_thread_send', 'SendMessage'].includes(toolName ?? ''))
      return { kind: 'message', label: 'Sending a message' };
    if (['Grep', 'Glob', 'Read', 'read_file', 't3_project_code_query'].includes(toolName ?? ''))
      return { kind: 'file_search', label: 'Looking through code' };
    if (['WebSearch', 'WebFetch', 'web_search', 'web_fetch'].includes(toolName ?? ''))
      return { kind: 'web_search', label: 'Researching on the web' };
  }
  return null;
}

export const toolActivity = Effect.fn('TraceDecay.toolActivity')(function* (
  source: FeatureEvidence['Service'],
  threadId: ThreadId,
  revision: string,
  nodes: readonly OrchestrationV2ExecutionNode[],
  gaps: Set<string>,
) {
  const active = new Map(nodes.filter((n) => n.kind === 'tool_call').map((n) => [String(n.id), n]));
  const result = new Map<string, ReturnType<typeof activity>>();
  if (!active.size) return result;
  const query = yield* source
    .query({ kind: 'turn-item', turnItemFilter: 'active-tools', revision, limit: 48 })
    .pipe(Effect.result);
  if (Result.isFailure(query)) {
    if (!['undeclared', 'invalid-input'].includes(query.failure.reason)) return yield* query.failure;
    return result;
  }
  if (query.success.nextCursor) gaps.add('Some active tools have no detail.');
  for (const row of query.success.items) {
    if (row.characters > 8192) continue;
    const body = yield* source.readRecord({ kind: 'turn-item', id: row.id, revision, offset: 0, limit: 8192 });
    if (body.nextOffset !== null) continue;
    const parsed = decode(body.json);
    if (Result.isFailure(parsed)) continue;
    const value = parsed.success;
    const node = active.get(value.nodeId);
    if (!node || value.threadId !== threadId || value.id !== row.id || value.runId !== node.runId) continue;
    // Several active items on the same node do not establish a unique activity.
    result.set(node.id, result.has(node.id) ? null : activity(value));
  }
  return result;
});
