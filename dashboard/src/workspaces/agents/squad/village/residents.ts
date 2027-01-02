import { currentHomes, homeFor, type Home } from './history.ts';
import type { RecordedActivity } from './activity.ts';
import type { Actor, BranchTip, Operation } from '../model.ts';
import { agentState } from '../agentState.ts';
import { retainAssignments } from '../layout.ts';

export interface Resident {
  readonly actor: Actor;
  readonly home?: Home;
  readonly tip?: { value: BranchTip; observed: number; baseline: string | null } | undefined;
  readonly active: readonly Operation[];
  readonly recorded?: readonly RecordedActivity[];
  readonly requests: number;
  /** When the request that has waited longest was made, and what it wants in a sentence. */
  readonly asked?: string | undefined;
  readonly wants?: string;
  readonly requestIds?: readonly string[];
  /** The latest message this thread delivered, by its receipt. */
  readonly message?: { readonly to: string; readonly at: number } | undefined;
  readonly place: number;
  readonly district?: string | null;
  readonly lot?: number;
}

interface Slot {
  readonly lot: number;
  readonly place: number;
}
interface Address extends Slot {
  readonly district: string | null;
  readonly checkoutId: string | null;
  readonly area: string | null;
  readonly branch: string | null;
  readonly reserved?: ReadonlyMap<string | null, Slot>;
}
export type Districts = ReadonlyMap<string, Address>;

const PAST_ADDRESSES = 4;

// Keep occupied lots and recent reservations stable without growing with every
// departure or checkout a resident has ever used.
export function assignDistricts(
  actors: readonly Actor[],
  previous: Districts,
  homes = currentHomes(actors),
): Districts {
  const byId = new Map(actors.map((a) => [a.id, a]));
  const retained = retainAssignments(new Set(byId.keys()), previous);
  const next = new Map(retained);
  const placed = (a: Actor) => {
    const before = next.get(a.id);
    return (
      before?.checkoutId === (a.checkout?.id ?? null) &&
      before.area === (homes.get(a.id)?.area ?? null) &&
      before.branch === (a.checkout?.branch ?? null)
    );
  };
  const pending = actors.filter((a) => !placed(a));
  if (!pending.length) return retained;
  const parents = new Set(actors.filter((a) => a.link === 'linked').map((a) => a.parentId));
  const free = new Map<string | null, Slot>();
  const occupied = new Set<number>();
  let nextLot = 0;
  function reserve(district: string | null, { lot, place }: Slot) {
    occupied.add(lot);
    const old = free.get(district);
    if (!old || old.lot < lot || (old.lot === lot && old.place <= place))
      free.set(district, { lot, place: place + 1 });
  }
  for (const address of retained.values()) {
    reserve(address.district, address);
    for (const [district, slot] of address.reserved ?? []) reserve(district, slot);
  }

  function vacantLot() {
    while (occupied.has(nextLot)) nextLot++;
    return nextLot++;
  }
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
      const area = homes.get(member.id)?.area ?? null;
      const branch = member.checkout?.branch ?? null;
      const family = parents.has(member.id) ? member.id : null;
      const district = area
        ? JSON.stringify([checkoutId, branch, 'area', area])
        : parent && (!checkoutId || (parent.checkoutId === checkoutId && parent.branch === branch))
          ? parent.district
          : checkoutId
            ? JSON.stringify([checkoutId, branch, family])
            : family;
      const before = next.get(member.id);
      const existing = before?.district === district ? before : before?.reserved?.get(district);
      const last = free.get(district);
      const { lot, place } = existing ?? (last && last.place < 4 ? last : { lot: vacantLot(), place: 0 });
      let reserved = before?.reserved;
      if (before && before.district !== district) {
        const old = new Map(reserved);
        old.set(before.district, { lot: before.lot, place: before.place });
        old.delete(district);
        if (old.size > PAST_ADDRESSES) old.delete(old.keys().next().value!);
        reserved = old;
      }
      next.set(member.id, { lot, place, district, checkoutId, area, branch, ...(reserved?.size && { reserved }) });
      if (!existing) free.set(district, { lot, place: place + 1 });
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

export function isActive(status: string | null) {
  return ['running', 'active', 'starting', 'in_progress'].includes(status ?? '');
}

export function working({ active, actor }: Resident) {
  return active.length > 0 || isActive(actor.status);
}

export function matchLabel(count: number) {
  return count === 1 ? '1 match' : count + ' matches';
}

export function neighborhoods(streets: readonly (readonly Resident[])[], matchIds?: ReadonlySet<string>) {
  const areas = new Map<
    string | null,
    { rows: Resident[]; first: number; size: number; active: number; requests: number; matches: number; area?: string | undefined }
  >();
  return streets.map((rows, index) => {
    const key = rows[0]?.district ?? null;
    const area = areas.get(key) ?? {
      rows: [],
      first: index,
      size: 0,
      active: 0,
      requests: 0,
      matches: 0,
      area: (rows[0]!.home ?? homeFor(rows[0]!.actor)).area,
    };
    areas.set(key, area);
    const active = rows.filter(row => agentState(row) === 'working').length;
    const requests = rows.reduce((n, r) => n + r.requests, 0);
    const matches = matchIds ? rows.filter(row => matchIds.has(row.actor.id)).length : 0;
    area.rows.push(...rows);
    area.matches += matches;
    area.size += rows.length;
    area.active += active;
    area.requests += requests;
    return { rows, area, index, active, requests, matches };
  });
}
