import * as T from 'three';
import { expect, it } from 'vitest';
import { squadHash } from '../layout.ts';
import { boatDesign, riverboat } from './crafts.ts';
import { harbor, type Berth, type Vessel } from './harbor.ts';
import { dispose, v } from './models.ts';
import { journeys } from './journeys.ts';
import type { Destination } from './work.ts';

const vessel: Vessel = { id: 'repo:pr:52', state: 'open', label: 'PR #52', scale: 0.92 };
const berth: Berth = { position: new T.Vector3(17, -3, -11), yaw: Math.PI / 2, scale: 0.6 };

function workIds(root: T.Group) {
  const ids: string[] = [];
  root.traverse(part => { if (typeof part.userData.workId === 'string') ids.push(part.userData.workId); });
  return ids;
}

it('renders no invented vessel and removes the visible fleet when its observations disappear', () => {
  const root = new T.Group(), moor = harbor(root, [berth]);
  expect(moor([])).toBe(false);
  expect(root.children).toHaveLength(0);
  expect(moor([vessel])).toBe(true);
  expect(workIds(root)).toEqual([vessel.id]);
  expect(moor([vessel])).toBe(false);
  expect(moor([])).toBe(true);
  expect(root.children).toHaveLength(0);
  expect(moor([])).toBe(false);
  dispose(root);
});

it('uses the supplied berth pose and waterline for actual batched vessel geometry', () => {
  const root = new T.Group(), reference = new T.Group();
  const stamp = squadHash(vessel.id);
  const model = riverboat(reference, vessel.state, stamp, vessel.label, boatDesign(stamp));
  model.position.copy(berth.position);
  model.rotation.y = berth.yaw;
  model.scale.setScalar(berth.scale * vessel.scale);
  const expected = new T.Box3().setFromObject(reference, true);
  const moor = harbor(root, [berth]);
  expect(moor([vessel, { ...vessel, id: 'other:pr:52' }])).toBe(true);
  expect(workIds(root)).toEqual([vessel.id]);
  const actual = new T.Box3().setFromObject(root, true);
  expect(actual.min.distanceTo(expected.min)).toBeLessThan(0.00001);
  expect(actual.max.distanceTo(expected.max)).toBeLessThan(0.00001);
  expect(actual.min.y).toBeLessThan(berth.position.y);
  expect(actual.max.y).toBeGreaterThan(berth.position.y + berth.scale);
  expect(moor([vessel])).toBe(false);
  dispose(root);
  dispose(reference);
});

it('withholds boats when the current street has no berths', () => {
  const root = new T.Group();
  expect(harbor(root, [])([vessel])).toBe(false);
  expect(root.children).toHaveLength(0);
  dispose(root);
});

it('keeps occupied Village berths through roster reorder and replaces only the last berth for overflow', () => {
  const scene = new T.Group();
  const fleet = journeys(scene);
  const stack = { base: 'main', layers: [{ id: 'p1', position: 1 }, { id: 'p4', position: 2 }], partial: false };
  const items = ['p1', 'p2', 'p3', 'p4', 'p5'].map((id): Destination => ({
    item: { id, kind: 'pr', key: id, scope: 'town', title: null, stack, snapshot: null },
    residents: [],
  }));
  const update = (destinations: Destination[], selected: string | null) =>
    fleet.update(new Map(destinations.map(destination => [destination.item.id, destination])),
      selected, null, new Map(), [v(0, 0, 29)], 0, true);
  try {
    const before = new Map(update(items, null));
    expect([...before.keys()]).toEqual(['p1', 'p2', 'p3', 'p4']);
    const reordered = update([...items].reverse(), null);
    for (const [id, berth] of before) expect(reordered.get(id)).toBe(berth);
    const overflow = update(items, 'p5');
    for (const id of ['p1', 'p2', 'p3']) expect(overflow.get(id)).toBe(before.get(id));
    expect(overflow.has('p4')).toBe(false);
    expect(overflow.get('p5')?.base).toEqual(before.get('p4')?.base);
    expect(before.get('p1')?.layer).toBe(1);
    expect(before.get('p4')?.layer).toBe(2);
  } finally {
    dispose(scene);
  }
});
