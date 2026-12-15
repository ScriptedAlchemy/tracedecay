// @vitest-environment jsdom
import * as T from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RepositoryEntry } from '../model.ts';
import { fileStreet } from '../../../../../scripts/bramblewick-blender/streetPreview.ts';
import { dispose } from './models.ts';
import { sharedSurface } from './surfaces.ts';
import type * as paint from './paint.ts';

vi.mock('./paint.ts', async (importOriginal) => {
  const original = await importOriginal<typeof paint>();
  const gradient = () => ({ addColorStop() {} });
  return {
    ...original,
    paper: (_width: number, _height: number, seed: number) => {
      const texture = new T.Texture();
      return {
        c: {
          save() {}, restore() {}, setTransform() {}, resetTransform() {},
          rect() {}, strokeRect() {}, clip() {}, bezierCurveTo() {}, ellipse() {},
          fillRect() {}, translate() {}, scale() {}, stroke() {},
          beginPath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {}, closePath() {}, fill() {},
          createLinearGradient: gradient, createRadialGradient: gradient,
          measureText(label: string) { return { width: label.length * 16 }; },
          fillText(label: string) { texture.name = label; },
        },
        dab() {},
        wash() { return '#ffffff'; },
        random: original.brush(seed),
        finish() { return texture; },
      };
    },
    leaves: () => new T.Texture(),
    skyline: () => new T.Texture(),
  };
});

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
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('Path2D', class { moveTo() {} lineTo() {} bezierCurveTo() {} quadraticCurveTo() {} closePath() {} });
  return disconnect;
}

function ownedTextures(root: T.Object3D) {
  const maps = new Set<T.Texture>();
  root.traverse((part) => {
    if (!(part instanceof T.Mesh) || Array.isArray(part.material) ||
      sharedSurface(part.material) || part.material.userData.shared === true) return;
    if (part.material.map instanceof T.Texture) maps.add(part.material.map);
  });
  return [...maps];
}

function geometry(root: T.Object3D) {
  const bounds = new T.Box3().setFromObject(root, true);
  return bounds.getSize(new T.Vector3()).toArray();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('repository village geometry', () => {
  it('builds individually marked files and folders with stable geometry and changed flags', () => {
    canvasEnvironment();
    const workshop = {
      path: 'dashboard/src/workspaces/agents/squad/village/coastalScene.ts',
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

    const markers = ownedTextures(town).map((map) => map.name).filter(Boolean);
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
});
