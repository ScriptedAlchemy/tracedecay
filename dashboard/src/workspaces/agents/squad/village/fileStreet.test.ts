// @vitest-environment jsdom
import * as T from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RepositoryEntry } from '../model.ts';
import type { Plot } from './Repository.tsx';
import { estate } from './estate.ts';
import { fileStreet } from './fileStreet.ts';
import { dispose } from './models.ts';
import type * as paint from './paint.ts';

vi.mock('three', async (importOriginal) => ({
  ...(await importOriginal<typeof T>()),
  WebGLRenderer: vi.fn(class {
    render = vi.fn<T.WebGLRenderer['render']>((scene, camera) => {
      scene.updateMatrixWorld();
      camera.updateMatrixWorld();
    });
    shadowMap = { enabled: false, autoUpdate: true, needsUpdate: false };
    setPixelRatio = vi.fn();
    setSize = vi.fn();
    dispose = vi.fn();
  }),
}));

vi.mock('./paint.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof paint>()),
  paper: () => {
    const texture = new T.Texture();
    return {
      c: {
        fillRect() {}, translate() {}, scale() {}, stroke() {},
        fillText(label: string) { texture.name = label; },
      },
      dab() {},
      wash() { return '#ffffff'; },
      finish() { return texture; },
    };
  },
  leaves: () => new T.Texture(),
  shingles: () => new T.Texture(),
}));

const folder = (path: string, extension: string, files: number, changed = 0): RepositoryEntry => ({
  path, extension, files, changed, folder: true,
});

const districts = [
  folder('crates', '.rs', 4142),
  folder('dashboard', '.ts', 711),
  folder('mockups', '.png', 366),
  folder('benchmark_data', '.rs', 360),
  folder('tests', '.rs', 190),
  folder('plugin', '.js', 183),
];

function canvasEnvironment() {
  const disconnect = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect = disconnect; });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('Path2D', class { moveTo() {} bezierCurveTo() {} quadraticCurveTo() {} });
  return disconnect;
}

function textures(root: T.Object3D) {
  const maps = new Set<T.Texture>();
  root.traverse((part) => {
    if (part instanceof T.Mesh && part.material.map instanceof T.Texture) maps.add(part.material.map);
  });
  return [...maps];
}

function geometry(root: T.Object3D) {
  const bounds = new T.Box3().setFromObject(root, true);
  return bounds.getSize(new T.Vector3()).toArray();
}

function onInstanceDisposal(root: T.Object3D) {
  const draws: ReturnType<typeof vi.fn>[] = [];
  root.traverse((part) => {
    if (!(part instanceof T.InstancedMesh)) return;
    const release = vi.fn();
    part.addEventListener('dispose', release);
    draws.push(release);
  });
  expect(draws.length).toBeGreaterThan(0);
  return draws;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('repository village geometry', () => {
  it('builds individually marked files and folders with stable geometry and changed flags', () => {
    canvasEnvironment();
    const workshop = {
      path: 'dashboard/src/workspaces/agents/squad/village/estate.ts',
      extension: '.ts', folder: false, files: 1, changed: 0,
    };
    const entries = [workshop, ...districts.slice(0, 3)];
    const town = new T.Group();
    const sites = fileStreet(town, entries, 42, 28, 42);
    const prior = new Map(sites.map(({ entry, slot }) => [entry.path, slot]));
    const retained = [...entries.slice(0, 3)].reverse();
    const next = new T.Group();
    const changed = { ...workshop, changed: 1 };
    const moved = fileStreet(next, [districts[4]!, ...retained], 42, 28, 42, prior);

    for (const entry of retained) {
      const a = sites.find((site) => site.entry.path === entry.path)!;
      const b = moved.find((site) => site.entry.path === entry.path)!;
      const before = town.getObjectByName(entry.path)!;
      const after = next.getObjectByName(entry.path)!;
      expect([b.x, b.z, b.size]).toEqual([a.x, a.z, a.size]);
      expect(after.position.toArray()).toEqual(before.position.toArray());
      expect(geometry(after)).toEqual(geometry(before));
    }

    const markers = textures(town).map((map) => map.name).filter(Boolean);
    expect(markers).toEqual(['TS', 'CODE', 'CODE', 'ART']);
    const edited = new T.Group();
    fileStreet(edited, [changed], 42, 28, 42, prior);
    expect(edited.getObjectByName(workshop.path)!.scale.toArray())
      .toEqual(town.getObjectByName(workshop.path)!.scale.toArray());
    let flags = 0;
    edited.getObjectByName(workshop.path)!.traverse((part) => { flags += Number(part.userData.tint === '#ffcd47'); });
    expect(flags).toBe(1);
    for (const street of [town, next, edited]) dispose(street);
  });

  it.each([false, true])('aligns selection and reclaims the rendered scene on repaint and close (overview %s)', (overview) => {
    const disconnect = canvasEnvironment();
    const map = document.createElement('div');
    const canvas = map.appendChild(document.createElement('canvas'));
    Object.defineProperties(canvas, { clientWidth: { value: 510 }, clientHeight: { value: 500 } });
    const graphics = estate(canvas, 42);
    const renderer = vi.mocked(T.WebGLRenderer).mock.results[0]!.value;
    const rendered = vi.mocked(renderer.render).mock;
    function paintEntries(entries: readonly RepositoryEntry[]) {
      const plots: Plot[] = entries.map((entry) => ({ key: entry.path, label: entry.path, entry, level: 0 }));
      map.replaceChildren(canvas, ...plots.map(({ key }, index) => {
        const button = document.createElement('button');
        button.dataset.plot = String(index);
        button.textContent = key;
        return button;
      }));
      graphics.paint(plots, overview);
      const [scene, camera] = rendered.lastCall!;
      const positions = new Map([...map.querySelectorAll('button')].map((button) => {
        const path = button.textContent!;
        const site = scene.getObjectByName(path)!;
        const foundation = site.getWorldPosition(new T.Vector3());
        if (overview) expect(foundation.y).toBeGreaterThan(0);
        const { x, y } = foundation.project(camera);
        const sign = ['--plot-x', '--plot-y'].map((key) => parseFloat(button.style.getPropertyValue(key)));
        expect(sign[0]).toBeCloseTo((1 + x) * 50);
        expect(sign[1]).toBeCloseTo((1 - y) * 50);
        if (!overview) {
          for (const percent of sign) {
            expect(percent).toBeGreaterThanOrEqual(24);
            expect(percent).toBeLessThanOrEqual(76);
          }
        }
        return [path, sign] as const;
      }));
      return { scene, positions };
    }

    const entries = districts.slice(0, overview ? 6 : 4);
    const a = paintEntries(entries);
    const oldTown = a.scene.children.at(-1)!;
    const oldDraws = onInstanceDisposal(oldTown);
    const oldMaps = textures(oldTown).map((map) => {
      const released = vi.fn();
      map.addEventListener('dispose', released);
      return released;
    });
    expect(oldMaps.length).toBeGreaterThanOrEqual(entries.length + 1);
    const retained = entries.slice(1).reverse();
    const b = paintEntries([folder('docs', '.md', 147), ...retained]);
    expect(oldTown.parent).toBeNull();
    expect(oldMaps.every((release) => release.mock.calls.length === 1)).toBe(true);
    expect(oldDraws.every((release) => release.mock.calls.length === 1)).toBe(true);
    for (const { path } of retained) expect(b.positions.get(path)).toEqual(a.positions.get(path));

    const target = retained[0]!.path;
    expect(renderer.shadowMap.needsUpdate).toBe(true);
    renderer.shadowMap.needsUpdate = false;
    graphics.focus(target);
    expect(renderer.shadowMap.autoUpdate).toBe(false);
    expect(renderer.shadowMap.needsUpdate).toBe(false);
    const [scene, camera] = rendered.lastCall!;
    const spot = scene.getObjectByName(target)!.getWorldPosition(new T.Vector3()).project(camera);
    expect(spot.x).toBeCloseTo(0);
    expect(Math.abs(spot.y)).toBeLessThan(0.4);
    const beforeTurn = camera.position.clone();
    const lot = scene.getObjectByName(target)!;
    graphics.turn(1);
    expect(camera.position.distanceTo(beforeTurn)).toBeGreaterThan(1);
    expect(lot.getWorldPosition(new T.Vector3()).project(camera).x).toBeCloseTo(0);
    graphics.turn(-1);
    expect(camera.position.distanceTo(beforeTurn)).toBeLessThan(1e-6);
    expect(renderer.shadowMap.needsUpdate).toBe(false);
    const newDraws = onInstanceDisposal(b.scene.children.at(-1)!);
    graphics.close();
    expect(newDraws.every((release) => release.mock.calls.length === 1)).toBe(true);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(renderer.dispose).toHaveBeenCalledOnce();
  });
});
