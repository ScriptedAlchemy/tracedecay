import * as T from 'three';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { fileHouse } from './fileHouse.ts';
import { dispose } from './models.ts';
import type { Definition, SourceFile } from './program.ts';
import { sharedSurface } from './surfaces.ts';

const file: SourceFile = {
  path: 'src/受付/台帳.ts', digest: 'digest', status: 'analyzed', limitations: [], diagnostics: [],
  definitions: Array.from({ length: 9 }, (_, i): Definition => ({
    id: 'src/受付/台帳.ts#' + (100 + i * 13) + ':4', line: 100 + i * 13, endLine: 104 + i * 13,
    name: i < 2 ? '追加' : 'reserve' + i, owner: 'Ledger' + i, kind: 'method',
    exported: false, limitations: [], blocks: [],
  })),
};

function build(page: readonly Definition[]) {
  const parent = new T.Group();
  fileHouse(parent, file, page);
  parent.updateMatrixWorld(true);
  return parent;
}

function captureLabels() {
  const fillText = vi.fn();
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => ({ fillText }) }) });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  return () => fillText.mock.calls.map(([text]) => text);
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
    expect(labels()).toEqual(['台帳.ts', 'Ledger1.追加', 'Ledger0.追加', ...page.slice(2).map(d => d.name)]);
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
    expect(labels()).toEqual(['台帳.ts', 'Reader.run · L10', 'Writer.run', 'Reader.run · L12', 'save']);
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
    expect(labels()).toEqual(['台帳.ts', 'run · L9 #2', 'run · L9 #3', 'run · L9 #1']);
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
    const titles = labels().slice(1);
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
    expect(labels()).toEqual(['台帳.ts']);
    root.traverse(part => expect(part.userData.definitionId).toBeUndefined());
    expect(pick(root, 0, 1.4).mesh).toBeUndefined();
    dispose(root);
  });

  it.each([0, 1, 2, 3, 4, 5, 6])('keeps %i choices inside the cutaway and individually reachable', count => {
    const page = file.definitions.slice(file.definitions.length - count);
    const root = build(page);
    const bounds = new T.Box3().setFromObject(root);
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
  expect(labels().slice(1)).toEqual(['orElseSucceed #1 · L29', 'orElseSucceed #1 · L46']);
  dispose(root);
});
