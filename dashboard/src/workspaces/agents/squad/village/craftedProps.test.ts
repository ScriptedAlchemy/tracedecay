import * as T from 'three';
import { expect, it } from 'vitest';
import { cagedLantern, ceramicPot, curledSheet, stavedBarrel } from './craftedProps.ts';
import { batch, dispose, v } from './models.ts';

function hit(root: T.Object3D, from: T.Vector3, direction: T.Vector3) {
  root.updateWorldMatrix(true, true);
  return new T.Raycaster(from, direction).intersectObject(root, true)[0];
}

it('keeps a ceramic planter open above its recessed soil after batching', () => {
  const pot = ceramicPot(new T.Group(), '#b96640', 0.4, 0.7);
  const down = v(0, -1, 0);
  const center = hit(pot, v(0, 2, 0), down)!.point.y;
  const lip = hit(pot, v(0.36, 2, 0), down)!.point.y;
  expect(lip - center).toBeGreaterThan(0.12);
  expect(lip).toBeCloseTo(0.7, 5);
  batch(pot);
  expect(hit(pot, v(0, 2, 0), down)!.point.y).toBeCloseTo(center, 5);
  expect(hit(pot, v(0.36, 2, 0), down)!.point.y).toBeCloseTo(lip, 5);
  dispose(pot);
});

it('bows the barrel staves out around their middle while preserving their foot', () => {
  const barrel = stavedBarrel(new T.Group(), '#a27043', 0.6, 0.9);
  const direction = v(0, 0, -1);
  // The azimuth avoids a joint and the vertical samples avoid the metal hoops.
  const foot = hit(barrel, v(0.04, 0.035, 2), direction)!.point.z;
  const belly = hit(barrel, v(0.04, 0.45, 2), direction)!.point.z;
  expect(belly - foot).toBeGreaterThan(0.035);
  // The hidden backing must stay inside both tapered ends; an oversized
  // cylinder otherwise replaces their silhouette with a straight dark rim.
  const ends = [0.03, 0.97].map(t => hit(barrel, v(0.04, 0.9 * t, 2), direction)!.point);
  for (const end of ends) expect(Math.hypot(end.x, end.z)).toBeLessThan(0.6 * 0.4);
  const bounds = new T.Box3().setFromObject(barrel, true);
  expect(bounds.min.y).toBeCloseTo(0, 5);
  expect(bounds.max.y).toBeLessThan(0.95);
  batch(barrel);
  expect(hit(barrel, v(0.04, 0.45, 2), direction)!.point.z).toBeCloseTo(belly, 5);
  for (const end of ends)
    expect(hit(barrel, v(end.x, end.y, 2), direction)!.point.z).toBeCloseTo(end.z, 5);
  dispose(barrel);
});

it('models the lantern carry handle as an opening and paper as a curved two-sided sheet', () => {
  const lantern = cagedLantern(new T.Group(), 1, false);
  expect(hit(lantern, v(0, 1.105, 2), v(0, 0, -1))).toBeUndefined();
  expect(hit(lantern, v(0.104, 1.105, 2), v(0, 0, -1))).toBeDefined();
  const sheet = curledSheet(new T.Group(), '#e9d7b1', 0, 0, 0, 0.8, 0.5);
  expect(hit(sheet, v(0, 0, 2), v(0, 0, -1))).toBeDefined();
  expect(hit(sheet, v(0, 0, -2), v(0, 0, 1))).toBeDefined();
  const bounds = new T.Box3().setFromObject(sheet, true);
  expect(bounds.max.z - bounds.min.z).toBeGreaterThan(0.02);
  for (const name of ['position', 'normal', 'uv'])
    expect(Array.from(sheet.geometry.getAttribute(name).array).every(Number.isFinite)).toBe(true);
  dispose(lantern);
  dispose(sheet);
});
