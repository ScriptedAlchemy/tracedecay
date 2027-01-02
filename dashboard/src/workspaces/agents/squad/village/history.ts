import { squadHash } from '../layout.ts';
import type { Actor, FileObservation, RepositorySurvey } from '../model.ts';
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
    : /^(apps|crates|packages|services|plugins?|libs|modules|src)$/.test(parts[0]!) && parts.length > 2
      ? parts.slice(0, 2).join('/')
      : parts[0]!;
}

function workshop(path: string): HomeStyle {
  if (/(^|[./_-])(tests?|spec|e2e|__tests__|bench|testing)([./_-]|$)/i.test(path)) return 'observatory';
  if (/\.(tsx|jsx|vue|svelte|css|scss|html|svg)$|(^|\/)(web|ui|dashboard|components)\//i.test(path))
    return 'glasshouse';
  if (/\.(mdx?|rst|txt)$|(^|\/)(docs|contracts|types)\//i.test(path)) return 'library';
  if (/\.(rs|cpp|c|h|zig|cc|java|go|swift)$|(^|\/)(native|crates|build|engine)\//i.test(path)) return 'forge';
  if (/\.(ts|js|py|sql|rb|php|mjs)$|(^|\/)(server|api|worker)\//i.test(path)) return 'mill';
  // A file of no other kind keeps its papers in the library. Never a cottage: that is where an agent lives,
  // so nobody takes someone's home for a file.
  return 'library';
}

// Folders use their predominant language. A file gets its own role even
// under a broad prefix like dashboard/ or crates/.
export function fileWorkshop(path: string): HomeStyle {
  const name = path.split('/').at(-1)!;
  if (/^(readme|changelog|licen[cs]e|authors|contributing)(\.|$)|\.d\.[cm]?ts$|\.(jsonc?|toml|ya?ml|lock|ini|csv|xml|bazel)$/i.test(name))
    return 'library';
  if (workshop(path) === 'observatory') return 'observatory';
  return workshop(name);
}

export function observations(actor: Actor, acrossCheckouts = false) {
  const seen = new Set<string>();
  return (actor.files ?? [])
    .filter((item) => {
      if (!acrossCheckouts && item.checkoutId !== null && item.checkoutId !== actor.checkout?.id) return false;
      const key = JSON.stringify([acrossCheckouts ? item.checkoutId : null, item.id, item.path]);
      if (seen.has(key) || !Number.isFinite(Date.parse(item.at))) return false;
      seen.add(key);
      return true;
    })
    .sort(
      (a, b) =>
        Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id) || a.path.localeCompare(b.path),
    );
}

export function lineCounts(file: FileObservation) {
  return [
    file.additions === undefined ? '' : '+' + file.additions,
    file.deletions === undefined ? '' : '−' + file.deletions,
  ]
    .filter(Boolean)
    .join(' ');
}

export const completed = (item: FileObservation) =>
  item.kind === 'file_change' && item.status === 'completed';

function summarize(actor: Actor, history: readonly FileObservation[]) {
  const seed = squadHash(actor.id);
  const edits = history.filter(completed);
  const paths = new Set(edits.map((f) => f.path));
  const areas = new Set([...paths].map(areaOf));
  const first = edits[0]?.path;
  // Each addition has a different meaning. Repeating a call on one file cannot enlarge a house.
  const stage = areas.size > 1 ? 3 : paths.size > 1 ? 2 : paths.size ? 1 : 0;
  return {
    seed,
    // Always a cottage, whatever the agent works on. Its file's building stands elsewhere, in another shape.
    style: 'cottage',
    stage,
    paths,
    areas,
    area: first && areaOf(first),
  } as const;
}

export function homeFor(actor: Actor, history = observations(actor)): Home {
  return currentHomes([{ ...actor, files: history }]).get(actor.id)!;
}

export function neighbors(
  actor: Actor,
  path: string,
  actors: readonly Actor[],
  homes: ReadonlyMap<string, Home | undefined> = currentHomes(actors),
) {
  const shares = (other: Actor) => {
    const home = homes.get(other.id) ?? homeFor(other);
    return (
      other.checkout &&
      [...(home.resolved ?? [])].some(
        ([file, current]) => file.checkoutId === other.checkout!.id && current === path,
      )
    );
  };
  if (!actor.checkout || !shares(actor)) return [];
  return actors.filter(
    (other) =>
      other.id !== actor.id &&
      other.checkout?.id === actor.checkout!.id &&
      other.checkout.branch === actor.checkout!.branch &&
      shares(other),
  );
}

// Ownership follows a file across completed moves. An old path can later hold
// an unrelated file. Resolve the moves in time order, leaving the ledger intact.
export type Home = ReturnType<typeof summarize> & {
  readonly resolved?: ReadonlyMap<FileObservation, string | null>;
  readonly uncertain?: ReadonlySet<FileObservation>;
};
type ChangeSet = Pick<RepositorySurvey, 'checkoutId' | 'branch' | 'changes'>;
export function currentHomes(actors: readonly Actor[], git?: ChangeSet) {
  type Parcel = { path: string | null; movedAt?: number };
  const plots = new Map<string, Map<string, Parcel>>();
  const owners = new Map<string, Map<FileObservation, Parcel>>();
  // The survey lists final destinations, newest first.
  type Move = ChangeSet['changes'][number];
  const moves = new Map<string, Move[]>();
  for (const change of git?.changes ?? []) {
    const list = moves.get(change.from) ?? [];
    list.push(change);
    moves.set(change.from, list);
  }
  function moveAt(path: string, at: number) {
    let selected: Move | undefined;
    for (const change of moves.get(path) ?? []) {
      if (change.before !== undefined) {
        if (change.before === null || (at >= change.before && at < change.before + 1000)) return null;
        if (at >= change.before) break;
      }
      selected = change;
    }
    return selected;
  }
  function parcelKey(path: string, at: number, surveyed: boolean) {
    const change = surveyed ? moveAt(path, at) : undefined;
    return change === null ? null : JSON.stringify([path, change?.before]);
  }
  const events = actors.flatMap((actor) =>
    observations(actor)
      .filter(completed)
      .map((file) => ({ actor, file, at: Date.parse(file.at) })),
  );
  for (const { actor, file, at } of events.sort(
    (a, b) =>
      a.at - b.at ||
      a.file.id.localeCompare(b.file.id) ||
      a.file.path.localeCompare(b.file.path),
  )) {
    const key = file.checkoutId === null
      ? JSON.stringify([actor.id])
      : JSON.stringify([file.checkoutId, actor.checkout?.branch ?? null]);
    const paths = plots.get(key) ?? new Map<string, Parcel>();
    plots.set(key, paths);
    const owned = owners.get(actor.id) ?? new Map<FileObservation, Parcel>();
    owners.set(actor.id, owned);
    const surveyed = git !== undefined && file.checkoutId === git.checkoutId && actor.checkout?.branch === git.branch;
    const to = parcelKey(file.path, at, surveyed);
    const occupant = to === null ? undefined : paths.get(to);
    if (file.action === 'delete') {
      if (occupant) occupant.path = null;
      if (to !== null) paths.delete(to);
      owned.set(file, { path: null });
      continue;
    }
    let plot = occupant;
    if (file.action === 'rename' && file.previousPath && file.previousPath !== file.path) {
      const from = parcelKey(file.previousPath, at, surveyed);
      plot = from === null ? undefined : paths.get(from);
      if (from !== null) paths.delete(from);
      if (occupant) occupant.path = null;
      if (plot) {
        plot.path = file.path;
        plot.movedAt = at;
      }
    }
    plot ??= { path: file.path };
    if (to !== null) paths.set(to, plot);
    owned.set(file, plot);
  }
  return new Map(
    actors.map((actor) => {
      const resolved = new Map<FileObservation, string | null>();
      const uncertain = new Set<FileObservation>();
      const files = [...(owners.get(actor.id) ?? [])].flatMap(([file, plot]) => {
        let path = plot.path;
        if (git && path && file.checkoutId === git.checkoutId && actor.checkout?.branch === git.branch) {
          const change = moveAt(path, Math.max(Date.parse(file.at), plot.movedAt ?? -Infinity));
          if (change === null) {
            uncertain.add(file);
            path = null;
          } else if (change) {
            path = change.to;
          }
        }
        resolved.set(file, path);
        return path ? [{ ...file, path }] : [];
      });
      return [actor.id, { ...summarize(actor, files), resolved, uncertain }];
    }),
  );
}
