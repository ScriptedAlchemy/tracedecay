import { isAbsolute } from 'node:path';
import { FeatureEvidenceError, type FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import { NodeId, OrchestrationV2ExecutionNode, RunId, ThreadId } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { commandKind } from '../../../dashboard/src/workspaces/agents/squad/commandKind.ts';
import type { ToolObservation } from '../../../dashboard/src/workspaces/agents/squad/model.ts';
import { claudeItem } from './fileEvidence.ts';
import type { StepItem, WorkNode } from './omittedStep.ts';
import { recordReader } from './recordReader.ts';

const item = Schema.Struct({
  id: Schema.String,
  threadId: ThreadId,
  nodeId: NodeId,
  type: Schema.String,
  runId: Schema.NullOr(RunId),
  status: Schema.Literals(['running', 'pending', 'waiting']),
  input: Schema.optionalKey(Schema.Unknown),
  toolName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  nativeItemRef: Schema.optionalKey(Schema.Unknown),
  changes: Schema.optionalKey(Schema.Unknown),
  fileName: Schema.optionalKey(Schema.Unknown),
  startedAt: Schema.optionalKey(Schema.Unknown),
});
const decode = Schema.decodeUnknownResult(Schema.fromJsonString(item));
const isNativeRef = Schema.is(OrchestrationV2ExecutionNode.fields.nativeItemRef);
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

/** The files a running item names. Its caller still checks each path and the checkout. */
function runningFiles(value: typeof item.Type) {
  // Claude names a file only by its absolute path. Anything else stands in until the call names one.
  const named = (fileName: unknown) => typeof fileName === 'string' && (!claudeItem(value.nativeItemRef) || isAbsolute(fileName));
  const paths = value.type !== 'file_change' ? [readTarget(value)].filter(path => path !== undefined)
    : editedFiles(value.changes) ? value.changes.map(change => change.path)
    : named(value.fileName) ? [value.fileName as string] : [];
  if (!paths.length || typeof value.startedAt !== 'string' || !Number.isFinite(Date.parse(value.startedAt))) return;
  return { paths: [...new Set(paths)], at: value.startedAt, item: { id: value.id, runId: value.runId } };
}

/** What each running call does, and the calls whose nodes T3 left to their items. */
export const toolActivity = Effect.fn('TraceDecay.toolActivity')(function* (
  source: FeatureEvidence['Service'],
  threadId: ThreadId,
  revision: string,
  nodes: readonly OrchestrationV2ExecutionNode[],
  gaps: Set<string>,
  restore: (items: readonly StepItem[]) => Effect.Effect<readonly WorkNode[], FeatureEvidenceError | Schema.SchemaError>,
) {
  const active = new Map<string, WorkNode>(nodes.filter((n) => n.kind === 'tool_call').map((n) => [n.id, n]));
  type Running = NonNullable<ReturnType<typeof activity>> & { files?: NonNullable<ReturnType<typeof runningFiles>> };
  const result = new Map<string, Running | null>();
  // A call can run without a node of its own, but never without a turn.
  if (!active.size && !nodes.some(({ kind }) => kind === 'root_turn')) return { activity: result, calls: [] };
  const page = yield* source.query({ kind: 'turn-item', turnItemFilter: 'active-tools', revision, limit: 48 });
  if (page.revision !== revision) return yield* new FeatureEvidenceError({ reason: 'stale' });
  const detailLimit = 8192;
  const missingDetail = 'Some active tools have no detail.';
  const rows = page.items.filter(row => row.characters <= detailLimit);
  if (page.nextCursor || rows.length < page.items.length) gaps.add(missingDetail);
  const records = recordReader(source, 'turn-item', revision);
  records.want(rows.map(row => row.id));
  const running: (typeof item.Type)[] = [];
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
    if (value.threadId === threadId && value.id === row.id && value.runId === row.runId) running.push(value);
  }
  const calls = yield* restore(running.filter(({ nodeId }) => !active.has(nodeId))
    .map(({ nativeItemRef, ...value }) => ({ ...value, nativeItemRef: isNativeRef(nativeItemRef) ? nativeItemRef : null })));
  for (const node of calls) active.set(node.id, node);
  for (const value of running) {
    const node = active.get(value.nodeId);
    if (!node || node.threadId !== threadId || value.runId !== node.runId) continue;
    // Several active items on the same node do not establish a unique activity.
    const doing = activity(value), files = runningFiles(value);
    result.set(node.id, result.has(node.id) ? null : doing && { ...doing, ...(files && { files }) });
  }
  return { activity: result, calls };
});
