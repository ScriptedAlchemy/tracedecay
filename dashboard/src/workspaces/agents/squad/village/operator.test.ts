import { Box3, Group, InstancedMesh, Raycaster } from 'three';
import { expect, it } from 'vitest';
import { dispose, v } from './models.ts';
import { traveller } from './operator.ts';

it('places the operator on the ground and restores the focused pose after composing', () => {
  const { root, writing, pose } = traveller(new Group());
  const head = root.getObjectByName('head')!;
  const initial = head.quaternion.clone();
  expect(writing.visible).toBe(false);
  expect(new Box3().setFromObject(root).min.y).toBeCloseTo(0, 4);
  pose(true, 0.3);
  expect(writing.visible).toBe(true);
  expect(head.quaternion.equals(initial)).toBe(false);
  pose(false, 0.7);
  expect(writing.visible).toBe(false);
  expect(head.quaternion.equals(initial)).toBe(true);
  dispose(root);
});

it('keeps the moving quill on the rendered page and returns to the same still pose', () => {
  const { root, writing, pose } = traveller(new Group());
  const pen = root.getObjectByName('quill')!;
  const pages = writing.children.filter(part => part instanceof InstancedMesh);
  root.position.set(3, 0, -7);
  root.rotation.y = 0.24;
  pose(true);
  const start = pen.getWorldPosition(v());
  let travel = 0;
  for (let frame = 0; frame < 32; frame++) {
    pose(true, frame / 20);
    root.updateMatrixWorld(true);
    const nib = pen.getWorldPosition(v());
    travel = Math.max(travel, start.distanceTo(nib));
    const normal = v(0, 0, 1).transformDirection(pen.parent!.matrixWorld);
    const ray = new Raycaster(nib.clone().addScaledVector(normal, 0.05), normal.negate(), 0, 0.1);
    expect(ray.intersectObjects(pages, false)[0]?.distance).toBeCloseTo(0.05, 4);
  }
  expect(travel).toBeGreaterThan(0.05);
  pose(true);
  expect(pen.getWorldPosition(v()).distanceTo(start)).toBeLessThan(0.0001);
  dispose(root);
});
