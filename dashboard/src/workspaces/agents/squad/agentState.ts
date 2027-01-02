import type { Actor, AttentionRequest, Operation, Squad } from './model.ts';

/** T3's own words for a thread. Every surface that says what an agent is doing takes its word from here. */
export const stateWords = {
  'needs-you': 'Needs you',
  working: 'Working',
  queued: 'Queued',
  waiting: 'Waiting',
  done: 'Done',
  paused: 'Paused',
  failed: 'Failed',
  /** Between turns, with no outcome to report. T3 has no word for it either. */
  idle: '',
  unknown: 'Status unavailable',
} as const;
export type AgentState = keyof typeof stateWords;

const reported: Readonly<Record<string, AgentState>> = {
  running: 'working', active: 'working', starting: 'working', preparing: 'working', in_progress: 'working',
  queued: 'queued', pending: 'queued', waiting: 'waiting', idle: 'idle', completed: 'done', failed: 'failed',
  interrupted: 'paused', cancelled: 'paused', paused: 'paused', rolled_back: 'paused',
};
const stateOf = (status: string) => Object.hasOwn(reported, status) ? reported[status]! : 'unknown';

/** An agent with what it is doing and what it asks. */
export interface AgentRow {
  readonly actor: Actor;
  /** Its running calls. */
  readonly active: readonly unknown[];
  /** How many requests it is stopped on. */
  readonly requests: number;
  /** When the one that has waited longest was made. */
  readonly asked?: string | undefined;
}

/**
 * The one state of an agent. A request it is stopped on outranks everything else, because only a person can end it.
 * The calls around that request still count as running in T3, and say nothing about progress.
 */
export function agentState({ actor, active, requests }: Pick<AgentRow, 'actor' | 'active' | 'requests'>): AgentState {
  if (requests > 0) return 'needs-you';
  const own = actor.status === null ? undefined : stateOf(actor.status);
  if (own === 'failed' || own === 'waiting') return own;
  if (active.length) return 'working';
  if (own && own !== 'idle' && own !== 'unknown') return own;
  if (actor.settled) return 'done';
  if (actor.lastRun) return stateOf(actor.lastRun.status);
  // A kept session has left the roster. Nothing about it is unavailable.
  return own ?? (actor.quiet || actor.retained ? 'idle' : 'unknown');
}
export const agentWord = (row: Pick<AgentRow, 'actor' | 'active' | 'requests'>) => stateWords[agentState(row)];

/** How one recorded edit, tool or background task ended. A stopped call is not a paused agent. */
export function recordWord(status: string) {
  const state = stateOf(status);
  return state === 'paused' ? 'Stopped' : state === 'unknown' || state === 'idle' ? '' : stateWords[state];
}

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
/** Longest waiting first. One that T3 gave no time comes last. */
const byWait = (a: string | undefined, b: string | undefined) => a === b ? 0 : !a ? 1 : !b ? -1 : compare(a, b);

/** The agents that need you, most urgent first: whoever has waited longest. */
export function needsYou<Row extends AgentRow>(rows: readonly Row[]): readonly Row[] {
  return rows.filter(row => agentState(row) === 'needs-you').sort((a, b) =>
    byWait(a.asked, b.asked) || compare(a.actor.id, b.actor.id));
}

const threadActor = (threadId: string) => JSON.stringify(['thread', threadId]);

/**
 * The one agent a request stops: the one that T3 names, or else the thread that holds the request. Nobody, when
 * neither is in the roster.
 */
export function askingAgent({ implicated, owner }: AttentionRequest, known: { has(id: string): boolean }) {
  return [implicated?.actorId, threadActor(owner.threadId)].find(id => id !== undefined && known.has(id)) ?? null;
}

const requestKey = ({ owner, response }: AttentionRequest) => JSON.stringify([owner.environmentId, owner.projectId, owner.threadId, owner.requestId, response.type]);
/** Every request once, longest waiting first. Overlapping pages repeat them. */
export const waitingRequests = (requests: readonly AttentionRequest[]) =>
  [...new Map(requests.map(request => [requestKey(request), request])).values()].sort((a, b) => byWait(a.at, b.at));

/** What each agent is doing and asking. */
export function agentWork({ actors, operations, requests }: Pick<Squad, 'actors' | 'operations' | 'requests'>) {
  const work = new Map(actors.map(({ id }) => [id, { active: [] as Operation[], requests: [] as AttentionRequest[] }]));
  for (const operation of operations)
    if (operation.actorId !== null && stateOf(operation.status) === 'working') work.get(operation.actorId)?.active.push(operation);
  const unowned: AttentionRequest[] = [];
  for (const request of waitingRequests(requests)) {
    const id = askingAgent(request, work);
    (id === null ? unowned : work.get(id)!.requests).push(request);
  }
  return { work, unowned };
}

const fileName = (path: string) => path.split('/').at(-1)!;
const files = (path: string, more = 0) => fileName(path) + (more ? ` and ${more} more ${more === 1 ? 'file' : 'files'}` : '');

/**
 * What a request wants, for a person: a sentence, and the file, command or question it is about. The phone's list and
 * the world's card both use this. No identifier and no kind code is in it.
 */
export function requestWords({ kind, target, reason }: Pick<AttentionRequest, 'kind' | 'target' | 'reason'>) {
  const file = target?.kind === 'file' ? target : undefined;
  const named = file && files(file.path, file.more) + (file.outside ? ', outside this project' : '');
  const wants = {
    'file-change': `Wants to edit ${named ?? 'a file'}`,
    'file-read': `Wants to read ${named ?? 'files'}`,
    command: 'Wants to run a command',
    permission: 'Wants permission to continue',
    'mcp-elicitation': 'Needs an answer for a connected tool',
    dynamic_tool_call: 'Wants to use a tool',
    user_input: 'Has a question for you',
    auth_refresh: 'Needs you to sign in again',
  }[kind] ?? 'Needs your answer';
  const about = target?.kind === 'command' ? target.text : file ? file.path : reason;
  return { wants, ...(about && { about }) };
}
