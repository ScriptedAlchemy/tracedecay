export const SECTORS = [
  { name: 'Northwest', x: 25, y: 25 },
  { name: 'Northeast', x: 75, y: 25 },
  { name: 'Southwest', x: 25, y: 75 },
  { name: 'Southeast', x: 75, y: 75 },
] as const;

const BOARD_SIZE = 16;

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
  const arrivals = [...new Set(ids.filter((id) => !previous.has(id)))].sort();
  if (arrivals.length === 0) return previous;

  const reservedSlots = new Map(previous);
  const occupied = new Set(reservedSlots.values());
  for (const id of arrivals) {
    let slot = reservedSlots.size;
    if (slot < BOARD_SIZE) {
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
