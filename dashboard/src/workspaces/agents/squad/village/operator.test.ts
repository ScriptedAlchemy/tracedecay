import { Box3, Group, InstancedMesh, Raycaster } from 'three';
import { expect, it } from 'vitest';
import { dispose, v } from './models.ts';
import { traveller, type OperatorAction } from './operator.ts';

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

const actionProp = {
  focused: null,
  composing: 'slate',
  sent: 'sealed-letter',
  subagent: 'dispatch-pennants',
  pr: 'branch-diagram',
  issue: 'issue-flower',
  file: 'file-folder-and-magnifier',
  diff: 'comparison-pages',
  terminal: 'brass-terminal',
  preview: 'spyglass',
  history: 'chronicle-and-hourglass',
  request: 'request-lantern',
  approved: 'approval-stamp',
  repository: 'foldout-map',
  plan: 'rolled-blueprint',
  device: 'field-device',
} satisfies Record<OperatorAction, string | null>;

it('shows only the selected action prop at zero time and clears it when the operator rests', () => {
  const { root, action, pose } = traveller(new Group());
  const names = new Set<string>(Object.values(actionProp).filter(name => name !== null));
  function visibleProps() {
    const visible: string[] = [];
    root.traverseVisible(part => {
      if (names.has(part.name)) visible.push(part.name);
    });
    return visible;
  }

  for (const kind of Object.keys(actionProp) as OperatorAction[]) {
    action(kind, 0);
    const expected = actionProp[kind];
    expect(visibleProps()).toEqual(expected ? [expected] : []);
    if (expected) {
      const prop = root.getObjectByName(expected)!;
      expect(new Box3().setFromObject(prop).getSize(v()).length()).toBeGreaterThan(0.2);
    }
    expect(new Box3().setFromObject(root).min.y).toBeCloseTo(0, 4);
  }
  pose(false);
  expect(visibleProps()).toEqual([]);
  dispose(root);
});

it('alternates planted and lifted boots while keeping the map in hand and restores both soles at zero phase', () => {
  const { root, action, step } = traveller(new Group());
  action('repository');
  const map = root.getObjectByName('foldout-map')!;
  const hand = root.getObjectByName('right-grip')!;
  const offset = () => map.worldToLocal(hand.getWorldPosition(v()));
  const initialGrip = offset();
  const left = root.getObjectByName('left-boot')!;
  const right = root.getObjectByName('right-boot')!;
  const leftStart = left.getWorldPosition(v());
  const rightStart = right.getWorldPosition(v());

  for (let frame = 0; frame < 24; frame++) {
    const phase = 0.5 + frame * Math.PI / 12;
    step(phase);
    const leftLift = left.getWorldPosition(v()).y - leftStart.y;
    const rightLift = right.getWorldPosition(v()).y - rightStart.y;
    expect(Math.min(leftLift, rightLift)).toBeCloseTo(0, 4);
    expect(Math.max(leftLift, rightLift)).toBeGreaterThan(0);
    if (Math.cos(phase) > 0) expect(rightLift).toBeGreaterThan(leftLift);
    else expect(leftLift).toBeGreaterThan(rightLift);
    expect(offset().distanceTo(initialGrip)).toBeLessThan(0.0001);
  }

  step(0);
  expect(left.getWorldPosition(v()).distanceTo(leftStart)).toBeLessThan(0.0001);
  expect(right.getWorldPosition(v()).distanceTo(rightStart)).toBeLessThan(0.0001);
  expect(new Box3().setFromObject(left).min.y).toBeCloseTo(0, 4);
  expect(new Box3().setFromObject(right).min.y).toBeCloseTo(0, 4);
  expect(offset().distanceTo(initialGrip)).toBeLessThan(0.0001);
  expect(new Box3().setFromObject(root).min.y).toBeCloseTo(0, 4);
  dispose(root);
});
