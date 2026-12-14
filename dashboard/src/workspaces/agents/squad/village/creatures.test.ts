import { Box3, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial } from 'three';
import { expect, it } from 'vitest';
import { creature } from './creatures.ts';
import { dispose, v } from './models.ts';

it.each([0, 1, 2, 3])('keeps resident %i grounded and its activity readable through costume changes', kind => {
  const { root, pose } = creature(kind, 11);
  root.userData = { actorId: 'resident', threadId: 'thread' };
  const left = root.getObjectByName('left-foot')!, right = root.getObjectByName('right-foot')!;
  const feet = [left.getWorldPosition(v()), right.getWorldPosition(v())];
  const task = root.getObjectByName('task')!, signal = root.getObjectByName('signal')!;
  const selection = root.getObjectByName('selection')!, eyes = root.getObjectByName('eyes')!;
  pose(0.7, true, false, true);
  expect(task.visible && signal.visible && !selection.visible).toBe(true);
  pose(1.2, false, true, false, true, false);
  expect(!task.visible && !signal.visible && selection.visible).toBe(true);
  expect(eyes.scale.y).toBeLessThan(0.1);
  expect(left.getWorldPosition(v()).distanceTo(feet[0]!)).toBeLessThan(1e-6);
  expect(right.getWorldPosition(v()).distanceTo(feet[1]!)).toBeLessThan(1e-6);
  expect(root.userData).toEqual({ actorId: 'resident', threadId: 'thread' });
  const bounds = new Box3().setFromObject(root);
  expect([...bounds.min.toArray(), ...bounds.max.toArray()].every(Number.isFinite)).toBe(true);
  expect(bounds.min.y).toBeGreaterThan(-0.01);
  let fabrics = 0;
  const instance = new Matrix4();
  root.traverse(part => {
    if (part instanceof InstancedMesh) for (let i = 0; i < part.count; i++) {
      part.getMatrixAt(i, instance);
      // Negative instance scales reverse garment faces; mirror the authored
      // profile instead so both sides keep their normals and hit surfaces.
      expect(instance.determinant()).toBeGreaterThan(0);
    }
    if (!(part instanceof Mesh) || !(part.material instanceof MeshStandardMaterial) || !part.material.bumpMap) return;
    expect(part).toBeInstanceOf(InstancedMesh);
    expect(part.geometry.getAttribute('uv')?.count).toBe(part.geometry.getAttribute('position').count);
    if (part.material.name === 'bramblewick-fabric') fabrics++;
  });
  expect(fabrics).toBeGreaterThan(0);
  dispose(root);
});

it.each([0, 1, 2, 3])('keeps resident %i soles above the world plane when live/replay resets the foot pivots', kind => {
  const { root } = creature(kind, 11);
  const feet = [root.getObjectByName('left-foot')!, root.getObjectByName('right-foot')!];
  for (const stride of [0, -0.8, 0.8, 0]) {
    root.position.y = 0.105 * Math.abs(stride);
    for (const [index, foot] of feet.entries()) {
      const phase = (index ? -1 : 1) * stride;
      foot.position.y = 0.167 + 0.16 * Math.max(0, phase);
      foot.position.z = 0.103 + 0.21 * phase;
    }
    root.updateMatrixWorld(true);
    for (const foot of feet) {
      const bounds = new Box3().setFromObject(foot);
      expect(bounds.min.y).toBeGreaterThanOrEqual(root.position.y - 0.001);
    }
  }
  dispose(root);
});
