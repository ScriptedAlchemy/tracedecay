import { expect, it, vi } from 'vitest';
import { indexSurvey } from './indexSurvey';

const measure = {
  graph_generation: 'g1',
  files: ['a/lib.ts', 'aa/lib.ts', ...Array.from({ length: 27 }, (_, i) => 'src/' + i + '.rs')]
    .map(path => ({ path, chain: [], depth: 0, scc_size: 1 })),
};
const root = { directory: '', branches: false, offset: 0 };

it('projects actual folder boundaries, stable page windows and no Git claims', () => {
  const { survey } = indexSurvey('app', measure, 20);
  expect(survey(root)).toMatchObject({ source: 'index', count: 29, total: 3, tips: [], changes: [], head: null });
  expect(survey({ ...root, directory: 'a' }).entries.map(row => row.path)).toEqual(['a/lib.ts']);
  expect(survey({ ...root, search: 'lib.ts' }).total).toBe(2);
  const pages = [0,12,24].flatMap(offset => survey({ ...root, directory: 'src', offset }).entries);
  expect(new Set(pages.map(row => row.path)).size).toBe(27);
});

it('only marks matching project and generation after opting in', async () => {
  const { graph, survey } = indexSurvey('app', measure, 20);
  const load = vi.fn(async () => ({
    graph_generation: 'g1', candidates: [{ id: 'exact', name: 'render', path: 'a/lib.ts', line: 19 }],
    unmounted: [{ path: 'aa/lib.ts', manifest: 'package.json', package: 'app', ecosystem: 'typescript' }], limitations: [],
  }));
  const read = graph(load);
  const query = { paths: ['a','aa'], head: null, checkoutId: survey(root).checkoutId };
  const {signal} = new AbortController();
  expect((await read(query, signal)).unused).toBeUndefined();
  expect((await read({ ...query, reviewUnused: true, checkoutId: 'other' }, signal)).unused).toBeUndefined();
  expect(load).not.toHaveBeenCalled();
  const evidence = await read({ ...query, reviewUnused: true }, signal);
  expect(evidence.unused?.candidates[0]?.startLine).toBe(19);
  expect(evidence.unused?.unmounted?.[0]?.path).toBe('aa/lib.ts');
  expect(evidence.edges).toEqual([]);
  await read({ ...query, paths: ['a/lib.ts'], reviewUnused: true }, signal);
  expect(load).toHaveBeenCalledTimes(1);
  await read(query, signal);
  await read({ ...query, reviewUnused: true }, signal);
  expect(load).toHaveBeenCalledTimes(2);
  expect((await graph(async () => ({ ...await load(), graph_generation: 'g2' }))(
    { ...query, reviewUnused: true }, signal)).unused).toBeUndefined();
});
