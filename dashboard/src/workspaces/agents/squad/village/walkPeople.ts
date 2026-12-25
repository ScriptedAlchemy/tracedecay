import { actorLabel, sessionDiscriminators } from '../model.ts';
import type { FileVisit, ResidentPost } from './residentTravel.ts';
import type { OperatorAction } from './operator.ts';
import { working, type Resident } from './residents.ts';
import { placed, searchMatches, workLines, workOf, type WorkKind } from './workState.ts';

export const residentStatusLabels = {
  request: 'Request pending',
  failed: 'Failed',
  waiting: 'Waiting',
  active: 'Working',
  complete: 'Completed',
  stopped: 'Interrupted',
  idle: 'Idle',
  unknown: 'Status unavailable',
};
type ResidentStatus = keyof typeof residentStatusLabels;

export function residentStatus(row: Resident): ResidentStatus {
  if (row.requests) return 'request';
  if (row.actor.status === 'failed') return 'failed';
  if (row.actor.status === 'waiting') return 'waiting';
  if (working(row)) return 'active';
  const work = workOf(row);
  if (work === 'failed') return 'failed';
  if (work === 'finished') return 'complete';
  if (work === 'interrupted') return 'stopped';
  if (row.actor.quiet || row.actor.settled || row.actor.status === 'idle') return 'idle';
  return 'unknown';
}

// A village belongs to one authorized project. Do not conflate thread IDs
// across different checkouts or branches within that project.
export function residentThread({ actor: { threadId, checkout } }: Pick<Resident, 'actor'>) {
  return threadId && JSON.stringify([checkout?.id, checkout?.branch, threadId]);
}

export interface WalkCharacter {
  role: 'traveller' | 'fox' | 'rabbit' | 'gate' | `file-${number}`;
  visit?: FileVisit;
  actorId: string;
  action?: OperatorAction;
  threadId: string;
  name: string;
  status: ResidentStatus;
  active: boolean;
  requests: number;
  work?: WorkKind;
  /** The present work in words, one line for each kind. */
  doing?: readonly string[];
  /** The present work names the file of this visit. */
  placed?: boolean;
  /** Files matched by the thread's latest search. */
  matches?: number;
  /** Other threads whose latest work is at this file, without room for a body here. */
  others?: number;
}

// One street can hold this many visiting bodies, and one doorstep this many of them.
const streetGuests = 16;
export const doorGuests = 3;

export function walkPeople(
  traveller: Resident | undefined,
  shop: readonly Resident[],
  gate: readonly Resident[],
  operator?: OperatorAction,
  posts: readonly ResidentPost[] = [],
  attending: readonly string[] = [],
) {
  const assigned = new Set<string>();
  const visits = new Map(posts.map(({ row, visit }) => [row.actor.id, visit]));
  const doorsteps = new Map<string, WalkCharacter[]>();
  let guests = 0;
  const roster = new Map<string, Resident>();
  for (const row of [traveller, ...shop, ...gate, ...posts.map(p => p.row)]) {
    if (row?.actor.threadId) roster.set(row.actor.id, row);
  }
  const names = sessionDiscriminators([...roster.values()].map(row => row.actor));
  const people: WalkCharacter[] = [];
  function assign(role: WalkCharacter['role'], row?: Resident) {
    const actor = row?.actor;
    if (!row || !actor?.threadId) return;
    const key = residentThread(row)!;
    if (assigned.has(key)) return;
    const visit = role !== 'traveller' && visits.get(actor.id);
    const spot = visit && JSON.stringify([visit.key, visit.path !== undefined]);
    const here = spot ? doorsteps.get(spot) ?? [] : [];
    // A caller has the one free side of a doorstep. A file's own workers share the other.
    if (visit && here.length >= (visit.path === undefined ? 1 : doorGuests)) {
      if (visit.path !== undefined) here[0]!.others = (here[0]!.others ?? 0) + 1;
      return;
    }
    assigned.add(key);
    const work = workOf(row), matches = searchMatches(row)?.length;
    const person: WalkCharacter = {
      role, actorId: actor.id, threadId: actor.threadId, name: actorLabel(actor, names),
      ...(visit && { visit }), ...(work && { work, doing: workLines(row, work), placed: placed(row, work) }),
      ...(matches && { matches }),
      status: residentStatus(row), active: working(row), requests: row.requests,
      ...(role === 'traveller' && operator && { action: operator }),
    };
    people.push(person);
    if (!spot) return;
    guests++;
    doorsteps.set(spot, [...here, person]);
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
  // Proven editors come before other visitors, in the given order. A request still comes first, and keeps the gate.
  const visitorPriority = (row: Resident) => {
    if (row.requests) return 4;
    const rank = attending.indexOf(row.actor.id);
    return rank < 0 ? priority(row) : 4 - (rank + 1) / (attending.length + 1);
  };
  assign('traveller', traveller);
  // A thread with evidence at the selected gate belongs there, even if
  // another observed edit also qualifies it for a market stall.
  // It takes one of the places at the door, so it must not cost a proven editor its own.
  const guest = gate.filter(available).sort((a, b) => visitorPriority(b) - visitorPriority(a) || order(a, b))[0];
  const visitor = guest && residentThread(guest);
  const posted = new Set(posts.map(p => residentThread(p.row)));
  const keepers = shop.filter(row => available(row) && residentThread(row) !== visitor &&
    !posted.has(residentThread(row))).sort(order);
  assign('fox', keepers[0]);
  assign('rabbit', keepers.find(available));
  assign('gate', guest);
  for (const { row } of [...posts].sort((a, b) =>
    visitorPriority(b.row) - visitorPriority(a.row) || b.visit.at - a.visit.at || order(a.row, b.row))) {
    if (guests >= streetGuests) break;
    assign(`file-${guests}`, row);
  }
  // A place in the line follows the thread. A change of urgency must not send neighbors past each other.
  for (const line of doorsteps.values()) {
    line.sort((a, b) => a.actorId.localeCompare(b.actorId)).forEach((person, rank) => {
      if (rank) person.visit = { ...person.visit!, rank };
    });
  }
  return people;
}
