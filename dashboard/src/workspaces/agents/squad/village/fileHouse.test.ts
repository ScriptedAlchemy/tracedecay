import * as T from 'three';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { fileHouse } from './fileHouse.ts';
import { houseEvidence } from './fileHouseEvidence.ts';
import { dispose } from './models.ts';
import type { Block, Definition, Operation, SourceFile } from './program.ts';
import { sharedSurface } from './surfaces.ts';

const file: SourceFile = {
  path: 'src/受付/台帳.ts', digest: 'digest', status: 'analyzed', limitations: [], diagnostics: [],
  definitions: Array.from({ length: 9 }, (_, i): Definition => ({
    id: 'src/受付/台帳.ts#' + (100 + i * 13) + ':4', line: 100 + i * 13, endLine: 104 + i * 13,
    name: i < 2 ? '追加' : 'reserve' + i, owner: 'Ledger' + i, kind: 'method',
    exported: false, limitations: [], blocks: [],
  })),
};

function build(page: readonly Definition[], source: SourceFile = file) {
  const parent = new T.Group();
  fileHouse(parent, source, page);
  parent.updateMatrixWorld(true);
  return parent;
}

// Signs draw on 896 px canvases; subordinate plates draw on 640 px ones.
function captureText() {
  const calls: { text: string; width: number }[] = [];
  vi.stubGlobal('document', {
    createElement: () => {
      const canvas = { width: 0, height: 0, getContext: () => ({ fillRect: vi.fn(), fillText: (text: string) => calls.push({ text, width: canvas.width }) }) };
      return canvas;
    },
  });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  return calls;
}

function captureLabels() {
  const calls = captureText();
  return () => calls.filter(call => call.width === 896).map(call => call.text);
}

function capturePlates() {
  const calls = captureText();
  return () => calls.filter(call => call.width !== 896).map(call => call.text);
}

function pick(parent: T.Group, x: number, y: number) {
  const camera = new T.OrthographicCamera(-4, 4, 2.65, -2.65, 0.1, 20);
  camera.position.set(0, 2.25, 10);
  camera.updateMatrixWorld();
  const ray = new T.Raycaster();
  ray.setFromCamera(new T.Vector2(x / 4, (y - 2.25) / 2.65), camera);
  const hit = ray.intersectObject(parent)[0];
  let part: T.Object3D | null = hit?.object ?? null;
  while (part && !part.userData.definitionId) part = part.parent;
  return { bay: part, mesh: hit?.object };
}

// Validate separate physical volumes for the bays and the two plaques
// mounted above the permanent street sign on the lowest row of tiles.
function galleryBounds(root: T.Group) {
  const attic = root.getObjectByName('file-facts')!;
  const parent = attic.parent!;
  const band = new T.Box3(new T.Vector3(-1.86, 4.68, 1.9), new T.Vector3(1.86, 5.26, 2.02));
  if (attic.children.length) expect(band.containsBox(new T.Box3().setFromObject(attic))).toBe(true);
  attic.removeFromParent();
  const bounds = new T.Box3().setFromObject(root);
  parent.add(attic);
  return bounds;
}

function instanceCount(root: T.Group) {
  let count = 0;
  root.traverse(part => {
    if (part instanceof T.Mesh) count += part instanceof T.InstancedMesh ? part.count : 1;
  });
  return count;
}

describe('file house', () => {
  it('picks the supplied source ID through the sign, door and furnishings, even for duplicate names', () => {
    const labels = captureLabels();
    const page = [1, 0, 7, 3, 5, 8].map(i => file.definitions[i]!);
    const root = build(page);
    expect(labels()).toEqual(['Ledger1.追加', 'Ledger0.追加', ...page.slice(2).map(d => d.name)]);
    const bays = new Set<T.Object3D>();
    root.traverse(part => { if (part.userData.definitionId) bays.add(part); });
    expect(bays.size).toBe(page.length);
    for (const [i, d] of page.entries()) {
      const x = (i % 3 - 1) * 2.16, y = i < 3 ? 1.865 : .249;
      const { bay, mesh } = pick(root, x, y + 1.39);
      expect(bay).toBeInstanceOf(T.Group);
      expect(bay?.userData.definitionId).toBe(d.id);
      expect((mesh as T.Mesh<T.BufferGeometry, T.MeshBasicMaterial>).material.map).toBeInstanceOf(T.CanvasTexture);
      for (const dx of [-0.7, 0, 0.7]) expect(pick(root, x + dx, y + 0.38).bay).toBe(bay);
    }
    expect(pick(root, 0, 3.71).bay).toBeNull();
    dispose(root);
  });

  it('uses owners on the current floor and adds lines only for overloads that need them', () => {
    const labels = captureLabels();
    const page = ['Reader', 'Writer', 'Reader', 'Cache'].map((owner, i) =>
      ({ ...file.definitions[i]!, owner, name: i === 3 ? 'save' : 'run', line: i + 10 }));
    const root = build(page);
    expect(labels()).toEqual(['Reader.run · L10', 'Writer.run', 'Reader.run · L12', 'save']);
    const single = build([page[0]!]);
    expect(labels().at(-1)).toBe('run');
    dispose(single);
    dispose(root);
  });

  it('distinguishes same-line symbols without owners and keeps their exact clickable IDs', () => {
    const labels = captureLabels();
    const symbols = ['run', 'run', 'run · L9 #1'].map((name, i) =>
      ({ id: 'occurrence-' + i, name, line: 9, kind: 'function' }));
    const root = new T.Group();
    fileHouse(root, file, symbols);
    root.updateMatrixWorld(true);
    expect(labels()).toEqual(['run · L9 #2', 'run · L9 #3', 'run · L9 #1']);
    for (const [i, symbol] of symbols.entries()) {
      expect(pick(root, (i - 1) * 2.16, .249 + 1.39).bay?.userData.definitionId).toBe(symbol.id);
    }
    dispose(root);
  });

  it('checks the final abbreviated text and keeps same-line callback locations on the sign', () => {
    const labels = captureLabels();
    const long = '👩‍💻'.repeat(16);
    const page = ['alpha', 'beta', 'callback', 'callback'].map((name, i) => ({
      ...file.definitions[i]!, owner: '', line: 41,
      kind: i < 2 ? 'function' : 'callback',
      name: i < 2 ? long + name + 'Declaration' : '<callback map #1>',
    }));
    const root = build(page);
    const titles = labels();
    expect(new Set(titles).size).toBe(4);
    for (const title of titles.slice(0, 2)) expect(title).toMatch(/^(?:👩‍💻)+….* · L41 #[12]$/u);
    expect(titles.slice(2)).toEqual(['map #1 · L41 #1', 'map #1 · L41 #2']);
    dispose(root);
  });

  it('builds no geometry or labels for an overflow choice', () => {
    const labels = captureLabels();
    const six = build(file.definitions.slice(0, 6));
    const overflow = build(file.definitions);
    expect(instanceCount(overflow)).toBe(instanceCount(six));
    expect(labels()).not.toContain(file.definitions[6]!.name);
    expect(overflow.children.flatMap(child => child.userData.definitionId ?? [])).toEqual(
      file.definitions.slice(0, 6).map(d => d.id));
    dispose(six);
    dispose(overflow);
  });

  it('shows a non-interactive empty study for an empty selection', () => {
    const labels = captureLabels();
    const root = build([]);
    expect(labels()).toEqual([]);
    root.traverse(part => expect(part.userData.definitionId).toBeUndefined());
    expect(pick(root, 0, 1.4).mesh).toBeUndefined();
    dispose(root);
  });

  it.each([0, 1, 2, 3, 4, 5, 6])('keeps %i choices inside the cutaway and individually reachable', count => {
    const page = file.definitions.slice(file.definitions.length - count);
    const root = build(page);
    const bounds = galleryBounds(root);
    if (!count) { expect(root.getObjectByName('file-declaration')).toBeUndefined(); dispose(root); return; }
    const frame = new T.Box3(new T.Vector3(-3.6, 0, -1.4), new T.Vector3(3.6, 4.6, 1.1));
    expect(frame.containsBox(bounds)).toBe(true);
    expect(bounds.min.y).toBeGreaterThanOrEqual(0);
    const reached = root.children.filter(part => part.userData.definitionId).map(part =>
      pick(root, part.position.x, part.position.y + 0.38).bay?.userData.definitionId);
    expect(reached).toEqual(page.map(d => d.id));
    dispose(root);
  });

  it('releases instance buffers and private materials and maps while keeping shared surfaces and profiles', () => {
    captureLabels();
    const root = build(file.definitions);
    const scene = new T.Scene();
    scene.add(root);
    const owned = new Set<T.InstancedMesh | T.Material | T.Texture>();
    const shared = new Set<T.Material | T.BufferGeometry | T.Texture>();
    root.traverse(part => {
      if (!(part instanceof T.Mesh)) return;
      if (part instanceof T.InstancedMesh) owned.add(part);
      if (part.geometry.userData.shared) shared.add(part.geometry);
      const material = part.material;
      if (sharedSurface(material)) {
        shared.add(material);
        shared.add(material.map);
      } else if (material.map) {
        owned.add(material);
        owned.add(material.map);
      }
    });
    expect([...owned].some(resource => resource instanceof T.CanvasTexture)).toBe(true);
    const released = [...owned].map(resource => vi.spyOn(resource, 'dispose'));
    const retained = [...shared].map(resource => vi.spyOn(resource, 'dispose'));
    onTestFinished(() => { vi.restoreAllMocks(); });
    dispose(root);
    expect(root.parent).toBeNull();
    for (const spy of released) expect(spy).toHaveBeenCalledOnce();
    for (const spy of retained) expect(spy).not.toHaveBeenCalled();
  });
});

it('distinguishes same-named callbacks on the actual frontage by their source lines', () => {
  const labels = captureLabels();
  const page = [29, 46].map((line, i) => ({
    ...file.definitions[i]!, name: '<callback orElseSucceed #1>', kind: 'callback', line,
  }));
  const root = build(page);
  expect(labels()).toEqual(['orElseSucceed #1 · L29', 'orElseSucceed #1 · L46']);
  dispose(root);
});

let ordinal = 0;
const op = (kind: Operation['kind'], text: string, extra: Partial<Operation> = {}): Operation =>
  ({ id: 'op-' + ordinal++, kind, text, line: 1, endLine: 1, ...extra });
const flow = (...operations: Operation[]): Block[] => [{ id: 'b0', operations, exits: [] }];
const member = (name: string, line: number, operations: Operation[], extra: Partial<Definition> = {}): Definition => ({
  id: 'Owner#' + name, name, owner: 'Owner', kind: 'method', line, endLine: line + 9, visibility: 'public',
  exported: false, limitations: [], blocks: flow(...operations), ...extra,
});
const helperCall = op('call', 'this.#helper()', { target: 'Owner##helper', binding: 'resolved' });
const peekCall = op('call', 'this.#peek()', { target: 'Owner##peek', binding: 'candidate' });
const run = member('run', 10, [
  helperCall, peekCall,
  op('call', 'nativeFailure(error)', { binding: 'unresolved', externalModule: './native' }),
  op('call', 'parse(text)', { target: 'elsewhere#parse', binding: 'resolved' }),
  op('call', 'mystery()', { binding: 'unresolved' }),
  op('call', 'this.hidden()', { target: 'Owner#hidden', binding: 'resolved' }),
  op('write', 'this.count = 1', { reference: 'member' }),
  op('read', 'this.#cache', { reference: 'member' }),
  op('read', 'this.#helper', { reference: 'member' }),
  op('read', 'this.#cache.size', { reference: 'member' }),
  op('read', 'local.value', { reference: 'member' }),
  op('loop', 'for (const item of items)'), op('await', 'await reply'),
], { exported: true });
const callback: Definition = {
  id: 'Owner.run#callback', name: '<callback map #1>', owner: 'Owner.run', kind: 'callback', line: 14, endLine: 14,
  exported: false, limitations: [], blocks: flow(op('read', 'this.count', { reference: 'member' })),
};
const classFile: SourceFile = {
  path: 'src/owner.ts', digest: 'digest', status: 'partial', limitations: [],
  diagnostics: [{ line: 24, message: "';' expected.", source: 'TS1005' }],
  definitions: [
    run,
    member('#helper', 20, [op('throw', 'throw failure'), op('read', 'this.count', { reference: 'member' })],
      { visibility: 'private' }),
    member('#peek', 40, [helperCall, op('write', 'this.total = 0', { reference: 'member' })],
      { visibility: 'private', limitations: ['Unsupported syntax.'] }),
    callback,
    member('hidden', 60, []),
  ],
};
const classPage = classFile.definitions.slice(0, 4);

function arrows(root: T.Object3D) {
  let count = 0;
  root.getObjectByName('file-conduits')?.traverse(part => {
    if (part instanceof T.Mesh && part.geometry instanceof T.ConeGeometry) count += part instanceof T.InstancedMesh ? part.count : 1;
  });
  return count;
}

describe('file house evidence', () => {
  it('derives rooms, links, ports and member state only from recorded analysis', () => {
    const evidence = houseEvidence(classFile, classPage);
    expect(evidence.owner).toBe('Owner');
    expect(evidence.total).toBe(5);
    expect(evidence.rooms.map(room => [room.style, room.plate])).toEqual([
      ['routine', 'method · L10'], ['routine', 'private method · L20'], ['routine', 'private method · L40'],
      ['nested', 'callback · in run'],
    ]);
    expect(evidence.rooms.map(({ locked, exported, awaits, loops, throws, diagnostics, bounded }) =>
      ({ locked, exported, awaits, loops, throws, diagnostics, bounded }))).toEqual([
      { locked: false, exported: true, awaits: true, loops: true, throws: false, diagnostics: 0, bounded: false },
      { locked: true, exported: false, awaits: false, loops: false, throws: true, diagnostics: 1, bounded: false },
      { locked: true, exported: false, awaits: false, loops: false, throws: false, diagnostics: 0, bounded: true },
      { locked: false, exported: false, awaits: false, loops: false, throws: false, diagnostics: 0, bounded: false },
    ]);
    // An unresolved call and a call to a declaration on another page draw nothing.
    expect(evidence.links).toEqual([
      { from: 0, to: 1, binding: 'resolved' }, { from: 0, to: 2, binding: 'candidate' },
      { from: 2, to: 1, binding: 'resolved' },
    ]);
    expect(evidence.ports).toEqual([{ label: './native', rooms: [0] }, { label: 'other files', rooms: [0] }]);
    // Methods, deeper paths, other receivers and an unowned callback are not drawers.
    expect(evidence.state).toEqual([
      { owner: 'Owner', name: 'count', written: true, read: true, rooms: [0, 1] },
      { owner: 'Owner', name: '#cache', written: false, read: true, rooms: [0] },
      { owner: 'Owner', name: 'total', written: true, read: false, rooms: [2] },
    ]);
  });

  it('treats directory-only declarations as unknown rather than empty evidence', () => {
    const evidence = houseEvidence({ path: 'src/owner.ts' }, [{ id: 'a', name: 'run', kind: 'function', line: 3 }]);
    expect(evidence).toEqual({
      rooms: [{ id: 'a', style: 'routine', plate: 'function · L3', locked: false, exported: false, awaits: false,
        loops: false, throws: false, diagnostics: 0, bounded: false }],
      owner: undefined, links: [], ports: [], state: [], total: undefined,
    });
  });
});

describe('file house cutaway', () => {
  it('connects page rooms through conduits and keeps every bay reachable', () => {
    const plates = capturePlates();
    const root = build(classPage, classFile);
    expect(plates()).toEqual(expect.arrayContaining([
      'method · L10', 'private method · L20', 'callback · in run',
      'Instance state', 'written · read', 'count', 'read', '#cache', 'written', 'total',
      'Calls out', 'module', './native', 'resolved calls', 'other files',
      'declared in', 'Owner', 'declarations shown', '4 of 5',
    ]));
    expect(arrows(root)).toBe(3);
    const bounds = galleryBounds(root);
    expect(new T.Box3(new T.Vector3(-4.3, 0, -1.4), new T.Vector3(4.3, 4.6, 1.56)).containsBox(bounds)).toBe(true);
    for (const bay of root.children.filter(part => part.userData.definitionId)) {
      const { x, y } = bay.position;
      expect(pick(root, x, y + 1.39).bay).toBe(bay);
      for (const dx of [-0.7, 0, 0.7]) expect(pick(root, x + dx, y + 0.38).bay).toBe(bay);
    }
    dispose(root);
  });

  it('removes a conduit with the call that supported it', () => {
    captureText();
    const without = { ...run, blocks: flow(helperCall) };
    const root = build([without, ...classPage.slice(1)], classFile);
    expect(arrows(root)).toBe(2);
    expect(root.getObjectByName('call-wing')).toBeUndefined();
    expect(root.getObjectByName('state-wing')?.parent).toBe(root);
    dispose(root);
  });

  it('furnishes directory-only rooms without inventing owners, links or counts', () => {
    const plates = capturePlates();
    const root = new T.Group();
    fileHouse(root, { path: 'src/owner.ts' }, [{ id: 'a', name: 'run', kind: 'function', line: 3 }]);
    root.updateMatrixWorld(true);
    expect(plates()).toEqual(['function · L3']);
    expect(arrows(root)).toBe(0);
    expect(root.getObjectByName('state-wing') ?? root.getObjectByName('call-wing')).toBeUndefined();
    expect(pick(root, 0, .249 + 0.38).bay?.userData.definitionId).toBe('a');
    dispose(root);
  });
});

it('puts one directed native call conduit on visible bays without operation data', () => {
  captureText();
  const page = file.definitions.slice(0, 2);
  const from = page[0]!.id, to = page[1]!.id;
  const source: SourceFile = { ...file, status: 'partial', nativeCalls: [
    { source: from, target: to, authority: 'name_resolved' },
    { source: from, target: to, authority: 'syntax_exact' },
    { source: from, target: file.definitions[2]!.id, authority: 'name_resolved' },
  ] };
  expect(houseEvidence(source, page).links).toEqual([{ from: 0, to: 1, binding: 'resolved' }]);
  const root = build(page, source);
  expect(arrows(root)).toBe(1);
  expect(root.getObjectByName('state-wing')).toBeUndefined();
  dispose(root);
});
