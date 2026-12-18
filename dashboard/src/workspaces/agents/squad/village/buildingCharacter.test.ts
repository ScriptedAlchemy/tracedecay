import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { buildingCharacter } from './buildingCharacter.ts';
import type { BuildingProfile } from './buildingProfile.ts';
import { districtPlaces } from './coastalDistrict.ts';
import { coastalStreets } from './coastalStreets.ts';
import { streetKit } from './streetKit.ts';
import { geometryBytes, loadBuilding } from './loadBuilding.testHelper.ts';
import { batch, dispose, v } from './models.ts';
import { houseNames } from './history.ts';

const empty: BuildingProfile = {
  declarations: 0, functions: 0, classes: 0, methods: 0, types: 0, fields: 0, imports: 0,
  calls: 0, branches: 0, loops: 0, awaits: 0, writes: 0, exports: 0, shape: 0,
};

function parcel(profile: Partial<BuildingProfile>) {
  const house = new T.Group();
  buildingCharacter(house, { ...empty, ...profile });
  batch(house);
  house.updateMatrixWorld(true);
  return house;
}

// Sample the actual batched surfaces, ignoring names, paint and instance order.
function outline(profile: Partial<BuildingProfile>) {
  const house = parcel(profile);
  const heights: number[] = [];
  for (const z of [.15, .86, 1.59, 1.72]) for (let i = -20; i <= 20; i++) {
    const ray = new T.Raycaster(v(i / 10, 9, z), v(0, -1, 0));
    heights.push(Math.round(100 * (ray.intersectObject(house)[0]?.point.y ?? 0)));
  }
  dispose(house);
  return heights;
}

it('varies unprofiled gables by address and file size without giving them machinery', () => {
  function bounds(seed: number, bytes?: number) {
    const house = new T.Group();
    buildingCharacter(house, undefined, seed, bytes);
    batch(house);
    const box = new T.Box3().setFromObject(house, true);
    dispose(house);
    return box;
  }
  const small = bounds(0, 40), large = bounds(0, 50000);
  expect(small.min.x).toBeGreaterThan(0);
  expect(bounds(1, 40).max.x).toBeLessThan(0);
  expect(large.max.y).toBeGreaterThan(small.max.y + .9);
  expect(bounds(0)).toEqual(bounds(0, 0));
  expect(bounds(0, Number.MAX_SAFE_INTEGER)).toEqual(large);
});

it('changes the skyline with code structure even at fixed declaration count and shape', () => {
  const functions = { declarations: 12, functions: 12 };
  const profiles = [
    functions, { declarations: 12, functions: 1, types: 11 },
    { declarations: 12, classes: 1, methods: 11 }, { declarations: 12, classes: 1, methods: 3, fields: 8 },
    { ...functions, awaits: 3 }, { ...functions, imports: 20 },
    { ...functions, calls: 1 }, { ...functions, calls: 12 }, { ...functions, calls: 120 },
    { ...functions, branches: 15 }, { ...functions, shape: 1 },
  ];
  const outlines = profiles.map(profile => JSON.stringify(outline(profile)));
  expect(new Set(outlines).size).toEqual(profiles.length);
  expect(JSON.stringify(outline(functions))).toEqual(outlines[0]);
  expect(outline({ declarations: 12, functions: 1 })).not.toEqual(outline(functions));
});

it('keeps the bay visible and every entrance clear on all furnished shells', async () => {
  const streets = await loadBuilding('streets');
  for (const style of Object.keys(houseNames) as (keyof typeof houseNames)[]) {
    for (const shape of [0, 1]) {
      const house = parcel({ declarations: 30, functions: 4, classes: 2, methods: 12, calls: 48, loops: 2, shape });
      const x = shape ? -1.22 : 1.22;
      const shell = streets.getObjectByName(style)!.clone();
      const studies = shell.getObjectByName(style + '_studies')!;
      house.add(shell);
      house.updateMatrixWorld(true);
      const bay = new T.Raycaster(v(x, 2.8, 4), v(0, 0, -1)).intersectObject(house)[0]!;
      expect(bay.object, style).toBeInstanceOf(T.InstancedMesh);
      for (const dx of [-.27, 0, .27]) {
        const ray = new T.Raycaster(v(dx, .55, 2.04), v(0, 0, -1));
        const door = ray.intersectObject(house)[0]!;
        expect(door.object.parent, style).toBe(studies);
        expect(door.distance, style).toBeCloseTo(ray.intersectObject(shell)[0]!.distance, 5);
      }
      shell.removeFromParent();
      dispose(house);
    }
  }
  dispose(streets);
});

it('retains the same spire across street detail changes and rebuilds it when the source changes', async () => {
  const streets = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(streets));
  const kit = streetKit();
  const scene = new T.Scene();
  const entry = { path: 'index.ts', folder: false, files: 1, changed: 0, extension: '.ts' };
  const site = districtPlaces([], { checkoutId: 'test', entries: [entry], total: 1, largest: [] })[0]!;
  const profile = { ...empty, classes: 1, methods: 15, declarations: 16 };
  const near = v(site.x, site.y, site.z), far = near.clone().add(v(12, 0, 0));
  try {
    expect(await kit.load()).toBeDefined();
    const street = coastalStreets(scene, 1, new T.MeshBasicMaterial(), undefined, kit);
    const probe = (at: T.Vector3, map: boolean) => {
      street.focus(at, site.key, map ? { center: near, radius: 24 } : undefined);
      scene.updateMatrixWorld(true);
      const plot = scene.getObjectByName(site.key)!;
      expect(plot.getObjectByName('forge_studies') ?? plot.getObjectByName('mill_studies')).toBeDefined();
      for (const x of [-.82, .82]) for (const y of [1.72, 2.04]) {
        const start = plot.localToWorld(v(x, y, 4));
        const hit = new T.Raycaster(start, v(0, 0, site.side)).intersectObject(plot)[0]!;
        expect(plot.worldToLocal(hit.point).z).toBeCloseTo(1.878, 2);
      }
      const start = plot.localToWorld(v(1.22, 9, .84));
      return new T.Raycaster(start, v(0, -1, 0)).intersectObject(plot)[0]!;
    };
    try {
      street.update([{ ...site, profile }], []);
      const original = probe(far, false);
      const door = street.building(site.key);
      expect(original.point.y - site.y).toBeGreaterThan(6);
      expect(probe(near, true).object).toBe(original.object);
      expect(probe(far, false).point.y).toBeCloseTo(original.point.y);
      street.update([{ ...site, profile: { ...empty, functions: 16, declarations: 16 } }], []);
      expect(probe(near, true).point.y).toBeLessThan(original.point.y - 1);
      expect(street.building(site.key)).toBe(door);
    } finally {
      street.release();
    }
  } finally {
    kit.close();
    dispose(scene);
    vi.unstubAllGlobals();
  }
});

it('bounds the busiest buildings and keeps all instances behind the sign', () => {
  const large = 1_000_000;
  const busy = { declarations: large, functions: large, classes: large, methods: large, fields: large,
    calls: large, writes: large, loops: large, branches: large, exports: large, shape: -1 };
  for (const profile of [empty, busy, { ...busy, methods: 1 }, { ...busy, awaits: large },
    { ...busy, classes: 0, methods: 0, types: large },
    { ...busy, classes: 0, methods: 0, types: large, calls: 0, writes: 0, imports: large }]) {
    const house = parcel(profile);
    const bounds = new T.Box3().setFromObject(house);
    expect(bounds.min.y).toBeCloseTo(0);
    expect(bounds.max.y).toBeLessThan(8);
    expect(Math.max(-bounds.min.x, bounds.max.x)).toBeLessThan(2.2);
    expect(bounds.min.z).toBeGreaterThan(-1.6);
    expect(bounds.max.z).toBeLessThan(1.85);
    const draws = house.children.filter(o => o instanceof T.InstancedMesh);
    expect(draws.reduce((sum, draw) => sum + draw.count, 0)).toBeLessThan(100);
    expect(draws.length).toBeLessThanOrEqual(6);
    dispose(house);
  }
});

it('releases instance buffers on departure while retaining shared geometry for neighbors', () => {
  const street = new T.Group();
  const home = parcel({ classes: 1, methods: 5, declarations: 6, calls: 16 });
  const neighbor = parcel({ functions: 2, declarations: 2 });
  street.add(home, neighbor);
  const released = new Set<T.InstancedMesh>();
  const retired = new Set<T.BufferGeometry>();
  const record = (event: { target: T.BufferGeometry }) => retired.add(event.target);
  const draws = home.children.filter(o => o instanceof T.InstancedMesh);
  for (const draw of draws) {
    draw.addEventListener('dispose', () => released.add(draw));
    draw.geometry.addEventListener('dispose', record);
  }
  dispose(home);
  for (const draw of draws) draw.geometry.removeEventListener('dispose', record);
  expect(home.parent).toBeNull();
  expect(draws.length).toBeGreaterThan(0);
  expect(released).toEqual(new Set(draws));
  expect(retired.size).toBe(0);
  expect(new T.Raycaster(v(1.22, 2.8, 4), v(0, 0, -1)).intersectObject(neighbor).length).toBeGreaterThan(0);
  dispose(street);
});
