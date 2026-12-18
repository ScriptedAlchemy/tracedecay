import type { StrataFileV1 } from '../../contracts/generated';

export type District = {
  name: string;
  path: string;
  count: number;
  children: District[];
  file?: StrataFileV1;
};
export type Tile = { x: number; y: number; w: number; h: number; item: District };

function district(name: string, path: string): District {
  return { name, path, count: 0, children: [] };
}

// Store each file once. Group unusually wide directories into addressable
// ranges so a checkout with thousands of siblings still fits a touch screen.
export function fileTree(files: StrataFileV1[]) {
  const root = district('Project', '');
  const dirs = new Map([['', root]]);
  for (const file of files) {
    const parts = file.path.split('/');
    const name = parts.pop()!;
    let parent = root;
    parent.count++;
    for (const part of parts) {
      const path = parent.path + part + '/';
      let next = dirs.get(path);
      if (!next) {
        next = district(part, path);
        dirs.set(path, next);
        parent.children.push(next);
      }
      parent = next;
      parent.count++;
    }
    parent.children.push({ name, path: file.path, count: 1, file, children: [] });
  }
  function group(items: District[], path: string): District[] {
    if (items.length <= 20) return items;
    const width = Math.ceil(items.length / 18);
    const groups: District[] = [];
    for (let at = 0; at < items.length; at += width) {
      const rows = items.slice(at, at + width);
      const name = rows[0]!.name + ' … ' + rows.at(-1)!.name;
      groups.push({ name, path, count: rows.reduce((sum, row) => sum + row.count, 0),
        children: group(rows, path) });
    }
    return groups;
  }
  for (const dir of dirs.values()) {
    dir.children.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    if (dir.children.length > 36) {
      dir.children = [...dir.children.slice(0, 12), ...group(dir.children.slice(12), dir.path)];
    }
  }
  return root;
}

// Bisect along the longer axis. A small weight floor at the current level
// leaves even a one-file directory a usable target beside a giant sibling.
export function partition(item: District, x: number, y: number, w: number, h: number, floor = 0): Tile[] {
  const items = item.children;
  const sums = [0];
  for (const child of items) sums.push(sums.at(-1)! + child.count + floor);
  const tiles: Tile[] = [];
  function split(a: number, b: number, x: number, y: number, w: number, h: number) {
    if (b - a === 1) {
      tiles.push({ item: items[a]!, x, y, w, h });
      return;
    }
    const mid = (sums[a]! + sums[b]!) / 2;
    let k = a + 1;
    while (k < b - 1 && sums[k]! < mid) k++;
    if (k > a + 1 && mid - sums[k - 1]! < sums[k]! - mid) k--;
    const t = (sums[k]! - sums[a]!) / (sums[b]! - sums[a]!);
    if (w >= h) {
      split(a, k, x, y, w * t, h);
      split(k, b, x + w * t, y, w * (1 - t), h);
    } else {
      split(a, k, x, y, w, h * t);
      split(k, b, x, y + h * t, w, h * (1 - t));
    }
  }
  if (items.length) split(0, items.length, x, y, w, h);
  return tiles;
}
