import type { Actor, Operation } from '../model.ts';

export interface Resident {
  readonly actor: Actor;
  readonly active: readonly Operation[];
  readonly requests: number;
  readonly place: number;
  readonly district?: string | null;
  readonly lot?: number;
}

export type Districts = ReadonlyMap<string, string | null>;

function address(actor: Actor, family: string | null) {
  return actor.checkout ? JSON.stringify([actor.checkout.id, family]) : family;
}

export function assignDistricts(actors: readonly Actor[], previous: Districts): Districts {
  const next = new Map(previous);
  const byId = new Map(actors.map((actor) => [actor.id, actor]));
  const parents = new Set(actors.filter((actor) => actor.link === 'linked').map((actor) => actor.parentId));
  const roots = new Map<string, string | null>();
  for (const actor of actors) {
    if (roots.has(actor.id)) continue;
    let current = actor;
    const path = new Set<string>();
    while (!path.has(current.id) && !roots.has(current.id)) {
      path.add(current.id);
      const parent = current.link === 'linked' && current.parentId ? byId.get(current.parentId) : undefined;
      if (!parent) break;
      current = parent;
    }
    let root = roots.get(current.id);
    if (root === undefined) {
      root =
        current.link === 'root' &&
        (parents.has(current.id) || previous.get(current.id) === address(current, current.id))
          ? current.id
          : null;
    }
    for (const id of path) {
      roots.set(id, root);
      next.set(id, address(byId.get(id)!, root));
    }
  }
  return next.size === previous.size && actors.every(({ id }) => previous.get(id) === next.get(id))
    ? previous
    : next;
}

export function streets<T extends Omit<Resident, 'place'>>(
  agents: readonly T[],
  slots: ReadonlyMap<string, number>,
  districts: Districts = new Map(),
) {
  const lookup = new Map(agents.map((agent) => [agent.actor.id, agent]));
  const groups = new Map<string | null, { members: string[]; lots: number[] }>();
  let nextLot = 0;
  for (const id of slots.keys()) {
    const district = districts.get(id) ?? null;
    const area = groups.get(district) ?? { members: [], lots: [] };
    if (area.members.length % 4 === 0) area.lots.push(nextLot++);
    area.members.push(id);
    groups.set(district, area);
  }
  const pages: (T & { place: number; district: string | null; lot: number })[][] = [];
  for (const [district, { members, lots }] of groups) {
    for (let start = 0; start < members.length; start += 4) {
      const page = members.slice(start, start + 4).flatMap((id, place) => {
        const agent = lookup.get(id);
        return agent ? [{ ...agent, place, district, lot: lots[start / 4]! }] : [];
      });
      if (page.length) pages.push(page);
    }
  }
  return pages;
}

export function working(resident: Resident) {
  return (
    resident.active.length > 0 ||
    ['running', 'active', 'starting', 'in_progress'].includes(resident.actor.status ?? '')
  );
}
