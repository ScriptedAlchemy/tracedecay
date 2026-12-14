import { actorLabel, sessionDiscriminators } from '../model.ts';
import { working, type Resident } from './residents.ts';

export interface WalkCharacter {
  role: 'traveller' | 'fox' | 'rabbit' | 'gate';
  actorId: string;
  threadId: string;
  name: string;
  active: boolean;
  requests: number;
}

export function walkPeople(traveller: Resident | undefined, shop: readonly Resident[], gate: readonly Resident[]) {
  const assigned = new Set<string>();
  const roster = new Map<string, Resident>();
  for (const row of [traveller, ...shop, ...gate]) {
    if (row?.actor.threadId) roster.set(row.actor.id, row);
  }
  const names = sessionDiscriminators([...roster.values()].map(row => row.actor));
  const people: WalkCharacter[] = [];
  function assign(role: WalkCharacter['role'], row?: Resident) {
    const actor = row?.actor;
    if (!row || !actor?.threadId || assigned.has(actor.threadId)) return;
    assigned.add(actor.threadId);
    people.push({
      role, actorId: actor.id, threadId: actor.threadId, name: actorLabel(actor, names),
      active: working(row), requests: row.requests,
    });
  }
  const available = (rows: readonly Resident[]) => rows
    .filter(({ actor }) => actor.threadId && !assigned.has(actor.threadId))
    .sort((a, b) => a.actor.id.localeCompare(b.actor.id));
  assign('traveller', traveller);
  assign('fox', available(shop)[0]);
  assign('rabbit', available(shop)[0]);
  const visitors = available(gate);
  assign('gate', visitors.find(row => row.requests) ?? visitors.find(working) ?? visitors[0]);
  return people;
}
