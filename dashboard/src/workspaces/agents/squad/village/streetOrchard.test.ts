import * as T from 'three';
import { expect, it } from 'vitest';
import { firstLane, laneSpacing } from './avenue.ts';
import { dispose } from './models.ts';
import { streetEnd, streetOrchard } from './streetOrchard.ts';

const lanes = Array.from({ length: 8 }, (_, i) => firstLane + laneSpacing * (i + 2));
const petals = new Set(['#fff1cb', '#f3a5ab', '#ffd97b']);
const crown = (tree: T.Object3D) => tree.getObjectByName('canopy')!.children[0]!;

function planting(bed: T.Object3D) {
  const tree = bed.children.find(child => child.name === 'canopy-tree');
  const petal = bed.children.find(child => petals.has(child.userData.tint))?.userData.tint;
  return { petal, tree: tree && { tint: crown(tree).userData.tint, turn: crown(tree).rotation.y } };
}

function gardens(lane: number, seed: number) {
  const level = () => 0;
  const root = new T.Group();
  const occupied = new T.Group();
  try {
    streetOrchard(root, seed, lane, 0, false, level);
    streetEnd(root, seed, lane, 0, -30, level);
    streetOrchard(occupied, seed, lane, 0, true, level);
    return {
      walls: root.getObjectByName('street-orchard')!.children.map(wall => wall.children.map(planting)),
      end: root.getObjectByName('street-end-garden')!.children.map(planting),
      banks: occupied.getObjectByName('street-orchard')!.children
        .map(bank => crown(bank.getObjectByName('canopy-tree')!).userData.tint),
    };
  } finally {
    dispose(root);
    dispose(occupied);
  }
}

it('replants the same street deterministically and varies the planting across streets', () => {
  const rows = lanes.map(lane => gardens(lane, 17));
  expect(lanes.map(lane => gardens(lane, 17))).toEqual(rows);
  expect(gardens(lanes[0]!, 18)).not.toEqual(rows[0]);
  const petalOrder = (beds: ReturnType<typeof planting>[]) => beds.map(bed => bed.petal).join(' ');
  for (const wall of [0, 1]) {
    expect(new Set(rows.map(row => petalOrder(row.walls[wall]!))).size).toBeGreaterThan(2);
  }
  expect(new Set(rows.map(row => petalOrder(row.end))).size).toBeGreaterThan(2);
  expect(new Set(rows.map(row => row.banks.join(' '))).size).toBeGreaterThan(1);

  const turns = rows[0]!.walls[0]!.flatMap(bed => bed.tree ? [bed.tree.turn] : []);
  expect(Math.max(...turns) - Math.min(...turns)).toBeGreaterThan(1);
});
