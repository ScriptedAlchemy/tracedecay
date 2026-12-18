import { locationLabel } from './cortex';
import { displayName } from './hubs';
import type { GraphEdgeV1, GraphNodeV1, GraphSubgraphPayloadV1 } from '../../contracts/generated.ts';

/** Parallel sites share one cable. The reader keeps every direction, kind and line. */
export interface Fiber {
  id: string;
  from: GraphNodeV1;
  to: GraphNodeV1;
  sites: GraphEdgeV1[];
}

export interface Board {
  lenses: GraphNodeV1[];
  fibers: Fiber[];
}

const CAPACITY = 10;

// Graph metadata preserves zero-based parser rows. The instrument shows
// editor line numbers without changing the indexed evidence or its IDs.
export function editorLocation(node: Partial<Pick<GraphNodeV1, 'file_path' | 'start_line' | 'end_line'>>) {
  return locationLabel({
    file_path: node.file_path,
    start_line: node.start_line == null ? null : node.start_line + 1,
    end_line: node.end_line == null ? null : node.end_line + 1,
  });
}

export function shortAddress(node: GraphNodeV1) {
  const file = node.file_path?.split('/').at(-1);
  const line = node.start_line ?? node.span?.start_line;
  if (file) return file + (line == null ? '' : ':' + (line + 1));
  return node.qualified_name && node.qualified_name !== displayName(node)
    ? node.qualified_name : node.id;
}

export function lensTitle(node: GraphNodeV1, lenses: readonly GraphNodeV1[]) {
  const name = displayName(node);
  const peers = lenses.filter(other => other !== node && displayName(other) === name);
  if (!peers.length) return name;
  const line = node.start_line ?? node.span?.start_line;
  if (line != null && node.file_path && peers.every(other => other.file_path === node.file_path)) {
    return name + ' · L' + (line + 1);
  }
  return name + ' · ' + shortAddress(node);
}

export function instrumentGraph(slice: Pick<GraphSubgraphPayloadV1, 'nodes' | 'edges'>, focus: string | null) {
  const nodes = new Map(slice.nodes.map(node => [node.id, node]));
  const adjacent = new Map(slice.nodes.map(node => [node.id, new Map<string, Fiber>()]));
  const fibers: Fiber[] = [];
  for (const edge of slice.edges) {
    const from = nodes.get(edge.source);
    const to = nodes.get(edge.target);
    if (!from || !to || from === to) continue;
    const existing = adjacent.get(from.id)?.get(to.id);
    if (existing) {
      existing.sites.push(edge);
    } else {
      const id = 'link:' + JSON.stringify([edge.source, edge.target]);
      const fiber = { id, from, to, sites: [edge] };
      fibers.push(fiber);
      adjacent.get(from.id)?.set(to.id, fiber);
      adjacent.get(to.id)?.set(from.id, fiber);
    }
  }

  // Degree in the whole index need not imply any visible neighbours. Start
  // with a junction in this slice, then grow each spread along real links.
  // Repeated imports can otherwise occupy an entire board with the same
  // name. Prefer junctions that expose several distinct destinations.
  const variety = new Map<string, number>();
  for (const [id, links] of adjacent) {
    const names = new Set([...links.keys()].map(key => displayName(nodes.get(key))));
    variety.set(id, names.size);
  }
  const ranked = [...nodes.values()].sort((a, b) =>
    variety.get(b.id)! - variety.get(a.id)! ||
    adjacent.get(b.id)!.size - adjacent.get(a.id)!.size ||
    (b.degree ?? -1) - (a.degree ?? -1));
  const pin = focus === null ? undefined : nodes.get(focus);
  const remaining = new Set(ranked);
  const boards: Board[] = [];
  while (remaining.size) {
    const lenses: GraphNodeV1[] = [];
    const branches = new Set<Fiber>();
    function add(node: GraphNodeV1) {
      lenses.push(node);
      remaining.delete(node);
    }
    if (pin) add(pin);
    while (lenses.length < CAPACITY && remaining.size) {
      let best: GraphNodeV1 | undefined;
      let bestLink: Fiber | undefined;
      let score = -1;
      for (const candidate of remaining) {
        let weight = 0;
        let route: Fiber | undefined;
        for (const placed of lenses) {
          const link = adjacent.get(placed.id)?.get(candidate.id);
          if (!link) continue;
          route ??= link;
          weight += link.sites.some(site => site.kind.startsWith('import')) ? 3 : 1;
        }
        if (route && !lenses.some(node => displayName(node) === displayName(candidate))) {
          weight += CAPACITY * 3;
        }
        if (weight > score) {
          best = candidate;
          bestLink = route;
          score = weight;
        }
      }
      if (!best) break;
      add(best);
      if (bestLink) branches.add(bestLink);
    }
    // Keep the spanning branches before admitting cross-links. The full
    // directed relation list also includes self-edges and off-board endpoints.
    const visible = new Set(lenses);
    for (const fiber of fibers) {
      if (branches.size >= CAPACITY + 3) break;
      if (visible.has(fiber.from) && visible.has(fiber.to)) branches.add(fiber);
    }
    boards.push({ lenses, fibers: [...branches] });
  }
  return { nodes, boards };
}
