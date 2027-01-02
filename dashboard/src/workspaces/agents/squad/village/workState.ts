import type { Operation } from '../model.ts';
import type { Resident } from './residents.ts';
import { stateWords } from '../agentState.ts';
import { isActive } from './residents.ts';

/** What a thread's own evidence says it is doing. Each one has its own pose and prop in `workScene.ts`. */
export const workLabels = {
  asking: stateWords['needs-you'],
  editing: 'Editing',
  reading: 'Reading',
  testing: 'Running tests',
  searching: 'Searching files',
  web: 'Searching the web',
  command: 'Running a command',
  messaging: 'Sending a message',
  thinking: 'Thinking',
  delegating: 'Waiting for its agents',
  working: stateWords.working,
  blocked: stateWords.waiting,
  failed: stateWords.failed,
  interrupted: stateWords.paused,
  finished: stateWords.done,
} as const;
export type WorkKind = keyof typeof workLabels;

const operationWork: Readonly<Record<string, WorkKind>> = {
  file_change: 'editing', test: 'testing', file_search: 'searching', web_search: 'web', command: 'command',
  message: 'messaging', thinking: 'thinking', subagent: 'delegating',
};
// Calls that overlap are all named in the label. The body shows the first of these.
const order: readonly WorkKind[] = ['testing', 'editing', 'reading', 'searching', 'web', 'command', 'messaging', 'thinking',
  'working', 'delegating'];

function operationKind({ kind, target }: Operation): WorkKind {
  // Only a native read names the file of a running lookup.
  if (kind === 'file_search' && target) return 'reading';
  return Object.hasOwn(operationWork, kind) ? operationWork[kind]! : 'working';
}

/**
 * The thread's present state, or nothing when its evidence is silent. A request outranks the calls that wait
 * for it, and a running call outranks the way an earlier run ended.
 */
export function workOf(row: Resident): WorkKind | undefined {
  const { actor, active, requests, recorded } = row;
  if (recorded || actor.retained) return;
  if (requests) return 'asking';
  const running = new Set(active.map(operationKind));
  const first = order.find(kind => running.has(kind));
  if (first) return first;
  switch (actor.status) {
    case 'waiting': return 'blocked';
    case 'failed': return 'failed';
    case 'interrupted':
    case 'cancelled': return 'interrupted';
    case 'completed': return 'finished';
  }
  if (isActive(actor.status)) return 'working';
  if (actor.settled || actor.status !== null || !actor.lastRun) return;
  const { status } = actor.lastRun;
  return status === 'completed' ? 'finished' : status === 'failed' ? 'failed' : 'interrupted';
}

const fileName = (path: string) => path.split('/').at(-1)!;

/** Every current activity in words. A call that names no file says so instead of borrowing a place. */
export function workLines(row: Resident, kind: WorkKind | undefined): string[] {
  if (!kind) return [];
  const { active, requests, wants } = row;
  // The calls behind a request wait with it, so only the request is news.
  if (kind === 'asking') return [workLabels.asking, ...(wants ? [wants] : []), ...(requests > 1 ? [`${requests} requests`] : [])];
  const lines: string[] = [];
  const delegates = active.filter(({ kind }) => kind === 'subagent').length;
  for (const op of active) {
    const work = operationKind(op);
    if (work === 'delegating') continue;
    const line = work === 'working' ? op.label : op.target ? `${workLabels[work]} ${fileName(op.target.path)}` : workLabels[work];
    if (!lines.includes(line)) lines.push(line);
  }
  if (delegates) lines.push(delegates === 1 ? 'Waiting for 1 agent' : `Waiting for ${delegates} agents`);
  return lines.length ? lines : [workLabels[kind]];
}

/** A running call on a card. An edit that has not finished is not in the file yet, so its line says so. */
export function callText({ kind, label, target }: Operation) {
  const file = target && target.path + (target.more ? ` and ${target.more} more` : '');
  if (kind === 'file_change') return `${file ? 'Editing ' + file : label} · not finished`;
  return file ? `${label} · ${file}` : label;
}

/** Whether the shown activity happens at a file that its own evidence names. A request holds up the call behind it, at that call's file. */
export const placed = (row: Resident, kind: WorkKind | undefined) =>
  row.active.some(op => op.target && !op.target.more && op.target.checkoutId === row.actor.checkout?.id && (kind === 'asking' || operationKind(op) === kind));

/**
 * The files of a thread's latest search, for as long as no later work has been recorded. One match is a place, not a list.
 * A partial history cannot prove which search was the latest.
 */
export function searchMatches({ actor, active, recorded }: Resident): readonly string[] | undefined {
  if (recorded || actor.retained || actor.historyIncomplete || !actor.checkout || active.some(op => op.target)) return;
  const tools = actor.tools ?? [];
  let latest = tools[0];
  for (const tool of tools) if (Date.parse(tool.at) >= Date.parse(latest!.at)) latest = tool;
  const access = latest?.fileAccess;
  if (!latest || access?.kind !== 'search' || access.paths.length < 2 || latest.status !== 'completed' ||
      latest.checkoutId !== actor.checkout.id) return;
  const at = Date.parse(latest.at);
  if (!Number.isFinite(at) || (actor.files ?? []).some(file => file.kind === 'file_change' && Date.parse(file.at) > at)) return;
  return access.paths;
}
