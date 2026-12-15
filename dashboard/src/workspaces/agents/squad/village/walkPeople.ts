import { actorLabel, sessionDiscriminators } from '../model.ts';
import type { OperatorAction } from './operator.ts';
import { working, type Resident } from './residents.ts';

export const residentStatusLabels = {
  request: 'Request pending',
  failed: 'Failed',
  waiting: 'Waiting',
  active: 'Working',
  complete: 'Completed',
  idle: 'Idle',
  unknown: 'Status unavailable',
};
type ResidentStatus = keyof typeof residentStatusLabels;

export function residentStatus(row: Resident): ResidentStatus {
  if (row.requests) return 'request';
  if (row.actor.status === 'failed') return 'failed';
  if (row.actor.status === 'waiting') return 'waiting';
  if (working(row)) return 'active';
  if (row.actor.status === 'completed') return 'complete';
  if (row.actor.quiet || row.actor.settled || row.actor.status === 'idle') return 'idle';
  return 'unknown';
}

// A village belongs to one authorized project. Do not conflate thread IDs
// across different checkouts or branches within that project.
export function residentThread(row: Resident) {
  const { threadId, checkout } = row.actor;
  return threadId && JSON.stringify([checkout?.id, checkout?.branch, threadId]);
}

export interface WalkCharacter {
  role: 'traveller' | 'fox' | 'rabbit' | 'gate';
  actorId: string;
  action?: OperatorAction;
  threadId: string;
  name: string;
  status: ResidentStatus;
  active: boolean;
  requests: number;
}

export function walkPeople(
  traveller: Resident | undefined,
  shop: readonly Resident[],
  gate: readonly Resident[],
  operator?: OperatorAction,
) {
  const assigned = new Set<string>();
  const roster = new Map<string, Resident>();
  for (const row of [traveller, ...shop, ...gate]) {
    if (row?.actor.threadId) roster.set(row.actor.id, row);
  }
  const names = sessionDiscriminators([...roster.values()].map(row => row.actor));
  const people: WalkCharacter[] = [];
  function assign(role: WalkCharacter['role'], row?: Resident) {
    const actor = row?.actor;
    if (!row || !actor?.threadId) return;
    const key = residentThread(row)!;
    if (assigned.has(key)) return;
    assigned.add(key);
    people.push({
      role, actorId: actor.id, threadId: actor.threadId, name: actorLabel(actor, names),
      status: residentStatus(row), active: working(row), requests: row.requests,
      ...(role === 'traveller' && operator && { action: operator }),
    });
  }
  function available(row: Resident) {
    const key = residentThread(row);
    return key && !assigned.has(key);
  }
  function priority(row: Resident) {
    return row.requests ? 3 : row.actor.status === 'failed' ? 2 : working(row) ? 1 : 0;
  }
  function order(a: Resident, b: Resident) {
    return priority(b) - priority(a) || a.actor.id.localeCompare(b.actor.id);
  }
  assign('traveller', traveller);
  // A thread with evidence at the selected gate belongs there, even if
  // another observed edit also qualifies it for a market stall.
  const guest = gate.filter(available).sort(order)[0];
  const visitor = guest && residentThread(guest);
  const keepers = shop.filter(row => available(row) && residentThread(row) !== visitor).sort(order);
  assign('fox', keepers[0]);
  assign('rabbit', keepers.find(available));
  assign('gate', guest);
  return people;
}
