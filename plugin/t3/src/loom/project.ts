import { agentWork, agentWord, recordWord } from '../../../../dashboard/src/workspaces/agents/squad/agentState.ts';
import type { Actor, Squad } from '../../../../dashboard/src/workspaces/agents/squad/model.ts';
import type {
  JourneyEvent, JourneyEventKind, JourneyLane, JourneyProjection, JourneyRelation,
} from '../../../../dashboard/src/viz/temporal/types.ts';
import { datedStops, weaveThreads } from '../../../../dashboard/src/workspaces/loom/weave.ts';
import { threadKey } from '../projection.ts';
import type { ThreadSummary } from '../schema.ts';

export interface ProjectSnapshot {
  squad: Squad;
  threads: readonly ThreadSummary[];
}

// The worker emits canonical UTC instants. Date.parse alone also accepts local
// dates and silently normalizes impossible days.
export function observationTime(at: string | null) {
  if (!at) return null;
  const ms = Date.parse(at);
  return Number.isFinite(ms) && new Date(ms).toISOString() === at ? ms / 1000 : null;
}

// While seeking, keep the same observation across refreshes. A dropped
// observation has no cursor, even if another record now occupies its index.
export function activityCursor(events: readonly Pick<JourneyEvent, 'id'>[], pinned: string | null) {
  return pinned === null ? events.length - 1 : events.findIndex(event => event.id === pinned);
}

export function cyclicParentage(id: string, owners: ReadonlyMap<string, Pick<Actor, 'parentId' | 'link'>>) {
  const seen = new Set<string>();
  let ancestor: string | null = id;
  while (ancestor !== null) {
    if (seen.has(ancestor)) return true;
    seen.add(ancestor);
    const row = owners.get(ancestor);
    ancestor = row?.link === 'linked' ? row.parentId : null;
  }
  return false;
}

export function projectThreads({ squad, threads }: ProjectSnapshot) {
  // Only owning summaries establish thread identity. A provider execution
  // node can appear in the roster without having a T3 thread of its own.
  const owners = new Map(squad.actors.flatMap(actor =>
    actor.threadId && actor.id === threadKey(actor.threadId) ? [[actor.id, actor] as const] : []));
  const events: JourneyEvent[] = [];
  const relations: JourneyRelation[] = [];
  const lanes: JourneyLane[] = [];
  const problems = new Set<string>();
  const byLane = new Map<string, (JourneyEvent & { time: number })[]>();
  function observe(laneId: string, at: string | null, kind: JourneyEventKind, ref: string, label: string,
    detail: string | null = null) {
    if (at == null) return;
    const time = observationTime(at);
    if (time === null) {
      problems.add('Some observations had invalid dates.');
      return;
    }
    const lane = byLane.get(laneId) ?? [];
    lane.push({
      id: JSON.stringify([laneId, kind, ref, at]), laneId, time, kind, label, detail, ref,
      grade: 'exact', source: 'recorded_event', sequence: lane.length,
    });
    byLane.set(laneId, lane);
  }

  for (const actor of owners.values()) {
    if (actor.historyIncomplete) problems.add('Some thread history is incomplete.');
    for (const tool of actor.tools ?? []) {
      observe(actor.id, tool.at, tool.kind === 'test' ? 'test_run' : 'tool_call', tool.id,
        tool.kind.replaceAll('_', ' ') + ' · ' + recordWord(tool.status),
        tool.exitCode === undefined ? null : 'Exit code ' + tool.exitCode);
    }
    for (const file of actor.files ?? []) {
      if (file.kind !== 'file_change') continue;
      observe(actor.id, file.at, 'file_edit', JSON.stringify([file.id, file.path]),
        'File change · ' + recordWord(file.status), file.path);
    }
  }
  for (const receipt of squad.deliveries ?? []) {
    const sender = owners.get(threadKey(receipt.senderThreadId));
    const recipient = threadKey(receipt.recipientThreadId);
    if (sender && owners.has(recipient))
      observe(recipient, receipt.at, 'message_other', receipt.messageId, 'Message received', 'From ' + sender.name);
  }

  // Squad merges status across observations. Only the unmerged child record
  // dates a delegation. A root turn may start much later than its thread.
  const declaredParents = new Map<string, string>();
  const delegates = new Map<string, ThreadSummary['actors'][number] | null>();
  for (const thread of threads) {
    for (const row of thread.actors) {
      if (!owners.has(row.id)) continue;
      if (row.id === threadKey(thread.threadId)) {
        if (row.link === 'linked' && row.parentId) declaredParents.set(row.id, row.parentId);
        observe(row.id, row.startedAt, 'session_start', thread.threadId, 'Turn started');
      } else if (row.childThreadId && row.id === threadKey(row.childThreadId)) {
        delegates.set(row.id, delegates.has(row.id) ? null : row);
      }
    }
  }
  for (const [id, child] of delegates) {
    if (!child) {
      problems.add('Ambiguous delegations are hidden.');
      continue;
    }
    const start = observationTime(child.startedAt);
    const end = observationTime(child.endedAt);
    if (start !== null && end !== null && end < start) {
      problems.add('Inconsistent delegation dates are hidden.');
      continue;
    }
    observe(id, child.startedAt, 'session_start', id, 'Delegation started');
    observe(id, child.endedAt, 'session_end', id, 'Delegation ended');
    const parent = child.parentId && owners.get(child.parentId);
    const owner = owners.get(id);
    if (!parent || !owner || owner.link !== 'linked' || child.link !== 'linked' ||
      owner.parentId !== parent.id || start === null) continue;
    if (declaredParents.has(id) && declaredParents.get(id) !== parent.id) {
      problems.add('Conflicting delegation links are hidden.');
      continue;
    }
    if (cyclicParentage(id, owners)) {
      problems.add('Cyclic delegations are hidden.');
      continue;
    }
    observe(parent.id, child.startedAt, 'spawn', id, 'Delegated to ' + owner.name);
    relations.push({
      id: JSON.stringify(['delegation', parent.id, id]), kind: 'spawn', fromLaneId: parent.id,
      toLaneId: id, time: start, grade: 'explicit', basis: parent.name + ' → ' + owner.name,
    });
  }

  const parents = new Map(relations.map(link => [link.toLaneId, link.fromLaneId]));
  const providers = new Map<string, { id: string; lanes: number; messages: number }>();
  let start = Infinity, end = -Infinity, messages = 0;
  for (const [id, actor] of owners) {
    const observations = byLane.get(id);
    if (!observations || !actor.threadId) continue;
    const times = observations.map(event => event.time);
    const first = Math.min(...times), last = Math.max(...times);
    start = Math.min(start, first);
    end = Math.max(end, last);
    events.push(...observations);
    const receipts = observations.filter(event => event.kind === 'message_other').length;
    const provider = providers.get(actor.provider) ?? { id: actor.provider, lanes: 0, messages: 0 };
    provider.lanes++;
    provider.messages += receipts;
    providers.set(actor.provider, provider);
    messages += receipts;
    const paths = new Set(actor.files?.filter(file => file.kind === 'file_change' && file.status === 'completed')
      .map(file => file.path));
    let depth = 0;
    for (let parent = parents.get(id); parent; parent = parents.get(parent)) depth++;
    // The extent connects measured observations only. Neither endpoint
    // establishes the thread's creation, completion or continuous execution.
    lanes.push({
      id, sessionId: actor.threadId, provider: actor.provider, label: actor.name, agent: null,
      start: first, end: last > first ? last : null, endSource: null,
      parentId: parents.get(id) ?? null, depth, isSubagent: actor.link === 'linked',
      messages: receipts, editedFilesRecorded: paths.size > 0, editedFileCount: paths.size, models: [],
    });
  }
  const projection: JourneyProjection = {
    lanes, events, relations, extent: lanes.length ? { start, end } : null,
    stats: {
      lanes: lanes.length, roots: lanes.length - relations.length,
      subagents: lanes.filter(lane => lane.isSubagent).length, messages,
      openEnded: lanes.filter(lane => lane.end === null).length,
      hollow: lanes.filter(lane => !lane.messages).length, undated: owners.size - lanes.length,
      providers: [...providers.values()],
    },
  };
  const { work } = agentWork(squad);
  const words = new Map(squad.actors.map(actor => {
    const { active, requests } = work.get(actor.id)!;
    return [actor.id, agentWord({ actor, active, requests: requests.length })];
  }));
  return { projection, owners, words, problems: [...problems], stops: datedStops(projection), weave: weaveThreads(projection) };
}
