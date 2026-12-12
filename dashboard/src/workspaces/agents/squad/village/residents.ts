import type { Actor, Operation } from '../model.ts';

export interface Resident {
  readonly actor: Actor;
  readonly active: readonly Operation[];
  readonly requests: number;
  readonly place: number;
}

export function streets<T extends Omit<Resident, 'place'>>(
  agents: readonly T[],
  slots: ReadonlyMap<string, number>,
) {
  const lookup = new Map(agents.map((agent) => [agent.actor.id, agent]));
  const pages = new Map<number, (T & { place: number })[]>();
  let index = 0;
  for (const id of slots.keys()) {
    const agent = lookup.get(id);
    const page = Math.floor(index / 4);
    const place = index++ % 4;
    if (!agent) continue;
    if (!pages.has(page)) pages.set(page, []);
    pages.get(page)!.push({ ...agent, place });
  }
  return Array.from(pages.values());
}
