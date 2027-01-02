import type { OrchestrationV2ExecutionNode, OrchestrationV2Run } from '@t3tools/contracts';

/** What a node says about who did its work. */
export type WorkNode = Pick<OrchestrationV2ExecutionNode,
  'id' | 'threadId' | 'runId' | 'parentNodeId' | 'rootNodeId' | 'kind' | 'status' | 'nativeItemRef'>;
export type StepItem = Pick<OrchestrationV2ExecutionNode, 'threadId' | 'runId' | 'status'> & {
  readonly nodeId: OrchestrationV2ExecutionNode['id'] | null;
  readonly nativeItemRef?: WorkNode['nativeItemRef'];
};

/**
 * The node of a tool call for which T3 answers that it has none. T3 saves a step's node only when it says more than
 * the step's item and run do: a step of a subagent, of a restarted run or of a thread without runs keeps its node. Any
 * other step hangs from the root of its run, and T3's own readers put its node back the same way. So ask T3 first. A
 * node that was merely not read proves nothing.
 */
export function omittedStep(
  item: StepItem, run: Pick<OrchestrationV2Run, 'id' | 'threadId' | 'rootNodeId' | 'status'> | null, root: WorkNode | undefined,
): WorkNode | undefined {
  if (item.nodeId === null || item.runId === null || run?.id !== item.runId || run.threadId !== item.threadId ||
    root?.id !== run.rootNodeId || root.kind !== 'root_turn' || root.parentNodeId !== null || root.rootNodeId !== root.id ||
    root.runId !== item.runId || root.threadId !== item.threadId) return;
  return {
    id: item.nodeId, threadId: item.threadId, runId: item.runId, parentNodeId: root.id, rootNodeId: root.id, kind: 'tool_call',
    status: run.status === 'rolled_back' ? 'rolled_back' : item.status, nativeItemRef: item.nativeItemRef ?? null,
  };
}
