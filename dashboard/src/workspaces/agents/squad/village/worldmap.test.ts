import { describe, expect, it } from 'vitest';
import type { RepositoryEntry, RepositoryGraph } from '../model.ts';
import { containingPlot, warningsByPlot, worldMap as projectWorld, worldSlots } from './worldmap.ts';
import type { TravelSummary } from './travel.ts';

const entry = (path: string, files = 1, folder = true): RepositoryEntry => ({ path, files, folder, changed: 0, extension: '.ts' });
const survey = { checkoutId: 'checkout', head: 'head-a' };
const worldMap = (...args: Parameters<typeof projectWorld>) => projectWorld(args[0], args[1], args[2], args[3], 'project');
function graph(paths: readonly string[], pairs: readonly (readonly [string, string])[]): RepositoryGraph {
  return { ...survey, generation: 'native-generation', observedAt: 100, state: 'partial',
    nodes: paths.map(path => ({ id: path + ':symbol', path: path + '/index.ts', kind: 'function' })),
    edges: pairs.map(([a, b], index) => ({ id: 'relation-' + index, source: a + ':symbol', target: b + ':symbol', kind: 'calls', authority: 'name_resolved' })),
    coverage: { filesListed: 1000, filesIndexed: paths.length, unresolved: 5, truncated: true, limitations: ['Bounded source sample'] },
  };
}
function travel(routes: readonly (readonly [string, string, number])[]): TravelSummary {
  return { scope: 'project', checkoutId: survey.checkoutId,
    routes: routes.map(([from, to, count]) => ({ from, to, count, actions: { read: count, search: 0, edit: 0 } })),
    visits: new Map(), observations: 0, actions: { read: 0, search: 0, edit: 0 }, coverage: 'partial',
    unplaced: 0, ambiguous: 0, unqualified: 0, firstObservedAt: null, lastObservedAt: null,
  };
}

describe('codebase world evidence', () => {
  const entries = ['a', 'b', 'c', 'd'].map(path => entry(path));
  it('never manufactures roads from layout or traffic, and rejects another checkout or head', () => {
    const activity = travel([['a', 'b', 30]]);
    for (const reading of [undefined, { ...graph(['a', 'b'], [['a', 'b']]), head: 'old-head' },
      { ...graph(['a', 'b'], [['a', 'b']]), checkoutId: 'different-worktree' },
      { ...graph(['a', 'b'], [['a', 'b']]), generation: null }]) {
      const world = worldMap(entries, survey, reading, activity);
      expect(world.routes).toEqual([]);
      expect(world.unassigned).toBe(30);
      expect(world.land.size).toBe(4);
    }
  });

  it('retains graph identity and direction while upgrading only the measured connection', () => {
    const source = graph(['a', 'b', 'c'], [['a', 'b'], ['b', 'a'], ['b', 'c']]);
    const world = worldMap(entries, survey, source, travel([['a', 'b', 25]]));
    const busy = world.routes.find(route => route.from === 'a')!;
    expect(busy.edges).toEqual(source.edges.slice(0, 2));
    expect([busy.grade, busy.direct, busy.inferred]).toEqual(['avenue', 25, 0]);
    expect(world.routes.find(route => route.to === 'c')?.grade).toBe('rural');
    expect(world.land.get('b')?.degree).toBe(2);
    expect(world.land.get('d')?.degree).toBe(0);
    expect(worldMap(entries, survey, source, travel([['a', 'b', 25]]))).toEqual(world);
  });

  it('marks unique intermediate crossings inferred and leaves competing paths unassigned', () => {
    const chain = worldMap(entries, survey, graph(['a', 'b', 'c'], [['a', 'b'], ['b', 'c']]), travel([['a', 'c', 9]]));
    expect(chain.routes.map(route => [route.direct, route.inferred, route.grade])).toEqual([[0, 9, 'cobbled'], [0, 9, 'cobbled']]);
    const diamond = worldMap(entries, survey, graph(['a', 'b', 'c', 'd'], [['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd']]), travel([['a', 'd', 40]]));
    expect(diamond.unassigned).toBe(40);
    expect(diamond.routes.every(route => route.traversals === 0)).toBe(true);
  });

  it('does not turn guesses, conflicting node identities or dangling edges into roads', () => {
    const source = graph(['a', 'b', 'c'], [['a', 'b'], ['b', 'c']]);
    const guessed = { ...source, edges: source.edges.map(edge => ({ ...edge, authority: 'heuristic_candidate' })) };
    expect(worldMap(entries, survey, guessed).routes).toEqual([]);
    const conflict = { ...source, nodes: [...source.nodes, { id: 'b:symbol', path: 'c/other.ts', kind: 'function' }] };
    expect(worldMap(entries, survey, conflict).routes).toEqual([]);
    const invalidConflict = { ...source, nodes: [...source.nodes, { id: 'b:symbol', path: '../secret', kind: 'function' }] };
    expect(worldMap(entries, survey, invalidConflict).routes).toEqual([]);
    expect(worldMap(entries, survey, { ...source, edges: source.edges.map(edge => ({ ...edge, authority: 'future_unknown' })) }).routes).toEqual([]);
    const dangling = { ...source, nodes: [] };
    expect(worldMap(entries, survey, dangling).routes).toEqual([]);
    expect(worldMap(entries, survey, { ...source, state: 'stale' }).routes).toEqual([]);
  });

  it('does not upgrade roads with another project’s activity even when checkout IDs match', () => {
    const result = projectWorld(entries, survey, graph(['a', 'b'], [['a', 'b']]), travel([['a', 'b', 50]]), 'another-project');
    expect(result.routes[0]?.grade).toBe('rural');
    expect(result.routes[0]?.traversals).toBe(0);
  });

  it('assigns files to the deepest actual directory without prefix collisions or path escapes', () => {
    const places = [entry('src'), entry('src/core'), entry('src/core/file.ts', 1, false)];
    expect(containingPlot('src/core/file.ts', places)).toBe('src/core/file.ts');
    expect(containingPlot('src/core/other.ts', places)).toBe('src/core');
    expect(containingPlot('src/core-extra/a.ts', places)).toBe('src');
    for (const path of ['src/../secret.ts', '/src/core/file.ts', 'src\\core\\file.ts', 'src/.git/config', 'srcx/file.ts'])
      expect(containingPlot(path, places)).toBeUndefined();
  });

  it('derives size and elevation from separate code facts, and retains district addresses', () => {
    const source = graph(['a', 'b', 'c'], [['a', 'b'], ['b', 'c']]);
    const before = worldMap([entry('a', 2), entry('b', 3), entry('c', 4)], survey, source);
    const after = worldMap([entry('c', 4), entry('a', 4000), entry('b', 3), entry('pkg/deep/src', 1)], survey, source);
    expect(after.land.get('a')!.mass).toBeGreaterThan(before.land.get('a')!.mass);
    expect(after.land.get('a')!.elevation).toBe(before.land.get('a')!.elevation);
    expect(after.land.get('pkg/deep/src')!.elevation).toBeGreaterThan(after.land.get('a')!.elevation);
    const positions = worldSlots(before, 6);
    const next = worldSlots(after, 6, positions);
    for (const [path, position] of positions) expect(next.get(path)).toBe(position);
    expect(new Set(next.values()).size).toBe(next.size);
    expect(worldMap([...entries].reverse(), survey, source).order).toEqual(worldMap(entries, survey, source).order);
  });
});

it('places warnings at the deepest surveyed owner and rejects unrelated or invalid evidence', () => {
  const entries = [entry('src'), entry('src/core'), entry('src/core/app.ts', 1, false)];
  const candidate = { id: 'helper', name: 'helper', startLine: 7, path: 'src/core/app.ts' };
  const file = { path: 'src/core/other.rs', package: 'core', manifest: 'Cargo.toml', ecosystem: 'cargo' };
  const plots = warningsByPlot(entries, { limited: false, candidates: [candidate,
    { ...candidate, path: 'src/core', id: 'folder' }, { ...candidate, path: 'src/../other.ts', id: 'escape' },
    { ...candidate, path: 'src/zero.ts', startLine: 0, id: 'zero' }, { ...candidate, path: 'src2/test.ts', id: 'other' }],
    unmounted: [file, { ...file, manifest: '../foreign.toml' }] });
  expect(plots.size).toBe(2);
  expect(plots.get('src/core/app.ts')).toEqual([candidate]);
  expect(plots.get('src/core')).toEqual([file]);
});
