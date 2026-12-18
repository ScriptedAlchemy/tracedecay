import { describe, expect, it } from 'vitest';
import type { RepositoryEntry, RepositoryGraph } from '../model.ts';
import { containingPlot, warningsByPlot, worldMap as projectWorld } from './worldmap.ts';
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
    }
  });

  it('withholds routes from another index generation on the same revision', () => {
    const reading = graph(['a', 'b'], [['a', 'b']]);
    const fresh = { ...survey, generation: 'native-generation' };
    expect(worldMap(entries, fresh, reading).routes).toHaveLength(1);
    const stale = worldMap(entries, { ...fresh, generation: 'later-generation' }, reading);
    expect(stale).toMatchObject({ state: 'stale', generation: null, routes: [] });
  });

  it('retains graph identity and direction while upgrading only the measured connection', () => {
    const source = graph(['a', 'b', 'c'], [['a', 'b'], ['b', 'a'], ['b', 'c']]);
    const world = worldMap(entries, survey, source, travel([['a', 'b', 25]]));
    const busy = world.routes.find(route => route.from === 'a')!;
    expect(busy.edges).toEqual(source.edges.slice(0, 2));
    expect([busy.grade, busy.direct, busy.inferred]).toEqual(['avenue', 25, 0]);
    expect(world.routes.find(route => route.to === 'c')?.grade).toBe('rural');
    expect(worldMap(entries, survey, source, travel([['a', 'b', 25]]))).toEqual(world);
  });

  it('marks unique intermediate crossings inferred and leaves competing paths unassigned', () => {
    const chain = worldMap(entries, survey, graph(['a', 'b', 'c'], [['a', 'b'], ['b', 'c']]), travel([['a', 'c', 9]]));
    expect(chain.routes.map(route => [route.traversals, route.inferred, route.grade])).toEqual([[0, 9, 'rural'], [0, 9, 'rural']]);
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

it('builds every sampled door from exact source or verified symbols without counting the same call twice', () => {
  const paths = [entry('lib'), entry('lib/a.ts', 1, false), entry('lib/b.rs', 1, false), entry('lib/quiet', 1, false)];
  const profile = { functions: 1, classes: 1, methods: 2, types: 0, fields: 4, imports: 2, calls: 21,
    branches: 2, loops: 1, awaits: 3, writes: 4, exports: 1, shape: 523, declarations: 8 };
  const graph: RepositoryGraph = {
    ...survey, generation: 'gen', observedAt: 1, state: 'partial',
    buildings: ['lib/a.ts', 'wrong/a.ts'].map(path => ({ ...profile, path })),
    nodes: [
      { id: 'a', path: 'lib/a.ts', kind: 'function' },
      { id: 'b1', path: 'lib/b.rs', kind: 'struct' }, { id: 'b2', path: 'lib/b.rs', kind: 'method' },
      { id: 'b3', path: 'lib/b.rs', kind: 'method' }, { id: 'f', path: 'lib/d/index.py', kind: 'function' },
    ],
    edges: [
      { id: 'a-b', source: 'a', target: 'b1', kind: 'calls', authority: 'name_resolved' },
      { id: 'b-b', source: 'b2', target: 'b3', kind: 'calls', authority: 'syntax_exact' },
      { id: 'b-b2', source: 'b2', target: 'b3', kind: 'calls', authority: 'name_resolved' },
      { id: 'guess', source: 'b2', target: 'a', kind: 'calls', authority: 'heuristic_candidate' },
    ],
    coverage: { filesListed: 12, filesIndexed: 4, unresolved: 0, truncated: true, limitations: [] },
  };
  const { profiles } = worldMap(paths, survey, graph);
  expect(profiles.size).toBe(3);
  expect(profiles.get('lib/a.ts')).toEqual(profile);
  expect(profiles.get('lib/b.rs')).toMatchObject({ declarations: 3, classes: 1, methods: 2, calls: 1 });
  expect(profiles.get('lib')).toMatchObject({ declarations: 1, functions: 1 });
  expect(profiles.has('lib/quiet')).toBe(false);
  expect(worldMap(paths, { ...survey, generation: 'other' }, graph).profiles.size).toBe(0);
  expect(worldMap(paths, survey, { ...graph, head: null }).profiles.size).toBe(0);
  expect(worldMap(paths, survey, { ...graph, state: 'stale' }).profiles.size).toBe(0);
  expect(worldMap(paths, survey, undefined).profiles.size).toBe(0);
});
