import { describe, expect, it } from 'vitest';
import type { GraphEdgeV1, GraphNodeV1 } from '../../contracts/generated';
import { editorLocation, instrumentGraph, lensTitle, shortAddress } from './instrumentGraph';

function symbol(id: string, name = id) {
  return { id, name, file_path: 'src/' + id + '.rs', start_line: 15, degree: null } as GraphNodeV1;
}
function link(source: string, target: string, line: number | null = null): GraphEdgeV1 {
  return { source, target, kind: 'imports', line, source_name: null, target_name: null };
}

describe('Code instrument', () => {
  it('converts both graph endpoints to editor lines, including the first row', () => {
    expect(editorLocation({ file_path: 'mod.rs', start_line: 0, end_line: 15 })).toBe('mod.rs:1–16');
    expect(editorLocation({ file_path: 'mod.rs', start_line: null, end_line: null })).toBe('mod.rs');
  });

  it('leaves an empty slice empty and keeps isolated symbols free of fibers', () => {
    expect(instrumentGraph({ nodes: [], edges: [] }, null).boards).toEqual([]);
    const isolated = symbol('solitary');
    const slice = { nodes: [isolated], edges: [link('solitary', 'absent'), link('solitary', 'solitary')] };
    expect(instrumentGraph(slice, null).boards).toEqual([{ lenses: [isolated], fibers: [] }]);
  });

  it('distinguishes same-name occurrences and retains reciprocal and missing-line evidence', () => {
    const a = symbol('a', 'decode');
    const b = symbol('b', 'decode');
    const edges = [link('a', 'b'), link('b', 'a', 9), link('a', 'b', 21)];
    const { boards } = instrumentGraph({ nodes: [a, b], edges }, b.id);
    expect(boards[0]?.lenses).toEqual([b, a]);
    expect(boards[0]?.fibers).toEqual([expect.objectContaining({ from: a, to: b, sites: edges })]);
    expect(shortAddress(a)).toBe('a.rs:16');
    expect(shortAddress(b)).toBe('b.rs:16');
  });

  it('keeps a repeated symbol readable when every occurrence shares the file', () => {
    const a = symbol('long_module_name', 'parse');
    const b = { ...a, id: 'another', start_line: 274 };
    expect(lensTitle(a, [a, b])).toBe('parse · L16');
    expect(lensTitle(b, [a, b])).toBe('parse · L275');
    const c = symbol('other', 'parse');
    expect(lensTitle(c, [a, b, c])).toBe('parse · other.rs:16');
  });

  it('preserves every pinned branch over multiple boards without duplicate neighbours', () => {
    const nodes = Array.from({ length: 250 }, (_, i) => symbol(String(i)));
    const edges = nodes.slice(1).map(node => link('0', node.id));
    const { boards } = instrumentGraph({ nodes, edges }, '0');
    expect(boards.length).toBeGreaterThan(1);
    for (const board of boards) {
      expect(board.lenses[0]).toBe(nodes[0]);
      expect(board.lenses.length).toBeLessThanOrEqual(10);
      for (const fiber of board.fibers) {
        expect(board.lenses).toContain(fiber.from);
        expect(board.lenses).toContain(fiber.to);
      }
    }
    expect(boards.flatMap(board => board.lenses.slice(1))).toEqual(nodes.slice(1));
    expect(boards.flatMap(board => board.fibers.flatMap(fiber => fiber.sites))).toEqual(edges);
  });

  it('starts with the widest variety of linked symbols even if a repeated name is more frequent', () => {
    const repeats = Array.from({ length: 12 }, (_, i) => symbol(String(i), 'alias'));
    const pivot = symbol('pivot');
    const distinct = symbol('distinct');
    const root = symbol('root');
    const edges = [...repeats.map(node => link('root', node.id)), link('pivot', 'root'), link('pivot', 'distinct'), link('pivot', '0')];
    const { boards } = instrumentGraph({ nodes: [...repeats, root, pivot, distinct], edges }, null);
    expect(boards[0]?.lenses[0]).toBe(pivot);
    expect(boards[0]?.lenses).toContain(distinct);
  });
});
