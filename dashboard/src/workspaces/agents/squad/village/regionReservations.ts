import type { RegionTable } from './worldPlan.ts';

// Persist only the tie-breaks between competing project IDs. Membership,
// labels, generations and access to a street always come from the live host.
const key = 'tracedecay.bramblewick.regions';
const maxScopes = 16;
const maxSlots = 4096;
const maxLength = 256 * 1024;

function read() {
  const scopes = new Map<string, Map<string, number>>();
  try {
    const text = window.localStorage.getItem(key);
    if (!text || text.length > maxLength) return scopes;
    const data: unknown = JSON.parse(text);
    if (!Array.isArray(data) || data.length > maxScopes) return scopes;
    for (const row of data) {
      if (!Array.isArray(row) || typeof row[0] !== 'string' || !Array.isArray(row[1]) || row[1].length > maxSlots) continue;
      const reservations = new Map<string, number>();
      const occupied = new Set<number>();
      for (const entry of row[1]) {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Number.isInteger(entry[1]) ||
            entry[1] < 1 || entry[1] > maxSlots || occupied.has(entry[1])) break;
        reservations.set(entry[0], entry[1]);
        occupied.add(entry[1]);
      }
      if (reservations.size === row[1].length) scopes.set(row[0], reservations);
    }
  } catch {
    // An unavailable storage area leaves the mounted table in charge.
  }
  return scopes;
}

export function savedRegions(scope: string): RegionTable | undefined {
  const reservations = read().get(scope);
  return reservations && { reservations, slots: new Map() };
}

export function rememberRegions(scope: string, { reservations }: RegionTable) {
  if (!reservations.size || reservations.size > maxSlots) return;
  const scopes = read();
  scopes.delete(scope);
  const rows = [...scopes].slice(1 - maxScopes).map(([id, slots]) => [id, [...slots]]);
  rows.push([scope, [...reservations]]);
  while (rows.length) {
    const text = JSON.stringify(rows);
    if (text.length <= maxLength) {
      try {
        window.localStorage.setItem(key, text);
      } catch {
        // Quota or privacy restrictions need not prevent navigation.
      }
      return;
    }
    rows.shift();
  }
}
