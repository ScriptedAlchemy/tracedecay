import type { RepositoryEntry, RepositoryGraph, RepositorySurvey, UnmountedFile, UnusedCandidate } from '../model.ts';
import type { TravelSummary } from './travel.ts';

/** Coverage belongs to the whole sample, never to an individual doorstep. */
export function graphCoverage({ filesIndexed, filesListed, unresolved, truncated }: RepositoryGraph['coverage']) {
  return [
    `${filesIndexed} of ${filesListed} listed files indexed`,
    unresolved > 0 && `${unresolved} unresolved reference${unresolved === 1 ? '' : 's'} in this sample`,
    truncated && 'Results truncated',
  ].filter(Boolean).join(' · ');
}

export type RoadGrade = 'rural' | 'track' | 'cobbled' | 'avenue';
export type GraphEdge = RepositoryGraph['edges'][number];
export interface WorldRoute {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly edges: readonly GraphEdge[];
  readonly direct: number;
  readonly inferred: number;
  readonly traversals: number;
  readonly grade: RoadGrade;
}
export interface LandFact {
  readonly path: string;
  readonly files: number;
  readonly depth: number;
  readonly degree: number;
  readonly mass: number;
  readonly elevation: number;
}
export interface WorldMap {
  readonly state: 'partial' | 'unavailable' | 'stale';
  readonly generation: string | null;
  readonly land: ReadonlyMap<string, LandFact>;
  readonly order: readonly string[];
  readonly routes: readonly WorldRoute[];
  readonly unresolvedByPlot: ReadonlyMap<string, ReadonlyMap<string, number>>;
  readonly unassigned: number;
  readonly omissions: number;
}

export const roadNames: Record<RoadGrade, string> = {
  rural: 'Rural path', track: 'Worn track', cobbled: 'Cobbled road', avenue: 'Busy avenue',
};
export function roadGrade(traversals: number): RoadGrade {
  return traversals >= 24 ? 'avenue' : traversals >= 8 ? 'cobbled' : traversals >= 3 ? 'track' : 'rural';
}
const pathOrder = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const pair = (a: string, b: string) => JSON.stringify([a, b].sort(pathOrder));
export const validPath = (path: string) => !!path && !/[\\:\x00-\x1f]/.test(path) &&
  path.split('/').every(part => !!part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');

/** The deepest visible directory owns a file; a prefix alone is not a directory. */
export function containingPlot(path: string, entries: readonly Pick<RepositoryEntry, 'path' | 'folder'>[]) {
  if (!validPath(path)) return undefined;
  return entries.filter(entry => path === entry.path || (entry.folder && path.startsWith(entry.path + '/')))
    .sort((a, b) => b.path.length - a.path.length || pathOrder(a.path, b.path))[0]?.path;
}

export function warningsByPlot(entries: readonly RepositoryEntry[], review: RepositoryGraph['unused']) {
  const plots = new Map<string, (UnusedCandidate | UnmountedFile)[]>();
  if (!review) return plots;
  for (const row of [...(review.unmounted ?? []), ...review.candidates]) {
    const plot = containingPlot(row.path, entries);
    if (!plot || entries.some(entry => entry.folder && entry.path === row.path)) continue;
    if ('startLine' in row && (!Number.isSafeInteger(row.startLine) || row.startLine < 1 || !row.name)) continue;
    if ('manifest' in row && !validPath(row.manifest)) continue;
    const rows = plots.get(plot) ?? [];
    rows.push(row);
    plots.set(plot, rows);
  }
  return plots;
}

function uniquePath(from: string, to: string, adjacency: ReadonlyMap<string, readonly string[]>) {
  const distances = new Map([[from, 0]]), ways = new Map([[from, 1]]), previous = new Map<string, string>();
  const queue = [from];
  for (let position = 0; position < queue.length; position++) {
    const node = queue[position]!, nextDistance = distances.get(node)! + 1;
    if (distances.has(to) && nextDistance > distances.get(to)!) break;
    for (const next of adjacency.get(node) ?? []) {
      if (!distances.has(next)) {
        distances.set(next, nextDistance);
        ways.set(next, ways.get(node)!);
        previous.set(next, node);
        queue.push(next);
      } else if (distances.get(next) === nextDistance) {
        ways.set(next, Math.min(2, ways.get(next)! + ways.get(node)!));
      }
    }
  }
  if (ways.get(to) !== 1) return null;
  const path = [to];
  while (path[0] !== from) path.unshift(previous.get(path[0]!)!);
  return path;
}

/** Pure view projection: neither layout nor traffic creates a graph relation. */
export function worldMap(
  entries: readonly RepositoryEntry[],
  survey: Pick<RepositorySurvey, 'checkoutId' | 'head'> | undefined,
  graph: RepositoryGraph | undefined,
  travel?: TravelSummary,
  scope = '',
): WorldMap {
  const sorted = [...entries].filter(entry => validPath(entry.path)).sort((a, b) => pathOrder(a.path, b.path));
  const keys = new Set(sorted.map(entry => entry.path));
  const matches = !!survey && graph?.checkoutId === survey.checkoutId && graph.head === survey.head;
  const state = graph && !matches ? 'stale' : graph?.state ?? 'unavailable';
  const usable = matches && state === 'partial' && !!graph?.generation;
  let omissions = 0;
  const nodes = new Map<string, { path: string; plot: string | undefined; unresolved: number }>();
  const identities = new Map<string, string>();
  const conflicting = new Set<string>();
  if (usable) for (const node of graph.nodes) {
    const priorPath = identities.get(node.id);
    if (priorPath !== undefined && priorPath !== node.path) conflicting.add(node.id);
    identities.set(node.id, node.path);
    if (!validPath(node.path)) { omissions++; continue; }
    nodes.set(node.id, { path: node.path, plot: containingPlot(node.path, sorted), unresolved: node.unresolved ?? 0 });
  }
  for (const id of conflicting) { nodes.delete(id); omissions++; }
  const unresolvedByPlot = new Map<string, Map<string, number>>();
  for (const { plot, path, unresolved } of nodes.values()) {
    if (!plot || !Number.isSafeInteger(unresolved) || unresolved <= 0) continue;
    const files = unresolvedByPlot.get(plot) ?? new Map<string, number>();
    files.set(path, (files.get(path) ?? 0) + unresolved);
    unresolvedByPlot.set(plot, files);
  }
  const edges = new Map<string, GraphEdge>(), invalidEdges = new Set<string>();
  if (usable) for (const edge of graph.edges) {
    const prior = edges.get(edge.id);
    if (prior && JSON.stringify(prior) !== JSON.stringify(edge)) invalidEdges.add(edge.id);
    edges.set(edge.id, edge);
  }
  const routes = new Map<string, { from: string; to: string; edges: GraphEdge[]; direct: number; inferred: number }>();
  const staticAuthorities = new Set(['syntax_exact', 'name_resolved', 'compiler_or_lsp_resolved', 'module_resolved']);
  for (const [id, edge] of edges) {
    // The native graph distinguishes guesses. A guessed target never becomes a road.
    if (invalidEdges.has(id) || !staticAuthorities.has(edge.authority)) { omissions++; continue; }
    const from = nodes.get(edge.source)?.plot, to = nodes.get(edge.target)?.plot;
    if (!from || !to) { omissions++; continue; }
    if (from === to) continue;
    const key = pair(from, to);
    const route = routes.get(key) ?? { from: [from, to].sort(pathOrder)[0]!, to: [from, to].sort(pathOrder)[1]!,
      edges: [], direct: 0, inferred: 0 };
    route.edges.push(edge);
    routes.set(key, route);
  }
  const adjacency = new Map([...keys].map(key => [key, [] as string[]]));
  for (const route of routes.values()) {
    adjacency.get(route.from)!.push(route.to);
    adjacency.get(route.to)!.push(route.from);
  }
  for (const neighbors of adjacency.values()) neighbors.sort(pathOrder);
  let unassigned = 0;
  if (travel && scope && travel.scope === scope && travel.checkoutId === survey?.checkoutId) for (const journey of travel.routes) {
    if (!Number.isSafeInteger(journey.count) || journey.count <= 0 || journey.from === journey.to) continue;
    const direct = routes.get(pair(journey.from, journey.to));
    if (direct) { direct.direct += journey.count; continue; }
    const path = uniquePath(journey.from, journey.to, adjacency);
    if (!path) { unassigned += journey.count; continue; }
    // Only endpoints were observed. Intermediate crossings remain explicitly inferred.
    for (let index = 1; index < path.length; index++) routes.get(pair(path[index - 1]!, path[index]!))!.inferred += journey.count;
  }
  const land = new Map(sorted.map(entry => [entry.path, {
    path: entry.path, files: entry.files, depth: entry.path.split('/').length - Number(!entry.folder),
    degree: adjacency.get(entry.path)?.length ?? 0,
    mass: Math.min(1, Math.log2(1 + Math.max(0, entry.files)) / 13),
    elevation: 0.061 + 0.016 * Math.min(8, Math.max(0, entry.path.split('/').length - Number(!entry.folder))),
  }] as const));
  // Place connected districts together. Directory order breaks ties, and isolates
  // retain their directory order. There is no random relationship or layout seed.
  const remaining = new Set(keys), order: string[] = [];
  while (remaining.size) {
    const start = [...remaining].sort((a, b) => (adjacency.get(b)?.length ?? 0) - (adjacency.get(a)?.length ?? 0) || pathOrder(a, b))[0]!;
    const queue = [start];
    remaining.delete(start);
    for (let index = 0; index < queue.length; index++) {
      const key = queue[index]!;
      order.push(key);
      for (const neighbor of adjacency.get(key) ?? []) if (remaining.delete(neighbor)) queue.push(neighbor);
    }
  }
  return { state, generation: usable ? graph.generation : null, land, order, unresolvedByPlot, unassigned, omissions,
    routes: [...routes].sort(([a], [b]) => pathOrder(a, b)).map(([id, route]) => {
      const traversals = route.direct + route.inferred;
      return { id, ...route, traversals, grade: roadGrade(traversals) };
    }),
  };
}

/** Preserve existing addresses across refreshes; place new neighbors in free slots. */
export function worldSlots(world: WorldMap, capacity: number, previous: ReadonlyMap<string, number> = new Map()) {
  const result = new Map<string, number>(), used = new Set<number>();
  capacity = Math.max(capacity, world.order.length);
  for (const path of world.order) {
    const slot = previous.get(path);
    if (slot !== undefined && Number.isSafeInteger(slot) && slot >= 0 && slot < capacity && !used.has(slot)) {
      result.set(path, slot); used.add(slot);
    }
  }
  for (const path of world.order) {
    if (result.has(path)) continue;
    let slot = 0;
    while (used.has(slot)) slot++;
    result.set(path, slot); used.add(slot);
  }
  return result;
}
