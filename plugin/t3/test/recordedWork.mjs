import { OrchestrationV2DomainEvent } from '@t3tools/contracts';
import * as DateTime from 'effect/DateTime';
import * as Schema from 'effect/Schema';

const decode = Schema.decodeUnknownSync(OrchestrationV2DomainEvent);
const at = seconds => DateTime.add(DateTime.makeUnsafe('2026-12-22T08:00:00Z'), { seconds });

/**
 * One run of a thread, in the shapes that T3 stored for real Claude, Codex and OpenCode threads: run IDs that end in
 * an ordinal, a node for every item, a reasoning item while the model thinks, shell work as one command string and
 * an edit as a unified diff. Only names, paths and text are replaced.
 */
export function recordedRun(threadId, { driver = 'claudeAgent', ordinal = 1 } = {}) {
  const runId = `run:thread:${threadId}:ordinal:${ordinal}`, rootNodeId = `node:${runId}:root`;
  const providerThreadId = `provider-thread:${threadId}`, providerTurnId = `turn:${threadId}:${ordinal}`;
  let sequence = 0, items = 0;
  const event = (type, payload, when) => decode({ id: `${runId}:event:${++sequence}`, threadId, runId, type, payload, occurredAt: at(when) });
  const node = (id, kind, status, start, end, extra = {}) => event('node.updated', {
    id, threadId, runId, rootNodeId, parentNodeId: id === rootNodeId ? null : rootNodeId, kind, status, countsForRun: true,
    providerThreadId, providerTurnId, nativeItemRef: null, runtimeRequestId: null, checkpointScopeId: null,
    startedAt: at(start), completedAt: end === null ? null : at(end), ...extra,
  }, end ?? start);
  const run = (type, status, end) => event(type, {
    id: runId, threadId, ordinal, providerInstanceId: driver, modelSelection: { instanceId: driver, model: 'default' },
    providerThreadId, userMessageId: `message:${runId}`, rootNodeId, activeAttemptId: null, status, requestedAt: at(0),
    startedAt: at(0), completedAt: end === null ? null : at(end), checkpointId: null, contextHandoffId: null,
  }, end ?? 0);
  const item = (kind, status, start, end, details, number = ++items) => {
    const id = `item:${runId}:${number}`, nodeId = `node:${id}`;
    const nativeItemRef = { driver, nativeId: `native-${threadId}-${number}`, strength: 'strong' };
    return [node(nodeId, kind, status, start, end, { nativeItemRef }), event('turn-item.updated', {
      id, threadId, runId, nodeId, providerThreadId, providerTurnId, nativeItemRef, parentItemId: null, ordinal: number,
      status, title: null, startedAt: at(start), completedAt: end === null ? null : at(end), updatedAt: at(end ?? start), ...details,
    }, end ?? start)];
  };
  const edit = (fileName, diffStr, start, end = null, number) => item('tool_call', end === null ? 'running' : 'completed', start, end, driver === 'codex'
    ? { type: 'file_change', fileName, diffStr, changes: [{ operation: 'update', path: fileName }] }
    : { type: 'file_change', fileName, diffStr }, number);
  return {
    begin: () => [run('run.created', 'running', null), node(rootNodeId, 'root_turn', 'running', 0, null)],
    end: (status, when) => [node(rootNodeId, 'root_turn', status, 0, when), run('run.updated', status, when)],
    command: (input, start, end = null, status = end === null ? 'running' : 'completed') =>
      item('tool_call', status, start, end, { type: 'command_execution', input, ...(end !== null && { output: '' }) }),
    edit,
    /** Completes the edit that the last item began. */
    finishEdit: (fileName, diffStr, start, end) => edit(fileName, diffStr, start, end, items),
    read: (file_path, start, end = null) => item('tool_call', end === null ? 'running' : 'completed', start, end,
      { type: 'dynamic_tool', toolName: 'Read', input: { file_path, offset: 1, limit: 40 } }),
    search: (pattern, results, start, end) => item('tool_call', 'completed', start, end, { type: 'file_search', pattern, results }),
    think: start => item('reasoning', 'running', start, null, { type: 'reasoning', text: '', streaming: true }),
    /** A task the run delegated. T3 gives one that it starts itself a thread of its own. */
    delegate: (id, title, start, { childThreadId = null, end = null } = {}) => [
      node(id, 'subagent', end === null ? 'running' : 'completed', start, end),
      event('subagent.updated', { id, threadId, runId, parentNodeId: rootNodeId, origin: childThreadId ? 'app_owned' : 'provider_native', createdBy: 'agent', driver,
        providerInstanceId: driver, providerThreadId: null, childThreadId, nativeTaskRef: null, title, prompt: 'Review', model: null,
        status: end === null ? 'running' : 'completed', result: null, startedAt: at(start), completedAt: end === null ? null : at(end), updatedAt: at(end ?? start) }, end ?? start),
    ],
    ask: (requestId, start) => {
      const id = `item:${runId}:ask`, nodeId = `node:${id}`;
      return [node(nodeId, 'approval_request', 'waiting', start, null, { runtimeRequestId: requestId }),
        event('turn-item.updated', { id, threadId, runId, nodeId, providerThreadId, providerTurnId, nativeItemRef: null, parentItemId: null,
          ordinal: 99, status: 'waiting', title: null, startedAt: at(start), completedAt: null, updatedAt: at(start),
          type: 'approval_request', requestId, requestKind: 'command', reason: 'Run the release script' }, start),
        event('runtime-request.updated', { id: requestId, nodeId, providerTurnId, nativeRequestRef: null, kind: 'command', status: 'pending',
          createdAt: at(start), resolvedAt: null, responseCapability: { type: 'live', providerSessionId: 'session' } }, start)];
    },
  };
}
