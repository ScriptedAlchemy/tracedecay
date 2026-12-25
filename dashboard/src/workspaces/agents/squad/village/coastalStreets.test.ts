import * as T from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { laneSpacing } from './avenue.ts';
import { departingLane, frameWalk, districtPlaces, districtRoute, regionStreet, streetCamera, streetStyle, surveySize } from './coastalDistrict.ts';
import { landTable } from './landTable.testHelper.ts';
import { walkCourse } from './threadTravel.ts';
import { coastalStreets, streetSigns } from './coastalStreets.ts';
import { geometryBytes, loadBuilding } from './loadBuilding.testHelper.ts';
import { dispose } from './models.ts';
import { streetKit } from './streetKit.ts';
import { houseNames } from './history.ts';
import type { HomeStyle } from './architecture.ts';

afterEach(() => vi.unstubAllGlobals());

async function streetAssets() {
  const streets = await geometryBytes('streets');
  const fetchAsset = vi.fn(async (url: URL) => {
    expect(url.pathname).toContain('streets.glb');
    return new Response(streets);
  });
  vi.stubGlobal('fetch', fetchAsset);
  return fetchAsset;
}

it('keeps distinct street signs for long filenames, lookalike paths and complete graphemes', () => {
  const paths = [
    'publication_pointer_validation.rs', 'publication_pointer_validation_windows.rs',
    'code_generation_alpha_result.test.ts', 'code_generation_beta_result.test.ts',
    'café.ts', 'cafe\u0301.ts', 'café.ts · 1', '👩‍💻'.repeat(20) + '.ts',
    // Both basename groups compete for the same shortened, qualified signs.
    'src/server/index.ts', 'tests/server/index.ts',
    'src/server/types-index.ts', 'tests/server/types-index.ts',
  ];
  const entries = paths.map(path => ({ path, folder: false, files: 1, extension: '', changed: 0 }));
  const sites = districtPlaces([], { checkoutId: 'project', entries, total: paths.length, largest: [] });
  const signs = streetSigns(sites);
  expect(new Set(signs.values()).size).toBe(paths.length);
  expect(streetSigns([...sites].reverse())).toEqual(signs);
  const titles = sites.map(site => signs.get(site.key)!);
  expect(titles[0]).toMatch(/….*\.rs$/);
  expect(titles[1]).toMatch(/….*ndows\.rs$/);
  expect(titles[2]).toContain('alpha');
  expect(titles[3]).toContain('beta');
  expect(titles[6]).toBe(paths[6]);
  expect(titles[7]).toMatch(/^(?:👩‍💻)+…\.ts$/u);
  expect(sites.map(site => site.label)).toEqual(paths);
});

it('shows how a long file name starts, where it differs and what kind of file it is', () => {
  const sign = (paths: string[]) => {
    const entries = paths.map(path => ({ path, folder: false, files: 1, extension: '', changed: 0 }));
    const sites = districtPlaces([], { checkoutId: 'project', entries, total: paths.length, largest: [] });
    const signs = streetSigns(sites);
    return sites.map(site => signs.get(site.key));
  };
  expect(sign(['web/src/ChatMarkdown.browser.test.tsx', 'web/src/ChatMarkdown.tsx', 'web/src/bootstrapThreadModel.browser.tsx', 'pnpm-workspace.yaml']))
    .toEqual(['ChatMarkdown….test.tsx', 'ChatMarkdown.tsx', 'bootstrapThreadMo….tsx', 'pnpm-workspace.yaml']);
  // Names that start alike keep that start and show the letters where they part.
  expect(sign(['ChatMarkdown.browser.test.tsx', 'ChatMarkdown.permissions.test.tsx', 'ChatMarkdown.tsx']))
    .toEqual(['ChatM…browser.test.tsx', 'Cha…permissi….test.tsx', 'ChatMarkdown.tsx']);
  expect(sign(['environment.component.test.tsx', 'environment.composer.test.tsx', 'environment.component.tsx']))
    .toEqual(['environm…nent.test.tsx', 'environme…ser.test.tsx', 'environment.compo….tsx']);
});

it('keeps duplicate project names readable when one identifier prefixes another', () => {
  const sites = districtPlaces(['harbor', 'harbor-retired'].map(id => ({ id, label: 'Harbor', group: 'Work' })));
  const signs = streetSigns(sites);
  const titles = sites.map(site => signs.get(site.key));
  expect(titles[0]).toBe('Harbor · harbor');
  expect(titles[1]).toMatch(/^Harbor .*retired$/);
  expect(streetSigns([...sites].reverse())).toEqual(signs);
});

it('repaints a retained door when an offscreen neighbor shares its basename and when it leaves', async () => {
  const entries = ['src/ui/index.ts', 'src/api/index.ts'].map(path =>
    ({ path, folder: false, files: 1, extension: '.ts', changed: 0 }));
  const front = districtPlaces([], { checkoutId: 'root', entries: entries.slice(0, 1), total: 1, largest: [] })[0]!;
  const far = regionStreet({ id: 'away', label: 'Other', group: 'Team' }, 'tree', entries.slice(1), landTable(['away']), 0)[0]!;
  const signs = streetSigns([front, far]);
  expect(signs.get(front.key)).toContain('ui/index.ts');
  expect(signs.get(far.key)).toContain('api/index.ts');
  const bytes = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(bytes));
  const kit = streetKit();
  await kit.load();
  const scene = new T.Scene();
  const street = coastalStreets(scene, 17, new T.MeshBasicMaterial(), undefined, kit);
  try {
    function render(sites: typeof front[]) {
      street.update(sites, []);
      street.focus(new T.Vector3(front.x, front.y, front.z), front.key);
      expect(scene.getObjectByName(far.key)).toBeUndefined();
      const sign = scene.getObjectByName('directory-sign-' + front.key);
      expect(sign).toBeDefined();
      return sign;
    }
    const original = render([front]);
    const qualified = render([front, far]);
    expect(qualified).not.toBe(original);
    expect(render([far, front])).toBe(qualified);
    expect(render([front])).not.toBe(qualified);
  } finally {
    street.release();
    kit.close();
    dispose(scene);
  }
});

it('puts every shipped Blender entrance on both sides of the actual walk and shares meshes across visits', async () => {
  const sources = [
    ['worker.ts', 'mill'], ['lib.rs', 'forge'], ['guide.md', 'library'],
    ['project.toml', 'cottage'], ['worker.test.ts', 'observatory'], ['app.tsx', 'glasshouse'],
  ] as const;
  const entries = sources.flatMap(([path]) => [path, 'pkg/' + path]).map(path => ({
    path, folder: false, files: 1, extension: '', changed: 0,
  }));
  const sites = districtPlaces([], { checkoutId: 'root', total: entries.length, entries, largest: [] });
  const fetchAsset = await streetAssets();
  const scene = new T.Scene();
  const street = coastalStreets(scene, 17, new T.MeshBasicMaterial());
  street.update(sites.slice(0, 2), []);
  const center = new T.Vector3(-15, 0, sites[0]!.lane - 4);
  street.focus(center, '');
  expect(fetchAsset).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(scene.getObjectByName(sites[0]!.key)?.getObjectByName('mill')).toBeDefined());
  street.update(sites, []);
  street.focus(center, '');
  const geometry = new Set<T.BufferGeometry>();
  for (const [index, site] of sites.entries()) {
    const route = districtRoute(site);
    const { at } = route.position({ distance: route.length, path: site.key, side: 0, facing: 1 });
    street.focus(at, site.key);
    const parcel = scene.getObjectByName(site.key)!;
    const model = parcel.getObjectByName(sources[Math.floor(index / 2)]![1])!;
    expect(model, site.label).toBeDefined();
    model.traverse(part => { if (part instanceof T.Mesh) geometry.add(part.geometry); });
    parcel.updateMatrixWorld(true);
    const box = new T.Box3().setFromObject(model);
    expect(box.min.y).toBeCloseTo(site.y);
    expect(box.max.x - site.x).toBeLessThan(2.2);
    expect(site.x - box.min.x).toBeLessThan(2.2);
    // The common threshold projects into the lane. At eye level the open
    // study has depth, so also check which mesh each ray actually reaches.
    const studies = model.getObjectByName(model.name + '_studies')!;
    expect(studies.parent).toBe(model);
    expect(street.fittings(site.key, site.entry!.path)).toBeDefined();
    expect(street.fittings(site.key, 'other/path')).toBeUndefined();
    for (const x of [-.279, -.14, 0, .14, .279]) for (const y of [.012, .31, .502, .55, .986]) {
      const ray = new T.Raycaster(at.clone().add(new T.Vector3(x, y, 0)), new T.Vector3(0, 0, site.side));
      const hit = ray.intersectObject(parcel)[0]!;
      const point = [site.label, x, y].join(' ');
      expect(hit.object.parent, point).toBe(studies);
      expect(hit.distance, point).toBeGreaterThanOrEqual(.488);
      expect(hit.distance, point).toBeLessThan(1.551);
      if (y === .012) expect(hit.distance, point).toBeCloseTo(.4884, 3);
      if (x === 0 && y >= .31 && y <= .55) expect(hit.distance, point).toBeCloseTo(1.0698, 3);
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
  const shell = mounted().getObjectByName('mill');
  const parcel = mounted();
  const bench = new T.Group();
  street.fittings(first.key, first.label)!.add(bench);
  for (const links of [1, 7, 0]) {
    street.update([{ ...first, linkedPlots: links }, ...sites.slice(1)], []);
    street.focus(center, first.key);
    expect(mounted().getObjectsByProperty('name', 'linked-doorstep')).toHaveLength(Math.min(4, links));
    expect(mounted().position).toEqual(originalPosition);
    expect(mounted()).toBe(parcel);
    expect(mounted().getObjectByName('mill')).toBe(shell);
    expect(street.fittings(first.key, first.label)?.children[0]).toBe(bench);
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

it('hides a house until its model arrives, and shows its sign when no model can', async () => {
  const bytes = await geometryBytes('streets');
  const entries = ['worker.ts', 'lib.rs'].map(path => ({ path, folder: false, files: 1, extension: '', changed: 0 }));
  const sites = districtPlaces([], { checkoutId: 'root', total: 2, entries, largest: [] });
  for (const found of [true, false]) {
    let answer!: (response: Response) => void;
    vi.stubGlobal('fetch', () => new Promise<Response>(resolve => { answer = resolve; }));
    const scene = new T.Scene(), ready = vi.fn();
    const street = coastalStreets(scene, 17, new T.MeshBasicMaterial(), ready);
    const show = (count: number) => {
      street.update(sites.slice(0, count), []);
      street.focus(new T.Vector3(-15, 0, sites[0]!.lane - 4), '');
    };
    show(1);
    expect(scene.getObjectByName(sites[0]!.key)!.visible).toBe(false);
    answer(found ? new Response(bytes) : new Response(null, { status: 404 }));
    await vi.waitFor(() => expect(ready).toHaveBeenCalledWith(found));
    // A neighbor that loads later needs no second answer.
    show(2);
    for (const site of sites) expect(scene.getObjectByName(site.key)!.visible).toBe(true);
    street.release();
    dispose(scene);
  }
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
  await streetAssets();
  const entries = ['benchmark_data', 'crates', 'dashboard', 'docs', 'tests', 'worker.ts',
    'plugins', 'api.ts', 'main.go', 'styles.css', 'config.toml', 'index.d.ts'].map(path =>
    ({ path, folder: !path.includes('.'), files: 1, extension: '', changed: 0 }));
  const sites = districtPlaces([], { checkoutId: 'root', total: entries.length, entries, largest: [] });
  const scene = new T.Scene();
  const kit = streetKit();
  const ready = vi.fn();
  const street = coastalStreets(scene, 17, new T.MeshBasicMaterial(), ready, kit);
  street.update(sites, []);
  street.focus(new T.Vector3((sites[0]!.x + sites.at(-1)!.x) / 2, 0, sites[0]!.lane), '');
  await vi.waitFor(() => expect(ready).toHaveBeenCalledWith(true));
  scene.updateMatrixWorld(true);
  const ray = new T.Raycaster();
  const obstacles = sites.map(site => scene.getObjectByName(site.key)!);
  const point = new T.Vector3();
  try {
    for (const site of sites) {
      const route = districtRoute(site);
      street.focus(new T.Vector3(site.x, site.y, site.z), site.key);
      scene.updateMatrixWorld(true);
      const bounds = obstacles.map(house => new T.Box3().setFromObject(house));
      for (const side of [0, -.012, .012]) for (const pan of [0, -.63, .63]) {
        for (let step = 0; step <= 74; step++) {
          const distance = route.length - step * .07 / 16;
          const { at, yaw } = route.position({ path: site.key, distance, side, facing: 1 });
          const camera = streetCamera(site, at, yaw, step % 2 ? .58 : 1.6, { yaw: pan, pitch: 0 });
          ray.ray.origin.set(camera.x, camera.y, camera.z);
          ray.ray.direction.copy(at);
          ray.ray.direction.y += 1.04;
          ray.far = ray.ray.direction.sub(ray.ray.origin).length();
          ray.ray.direction.normalize();
          // Only test triangles of plots reached before the eye, including
          // a camera that starts inside the bounding box of an overhang.
          const hit = ray.intersectObjects(obstacles.filter((_, i) => {
            const box = bounds[i]!;
            return box.containsPoint(ray.ray.origin) || (ray.ray.intersectBox(box, point) &&
              ray.ray.origin.distanceTo(point) <= ray.far);
          }))[0];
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
  await streetAssets();
  const kit = streetKit();
  expect(await kit.load()).toBeDefined();
  const scene = new T.Scene();
  const street = coastalStreets(scene, 17, new T.MeshBasicMaterial(), undefined, kit);
  try {
    const entries = Array.from({ length: 12 }, (_, i) => ({
      path: 'parcel-' + i + '.ts', folder: false, files: 1, extension: '.ts', changed: 0,
    }));
    const sites = districtPlaces([], { checkoutId: 'scope', total: entries.length, entries, largest: [] });
    const lane = departingLane(sites[0]!);
    street.update([lane], []);
    const center = new T.Vector3((sites[0]!.x + sites.at(-1)!.x) / 2, 0, sites[0]!.lane);
    street.focus(center, lane.key);
    expect(scene.getObjectByName(lane.key)?.getObjectByName('mill')).toBeDefined();
    expect(scene.getObjectByName('directory-sign-' + lane.key)).toBeUndefined();
    street.focus(center, '');
    expect(scene.getObjectByName(lane.key)).toBeUndefined();
    street.focus(center, lane.key);
    expect(scene.getObjectByName(lane.key)?.getObjectByName('mill')).toBeDefined();
    street.update([...sites, lane], []);
    street.focus(center, sites[0]!.key);
    expect(scene.getObjectByName(lane.key)).toBeUndefined();
    // Nothing stands on the road of a gate that has lost its name.
    street.update([{ ...lane, through: true }], []);
    street.focus(center, lane.key);
    expect(scene.getObjectByName(lane.key)).toBeUndefined();
    street.update([...sites, lane], []);
    street.focus(center, sites[0]!.key);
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
        if (street.focus(at, pose.path)) scene.updateMatrixWorld(true);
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

it('keeps the lens clear of tall bays and spires on the way to the next door in both directions', async () => {
  await streetAssets();
  const kit = streetKit();
  expect(await kit.load()).toBeDefined();
  const scene = new T.Scene();
  const street = coastalStreets(scene, 17, new T.MeshBasicMaterial(), undefined, kit);
  try {
    const entries = Array.from({ length: surveySize }, (_, i) => ({
      path: i + '.ts', folder: false, files: 1, extension: '.ts', changed: 0,
    }));
    const sites = districtPlaces([], { checkoutId: 'busy', total: entries.length, entries, largest: [] }, 24)
      .map((site, i) => ({ ...site, profile: {
        declarations: 206, functions: 38, classes: 1, methods: 42, types: 3, fields: 42, imports: 42,
        calls: 250, branches: 62, loops: 8, awaits: 0, writes: 89, exports: 4, shape: 3528186384 + i,
      } }));
    street.update(sites, []);
    const roads = sites.map(districtRoute);
    const center = new T.Vector3(-15, 0, sites[0]!.lane);
    street.focus(center, sites[0]!.key, { center, radius: 26 });
    scene.updateMatrixWorld(true);
    const houses = sites.map(site => scene.getObjectByName(site.key)!);
    const ray = new T.Raycaster();
    const camera = new T.PerspectiveCamera(55, 1.4, .055, 145);
    for (const dir of [1, -1]) for (const [i, start] of roads.entries()) {
      const next = roads[i + dir];
      if (!next) continue;
      const course = walkCourse({ path: start.path, distance: start.length, facing: 1, side: 0 },
        roads, { to: next.path })!;
      for (let t = 0; ; t += 40) {
        const { pose, lift, done } = course(t);
        const road = start.path === pose.path ? start : next;
        const { at, yaw } = road.position(pose);
        frameWalk(camera, streetCamera(road.site, at, yaw, camera.aspect), at, lift);
        const eye = at.clone().add(new T.Vector3(0, 1.04, 0));
        ray.ray.origin.copy(camera.position);
        ray.far = ray.ray.direction.subVectors(eye, camera.position).length();
        ray.ray.direction.normalize();
        const failure = [i, i + dir, t].join(' ');
        expect(ray.intersectObjects(houses)[0]?.distance, failure).toBeUndefined();
        if (done) break;
      }
    }
  } finally {
    street.release();
    kit.close();
    dispose(scene);
  }
});

it('fills neighboring doors across directory reads while keeping each visiting checkout on its own streets', async () => {
  const project = { id: 'east', label: 'Same', group: 'Team' };
  const west = { ...project, id: 'west' };
  const folders = ['packages.md', 'packages/api.md', 'packages/api/src.md'].map(path => ({
    path, folder: false, files: 1, changed: 0, extension: '',
  }));
  const files = Array.from({ length: surveySize }, (_, i) => ({
    path: 'packages/api/src/' + i + '.ts', folder: false, files: 1, changed: 0, extension: '.ts',
  }));
  const table = landTable([project.id, west.id]);
  const doors = folders.flatMap((entry, i) => regionStreet(project, 'tree', [entry], table, i));
  const more = regionStreet(project, 'tree', files, table, doors.length);
  const other = regionStreet(west, 'other', files, table, 0);
  const sites = [...doors, ...more, ...other];
  expect(new Set(sites.map(site => [site.x, site.z].join())).size).toBe(sites.length);
  expect(new Set(sites.slice(0, surveySize).map(site => site.lane)).size).toBe(1);
  // The next terrace of the same region climbs one lane within its own band.
  expect(sites[surveySize]!.lane).toBe(sites[0]!.lane + laneSpacing);
  expect(other.every(site => site.lane !== sites[0]!.lane && site.lane !== sites[surveySize]!.lane)).toBe(true);
  expect(sites.slice(0, surveySize)).toEqual(regionStreet(project, 'tree',
    [...folders, ...files].slice(0, surveySize), table, 0));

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

it('retains each street roof and the shared furnished bays from walking to remote map views', async () => {
  const fetchAsset = await streetAssets();
  const kit = streetKit();
  const scene = new T.Scene();
  const streets = coastalStreets(scene, 17, new T.MeshBasicMaterial(), undefined, kit);
  const house = await loadBuilding('house');
  const entries = Array.from({ length: surveySize }, (_, i) => ({
    path: 'file-' + i + '.ts', folder: false, files: 1, extension: '.ts', changed: 0,
  }));
  const local = districtPlaces([], { checkoutId: 'one', total: entries.length, entries, largest: [] });
  const remote = regionStreet({ id: 'two', label: 'Two', group: '' }, 'other',
    entries.map(entry => ({ ...entry, path: entry.path + 'x', extension: '.tsx' })), landTable(['two']), 0);
  const door = local[0]!, other = remote[1]!;
  const at = new T.Vector3(door.x, door.y, door.z);
  const center = new T.Vector3(other.x, other.y, other.z);
  const studies = (site: typeof door) => scene.getObjectByName(site.key)?.getObjectByName(streetStyle(site) + '_studies');
  try {
    streets.update([...local, ...remote], []);
    streets.focus(at, door.key);
    await vi.waitFor(() => expect(studies(door)).toBeDefined());
    const near = studies(door)!;
    streets.focus(at, door.key, { center, radius: 18 });
    scene.updateMatrixWorld(true);
    expect(studies(door)).toBe(near);
    const mapped = studies(other)!;
    expect(mapped).toBeDefined();
    expect(mapped).not.toBe(near);
    expect(near.parent?.name).toBe('mill');
    expect(mapped.parent?.name).toBe('glasshouse');
    expect(near.children.length).toBeGreaterThan(0);
    expect(studies(remote.at(-1)!)).toBeUndefined();
    expect(studies(local.at(-1)!)).toBeUndefined();
    for (const [i, part] of near.children.entries()) {
      expect((mapped.children[i] as T.Mesh).geometry).toBe((part as T.Mesh).geometry);
    }
    // Compare both rows of bays against the source cutaway. The planted
    // street roofs stay in place even when the camera moves far overhead.
    for (const model of [near, mapped]) {
      for (const x of [-2.16, 0, 2.16]) for (const y of [.8, 2.55]) {
        const origin = new T.Vector3(x, y, 3);
        const direction = new T.Vector3(0, 0, -1);
        const source = new T.Raycaster(origin, direction).intersectObject(house)[0]!;
        const ray = new T.Raycaster(model.localToWorld(origin), direction.transformDirection(model.matrixWorld));
        const hit = ray.intersectObject(model.parent!)[0]!;
        expect(model.worldToLocal(hit.point).z).toBeCloseTo(source.point.z, 4);
      }
    }
    streets.focus(at, door.key, { center, radius: 70 });
    expect(studies(other)).toBe(mapped);
    expect(studies(door)).toBe(near);
    expect(studies(remote.at(-1)!)).toBeDefined();
    expect(scene.getObjectByName(other.key)?.getObjectByName('glasshouse')).toBe(mapped.parent);
    streets.focus(at, door.key);
    expect(scene.getObjectByName(other.key)).toBeUndefined();
    expect(fetchAsset).toHaveBeenCalledOnce();
  } finally {
    streets.release();
    kit.close();
    dispose(house);
    dispose(scene);
  }
});

it('checks only nearby rows and mounted doors when a walker crosses a cell in a large registry', () => {
  vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
  const projects = Array.from({ length: 1200 }, (_, i) =>
    ({ id: 'project-' + String(i).padStart(4, '0'), label: 'Project ' + i, group: 'Team' }));
  // Project gates fill the lanes by the town twelve abreast, then stand on
  // their own shores. Keep one more full terrace behind the coast.
  const crowd = Array.from({ length: surveySize }, (_, i) => ({
    path: 'crowd-' + i + '.ts', folder: false, files: 1, changed: 0, extension: '.ts' }));
  const plain = [
    ...districtPlaces([], { checkoutId: 'crowd', entries: crowd, total: crowd.length, largest: [] })
      .map(site => ({ ...site, z: site.z - 90, lane: site.lane - 90 })),
    ...districtPlaces(projects, undefined, 0, [], landTable(projects.map(project => project.id), 8)),
  ];
  expect(plain[0]!.z).toBeLessThan(-23);
  const keys = new Set(plain.map(site => site.key));
  // Count every read of a plot's position. Each distance check reads it once.
  let reads = 0;
  const sites = plain.map(({ x, ...site }) =>
    Object.defineProperty(site, 'x', { enumerable: true, get: () => (reads++, x) }) as typeof plain[0]);
  const scene = new T.Scene();
  const street = coastalStreets(scene, 17, new T.MeshBasicMaterial());
  const mounted = () => new Set(scene.children.map(child => child.name).filter(name => keys.has(name)));
  try {
    street.update(sites, []);
    const first = plain[0]!, last = plain.at(-1)!, middle = plain[600]!;
    const steps: [T.Vector3, { center: T.Vector3; radius: number }?][] = [
      ...[0, 2, 4, 6].map(dx => [new T.Vector3(first.x - dx, first.y, first.z)] as [T.Vector3]),
      [new T.Vector3(first.x, first.y, first.z + 22.5)],
      [new T.Vector3(last.x, last.y, last.z)],
      [new T.Vector3(last.x, last.y, last.z), { center: new T.Vector3(middle.x, middle.y, middle.z), radius: 18 }],
      [new T.Vector3(last.x, last.y, last.z), { center: new T.Vector3(first.x, first.y, first.z), radius: 18 }],
      [new T.Vector3(last.x - 2, last.y, last.z)],
    ];
    for (const [at, overview] of steps) {
      reads = 0;
      street.focus(at, first.key, overview);
      // A few crowded lanes, never a share of the twelve hundred gates.
      expect(reads).toBeLessThan(200);
      const homes = mounted();
      for (const site of plain) {
        const range = Math.hypot(at.x - site.x, at.z - site.z);
        const mapped = !!overview && Math.hypot(overview.center.x - site.x, overview.center.z - site.z) <= overview.radius + 5;
        if (range < 23 || mapped) expect(homes.has(site.key)).toBe(true);
        if (range > 31 && !mapped) expect(homes.has(site.key)).toBe(false);
      }
      expect(homes.size).toBeGreaterThan(0);
    }
    const at = new T.Vector3(last.x, last.y, last.z);
    const previous = scene.getObjectByName(last.key);
    expect(previous).toBeDefined();
    const moved = { ...last, z: first.z, lane: first.lane };
    street.update([...sites.slice(0, -1), moved], []);
    street.focus(at, last.key);
    expect(scene.getObjectByName(last.key)).toBeUndefined();
    street.focus(new T.Vector3(moved.x, moved.y, moved.z), last.key);
    expect(scene.getObjectByName(last.key)?.position.z).toBeCloseTo(moved.z + moved.side * 2.04);
    expect(scene.getObjectByName(last.key)).not.toBe(previous);
  } finally {
    street.release();
    dispose(scene);
  }
});

it('withholds study fittings but preserves the address when the shared street kit fails', async () => {
  vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
  const entry = { path: 'worker.ts', folder: false, files: 1, changed: 0, extension: '.ts' };
  const sites = districtPlaces([], { checkoutId: 'root', total: 1, entries: [entry], largest: [] });
  const site = sites[0]!;
  const scene = new T.Scene();
  const ready = vi.fn();
  const street = coastalStreets(scene, 17, new T.MeshBasicMaterial(), ready);
  try {
    street.update(sites, []);
    const at = new T.Vector3(site.x, site.y, site.z);
    street.focus(at, site.key);
    await vi.waitFor(() => expect(ready).toHaveBeenLastCalledWith(false));
    scene.updateMatrixWorld(true);
    const home = scene.getObjectByName(site.key)!;
    expect(home.getObjectByName('directory-sign-' + site.key)).toBeDefined();
    expect(home.getObjectByName('mill')).toBeUndefined();
    expect(street.fittings(site.key, entry.path)).toBeUndefined();
  } finally {
    street.release();
    dispose(scene);
  }
});
