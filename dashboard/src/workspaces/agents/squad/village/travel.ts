import type { RepositoryEntry } from '../model.ts';
import { outcomeOf } from './activity.ts';
import type { Resident } from './residents.ts';

export type TravelAction = 'read' | 'search' | 'edit';
export type TravelActions = Readonly<Record<TravelAction, number>>;
export interface RouteTravel {
  readonly from: string;
  readonly to: string;
  readonly count: number;
  /** Action at the destination of each observed journey, before direction is folded. */
  readonly actions: TravelActions;
}
export interface TravelSummary {
  readonly scope: string;
  readonly checkoutId: string | null;
  readonly routes: readonly RouteTravel[];
  readonly visits: ReadonlyMap<string, number>;
  readonly observations: number;
  readonly actions: TravelActions;
  /** Retained observations never establish complete or lifetime traffic. */
  readonly coverage: 'unknown' | 'partial';
  readonly unplaced: number;
  readonly ambiguous: number;
  readonly unqualified: number;
  readonly firstObservedAt: string | null;
  readonly lastObservedAt: string | null;
}

type Entry = Pick<RepositoryEntry, 'path' | 'folder'>;
type Event = {
  key: string; at: number; checkout: string | null; action: TravelAction | undefined;
  paths: Set<string>; usable: boolean; conflict: boolean; source: 'file' | 'tool';
};
const actions = () => ({ read: 0, search: 0, edit: 0 });

// Inputs are repository-relative canonical targets, never queries or command text.
function concrete(path: string) {
  return !!path && !/[\\\u0000-\u001f]/.test(path) && !/^(?:\/|[A-Za-z]:|~)/.test(path)
    && path.split('/').every((part) => !!part && part !== '.' && part !== '..');
}

function plotAt(path: string, entries: readonly Entry[]) {
  const exact = entries.find((entry) => !entry.folder && entry.path === path);
  if (exact) return exact.path;
  return entries.find((entry) => entry.folder && (!entry.path || path.startsWith(entry.path + '/')))?.path;
}

/** Derive traffic from the caller's project-scoped canonical resident records.
 * There is no incremental counter: refresh, replay and repeated snapshots give
 * the same result. A journey is evidence of movement, not a dependency edge. */
export function observedTravel(people: readonly Pick<Resident, 'actor'>[], entries: readonly Entry[],
  context: { scope: string; checkoutId: string | null; branch: string | null }): TravelSummary {
  const visits = new Map<string, number>();
  const routes = new Map<string, { from: string; to: string; count: number; actions: ReturnType<typeof actions> }>();
  const totals = actions();
  let observations = 0, unplaced = 0, unqualified = 0;
  const ambiguous = new Set<string>();
  let first = Infinity, last = -Infinity;
  const plots = entries.filter((entry) => concrete(entry.path) || (entry.folder && entry.path === ''))
    .slice().sort((a, b) => b.path.length - a.path.length || a.path.localeCompare(b.path));
  const actors = new Map<string, (typeof people)[number]['actor'][]>();
  for (const { actor } of people) actors.set(actor.id, [...(actors.get(actor.id) ?? []), actor]);

  for (const [actorId, copies] of actors) {
    const events = new Map<string, Event>();
    // Projection/budget omissions have no trustworthy position in this actor's
    // timeline. Keep the known visits, but do not join any endpoints across it.
    let unsafeOrder = copies.some((actor) => actor.historyIncomplete === true);
    const owned = !!actorId.trim() && !!context.scope && !!context.checkoutId
      && copies.every((actor) => actor.checkout?.id === context.checkoutId && actor.checkout.branch === context.branch);
    function add(id: string, at: string, checkout: string | null, action: TravelAction | undefined,
      paths: readonly string[], completed: boolean, source: 'file' | 'tool') {
      const time = Date.parse(at);
      const knownId = !!id.trim();
      const key = JSON.stringify([actorId, checkout, knownId ? id : [at, action, paths]]);
      const usable = knownId && Number.isFinite(time) && completed && action !== undefined
        && paths.length > 0 && paths.every(concrete);
      const pathSet = new Set(paths);
      const before = events.get(key);
      if (!Number.isFinite(time)) unsafeOrder = true;
      if (!before) events.set(key, { key, at: time, checkout, action, paths: pathSet, usable, source, conflict: false });
      else {
        // Same-ID multi-file items form an unordered set. Contradictory status,
        // action or time is a gap, never a last-write-wins choice.
        const differentTargets = before.paths.size !== pathSet.size || [...pathSet].some((path) => !before.paths.has(path));
        if (before.at !== time || before.action !== action || before.usable !== usable || before.source !== source
          || (source === 'tool' && differentTargets)) {
          before.conflict = true;
          if (before.at !== time) unsafeOrder = true;
        }
        for (const path of pathSet) before.paths.add(path);
      }
    }
    for (const actor of copies) {
      for (const file of actor.files ?? []) {
        if (file.kind === 'checkpoint') continue;
        add(file.id, file.at, file.checkoutId, 'edit', [file.path], file.status === 'completed', 'file');
      }
      for (const tool of actor.tools ?? []) {
        const access = tool.fileAccess;
        // A missing target, failed operation or non-file tool still interrupts
        // continuity: the next known target cannot be joined across that gap.
        add(tool.id, tool.at, tool.checkoutId, access?.kind, access?.paths ?? [], outcomeOf(tool) === 'completed', 'tool');
      }
    }
    const ordered = [...events.values()].sort((a, b) => a.at - b.at);
    let previous: { path: string; plot: string } | undefined;
    for (let i = 0; i < ordered.length;) {
      const time = ordered[i]!.at;
      const simultaneous: Event[] = [ordered[i++]!];
      while (i < ordered.length && ordered[i]!.at === time) simultaneous.push(ordered[i++]!);
      const targets: { event: Event; path: string; plot: string | undefined }[] = [];
      let gap = unsafeOrder;
      for (const event of simultaneous) {
        if (!owned || !event.usable || event.conflict || event.checkout !== context.checkoutId) {
          unqualified++;
          gap = true;
          continue;
        }
        observations++;
        totals[event.action!]++;
        first = Math.min(first, event.at);
        last = Math.max(last, event.at);
        const seenPlots = new Set<string>();
        for (const path of event.paths) {
          const plot = plotAt(path, plots);
          if (plot === undefined) unplaced++;
          else seenPlots.add(plot);
          targets.push({ event, path, plot });
        }
        for (const plot of seenPlots) visits.set(plot, (visits.get(plot) ?? 0) + 1);
        if (event.paths.size !== 1) {
          ambiguous.add(event.key);
          gap = true;
        }
      }
      const distinct = new Set(targets.map(({ path, event }) => JSON.stringify([path, event.action])));
      if (distinct.size > 1) {
        targets.forEach(({ event }) => ambiguous.add(event.key));
        gap = true;
      }
      const next = targets[0];
      if (gap || !next || next.plot === undefined) {
        previous = undefined;
        continue;
      }
      if (previous && previous.plot !== next.plot) {
        const [from, to] = [previous.plot, next.plot].sort();
        const key = JSON.stringify([from, to]);
        const route = routes.get(key) ?? { from: from!, to: to!, count: 0, actions: actions() };
        route.count++;
        route.actions[next.event.action!]++;
        routes.set(key, route);
      }
      previous = { path: next.path, plot: next.plot };
    }
  }
  return {
    ...context, routes: [...routes.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to)),
    visits, observations, actions: totals, coverage: observations ? 'partial' : 'unknown',
    unplaced, ambiguous: ambiguous.size, unqualified,
    firstObservedAt: Number.isFinite(first) ? new Date(first).toISOString() : null,
    lastObservedAt: Number.isFinite(last) ? new Date(last).toISOString() : null,
  };
}
