import { indexFindings } from './reachability';
import { expect, it } from 'vitest';
import { fileTree, partition, type District } from './fileMap';

const file = (path: string) => ({ path, depth: 0, scc_size: 1, chain: [] });

it('preserves every path once across nested groups and repeated leaf names', () => {
  const files = Array.from({ length: 27700 }, (_, i) => file('pkg/' + i + '/lib.rs'));
  files.push(file('lib.rs'));
  const root = fileTree(files);
  const paths: string[] = [];
  let widest = 0;
  function visit(item: District) {
    if (item.file) paths.push(item.file.path);
    widest = Math.max(widest, item.children.length);
    item.children.forEach(visit);
  }
  visit(root);
  expect(widest).toBeLessThanOrEqual(36);
  expect(root.count).toBe(files.length);
  expect(paths.sort()).toEqual(files.map(f => f.path).sort());
});

it('gives the smallest directory a selectable region while conserving the visible area', () => {
  const root = fileTree([file('a/index.rs'), ...Array.from({ length: 500 }, (_, i) => file('b/' + i))]);
  for (const [w,h] of [[310,500],[1440,740]] as const) {
    const rectangles = partition(root, 0, 0, w, h, root.count * .32 / root.children.length);
    expect(rectangles).toHaveLength(2);
    expect(Math.min(...rectangles.map(r => Math.min(r.w,r.h)))).toBeGreaterThan(44);
    expect(rectangles.reduce((area, r) => area + r.w*r.h,0)).toBeCloseTo(w*h);
  }
});

it('counts findings once through address ranges without inventing cells for unindexed paths', () => {
  const root = fileTree(Array.from({ length: 80 }, (_, i) => file('src/a' + i + '.ts')));
  const fixture = { package: 'app', manifest: 'package.json', ecosystem: 'typescript' };
  const report = indexFindings(root, {
    candidates: [{ path: 'src/a1.ts', id: 'a', name: 'paint', line: 8 }],
    unmounted: ['src/a1.ts', 'src/a79.ts', 'src/other.ts'].map(path => ({ ...fixture, path })),
  });
  expect(report.counts.get(root)).toEqual({ files: 2, symbols: 1 });
  expect(report.outside).toEqual(new Set(['src/other.ts']));
  const children = root.children[0]!.children;
  expect(report.counts.get(children.find(d => d.path === 'src/a1.ts')!)).toEqual({ files: 1, symbols: 1 });
  expect(report.counts.has(children.find(d => d.path === 'src/a10.ts')!)).toBe(false);
  expect(children.some(d => !d.file && report.counts.has(d))).toBe(true);
});
