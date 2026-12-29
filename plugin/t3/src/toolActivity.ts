import { FeatureEvidenceError, type FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import type { OrchestrationV2ExecutionNode, ThreadId } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { commandKind } from '../../../dashboard/src/workspaces/agents/squad/commandKind.ts';
import type { ToolObservation } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { recordReader } from './recordReader.ts';

const item = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  nodeId: Schema.String,
  type: Schema.String,
  runId: Schema.NullOr(Schema.String),
  status: Schema.Literals(['running', 'pending', 'waiting']),
  input: Schema.optionalKey(Schema.Unknown),
  toolName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  nativeItemRef: Schema.optionalKey(Schema.Unknown),
  changes: Schema.optionalKey(Schema.Unknown),
  fileName: Schema.optionalKey(Schema.Unknown),
  startedAt: Schema.optionalKey(Schema.Unknown),
});
const decode = Schema.decodeUnknownResult(Schema.fromJsonString(item));
const commandLabels = { test: 'Running tests', file_search: 'Searching files', command: 'Running a command' };

// Keep the classification. Never store the input, query text or command output.
export function activity({ type, input, toolName }: Pick<typeof item.Type, 'type' | 'input' | 'toolName'>):
  { kind: ToolObservation['kind'] | 'file_change'; label: string } | null {
  if (type === 'web_search') return { kind: type, label: 'Searching the web' };
  if (type === 'file_search') return { kind: type, label: 'Searching files' };
  if (type === 'file_change') return { kind: type, label: 'Editing files' };
  if (type === 'command_execution' && typeof input === 'string') {
    const kind = commandKind(input);
    return { kind, label: commandLabels[kind] };
  }
  if (type === 'dynamic_tool') {
    const name = toolName?.replace(/^(?:mcp__t3[-_]code__|t3[-_]code\.)/, '') ?? '';
    if (['send_message', 't3_thread_send', 't3_thread_send_attachments', 'SendMessage', 'send_to_user'].includes(name))
      return { kind: 'message', label: 'Sending a message' };
    if (['Grep', 'Glob', 'Read', 'read_file', 't3_project_code_query'].includes(name))
      return { kind: 'file_search', label: 'Looking through code' };
    if (['WebSearch', 'WebFetch', 'web_search', 'web_fetch'].includes(name))
      return { kind: 'web_search', label: 'Researching on the web' };
  }
  return null;
}

const readInput = Schema.decodeUnknownResult(Schema.Struct({ file_path: Schema.NonEmptyString }));
const readFields = new Set(['file_path', 'offset', 'limit', 'pages']);
const claudeItem = Schema.is(Schema.Struct({ driver: Schema.Literal('claudeAgent') }));
const editedFiles = Schema.is(Schema.Array(Schema.Struct({ path: Schema.NonEmptyString })));

/** The Claude adapter retains the native Read input. Generic tool names and shell text do not prove a file target. */
export function readTarget({ type, toolName, nativeItemRef, input }: {
  readonly type: string; readonly toolName?: string | null | undefined;
  readonly nativeItemRef?: unknown; readonly input?: unknown;
}) {
  if (type !== 'dynamic_tool' || toolName !== 'Read' || !claudeItem(nativeItemRef)) return;
  const decoded = readInput(input);
  if (Result.isFailure(decoded) || input === null || typeof input !== 'object' || Array.isArray(input) ||
    !Object.keys(input).every(key => readFields.has(key))) return;
  return decoded.success.file_path;
}

/** The one file a running item names. Its caller still checks the path and the checkout. */
function runningFile(value: typeof item.Type) {
  // Claude's file name describes a tool result until the provider supplies the change itself.
  const paths = value.type !== 'file_change' ? [readTarget(value)]
    : editedFiles(value.changes) ? value.changes.map(change => change.path)
    : typeof value.fileName === 'string' && !claudeItem(value.nativeItemRef) ? [value.fileName] : [];
  const [path] = paths;
  if (!path || new Set(paths).size !== 1 || typeof value.startedAt !== 'string' || !Number.isFinite(Date.parse(value.startedAt)))
    return;
  return { path, at: value.startedAt, item: { id: value.id, runId: value.runId } };
}

export const toolActivity = Effect.fn('TraceDecay.toolActivity')(function* (
  source: FeatureEvidence['Service'],
  threadId: ThreadId,
  revision: string,
  nodes: readonly OrchestrationV2ExecutionNode[],
  gaps: Set<string>,
) {
  const active = new Map(nodes.filter((n) => n.kind === 'tool_call').map((n) => [String(n.id), n]));
  type Running = NonNullable<ReturnType<typeof activity>> & { file?: NonNullable<ReturnType<typeof runningFile>> };
  const result = new Map<string, Running | null>();
  if (!active.size) return result;
  const query = yield* source
    .query({ kind: 'turn-item', turnItemFilter: 'active-tools', revision, limit: 48 })
    .pipe(Effect.result);
  if (Result.isFailure(query)) {
    if (!['undeclared', 'invalid-input'].includes(query.failure.reason)) return yield* query.failure;
    return result;
  }
  if (query.success.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
  const detailLimit = 8192;
  const missingDetail = 'Some active tools have no detail.';
  const rows = query.success.items.filter(row => row.characters <= detailLimit);
  if (query.success.nextCursor || rows.length < query.success.items.length) gaps.add(missingDetail);
  const records = recordReader(source, 'turn-item', revision);
  records.want(rows.map(row => row.id));
  for (const row of rows) {
    const body = yield* records.read(row.id, 0, detailLimit);
    if (body.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
    if (body.nextOffset !== null) {
      gaps.add(missingDetail);
      continue;
    }
    const parsed = decode(body.json);
    if (Result.isFailure(parsed)) continue;
    const value = parsed.success;
    const node = active.get(value.nodeId);
    if (!node || node.threadId !== threadId || value.threadId !== threadId || value.id !== row.id ||
      value.runId !== node.runId || value.runId !== row.runId) continue;
    // Several active items on the same node do not establish a unique activity.
    const running = activity(value), file = runningFile(value);
    result.set(node.id, result.has(node.id) ? null : running && { ...running, ...(file && { file }) });
  }
  return result;
});
