import type { Beam, DenseGraph } from './denseGraph';
import { displayName } from './hubs';

export type Junction = { node: Beam['from']; incoming: Beam[]; outgoing: Beam[] };

/** A second traversal of the same directed, deduplicated routes. The pin's
 * own type and containment links are never promoted to calls. */
export function callJunctions(graph: DenseGraph) {
  const byId = new Map<string, Junction>();
  function get(node: Beam['from']) {
    let junction = byId.get(node.id);
    if (!junction) {
      junction = { node, incoming: [], outgoing: [] };
      byId.set(node.id, junction);
    }
    return junction;
  }
  for (const beam of graph.fibers.values()) {
    if (beam.sites[0]?.kind !== 'calls' || beam.from === graph.pin || beam.to === graph.pin) continue;
    get(beam.from).outgoing.push(beam);
    if (beam.from !== beam.to) get(beam.to).incoming.push(beam);
  }
  // A new index may emit the same edges in a different order. Keep
  // sockets in source order rather than moving a target under the pointer.
  const compare = (a: Beam['from'], b: Beam['from']) =>
    (a.file_path ?? '').localeCompare(b.file_path ?? '') ||
    (a.start_line ?? Infinity) - (b.start_line ?? Infinity) || a.id.localeCompare(b.id);
  for (const junction of byId.values()) {
    junction.incoming.sort((a,b) => compare(a.from,b.from));
    junction.outgoing.sort((a,b) => compare(a.to,b.to));
  }
  // Open on a through path if one exists. A recursive call is a single
  // outgoing site, never a second caller.
  function rank(j: Junction) {
    const n = j.incoming.length + j.outgoing.length;
    return (j.incoming.length && j.outgoing.some(b => b.to !== j.node) ? 2 : 0) + n / (n + 1);
  }
  const order = [...byId.values()].sort((a, b) => rank(b) - rank(a) ||
    displayName(a.node).localeCompare(displayName(b.node)) || a.node.id.localeCompare(b.node.id));
  return { byId, order };
}

// Each page retains a caller and callee when both exist. A short side
// remains in view as context while the longer side advances.
export function callPages({ incoming, outgoing }: Junction) {
  const total = incoming.length + outgoing.length;
  const left = Math.max(1, Math.min(6, Math.round(7 * incoming.length / total)));
  const right = 7 - left;
  const count = Math.max(1, Math.ceil(incoming.length / left), Math.ceil(outgoing.length / right));
  const slice = (routes: Beam[], page: number, size: number) => {
    const start = Math.min(page, Math.max(0, Math.ceil(routes.length / size) - 1)) * size;
    return routes.slice(start, start + size);
  };
  return Array.from({ length: count }, (_, page) =>
    [slice(incoming, page, left), slice(outgoing, page, right)] as const);
}
