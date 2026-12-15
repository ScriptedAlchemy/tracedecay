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
