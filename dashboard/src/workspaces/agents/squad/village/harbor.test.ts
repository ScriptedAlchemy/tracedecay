import * as T from 'three';
import { expect, it } from 'vitest';
import { squadHash } from '../layout.ts';
import { boatDesign, riverboat } from './crafts.ts';
import { harbor, type Berth, type Vessel } from './harbor.ts';
import { dispose } from './models.ts';

const vessel: Vessel = { id: 'repo:pr:52', state: 'open', label: 'PR #52', scale: 0.92, berth: 0 };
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
