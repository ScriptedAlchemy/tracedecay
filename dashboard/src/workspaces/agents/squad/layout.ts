export const SECTORS = [
  { name: 'Northwest', x: 25, y: 25 },
  { name: 'Northeast', x: 75, y: 25 },
  { name: 'Southwest', x: 25, y: 75 },
  { name: 'Southeast', x: 75, y: 75 },
] as const;

export const BOARD_SIZE = 16;

export function retainAssignments<T>(
  observed: ReadonlySet<string>,
  previous: ReadonlyMap<string, T>,
): ReadonlyMap<string, T> {
  const missing = [...previous.keys()].filter(id => !observed.has(id));
  const excess = missing.length - Math.max(BOARD_SIZE * 2, observed.size);
  if (excess <= 0) return previous;
  const retained = new Map(previous);
  for (const id of missing.slice(0, excess)) retained.delete(id);
  return retained;
}

export function squadHash(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
  }
  return hash >>> 0;
}

export function assignSlots(
  scope: string,
  ids: readonly string[],
  previous: ReadonlyMap<string, number>,
): ReadonlyMap<string, number> {
  const observed = new Set(ids);
  const retained = retainAssignments(observed, previous);
  const arrivals = [...observed].filter(id => !retained.has(id)).sort();
  if (arrivals.length === 0) return retained;

  const reservedSlots = new Map(retained);
  const occupied = new Set(reservedSlots.values());
  let vacant = 0;
  for (const id of arrivals) {
    while (occupied.has(vacant)) vacant++;
    let slot = vacant;
    if (vacant < BOARD_SIZE) {
      slot = squadHash(JSON.stringify([scope, id])) % BOARD_SIZE;
      while (occupied.has(slot)) slot = (slot + 1) % BOARD_SIZE;
    }
    reservedSlots.set(id, slot);
    occupied.add(slot);
  }
  return reservedSlots;
}

export function slotPosition(slot: number) {
  const sector = slot % SECTORS.length;
  const center = SECTORS[sector]!;
  const cell = Math.floor(slot / SECTORS.length) % 4;
  return {
    sector,
    page: Math.floor(slot / BOARD_SIZE),
    x: center.x + (cell % 2 === 0 ? -12.5 : 12.5),
    y: center.y + (cell < 2 ? -12.5 : 12.5),
  };
}

export function mapSlots(scope: string, ids: readonly string[], slots: ReadonlyMap<string, number>) {
  if (ids.length > BOARD_SIZE || ids.every(id => (slots.get(id) ?? 0) < BOARD_SIZE)) return slots;
  const firstPage = new Map(ids.flatMap(id => {
    const slot = slots.get(id);
    return slot !== undefined && slot < BOARD_SIZE ? [[id, slot] as const] : [];
  }));
  return assignSlots(scope, ids, firstPage);
}
