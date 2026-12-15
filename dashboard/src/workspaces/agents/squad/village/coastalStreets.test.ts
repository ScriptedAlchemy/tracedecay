import * as T from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { departingLane, frameWalk, districtPlaces, districtRoute, regionStreet, streetCamera, surveySize } from './coastalDistrict.ts';
import { walkCourse } from './threadTravel.ts';
import { coastalStreets } from './coastalStreets.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';
import { dispose } from './models.ts';
import { streetKit } from './streetKit.ts';
import { houseNames } from './history.ts';
import type { HomeStyle } from './architecture.ts';

afterEach(() => vi.unstubAllGlobals());

it('puts every shipped Blender entrance on both sides of the actual walk and shares meshes across visits', async () => {
  const sources = [
    ['worker.ts', 'mill'], ['crates', 'forge'], ['docs', 'library'],
    ['project.toml', 'cottage'], ['tests', 'observatory'], ['app.tsx', 'glasshouse'],
  ] as const;
  const entries = sources.flatMap(([path]) => [path, 'pkg/' + path]).map(path => ({
    path, folder: !path.includes('.'), files: 1, extension: '', changed: 0,
  }));
  const sites = districtPlaces([], { checkoutId: 'root', total: entries.length, entries, largest: [] });
  const bytes = await geometryBytes('streets');
  const fetchAsset = vi.fn(async (url: URL) => {
    expect(url.pathname).toContain('streets.glb');
    return new Response(bytes);
  });
  vi.stubGlobal('fetch', fetchAsset);
  const scene = new T.Scene();
  const street = coastalStreets(scene, 17, new T.MeshBasicMaterial());
  street.update(sites.slice(0, 2), []);
  const center = new T.Vector3(-15, 0, 12);
  street.focus(center, '');
  expect(fetchAsset).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(scene.getObjectByName(sites[0]!.key)?.getObjectByName('mill')).toBeDefined());
  street.update(sites, []);
  street.focus(center, '');
  const geometry = new Set<T.BufferGeometry>();
  for (const [index, site] of sites.entries()) {
    const route = districtRoute(site);
    const { at } = route.position({ distance: route.length, path: site.key, side: 0, facing: 1 });
    const parcel = scene.getObjectByName(site.key)!;
    const model = parcel.getObjectByName(sources[Math.floor(index / 2)]![1])!;
    expect(model, site.label).toBeDefined();
    model.traverse(part => { if (part instanceof T.Mesh) geometry.add(part.geometry); });
    parcel.updateMatrixWorld(true);
    const box = new T.Box3().setFromObject(model);
    expect(box.min.y).toBeCloseTo(site.y);
    expect(box.max.x - site.x).toBeLessThan(2.2);
    expect(site.x - box.min.x).toBeLessThan(2.2);
    // Hardware protrudes and plank seams recede. Probe the full aperture and the door plane.
    for (const x of [-.279, -.14, 0, .14, .279]) for (const y of [.012, .31, .502, .55, .986]) {
      const ray = new T.Raycaster(at.clone().add(new T.Vector3(x, y, 0)), new T.Vector3(0, 0, site.side));
      const distance = ray.intersectObject(parcel)[0]?.distance;
      const point = [site.label, x, y].join(' ');
      expect(distance, point).toBeGreaterThanOrEqual(.64);
      expect(distance, point).toBeLessThanOrEqual(.713);
      if (Math.abs(x) !== .14 && y !== .31 && y !== .55) expect(distance, point).toBeCloseTo(.7, 3);
    }
  }
  const original = sites.map(site => scene.getObjectByName(site.key)!.matrixWorld.toArray());
  expect(scene.getObjectByName('changed-file-flag')).toBeUndefined();
  const changed = entries.map((entry, index) => index === 0 || index === 3 ? { ...entry, changed: 1 } : entry);
  street.update(districtPlaces([], { checkoutId: 'root', total: entries.length, entries: changed, largest: [] }), []);
  street.focus(center, '');
  for (const [index, site] of sites.entries()) {
    const house = scene.getObjectByName(site.key)!;
    house.updateMatrixWorld(true);
    expect(house.matrixWorld.toArray()).toEqual(original[index]);
    const banner = house.getObjectByName('changed-file-flag');
    expect(!!banner).toBe(index === 0 || index === 3);
    if (banner) {
      const bounds = new T.Box3().setFromObject(banner.parent!);
      expect(bounds.isEmpty()).toBe(false);
      expect(bounds.min.x).toBeGreaterThan(site.x - 2.5);
      expect(bounds.max.x).toBeLessThan(site.x + 2.5);
      expect(Math.min(Math.abs(bounds.min.z - site.lane), Math.abs(bounds.max.z - site.lane))).toBeGreaterThan(1);
    }
  }
  street.update(sites, []);
  street.focus(center, '');
  expect(scene.getObjectByName('changed-file-flag')).toBeUndefined();
  // A changing graph sample must not move the file or leave stale lamps.
  const first = sites[0]!;
  const mounted = () => scene.getObjectByName(first.key)!;
  const originalPosition = mounted().position.clone();
  for (const links of [1, 7, 0]) {
    street.update([{ ...first, linkedPlots: links }, ...sites.slice(1)], []);
    street.focus(center, first.key);
    expect(mounted().getObjectsByProperty('name', 'linked-doorstep')).toHaveLength(Math.min(4, links));
    expect(mounted().position).toEqual(originalPosition);
    expect(mounted().getObjectByName('mill')).toBeDefined();
  }
  const freed = vi.fn();
  for (const g of geometry) g.addEventListener('dispose', freed);
  street.focus(new T.Vector3(0, 0, 100), '');
  expect(scene.getObjectByName(sites[0]!.key)).toBeUndefined();
  street.focus(center, '');
  expect(scene.getObjectByName(sites[0]!.key)?.getObjectByName('mill')).toBeDefined();
  expect(fetchAsset).toHaveBeenCalledOnce();
  expect(freed).not.toHaveBeenCalled();
  street.release();
  dispose(scene);
  expect(freed).toHaveBeenCalledTimes(geometry.size);
});

it('keeps the complete kit within the resident courtyards at the extreme plot angles', async () => {
  const bytes = await geometryBytes('streets');
  const fetchAsset = vi.fn(async () => new Response(bytes));
  vi.stubGlobal('fetch', fetchAsset);
  const kit = streetKit();
  const [overview, street] = await Promise.all([kit.load(), kit.load()]);
  expect(overview).toBe(street);
  expect(fetchAsset).toHaveBeenCalledOnce();
  for (const style of Object.keys(houseNames) as HomeStyle[]) {
    for (const angle of [-.21, .21]) {
      const house = overview!(style);
      house.rotation.y = angle;
      house.updateMatrixWorld();
      const bounds = new T.Box3().setFromObject(house);
      expect(bounds.min.y, style).toBeCloseTo(0);
      expect(Math.max(-bounds.min.x, bounds.max.x), style).toBeLessThan(2.65);
      expect(Math.max(-bounds.min.z, bounds.max.z), style).toBeLessThan(2.25);
    }
  }
  kit.close();
  expect(await kit.load()).toBeUndefined();
});

it('does not attach a late model or redraw a departed street while the overview still needs the kit', async () => {
  const bytes = await geometryBytes('streets');
  const fetchAsset = vi.fn(async () => new Response(bytes));
  vi.stubGlobal('fetch', fetchAsset);
  const kit = streetKit();
  const scene = new T.Scene();
  const ready = vi.fn();
  const street = coastalStreets(scene, 17, new T.MeshBasicMaterial(), ready, kit);
  const entries = [{ path: 'worker.ts', folder: false, files: 1, extension: '', changed: 0 }];
  const sites = districtPlaces([], { checkoutId: 'root', total: 1, entries, largest: [] });
  street.update(sites, []);
  street.focus(new T.Vector3(-15, 0, 12), '');
  street.release();
  const overview = await kit.load();
  expect(overview!('mill').name).toBe('mill');
  expect(ready).not.toHaveBeenCalled();
  expect(scene.getObjectByName(sites[0]!.key)).toBeUndefined();
  expect(fetchAsset).toHaveBeenCalledOnce();
  dispose(scene);
  kit.close();
});

it('keeps the walker visible past the facing signs throughout both turns into a doorway', async () => {
  const bytes = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(bytes));
  const entries = ['benchmark_data', 'crates', 'dashboard', 'docs', 'tests', 'worker.ts',
    'plugins', 'api.ts', 'main.go', 'styles.css', 'config.toml', 'index.d.ts'].map(path =>
    ({ path, folder: !path.includes('.'), files: 1, extension: '', changed: 0 }));
  const sites = districtPlaces([], { checkoutId: 'root', total: entries.length, entries, largest: [] });
  const scene = new T.Scene();
  const kit = streetKit();
  const ready = vi.fn();
  const street = coastalStreets(scene, 17, new T.MeshBasicMaterial(), ready, kit);
  street.update(sites, []);
  street.focus(new T.Vector3(-15, 0, 12), '');
  await vi.waitFor(() => expect(ready).toHaveBeenCalledWith(true));
  scene.updateMatrixWorld(true);
  const ray = new T.Raycaster();
  const obstacles = sites.map(site => scene.getObjectByName(site.key)!);
  try {
    for (const site of sites) {
      const route = districtRoute(site);
      for (const side of [0, -.012, .012]) for (const pan of [0, -.63, .63]) {
        for (let step = 0; step <= 44; step++) {
          const distance = route.length - step * .07 / 16;
          const { at, yaw } = route.position({ path: site.key, distance, side, facing: 1 });
          const camera = streetCamera(site, at, yaw, step % 2 ? .58 : 1.6, { yaw: pan, pitch: 0 });
          ray.ray.origin.set(camera.x, camera.y, camera.z);
          ray.ray.direction.copy(at);
          ray.ray.direction.y += 1.04;
          ray.far = ray.ray.direction.sub(ray.ray.origin).length();
          ray.ray.direction.normalize();
          const hit = ray.intersectObjects(obstacles)[0];
          if (hit) throw new Error(site.label + ' obscured at ' + [step, side, pan, hit.distance].join(', '));
        }
      }
    }
  } finally {
    street.release();
    kit.close();
    dispose(scene);
  }
});

it('pans along the street with the player visible while a departing address loses its sign', async () => {
  const bytes = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(bytes));
  const kit = streetKit();
  await kit.load();
  const scene = new T.Scene();
  const street = coastalStreets(scene, 17, new T.MeshBasicMaterial(), undefined, kit);
  try {
    const entries = Array.from({ length: 12 }, (_, i) => ({
      path: 'parcel-' + i + '.ts', folder: false, files: 1, extension: '.ts', changed: 0,
    }));
    const sites = districtPlaces([], { checkoutId: 'scope', total: entries.length, entries, largest: [] });
    const lane = departingLane(sites[0]!);
    street.update([lane], []);
    const center = new T.Vector3(-15, 0, 12);
    street.focus(center, lane.key);
    expect(scene.getObjectByName(lane.key)?.getObjectByName('mill')).toBeDefined();
    expect(scene.getObjectByName('directory-sign-' + lane.key)).toBeUndefined();
    street.update([...sites, lane], []);
    street.focus(center, sites[0]!.key);
    expect(scene.getObjectByName(lane.key)).toBeUndefined();
    scene.updateMatrixWorld(true);
    const houses = sites.map(site => scene.getObjectByName(site.key)!);
    const ray = new T.Raycaster();
    const camera = new T.PerspectiveCamera(55, 1.6, .055, 145);
    const roads = sites.map(districtRoute);
    for (const [i, start] of roads.entries()) {
      const course = walkCourse({ path: start.path, distance: start.length, facing: 1, side: 0 },
        roads, { to: roads[(i + 7) % roads.length]!.path })!;
      for (let t = 0; t < 11000; t += 45) {
        const { pose, lift, done } = course(t);
        const road = roads.find(road => road.path === pose.path)!;
        const { at, yaw } = road.position(pose);
        const eye = at.clone().add(new T.Vector3(0, 1.04, 0));
        frameWalk(camera, streetCamera(road.site, at, yaw, camera.aspect), at, lift);
        camera.updateMatrixWorld();
        ray.ray.origin.copy(camera.position);
        ray.far = ray.ray.direction.subVectors(eye, camera.position).length();
        ray.ray.direction.normalize();
        const failure = [i, t, pose.path].join(' ');
        expect(ray.intersectObjects(houses)[0]?.distance, failure).toBeUndefined();
        if (lift > .72) expect(Math.abs(ray.ray.direction.y), failure).toBeLessThan(.92);
        const point = eye.project(camera);
        expect(Math.max(Math.abs(point.x), Math.abs(point.y)), failure).toBeLessThan(.92);
        if (done) break;
      }
    }
  } finally {
    street.release();
    kit.close();
    dispose(scene);
  }
});

it('fills neighboring doors across folder reads while keeping each visiting checkout on its own streets', async () => {
  const project = { id: 'east', label: 'Same', group: 'Team' };
  const west = { ...project, id: 'west' };
  const folders = ['packages', 'packages/api', 'packages/api/src'].map(path => ({
    path, folder: true, files: 24, changed: 0, extension: '',
  }));
  const files = Array.from({ length: surveySize }, (_, i) => ({
    path: 'packages/api/src/' + i + '.ts', folder: false, files: 1, changed: 0, extension: '.ts',
  }));
  const doors = folders.flatMap((entry, i) => regionStreet(project, 'tree', [entry], 1, 2, i));
  const more = regionStreet(project, 'tree', files, 1, 2, doors.length);
  const other = regionStreet(west, 'other', files, 2, 2, 0);
  const sites = [...doors, ...more, ...other];
  expect(new Set(sites.map(site => [site.x, site.z].join())).size).toBe(sites.length);
  expect(new Set(sites.slice(0, surveySize).map(site => site.lane)).size).toBe(1);
  expect(sites[surveySize]!.lane).toBeGreaterThan(other[0]!.lane);
  expect(sites.slice(0, surveySize)).toEqual(regionStreet(project, 'tree',
    [...folders, ...files].slice(0, surveySize), 1, 2, 0));

  const bytes = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(bytes));
  const kit = streetKit();
  await kit.load();
  const scene = new T.Scene();
  const street = coastalStreets(scene, 17, new T.MeshBasicMaterial(), undefined, kit);
  try {
    const first = doors[0]!;
    const at = new T.Vector3(first.x, first.y, first.z);
    street.update([first], []);
    street.focus(at, first.key);
    const house = scene.getObjectByName(first.key);
    expect(house).toBeDefined();
    street.update(sites, []);
    street.focus(at, first.key);
    expect(scene.getObjectByName(first.key)).toBe(house);
    scene.updateMatrixWorld(true);
    for (const site of [...doors, more[0]!]) {
      const road = districtRoute(site);
      const { at } = road.position({ path: site.key, side: 0, facing: 1, distance: road.length });
      expect(at.toArray()).toEqual([site.x, site.y, site.z]);
      const ray = new T.Raycaster(at.add(new T.Vector3(0, .5, 0)), new T.Vector3(0, 0, site.side));
      const hit = ray.intersectObject(scene.getObjectByName(site.key)!)[0];
      expect(hit?.distance).toBeGreaterThan(.6);
      expect(hit?.distance).toBeLessThan(1.4);
    }
    street.update(other, []);
    expect(scene.getObjectByName(first.key)).toBeUndefined();
  } finally {
    street.release();
    kit.close();
    dispose(scene);
  }
});
