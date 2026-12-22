import type { Estate, RegionTable } from './worldPlan.ts';

// Where each project stands, per T3 environment. Membership, labels,
// generations and access to a street always come from the live host.
const key = 'tracedecay.bramblewick.land';
const maxScopes = 16;
const maxProjects = 4096;
const maxBand = 2 ** 32;
const maxLength = 256 * 1024;

const natural = (value: unknown, limit: number): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) < limit;

function readTable(gateRows: unknown, landRows: unknown): RegionTable | undefined {
  if (!Array.isArray(gateRows) || !Array.isArray(landRows) || gateRows.length > maxProjects || landRows.length > maxProjects + 1) return;
  const gates = new Map<string, number>(), lots = new Set<number>();
  for (const row of gateRows) {
    if (!Array.isArray(row) || typeof row[0] !== 'string' || !natural(row[1], maxProjects) || lots.has(row[1])) return;
    gates.set(row[0], row[1]);
    lots.add(row[1]);
  }
  const land = new Map<string, Estate>();
  const runs: { band: number; bands: number }[] = [];
  for (const row of landRows) {
    if (!Array.isArray(row) || typeof row[0] !== 'string' || !Array.isArray(row[1])) return;
    const estate = [];
    for (const run of row[1]) {
      if (!Array.isArray(run) || !natural(run[0], maxBand) || !run[0] || !natural(run[1], maxBand) || !run[1]) return;
      estate.push({ band: run[0], bands: run[1] });
    }
    land.set(row[0], estate);
    runs.push(...estate);
  }
  // Two projects may never share land, even if storage was edited.
  runs.sort((a, b) => a.band - b.band);
  if (runs.some((run, i) => i && run.band < runs[i - 1]!.band + runs[i - 1]!.bands)) return;
  return { gates, land };
}

// Storage is shared between tabs. Every change starts from its latest text.
// Memory carries the plan across remounts when storage is unavailable.
const plans = new Map<string, RegionTable>();
let loaded: string | null = null;
function load() {
  let text: string | null;
  try {
    text = window.localStorage.getItem(key);
  } catch {
    return;
  }
  if (text === loaded) return;
  loaded = text;
  if (!text || text.length > maxLength) return;
  try {
    const data: unknown = JSON.parse(text);
    if (!Array.isArray(data) || data.length > maxScopes) return;
    for (const row of data) {
      const table = Array.isArray(row) && typeof row[0] === 'string' && readTable(row[1], row[2]);
      if (table) plans.set(row[0], table);
    }
  } catch {
    // Unreadable text leaves the plan in memory in charge.
  }
}

export function regionPlan(scope: string) {
  load();
  return plans.get(scope);
}

const listeners = new Set<() => void>();
export function watchRegions(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

export function changeRegions(scope: string, change: (previous: RegionTable | undefined) => RegionTable): RegionTable {
  const previous = regionPlan(scope);
  const table = change(previous);
  if (table === previous || !table.gates.size || table.gates.size > maxProjects) return table;
  plans.delete(scope);
  plans.set(scope, table);
  if (plans.size > maxScopes) plans.delete(plans.keys().next().value!);
  const text = JSON.stringify([...plans].map(([id, { gates, land }]) =>
    [id, [...gates], [...land].map(([project, estate]) => [project, estate.map(({ band, bands }) => [band, bands])])]));
  if (text.length <= maxLength) {
    try {
      window.localStorage.setItem(key, text);
      loaded = text;
    } catch {
      // Quota or privacy restrictions need not prevent navigation.
    }
  }
  for (const listener of listeners) listener();
  return table;
}
