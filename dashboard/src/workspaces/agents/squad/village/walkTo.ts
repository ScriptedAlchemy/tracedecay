import { working, type Resident } from './residents.ts';

export type WalkToOption = { readonly value: string; readonly label: string };
export type WalkToGroup = { readonly label: string; readonly options: readonly WalkToOption[] };
type Place = { readonly key: string; readonly label: string; readonly entry?: { readonly path: string } | undefined };
type Person = { readonly row: Resident; readonly name: string };

/** An agent's place in the list. It never equals the key of a door. */
export const agentChoice = (actorId: string) => JSON.stringify(['agent', actorId]);
export function chosenAgent(value: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.length === 2 && parsed[0] === 'agent' && typeof parsed[1] === 'string' ? parsed[1] : undefined;
  } catch {
    return undefined;
  }
}

const compare = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;

/** The folder a door stands in. A place without a file, such as the harbor, belongs to the village. */
function neighbourhood({ entry }: Place) {
  if (!entry) return 'Village';
  const cut = entry.path.lastIndexOf('/');
  return cut < 0 ? 'Project folder' : entry.path.slice(0, cut);
}

/**
 * Where the walker can go, in the order a person looks for it: the agents that need someone, then the agents at
 * work, then every door under its folder. `filter` keeps what contains it, and drops a group left empty.
 */
export function walkToGroups<P extends Place>(people: readonly Person[], places: readonly P[], name: (place: P) => string, filter = ''): WalkToGroup[] {
  const term = filter.trim().toLowerCase();
  const keep = (options: WalkToOption[]) => term ? options.filter(option => option.label.toLowerCase().includes(term)) : options;
  const agents = (rows: readonly Person[]) => rows.map(({ row, name }) => ({ value: agentChoice(row.actor.id), label: name }))
    .sort((a, b) => compare(a.label, b.label));
  const waiting = people.filter(({ row }) => row.requests > 0);
  const busy = people.filter(({ row }) => !row.requests && working(row));
  const folders = new Map<string, WalkToOption[]>();
  for (const place of places) {
    const folder = neighbourhood(place);
    const options = folders.get(folder) ?? [];
    options.push({ value: place.key, label: name(place) });
    folders.set(folder, options);
  }
  // The village's own places first, then the project's folder, then the folders inside it by name.
  const rank = (label: string) => label === 'Village' ? 0 : label === 'Project folder' ? 1 : 2;
  const groups = [
    { label: 'Needs you', options: keep(agents(waiting)) },
    { label: 'Working', options: keep(agents(busy)) },
    ...[...folders].sort(([a], [b]) => rank(a) - rank(b) || compare(a, b))
      .map(([label, options]) => ({ label, options: keep(options.sort((a, b) => compare(a.label, b.label))) })),
  ];
  return groups.filter(group => group.options.length > 0);
}
