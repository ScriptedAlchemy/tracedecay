import * as T from 'three';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { CivicView } from './civicInterior.ts';
import { districtPlaces, districtRoute, frameWalk, streetCamera, type DistrictSite } from './coastalDistrict.ts';
import { coastalStreets } from './coastalStreets.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';
import { dispose, group, v } from './models.ts';
import { doorstep } from './streetDistance.ts';
import { streetKit } from './streetKit.ts';
import { streetWalking } from './streetWalking.ts';
import { townFacts } from './townFacts.ts';
import { gateBoard, notices, townStyle } from './townGate.ts';

const projects = Array.from({ length: 100 }, (_, i) => ({ id: 'project-' + i, label: 'Town ' + i, group: 'Team' }));

async function mount(broken = false) {
  const bytes = { streets: await geometryBytes('streets'), gate: await geometryBytes('gate') };
  const fetched: string[] = [];
  vi.stubGlobal('fetch', async (url: URL) => {
    const asset = url.pathname.includes('gate.glb') ? 'gate' : 'streets';
    fetched.push(asset);
    return asset === 'gate' && broken ? new Response(null, { status: 503 }) : new Response(bytes[asset].slice(0));
  });
  const kit = streetKit(), scene = new T.Scene();
  const street = coastalStreets(scene, 17, new T.MeshBasicMaterial(), undefined, kit);
  onTestFinished(() => {
    street.release();
    kit.close();
    dispose(scene);
    vi.unstubAllGlobals();
  });
  await kit.load();
  async function show(sites: readonly DistrictSite[], at = sites[0]!) {
    street.update(sites, []);
    street.focus(v(at.x, at.y, at.z), at.key);
    if (sites.some(site => site.project)) await kit.gate();
    await new Promise(done => setTimeout(done));
    scene.updateMatrixWorld(true);
  }
  return { scene, street, kit, fetched, show };
}

function footprint(scene: T.Scene, key: string) {
  const lot = scene.getObjectByName(key)!;
  const gate = lot.getObjectByName('town-gate')!;
  return { lot, gate, bounds: new T.Box3().setFromObject(gate, true) };
}

it('raises a gate on the lot of every project and never a house', async () => {
  const { scene, street, show } = await mount();
  const sites = districtPlaces(projects.slice(0, 6), { checkoutId: 'c', total: 1, largest: [],
    entries: [{ path: 'main.ts', folder: false, files: 1, changed: 0, extension: '.ts' }] });
  const gates = sites.filter(site => site.project);
  await show(sites, gates[0]);
  expect(gates).toHaveLength(6);
  for (const site of gates) {
    const { lot, bounds } = footprint(scene, site.key);
    expect(lot.getObjectByName('library_studies')).toBeUndefined();
    // Neighbouring lots stand 5.9 apart, and the walker stops at the site's own address.
    expect(bounds.max.x - bounds.min.x).toBeLessThan(7);
    expect(bounds.max.y - site.y).toBeGreaterThan(5.5);
    const stop = districtRoute(site).position({ path: site.key, distance: districtRoute(site).length, side: 0, facing: 1 }).at;
    expect([stop.x, stop.z]).toEqual([site.x, site.z]);
    expect(street.building(site.key)).toBe(lot);
    expect(lot.getObjectByName('directory-sign-' + site.key)).toBeDefined();
  }
});

it('lets a walker through the arch on either side of the street, and stops one at a tower', async () => {
  const { scene, show } = await mount();
  const sites = districtPlaces(projects);
  for (const crown of ['cone', 'battlement']) for (const side of [-1, 1]) {
    const site = sites.find(site => site.side === side && townStyle(site.project!.id).crown === crown)!;
    expect(site, crown + side).toBeDefined();
    await show(sites, site);
    const walking = streetWalking(scene);
    // Forward leads away from the street, out of the far side of the arch.
    const bearing = side < 0 ? 0 : Math.PI;
    let pose = walking.start(v(site.x, site.y, site.z), bearing)!;
    expect(pose).toBeDefined();
    for (let i = 0; i < 40; i++) pose = walking.step(pose, 1, 0, .05)!;
    expect(side * (pose.z - site.z)).toBeGreaterThan(3.6);
    expect(Math.abs(pose.y - site.y)).toBeLessThan(.2);
    // Outside the flower tub only the tower itself stands in the way.
    let blocked = walking.start(v(site.x + 2.4, site.y, site.z), bearing)!;
    expect(blocked, crown + side).toBeDefined();
    for (let i = 0; i < 40; i++) blocked = walking.step(blocked, 1, 0, .05)!;
    expect(side * (blocked.z - site.z)).toBeLessThan(1.6);
  }
});

it('picks the gate from the street, but leaves the passage open to the eye', async () => {
  const { scene, show } = await mount();
  const site = districtPlaces(projects.slice(0, 1))[0]!;
  await show([site]);
  const { gate, lot } = footprint(scene, site.key);
  const look = (x: number, y: number) => {
    const from = lot.localToWorld(v(x, y, 5)), to = lot.localToWorld(v(x, y, -1));
    return new T.Raycaster(from, to.clone().sub(from).normalize(), 0, 6).intersectObject(gate).length;
  };
  expect(look(1.86, 1)).toBeGreaterThan(0);
  expect(look(0, 3.2)).toBeGreaterThan(0);
  for (const x of [-.8, 0, .8]) for (const y of [.3, 1.3, 1.7]) expect(look(x, y), `${x},${y}`).toBe(0);
});

it('gives a project one look from its identifier alone', () => {
  const looks = projects.map(({ id }) => JSON.stringify(townStyle(id)));
  expect(projects.map(({ id }) => JSON.stringify(townStyle(id)))).toEqual(looks);
  expect(new Set(looks).size).toBeGreaterThanOrEqual(99);
  // Near neighbours in a list must not share a look, however similar their names are.
  for (let i = 1; i < looks.length; i++) expect(looks[i]).not.toBe(looks[i - 1]);
  for (const part of ['stone', 'roof', 'tower', 'crown', 'charge', 'tree'] as const)
    expect(new Set(projects.map(({ id }) => townStyle(id)[part])).size, part).toBeGreaterThan(1);
});

it('keeps every gate in place when its name, facts or neighbours change', async () => {
  const { scene, show } = await mount();
  const before = districtPlaces(projects.slice(0, 5));
  await show(before);
  const lot = scene.getObjectByName(before[0]!.key)!, matrix = lot.matrixWorld.toArray();
  const renamed = before.map((site, i) => i ? site
    : { ...site, project: { ...site.project!, label: 'Renamed' }, town: { branch: 'next', agents: 3, requests: 1 } });
  await show(renamed);
  expect(scene.getObjectByName(before[0]!.key)).toBe(lot);
  expect(lot.matrixWorld.toArray()).toEqual(matrix);
  expect(lot.getObjectsByProperty('name', 'town-gate')).toHaveLength(1);
});

it('reads the gate model only once a project is near, and does without it when it is missing', async () => {
  const quiet = await mount();
  await quiet.show(districtPlaces([], { checkoutId: 'c', total: 1, largest: [],
    entries: [{ path: 'main.ts', folder: false, files: 1, changed: 0, extension: '.ts' }] }));
  expect(quiet.fetched).toEqual(['streets']);
  const broken = await mount(true);
  const sites = districtPlaces(projects.slice(0, 2));
  await broken.show(sites);
  expect(broken.scene.getObjectByName(sites[0]!.key)).toBeDefined();
  expect(broken.scene.getObjectByName('town-gate')).toBeUndefined();
});

it('never shows an unread fact as zero', () => {
  expect(notices(undefined).map(({ title, detail }) => [title, detail]))
    .toEqual([['Not read yet', 'Walk in to survey'], ['Not read yet', 'Requests unknown']]);
  const person = (retained = false) => ({ actor: { retained } }) as never;
  const survey = { branch: 'main', head: 'rev', partial: true };
  expect(townFacts(undefined, undefined)).toBeUndefined();
  expect(townFacts(survey, undefined)).toEqual({ branch: 'main', coverage: 'Partly surveyed' });
  const facts = townFacts({ ...survey, partial: false }, { people: [person(), person(), person(true)], requests: 3 })!;
  expect(facts).toEqual({ branch: 'main', coverage: 'Surveyed', agents: 2, requests: 3 });
  expect(notices(facts)[1]).toMatchObject({ title: '2 agents', detail: '3 requests waiting', urgent: true });
  expect(notices(townFacts(survey, { people: [], requests: 0 }))[1])
    .toMatchObject({ title: 'None here', detail: 'No requests', urgent: false });
});

it('says how much of a roster was read, and never turns an unread one into a zero', () => {
  const people = Array.from({ length: 40 }, () => ({ actor: {} })) as never;
  const agents = (roster: Parameters<typeof townFacts>[1]) => {
    const { title, detail, urgent } = notices(townFacts(undefined, roster))[1];
    return [title, detail, urgent];
  };
  expect(agents({ people: [] })).toEqual(['None here', 'Requests unknown', false]);
  expect(agents({ people, partial: true, requests: 0, partialRequests: true })).toEqual(['40+ agents', 'Requests unknown', false]);
  expect(agents({ people: [], partial: true, requests: 1, partialRequests: true })).toEqual(['Not read yet', '1+ requests waiting', true]);
});

it('tells a detached checkout from a folder without Git', () => {
  const branch = (head: string | null) => notices(townFacts({ branch: null, head, partial: false }))[0].title;
  expect(branch('rev')).toBe('Detached');
  expect(branch(null)).toBe('No Git branch');
});

it('shortens a long branch in the middle at a readable size, and keeps whole characters on the banner', async () => {
  const drawn: { text: string; size: number; width: number }[] = [];
  const pen = new Proxy({ font: '' } as Record<string, unknown>, { get: (target, name) => {
    const size = Number(/(\d+(?:\.\d+)?)px/.exec(String(target.font))?.[1]);
    if (name === 'measureText') return (text: string) => ({ width: text.length * size * .55 });
    if (name === 'fillText') return (text: string, _x: number, _y: number, width: number) => drawn.push({ text, size, width });
    return target[name as string] ?? (() => ({ addColorStop() {}, data: [] }));
  } });
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => pen }) });
  const { show } = await mount();
  const branch = 'codex/tracedecay-reviewed-integration-of-the-whole-world-part-12';
  await show(districtPlaces([{ id: 'p', label: 'a😀 town', group: 'g' }]).map(site => ({ ...site, town: { branch } })));
  for (const { text, size, width } of drawn) expect(text.length * size * .55, text).toBeLessThanOrEqual(width);
  const board = drawn.find(({ text }) => text.startsWith('codex/'))!.text;
  expect(board).toMatch(/^codex\/.*…/);
  expect(branch.endsWith(board.split('…')[1]!)).toBe(true);
  expect(board.split('…')[1]!.length).toBeGreaterThan(5);
  expect(drawn.map(({ text }) => text)).toContain('A😀');
});

it('hangs each street board where it can be picked', () => {
  const root = new T.Group(), workshop = group(root, 0, 0, .99);
  workshop.scale.setScalar(.459);
  const rooms = Array.from({ length: 6 }, (_, i) => ({ id: 'street:' + i, kind: 'street', title: 'src/' + i, detail: '', actions: [], folder: true }));
  gateBoard(workshop, { civic: { key: 'k', theme: 'gatehouse', title: 'Town', facts: [] }, rooms } as unknown as CivicView);
  root.updateMatrixWorld(true);
  // Only batching lays a part's own colour. A loose board would be drawn white.
  root.traverse(part => { if (part instanceof T.Mesh) expect(part).toBeInstanceOf(T.InstancedMesh); });
  const picked = new Set<string>();
  for (const x of [-.47, .47]) for (const y of [1.74, 1.28, .82]) {
    const [hit] = new T.Raycaster(v(x, y, 4), v(0, 0, -1)).intersectObject(root);
    expect(hit!.point.z).toBeCloseTo(1, 1);
    for (let node: T.Object3D | null = hit!.object; node; node = node.parent)
      if (node.userData.civicRoom) picked.add(node.userData.civicRoom);
  }
  expect([...picked].sort()).toEqual(rooms.map(room => room.id));
  dispose(root);
});

it.each([.52, .62, .69, .75, 1.6, 2.4, 2.9])('keeps the name, both notices and the walker on screen at the gate of a panel %s wide for its height', aspect => {
  const sites = districtPlaces(projects.slice(0, 12));
  for (const side of [-1, 1]) {
    const site = sites.find(site => site.side === side)!, route = districtRoute(site), camera = new T.PerspectiveCamera(50, aspect);
    const { at, yaw } = route.position({ path: site.key, distance: route.length, side: 0, facing: 1 });
    frameWalk(camera, streetCamera(site, at, yaw, aspect), at, 0);
    camera.updateMatrixWorld();
    const front = site.z + side * (doorstep.landing + doorstep.threshold - 1);
    const seen = (x: number, y: number, z = front) => v(site.x + x, site.y + y, z).project(camera);
    for (const x of [-2.43, 2.43]) for (const y of [1.4, 2.1]) expect(Math.abs(seen(x, y).x), 'notice').toBeLessThan(.97);
    for (const x of [-1.6, 1.6]) {
      expect(Math.abs(seen(x, 4.14).x), 'name').toBeLessThan(.97);
      expect(seen(x, 4.14).y, 'name').toBeLessThan(1);
    }
    expect(seen(0, .1, site.z).y, 'feet').toBeGreaterThan(-.8);
  }
});
