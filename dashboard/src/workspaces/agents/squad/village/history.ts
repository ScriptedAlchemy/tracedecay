import { squadHash } from '../layout.ts';
import type { Actor, FileObservation } from '../model.ts';
import type { HomeStyle } from './architecture.ts';

export const houseNames: Record<HomeStyle, string> = {
  glasshouse: 'Glasshouse',
  mill: 'Watermill',
  forge: 'Forge',
  cottage: 'Orchard cottage',
  observatory: 'Observatory',
  library: 'Library',
};

export function areaOf(path: string) {
  const parts = path.split('/');
  return parts.length === 1
    ? 'Project root'
    : /^(apps|crates|packages|services|plugins?|libs|modules)$/.test(parts[0]!) && parts.length > 2
      ? parts.slice(0, 2).join('/')
      : parts[0]!;
}

function workshop(path: string, seed: number): HomeStyle {
  if (/(^|[./_-])(tests?|spec|e2e|__tests__|bench|testing)([./_-]|$)/i.test(path)) return 'observatory';
  if (/\.(tsx|jsx|vue|svelte|css|scss|html|svg)$|(^|\/)(web|ui|dashboard|components)\//i.test(path))
    return 'glasshouse';
  if (/\.(mdx?|rst|txt)$|(^|\/)(docs|contracts|types)\//i.test(path)) return 'library';
  if (/\.(rs|cpp|c|h|zig|cc|java|go|swift)$|(^|\/)(native|crates|build|engine)\//i.test(path)) return 'forge';
  if (/\.(ts|js|py|sql|rb|php|mjs)$|(^|\/)(server|api|worker)\//i.test(path)) return 'mill';
  return path ? 'cottage' : (Object.keys(houseNames) as HomeStyle[])[((seed ^ (seed >>> 15)) >>> 0) % 6]!;
}

export function observations(actor: Actor) {
  const seen = new Set<string>();
  return (actor.files ?? [])
    .filter((item) => {
      if (item.checkoutId !== null && item.checkoutId !== actor.checkout?.id) return false;
      const key = JSON.stringify([item.id, item.path]);
      if (seen.has(key) || !Number.isFinite(Date.parse(item.at))) return false;
      seen.add(key);
      return true;
    })
    .sort(
      (a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id) || a.path.localeCompare(b.path),
    );
}

export function lineCounts(file: FileObservation) {
  return [
    file.additions === undefined ? '' : '+' + file.additions,
    file.deletions === undefined ? '' : '−' + file.deletions,
  ].filter(Boolean).join(' ');
}

export const completed = (item: FileObservation) => item.kind === 'file_change' && item.status === 'completed';

export function homeFor(actor: Actor, history = observations(actor)) {
  const seed = squadHash(actor.id);
  const edits = history.filter(completed);
  const paths = new Set(edits.map((f) => f.path));
  const areas = new Set([...paths].map(areaOf));
  const first = edits[0]?.path;
  // Each addition has a different meaning. Repeating a call on one file cannot enlarge a house.
  const stage = areas.size > 1 ? 3 : paths.size > 1 ? 2 : paths.size ? 1 : 0;
  return {
    seed,
    style: workshop(first ?? '', seed),
    stage,
    paths,
    areas,
    area: first && areaOf(first),
  } as const;
}

export function neighbors(actor: Actor, path: string, actors: readonly Actor[]) {
  if (
    !actor.checkout ||
    !observations(actor).some((f) => f.checkoutId === actor.checkout!.id && f.path === path && completed(f))
  )
    return [];
  return actors.filter(
    (other) =>
      other.id !== actor.id &&
      other.checkout?.id === actor.checkout!.id &&
      observations(other).some((f) => f.checkoutId === actor.checkout!.id && f.path === path && completed(f)),
  );
}
