import { expect, it } from 'vitest';
import type { GraphNodeV1, GraphEdgeV1 } from '../../contracts/generated';
import { denseGraph } from './denseGraph';

const symbol = (id: string) => ({ id, name: id } as GraphNodeV1);
function edge(source: string, target: string, kind: string): GraphEdgeV1 {
  return { source, target, kind, line: null, source_name: null, target_name: null };
}

it('keeps every neighbour, relation and declaration identity in one overview', () => {
  const nodes = Array.from({ length: 250 }, (_, i) => symbol(String(i)));
  const edges = nodes.slice(1).map(node => edge(node.id, '0', 'type_of'));
  edges.push(edge('1', '2', 'calls'), edge('0', '1', 'contains'));
  const graph = denseGraph({ nodes, edges }, '0', [...edges, edge('0', '250', 'contains')]);
  expect(graph.points).toHaveLength(250);
  expect(new Set(graph.points.map(p => p.angle)).size).toBe(250);
  expect(graph.direct).toBe(251);
  expect(graph.members).toBe(2);
  expect(graph.edges).toHaveLength(252);
  expect(graph.nodes.get('250')).toMatchObject({ id: '250', file_path: null, kind: 'endpoint only' });
  expect(graph.nodes.get('1')).toBe(nodes[1]);
});

it('preserves direction, kind, self references and parallel sites across overlapping reads', () => {
  const a = edge('a', 'b', 'calls');
  const b = edge('b', 'a', 'calls');
  const c = edge('a', 'b', 'type_of');
  const d = edge('a', 'a', 'calls');
  const graph = denseGraph({ nodes: [symbol('a'), symbol('b')], edges: [a, a, b, c, d] }, 'a',
    [a, b, b, d, edge('c', 'd', 'calls')]);
  expect(graph.fibers.size).toBe(4);
  expect(graph.edges).toEqual([a, a, b, c, d, b]);
  expect(graph.points).toHaveLength(1);
  expect(graph.members).toBe(0);
});

it('uses the complete one-hop read for direct counts when the induced graph repeats a site', () => {
  const pin = { ...symbol('struct'), degree: 2 };
  const member = edge('struct', 'field', 'contains');
  const usage = edge('method', 'struct', 'type_of');
  const peer = edge('method', 'other', 'calls');
  const graph = denseGraph({ nodes: [pin, symbol('method')], edges: [usage, usage, peer] },
    pin.id, [usage, member]);
  expect(graph.edges).toEqual([usage, member, peer]);
  expect(graph.direct).toBe(2);
  expect(graph.members).toBe(1);
});

it('groups by relation and owning path while keeping large banks contiguous and in source order', () => {
  const nodes = Array.from({ length: 76 }, (_, i) =>
    ({ ...symbol(String(i)), start_line: 76 - i, file_path: 'src/compilation/mod.rs' }));
  const edges = nodes.map(n => edge('root', n.id, 'contains'));
  const other = { ...symbol('other'), file_path: 'src/compilation/input.rs' };
  const method = { ...symbol('method'), file_path: 'src/codegen.rs' };
  const graph = denseGraph({
    nodes: [symbol('root'), ...nodes, other, method],
    edges: [...edges, edge(other.id, 'root', 'type_of'), edge(method.id, 'root', 'type_of')],
  }, 'root');
  const fields = graph.sectors.filter(s => s.group.kind === 'contains');
  expect(fields.length).toBeGreaterThan(1);
  expect(fields.every(s => s.rows.length && s.rows.length <= 24 && s.group.title === 'compilation/')).toBe(true);
  expect(fields.flatMap(s => s.rows)).toEqual(nodes.reverse());
  expect(graph.sectors.map(s => s.group.title)).toContain('codegen.rs');
  expect(graph.sectors.find(s => s.rows.includes(other))?.group.rows).toEqual([other]);
  expect(graph.points.every(p => p.radius > .38 && p.radius < .91)).toBe(true);
  expect(graph.sectors.reduce((sum, s) => sum + s.arc, 0)).toBeCloseTo(2 * Math.PI);
});
