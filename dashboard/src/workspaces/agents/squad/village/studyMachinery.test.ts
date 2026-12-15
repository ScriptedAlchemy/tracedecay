import * as T from 'three';
import { expect, it, onTestFinished, vi } from 'vitest';
import { districtPlaces, streetStyle } from './coastalDistrict.ts';
import { coastalStreets } from './coastalStreets.ts';
import { houseEvidence, type HouseSource } from './fileHouseEvidence.ts';
import { fileHouse } from './fileHouse.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';
import { dispose, v } from './models.ts';
import { programSchema, type FileView, type Operation } from './program.ts';
import { streetKit } from './streetKit.ts';
import { fitRoom, frameRoom } from './streetRooms.ts';
import { displayFloor } from './studyMachinery.ts';

const step = (kind: Operation['kind'], id: string, facts: Partial<Operation> = {}): Operation =>
  ({ id, kind, text: id, line: 7, endLine: 7, ...facts });
const room = (id: string, ...blocks: Operation[][]) => ({
  id, kind: 'function', name: id, line: 1,
  blocks: blocks.map((operations, i) => ({ id: id + i, operations, exits: [] })),
});

function build(definitions: FileView['definitions'], file: HouseSource = { path: 'module.ts' }) {
  const root = new T.Group();
  fileHouse(root, file, definitions);
  fitRoom(root, true);
  root.updateMatrixWorld(true);
  onTestFinished(() => dispose(root));
  return root;
}

// Intersect actual transformed faces, including the Blender shell. A hit on
// the opening behind a cabinet would select the wrong level of detail.
function firstHit(root: T.Group, x: number, y: number, z: number, shell: T.Object3D = root,
  size: readonly [number, number] = [1430, 900]) {
  const camera = new T.PerspectiveCamera();
  const view = { file: { path: 'booking.ts', digest: 'test' }, definitions: [] };
  frameRoom(camera, view, root, ...size);
  const point = root.localToWorld(v(x, y, z)).project(camera);
  expect(Math.max(Math.abs(point.x), Math.abs(point.y))).toBeLessThan(1);
  const ray = new T.Raycaster();
  ray.setFromCamera(new T.Vector2(point.x, point.y), camera);
  const [hit] = ray.intersectObject(shell);
  expect(hit).toBeDefined();
  return hit!.object;
}

function surface(...args: Parameters<typeof firstHit>) {
  const object = firstHit(...args);
  let node: T.Object3D | null = object;
  while (node && !node.userData.station && !node.userData.definitionId) node = node.parent;
  return node?.userData ?? { blocked: object.name || object.parent?.name };
}

it('does not manufacture machines for unsupported sources, declarations or opaque expressions', () => {
  const declarations = [
    { id: 'native', kind: 'method', name: 'collect', line: 8 },
    room('interface'), room('empty', []), room('opaque', [step('unknown', 'optional')]),
  ];
  expect(displayFloor(declarations)).toEqual([[], [], [], []]);
  for (const page of [[], declarations]) {
    const floor = build(page);
    expect(floor.getObjectByName('study-station')).toBeUndefined();
    expect(floor.getObjectByName('file-conduits')?.children.length).toBe(0);
    expect(floor.getObjectsByProperty('name', 'file-declaration')).toHaveLength(page.length);
  }
});

it('takes at most three effects from one block, keeping source indexes and a non-effect fallback', () => {
  const before = step('input', 'seat');
  const write = step('write', 'hold');
  const first = room('reserve', [before], [step('unknown', 'opaque'), write], [step('return', 'later')]);
  expect(displayFloor([first])).toEqual([[{ block: 1, index: 1, operation: write }]]);
  expect(displayFloor([room('readOnly', [before])])).toEqual([[{ block: 0, index: 0, operation: before }]]);
  const orders = [step('call', 'quote'), before, write, step('await', 'pending'), step('return', 'receipt')];
  expect(displayFloor([room('pay', orders)])[0]!.map(station => station.index)).toEqual([0, 2, 3]);
});

it('makes all three single-declaration gallery signs and cabinets clickable separately from the door', () => {
  const work = [step('read', 'entry'), step('call', 'quote'), step('write', 'hold'), step('return', 'receipt')];
  const root = build([room('book', [], work)]);
  const cabinets = root.getObjectsByProperty('name', 'study-station');
  expect(cabinets).toHaveLength(3);
  for (const [i, cabinet] of cabinets.entries()) {
    const x = (i - 1) * 2.16;
    const address = { id: 'book', block: 1, index: i + 1, operationId: work[i + 1]!.id };
    expect(surface(root, x, 1.865 + .184, 1.443)?.station).toEqual(address);
    expect(surface(root, x, 1.865 + 1.39, 1.051)?.station).toEqual(address);
    const bounds = new T.Box3().setFromObject(cabinet).applyMatrix4(root.matrixWorld.clone().invert());
    expect(bounds.min.x).toBeGreaterThan(x - 1);
    expect(bounds.max.x).toBeLessThan(x + 1);
    expect(bounds.min.y).toBeGreaterThanOrEqual(1.865);
    expect(bounds.max.y).toBeLessThan(1.865 + 1.24);
  }
  expect(surface(root, 0, .249 + 1.39, 1.051)).toEqual({ definitionId: 'book' });
  expect(surface(root, 0, .249 + .6, .805)?.definitionId).toBe('book');
});

it('selects a later resolved call in a real indexed file, joining only its shown callee', async () => {
  const analyzer = new URL('../../../../../scripts/bramblewick-index/analyze.mjs', import.meta.url);
  const { analyze } = await import(/* @vite-ignore */ analyzer.href);
  const source = programSchema.parse(analyze([{ path: 'booking.ts', text: `
    export function price(item: Item) { return item.cost; }
    export function reserve(item: Item) {
      if (!item) throw new Error("missing");
      return price(item);
    }`,
  }])).files[0]!;
  const [price, reserve] = source.definitions;
  const root = build(source.definitions);
  const stations = root.getObjectsByProperty('name', 'study-station');
  expect(stations).toHaveLength(2);
  const { station } = surface(root, 2.16, .433, 1.443)!;
  expect(station.id).toBe(reserve!.id);
  expect(station.block).toBeGreaterThan(0);
  const actual = reserve!.blocks[station.block]!.operations[station.index]!;
  expect(actual).toMatchObject({ id: station.operationId, kind: 'call', binding: 'resolved', target: price!.id });
  expect(surface(root, 2.16, .249 + 1.39, 1.051)).toEqual({ definitionId: reserve!.id });
  expect(root.getObjectByName('file-conduits')?.children.length).toBeGreaterThan(0);
  expect(build([reserve!]).getObjectByName('file-conduits')?.children.length).toBe(0);
});

it('never labels speculative, external, recursive, off-floor or non-call targets as resolved links', () => {
  const target = room('target', [step('return', 'finish')]);
  const sources = [
    room('maybe', [step('call', 'ambiguous', { binding: 'candidate', target: target.id })]),
    room('outside', [step('call', 'library', { binding: 'unresolved', externalModule: 'foreign' })]),
    room('recur', [step('call', 'again', { binding: 'resolved', target: 'recur' })]),
    room('factory', [step('closure', 'capture', { target: target.id })]),
    room('across', [step('call', 'remote', { binding: 'resolved', target: 'upstairs' })]),
  ];
  const next = room('upstairs', [step('return', 'done')]);
  const first = build([target, ...sources, next]);
  const links = houseEvidence({ path: 'module.ts' }, [target, ...sources]).links;
  expect(links.filter(link => link.binding === 'resolved')).toEqual([]);
  expect(first.getObjectsByProperty('name', 'study-station')).toHaveLength(6);
  expect(first.getObjectsByProperty('name', 'file-declaration').map(node => node.userData.definitionId))
    .not.toContain('upstairs');
  const filtered = build([sources.at(-1)!, next]);
  expect(filtered.getObjectByName('file-conduits')?.children.length).toBeGreaterThan(0);
});

it('exposes the six signs and station faces on every fitted street shell at desktop and phone widths', async () => {
  const bytes = await geometryBytes('streets');
  vi.stubGlobal('fetch', async () => new Response(bytes));
  const kit = streetKit();
  await kit.load();
  const scene = new T.Scene();
  const street = coastalStreets(scene, 17, new T.MeshBasicMaterial(), undefined, kit);
  onTestFinished(() => {
    street.release();
    kit.close();
    dispose(scene);
    vi.unstubAllGlobals();
  });
  const entries = ['list.tsx', 'store.ts', 'lib.rs', 'build.json', 'a.test.ts', 'README.md']
    .flatMap(name => ['east/' + name, 'west/' + name])
    .map(path => ({ path, extension: '', changed: 1, folder: false, files: 1 }));
  const sites = districtPlaces([], { checkoutId: 'home', entries, total: entries.length, largest: [] }, 0)
    .map(site => ({ ...site, linkedPlots: 4 }));
  expect(new Set(sites.map(site => streetStyle(site) + site.side)).size).toBe(12);
  street.update(sites, []);
  const hidden: unknown[] = [];
  for (const site of sites) {
    street.focus(v(site.x, site.y, site.z), site.key);
    const parent = street.fittings(site.key, site.entry!.path)!;
    const house = parent.parent!;
    const style = streetStyle(site);
    const shell = house.getObjectByName(style + '_studies')!;
    const definitions = Array.from({ length: 7 }, (_, i) => ({
      ...room('room-' + i, [step('write', 'book-' + i)]),
      owner: 'Ledger', endLine: 7, exported: false, limitations: [],
    }));
    const page = definitions.slice(0, 6);
    const root = build(page, { path: site.label, definitions });
    parent.add(root);
    scene.updateMatrixWorld(true);
    expect(shell.matrixWorld.elements.map(n => n.toFixed(4))).toEqual(root.matrixWorld.elements.map(n => n.toFixed(4)));
    // Both brass feet of each plate reach a tile, even on mirrored porches.
    const facts = root.getObjectByName('file-facts')!;
    const plates = facts.children.filter(part => part instanceof T.Group);
    expect(plates).toHaveLength(2);
    for (const plaque of plates) {
      const { x, y, z } = plaque.position;
      for (const dx of [-.63, .63]) {
        const foot = root.localToWorld(v(x + dx, y - .19, z));
        const down = new T.Raycaster(foot, v(0, -1, 0), 0, .14 * root.scale.x);
        const support = down.intersectObject(house.getObjectByName(style)!)[0];
        expect(support?.object.parent?.name, site.label).toBe(style);
      }
    }
    for (const size of [[1430, 900], [390, 844]] as const) {
      // The eave can obscure the value while leaving its caption visible.
      for (const plaque of plates) {
        const { x, y, z } = plaque.position;
        for (const dy of [-.1, .1]) {
          const hit = firstHit(root, x, y + dy, z + .026, house, size);
          if (!facts.getObjectById(hit.id)) hidden.push({ style, x, dy, size, blocker: hit.parent?.name });
        }
      }
      for (const [i, definition] of page.entries()) {
        const x = (i % 3 - 1) * 2.16, y = i < 3 ? 1.865 : .249;
        const sign = surface(root, x, y + 1.39, 1.051, house, size);
        const cabinet = surface(root, x, y + .184, 1.443, house, size);
        const press = surface(root, x, y + .695, 1.282, house, size);
        if (sign.definitionId !== definition.id || cabinet.station?.id !== definition.id || press.station?.id !== definition.id)
          hidden.push({ style, side: site.side, i, size, sign, cabinet, press });
      }
    }
    root.removeFromParent();
  }
  expect(hidden).toEqual([]);
}, 15_000);
