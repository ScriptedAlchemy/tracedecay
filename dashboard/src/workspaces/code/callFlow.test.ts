import { expect, it } from 'vitest';
import type { GraphEdgeV1, GraphNodeV1 } from '../../contracts/generated';
import { denseGraph } from './denseGraph';
import { callJunctions, callPages } from './callFlow';

const edge = (source: string, target: string, kind = 'calls'): GraphEdgeV1 =>
  ({ source, target, kind, line: null, source_name: source, target_name: target });
const graph = (edges: GraphEdgeV1[]) => denseGraph({
  nodes: [{ id: 'pin', name: 'struct' } as GraphNodeV1], edges,
}, 'pin');

it('keeps a peer call distinct from containment, type use and direct calls', () => {
  const input = edge('caller', 'junction');
  const output = edge('junction', 'callee');
  const { order, byId } = callJunctions(graph([
    input, input, output, edge('pin','junction','contains'), edge('caller','pin','type_of'),
    edge('pin','callee'), edge('callee','caller','references'), edge('callee','callee'),
  ]));
  expect(order[0]?.node.id).toBe('junction');
  expect(byId.size).toBe(3);
  expect(order[0]?.incoming[0]?.sites).toEqual([input, input]);
  expect(order[0]?.outgoing[0]?.sites).toEqual([output]);
  expect(byId.get('callee')?.incoming).toHaveLength(1);
  expect(byId.get('callee')?.outgoing[0]?.to.id).toBe('callee');
});

it('preserves every destination and both directions on compact pages', () => {
  for (const [a,b] of [[1,19],[22,18],[0,7],[3,4],[15,2]] as const) {
    const routes = callJunctions(graph([
      ...Array.from({length:a}, (_,i) => edge('in'+i,'joint')),
      ...Array.from({length:b}, (_,i) => edge('joint','out'+i)),
    ])).byId.get('joint')!;
    const pages = callPages(routes);
    for (const [ins,outs] of pages) {
      expect(ins.length + outs.length).toBeLessThanOrEqual(7);
      expect(!!ins.length).toBe(!!a);
      expect(!!outs.length).toBe(!!b);
    }
    expect(new Set(pages.flat(2))).toEqual(new Set([...routes.incoming,...routes.outgoing]));
  }
});

it('keeps the same source locations under the pointer when edge order changes', () => {
  const nodes = [{ id: 'pin' }, { id: 'junction' },
    { id: 'a', file_path: 'src/queue.rs', start_line: 20 },
    { id: 'b', file_path: 'src/queue.rs', start_line: 10 },
  ].map(node => ({ ...node, name: node.id } as GraphNodeV1));
  const edges = [edge('junction','a'), edge('junction','b')];
  for (const order of [edges, [...edges].reverse()]) {
    const junctions = callJunctions(denseGraph({ nodes, edges: order }, 'pin'));
    expect(junctions.byId.get('junction')?.outgoing.map(beam => beam.to.id)).toEqual(['b','a']);
  }
});
