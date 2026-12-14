import * as T from 'three';
import { expect, it } from 'vitest';
import { squadHash } from '../layout.ts';
import { boatDesign, riverboat } from './crafts.ts';
import { harbor, harborPlaces, type Berth, type Vessel } from './harbor.ts';
import { dispose } from './models.ts';
import { rectangularGround } from './walking.ts';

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

it('keeps measured berths over existing water and withholds them when no shore or water clearance exists', () => {
  const cap = [new T.Vector3(11, 2, 21), new T.Vector3(19, 2, 21),
    new T.Vector3(19, 2, 29), new T.Vector3(11, 2, 29)];
  const ground = rectangularGround(15, 25, 8, 8, 2);
  const water = { height: -4, bounds: new T.Box3(new T.Vector3(-30, -4, -30), new T.Vector3(60, -4, 60)) };
  const places = harborPlaces([cap], ground, water, 0.8);
  expect(places.berths).toHaveLength(3);
  expect(places.shores).toEqual([cap[3]]);
  for (const pose of places.berths) {
    expect(pose.position.y).toBe(water.height);
    expect(pose.position.z - 2.5 * pose.scale).toBeGreaterThan(29);
    expect(water.bounds.containsPoint(pose.position)).toBe(true);
  }
  expect(harborPlaces([], ground, water, 0.8).berths).toHaveLength(0);
  expect(harborPlaces([cap], ground, {
    height: water.height,
    bounds: new T.Box3(new T.Vector3(10, -4, 20), new T.Vector3(20, -4, 30)),
  }, 0.8).berths).toHaveLength(0);
  const root = new T.Group();
  expect(harbor(root, [])([vessel])).toBe(false);
  expect(root.children).toHaveLength(0);
  dispose(root);
});
