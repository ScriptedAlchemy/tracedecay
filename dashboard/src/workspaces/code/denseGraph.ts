import type { GraphNodeV1, GraphEdgeV1, GraphSubgraphPayloadV1 } from '../../contracts/generated';
type Endpoint = Pick<GraphNodeV1, 'id' | 'name' | 'kind' | 'file_path' | 'start_line' | 'end_line'> & { qualified_name?: string | null };
export type Beam = { id: string; from: Endpoint; to: Endpoint; sites: GraphEdgeV1[] };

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
  const { points, sectors } = placement(ordered, ports, colors);
  return { fibers, points, sectors, colors, legend, nodes, pin: nodes.get(pin)!, edges, direct, members };
}

function placement(ordered: Endpoint[], ports: Map<string, string>, colors: Map<string, string>) {
  // Keep siblings in source order. A wide file or folder gets several
  // adjacent combs, never one oversized bundle that swallows its neighbours.
  const paths = ordered.map(n => n.file_path?.split('/') ?? []).filter(p => p.length);
  const common = paths[0] ?? [];
  let depth = 0;
  while (depth < common.length - 1 && paths.every(p => p[depth] === common[depth])) depth++;
  const groups = new Map<string, { kind: string; title: string; rows: Endpoint[] }>();
  for (const node of ordered) {
    const kind = ports.get(node.id) ?? '';
    const path = node.file_path?.split('/')[depth];
    const title = path ? path + (node.file_path!.split('/').length > depth + 1 ? '/' : '') : node.kind;
    const key = JSON.stringify([kind, title]);
    let group = groups.get(key);
    if (!group) {
      group = { kind, title, rows: [] };
      groups.set(key, group);
    }
    group.rows.push(node);
  }
  const banks = [...groups.values()].flatMap(group => {
    const width = Math.min(24, Math.max(1, Math.floor(ordered.length / 7)));
    const count = Math.ceil(group.rows.length / width);
    return Array.from({ length: count }, (_, i) => {
      const rows = group.rows.slice(Math.floor(i * group.rows.length / count), Math.floor((i + 1) * group.rows.length / count));
      return { group, rows, weight: Math.pow(rows.length, .74) + .72 };
    });
  });
  const unit = Math.PI * 2 / (banks.reduce((sum, b) => sum + b.weight, 0) || 1);
  let offset = -Math.PI * .5;
  const sectors = banks.map(({ group, rows, weight }) => {
    const arc = unit * weight;
    const angle = offset + arc / 2;
    offset += arc;
    const color = colors.get(group.kind) ?? '#aab8c4';
    const levels = Math.min(rows.length, Math.max(1, Math.round(Math.sqrt(rows.length * .38 / arc))));
    const outer = .69 + Math.min(.21, Math.sqrt(rows.length) * .044);
    const inner = outer - Math.min(.34, .088 * levels);
    return { angle, arc, color, group, rows, levels, inner, outer };
  });
  const points = sectors.flatMap(sector => {
    const { rows, angle, levels, inner, outer, color, arc } = sector;
    return rows.map((node, i) => {
      const layer = i % levels;
      const n = Math.ceil((rows.length - layer) / levels);
      const stagger = ((layer + .5) / levels - .5) * .43;
      const phase = ((Math.floor(i / levels) + .5 + stagger) / n - .5) * .94;
      const radius = inner + (outer - inner) * (layer + .5) / levels;
      return { node, angle: angle + phase * arc, radius, color, sector };
    });
  });
  return { points, sectors };
}
export type DenseGraph = ReturnType<typeof denseGraph>;
