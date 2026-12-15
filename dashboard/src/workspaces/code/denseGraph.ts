import type { GraphNodeV1, GraphEdgeV1, GraphSubgraphPayloadV1 } from '../../contracts/generated';
type Endpoint = Pick<GraphNodeV1, 'id' | 'name' | 'kind' | 'file_path' | 'start_line' | 'end_line'> & { qualified_name?: string | null };
type Beam = { id: string; from: Endpoint; to: Endpoint; sites: GraphEdgeV1[] };

function mergeEdges(slice: GraphEdgeV1[], incident: GraphEdgeV1[], pin: string) {
  if (!incident.length) return slice;
  // Different reads can overlap and both can be truncated. Keep repeated
  // sites within a read, reconciling only the overlap between reads.
  const key = (e: GraphEdgeV1) => JSON.stringify([e.source, e.target, e.kind, e.line]);
  const seen = new Map<string, number>();
  for (const e of slice) seen.set(key(e), (seen.get(key(e)) ?? 0) + 1);
  return slice.concat(incident.filter(edge => {
    if (edge.source !== pin && edge.target !== pin) return false;
    const k = key(edge);
    const remaining = seen.get(k) ?? 0;
    if (!remaining) return true;
    seen.set(k, remaining - 1);
    return false;
  }));
}

const hues = ['#66eee3', '#f5b868', '#b49cff', '#82c7ff', '#f39197', '#bef18b'];

// A beam can contain several measured sites. Preserve direction and kind,
// including self references, when grouping sites for inspection.
export function denseGraph(slice: Pick<GraphSubgraphPayloadV1, 'nodes' | 'edges'>, pin: string, incident: GraphEdgeV1[] = []) {
  const nodes = new Map<string, Endpoint>(slice.nodes.map(n => [n.id, n]));
  const fibers = new Map<string, Beam>();
  function endpoint(id: string, name: string | null) {
    const found = nodes.get(id);
    if (found) return found;
    const node = { id, name, kind: 'endpoint only', file_path: null, start_line: null, end_line: null };
    nodes.set(id, node);
    return node;
  }
  // A capped induced subgraph can repeat the same direct edge. Once the
  // matching one-hop read accounts for the pin's entire degree, it owns
  // direct multiplicity. Keep only peer links from the induced subgraph.
  const edges = incident.length && slice.nodes.find(n => n.id === pin)?.degree === incident.length
    && incident.every(e => e.source === pin || e.target === pin)
    ? [...incident, ...slice.edges.filter(e => e.source !== pin && e.target !== pin)]
    : mergeEdges(slice.edges, incident, pin);
  let direct = 0;
  let members = 0;
  const counts = new Map<string, number>();
  const ports = new Map<string, string>();
  for (const edge of edges) {
    const from = endpoint(edge.source, edge.source_name);
    const to = endpoint(edge.target, edge.target_name);
    const id = 'link:' + JSON.stringify([from.id, to.id, edge.kind]);
    const fiber = fibers.get(id);
    if (fiber) fiber.sites.push(edge);
    else fibers.set(id, { id, from, to, sites: [edge] });
    counts.set(edge.kind, (counts.get(edge.kind) ?? 0) + 1);
    if (from.id === pin || to.id === pin) {
      direct++;
      if (from.id === pin && edge.kind === 'contains') members++;
      const other = from.id === pin ? to.id : from.id;
      if (!ports.has(other) || edge.kind === 'contains') ports.set(other, edge.kind);
    }
  }
  const legend = [...counts].sort((a, b) => b[1] - a[1]).map(([kind, count], i) =>
    ({ kind, count, color: hues[i % hues.length]! }));
  const colors = new Map(legend.map(item => [item.kind, item.color]));
  const ordered = [...nodes.values()].filter(n => n.id !== pin).sort((a, b) =>
    (ports.get(a.id) ?? '').localeCompare(ports.get(b.id) ?? '') ||
    (a.file_path ?? '').localeCompare(b.file_path ?? '') ||
    (a.start_line ?? 0) - (b.start_line ?? 0) || a.id.localeCompare(b.id));
  const turn = 2 * Math.PI / ordered.length;
  // Interleaved rows leave room to pick adjacent symbols even on a phone.
  const rows = Math.ceil(Math.sqrt(ordered.length) / 4);
  const points = ordered.map((node, i) => {
    const angle = (i + .5) * turn - Math.PI * .5;
    const radius = .86 - (i % rows) * .32 / rows;
    const kind = ports.get(node.id);
    return { node, angle, radius, color: kind ? colors.get(kind)! : '#aab8c4' };
  });
  return { fibers, points, colors, legend, nodes, pin: nodes.get(pin)!, edges, direct, members };
}
export type DenseGraph = ReturnType<typeof denseGraph>;
