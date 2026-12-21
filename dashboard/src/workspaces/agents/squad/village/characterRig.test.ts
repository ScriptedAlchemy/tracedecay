import { Box3, Group, InstancedMesh, Mesh, Scene } from 'three';
import { expect, it, vi } from 'vitest';
import { courier } from './journeys.ts';
import { batch, dispose, v } from './models.ts';
import { parcel, parcels } from './parcels.ts';
import type { Resident } from './residents.ts';
import { springKeeper, springTraveller } from './springCast.ts';

it('keeps both village presentations grounded and carries the detailed walk rig through the spring scale', () => {
  const scene = new Group(), { actor, step } = springTraveller(scene);
  actor.scale.setScalar(1.7);
  const left = actor.getObjectByName('left-boot')!, right = actor.getObjectByName('right-boot')!;
  const start = [left.getWorldPosition(v()), right.getWorldPosition(v())];
  expect(new Box3().setFromObject(actor).min.y).toBeCloseTo(0, 4);
  step(0.7);
  expect(left.getWorldPosition(v()).distanceTo(start[0]!)).toBeGreaterThan(0.01);
  expect(right.getWorldPosition(v()).y).toBeGreaterThan(start[1]!.y);
  step(0);
  expect(left.getWorldPosition(v()).distanceTo(start[0]!)).toBeLessThan(1e-6);
  expect(right.getWorldPosition(v()).distanceTo(start[1]!)).toBeLessThan(1e-6);
  for (const kind of ['fox', 'rabbit'] as const) {
    const keeper = springKeeper(scene, kind), bounds = new Box3().setFromObject(keeper);
    expect(bounds.min.y).toBeGreaterThan(-0.005);
    expect(bounds.max.y).toBeLessThan(1.2);
    expect(keeper.getObjectByName('task')!.visible).toBe(kind === 'rabbit');
  }
  dispose(scene);
});

it('keeps the shorter cap feather on its pin through the walking cycle', () => {
  const scene = new Group(), { actor, step } = springTraveller(scene);
  const cap = actor.getObjectByName('cap')!;
  const feather = cap.getObjectByName('feather')!;
  expect(feather.scale.y).toBe(0.82);
  const pin = feather.parent!;
  const local = feather.position.clone();
  const start = feather.getWorldPosition(v());
  step(0.7);
  expect(feather.getWorldPosition(v()).distanceTo(start)).toBeGreaterThan(0.001);
  expect(feather.parent).toBe(pin);
  expect(feather.position).toEqual(local);
  step(0);
  expect(feather.getWorldPosition(v()).distanceTo(start)).toBeLessThan(1e-6);
  dispose(scene);
});

it('retains independent feather and translucent membrane wing pivots after batching', () => {
  const scene = new Group(), delivered = parcel(scene), messenger = courier(scene, '!#fff9a4');
  batch(delivered);
  const wings = [delivered.getObjectByName('left-wing')!, delivered.getObjectByName('right-wing')!, ...messenger.wings];
  for (const wing of wings) {
    const before = new Box3().setFromObject(wing).getCenter(v());
    wing.rotation.z += 0.5;
    const after = new Box3().setFromObject(wing).getCenter(v());
    expect(before.distanceTo(after)).toBeGreaterThan(0.01);
    let instances = 0;
    wing.traverse(part => { if (part instanceof InstancedMesh) instances += part.count; });
    expect(instances).toBeGreaterThan(1);
  }
  let membranes = 0;
  messenger.body.traverse(part => {
    if (part instanceof Mesh && !Array.isArray(part.material) && part.material.transparent) {
      expect(part.material.opacity).toBeGreaterThan(0);
      expect(part.material.opacity).toBeLessThan(1);
      expect(part.material.depthWrite).toBe(false);
      expect(part.parent?.parent).toBeDefined();
      membranes++;
    }
  });
  expect(membranes).toBe(4);
  dispose(scene);
});

it('reuses authored wing profiles without releasing a second live courier when the first leaves', () => {
  const scene = new Group(), first = courier(scene, '!#fff9a4'), second = courier(scene, '!#fff9a4');
  const profiles = new Set<Mesh['geometry']>();
  first.body.traverse(part => { if (part instanceof Mesh && part.geometry.userData.shared) profiles.add(part.geometry); });
  const retained = [...profiles].map(profile => vi.spyOn(profile, 'dispose'));
  let reused = 0;
  second.body.traverse(part => { if (part instanceof Mesh && profiles.has(part.geometry)) reused++; });
  expect(reused).toBeGreaterThan(0);
  dispose(first.body);
  for (const spy of retained) expect(spy).not.toHaveBeenCalled();
  const bounds = new Box3().setFromObject(second.body);
  expect([...bounds.min.toArray(), ...bounds.max.toArray()].every(Number.isFinite)).toBe(true);
  dispose(second.body);
  for (const spy of retained) spy.mockRestore();
});

it('animates only a newly observed dispatch and releases every feather instance at arrival', () => {
  const scene = new Scene(), deliveries = parcels(scene);
  function resident(id: string, parentId: string | null): Resident {
    return { actor: { id, name: id, provider: 'T3', parentId, link: parentId ? 'linked' : 'root',
      status: 'running', startedAt: null, endedAt: null }, active: [], requests: 0, place: 0 };
  }
  const parent = resident('parent', null), child = resident('child', 'parent');
  const positions = new Map([['parent', v()], ['child', v(4, 0, 2)]]);
  expect(deliveries.update([parent], positions, 0, false)).toBe(false);
  expect(deliveries.update([parent, child], positions, 1, false)).toBe(true);
  expect(scene.children).toHaveLength(1);
  const flight = scene.children[0]!, wing = flight.getObjectByName('left-wing')!;
  deliveries.tick(1.15);
  const rotation = wing.rotation.z;
  deliveries.tick(1.3);
  expect(wing.rotation.z).not.toBe(rotation);
  const instances: InstancedMesh[] = [];
  flight.traverse(part => { if (part instanceof InstancedMesh) instances.push(part); });
  const release = instances.map(part => vi.spyOn(part, 'dispose'));
  expect(release.length).toBeGreaterThan(2);
  deliveries.tick(3.5);
  expect(scene.children).toHaveLength(0);
  for (const spy of release) expect(spy).toHaveBeenCalledOnce();
  expect(deliveries.update([parent, child], positions, 4, false)).toBe(false);
});
