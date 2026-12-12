import { homeFor } from './history.ts';
import type { Actor, Operation } from '../model.ts';

export interface Resident {
  readonly actor: Actor;
  readonly active: readonly Operation[];
  readonly requests: number;
  readonly requestIds?: readonly string[];
  readonly place: number;
  readonly district?: string | null;
  readonly lot?: number;
}

interface Address {
  readonly district: string | null;
  readonly checkoutId: string | null;
  readonly lot: number;
  readonly place: number;
}
export type Districts = ReadonlyMap<string, Address>;

// A district owns whole four-home lots. Reserve individual places through departures
// so a checkout move or the fifth arrival never renumbers an unrelated street.
export function assignDistricts(actors: readonly Actor[], previous: Districts): Districts {
  const byId = new Map(actors.map((a) => [a.id, a]));
  const next = new Map(previous);
  const pending = actors.filter((a) => previous.get(a.id)?.checkoutId !== (a.checkout?.id ?? null));
  if (!pending.length) return previous;
  const parents = new Set(actors.filter((a) => a.link === 'linked').map((a) => a.parentId));
  const free = new Map<string | null, { lot: number; place: number }>();
  let nextLot = 0;
  for (const { district, lot, place } of previous.values()) {
    nextLot = Math.max(lot + 1, nextLot);
    const old = free.get(district);
    if (!old || old.lot < lot || (old.lot === lot && old.place <= place))
      free.set(district, { lot, place: place + 1 });
  }
  const placed = (a: Actor) => next.get(a.id)?.checkoutId === (a.checkout?.id ?? null);
  for (const actor of pending) {
    if (placed(actor)) continue;
    const path = new Set<Actor>();
    let current: Actor | undefined = actor;
    while (current && !placed(current) && !path.has(current)) {
      path.add(current);
      current = current.link === 'linked' && current.parentId ? byId.get(current.parentId) : undefined;
    }
    for (const member of [...path].reverse()) {
      const checkoutId = member.checkout?.id ?? null;
      const parent = member.link === 'linked' && member.parentId ? next.get(member.parentId) : undefined;
      const area = homeFor(member).area;
      const family = parents.has(member.id) ? member.id : null;
      const district = area
        ? JSON.stringify([checkoutId, 'area', area])
        : parent && (!checkoutId || parent.checkoutId === checkoutId)
          ? parent.district
          : checkoutId
            ? JSON.stringify([checkoutId, family])
            : family;
      const last = free.get(district);
      const slot = last && last.place < 4 ? last : { lot: nextLot++, place: 0 };
      next.set(member.id, { ...slot, district, checkoutId });
      free.set(district, { lot: slot.lot, place: slot.place + 1 });
    }
  }
  return next;
}

export function streets<T extends Omit<Resident, 'place'>>(
  agents: readonly T[],
  slots: ReadonlyMap<string, number>,
  districts: Districts = new Map(),
) {
  type Row = T & Pick<Address, 'lot' | 'district' | 'place'>;
  const groups = new Map<string | null, Map<number, Row[]>>();
  const lookup = new Map(agents.map((a) => [a.actor.id, a]));
  let index = 0;
  for (const id of districts.size ? districts.keys() : slots.keys()) {
    const { district, lot, place } = districts.get(id) ?? {
      district: null,
      lot: Math.floor(index / 4),
      place: index % 4,
    };
    index++;
    const agent = lookup.get(id);
    if (!agent) continue;
    const group = groups.get(district) ?? new Map<number, Row[]>();
    const street = group.get(lot) ?? [];
    street.push({ ...agent, district, lot, place });
    group.set(lot, street);
    groups.set(district, group);
  }
  return [...groups.values()].flatMap((group) =>
    [...group.values()].map((rows) => rows.sort((a, b) => a.place - b.place)),
  );
}

export function working(resident: Resident) {
  return (
    resident.active.length > 0 ||
    ['running', 'active', 'starting', 'in_progress'].includes(resident.actor.status ?? '')
  );
}

export function neighborhoods(streets: readonly (readonly Resident[])[]) {
  const areas = new Map<
    string | null,
    { first: number; size: number; active: number; requests: number; area?: string | undefined }
  >();
  return streets.map((rows, index) => {
    const key = rows[0]?.district ?? null;
    const area = areas.get(key) ?? {
      first: index,
      size: 0,
      active: 0,
      requests: 0,
      area: homeFor(rows[0]!.actor).area,
    };
    areas.set(key, area);
    const active = rows.filter(working).length;
    const requests = rows.reduce((n, r) => n + r.requests, 0);
    area.size += rows.length;
    area.active += active;
    area.requests += requests;
    return { rows, area, index, active, requests };
  });
}
