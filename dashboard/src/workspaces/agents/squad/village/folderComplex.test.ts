// @vitest-environment jsdom
import * as T from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RepositoryEntry } from '../model.ts';
import { folderLandmark } from './estateLayout.ts';
import { fileStreet } from '../../../../../scripts/bramblewick-blender/streetPreview.ts';
import { flag, folderBuilding } from './fileStreet.ts';
import { FLOOR } from './folderComplex.ts';
import { batch, dispose } from './models.ts';
import type * as paint from './paint.ts';
import { WALK_EYE_HEIGHT, walkingObstacles } from './walking.ts';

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
      finish: () => texture,
    };
  },
  leaves: () => new T.Texture(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const folder = (path: string, extension: string, files: number, changed = 0): RepositoryEntry => ({
  path, extension, files, changed, folder: true,
});

// Every role, and every workshop style a source folder can take.
const kinds = [
  ['crates/api', '.rs'], ['dashboard/web', '.tsx'], ['server/api', '.ts'], ['packages/notes', '.md'],
  ['packages/toolbox', '.zzz'], ['tests', '.rs'], ['docs', '.md'], ['config', '.toml'],
  ['mockups', '.png'], ['generated', '.rs'],
] as const;
const populations = [0, 1, 4, 5, 24, 25, 99, 100, 190, 399, 400, 730, 1999, 2000, 4146, 20_000, 10 ** 9];
const structures = ['centre', 'annex', 'tower', 'wing', 'terrace', 'podium'] as const;
type Structure = (typeof structures)[number];

function points(root: T.Object3D, visit: (point: T.Vector3) => void) {
  root.updateWorldMatrix(true, true);
  const point = new T.Vector3(),
    instance = new T.Matrix4();
  root.traverse((part) => {
    if (!(part instanceof T.Mesh)) return;
    const position = part.geometry.getAttribute('position');
    const copies = part instanceof T.InstancedMesh ? part.count : 1;
    for (let i = 0; i < copies; i++) {
      if (part instanceof T.InstancedMesh) part.getMatrixAt(i, instance);
      for (let j = 0; j < position.count; j++) {
        point.fromBufferAttribute(position, j);
        if (part instanceof T.InstancedMesh) point.applyMatrix4(instance);
        visit(point.applyMatrix4(part.matrixWorld));
      }
    }
  });
}

// Lots are measured in chart units, scaled exactly as estate.ts scales an overview marker.
// Only the named structures and the plaque count, not the ground they stand on.
function survey(entry: RepositoryEntry, stamp = 42) {
  const landmark = folderLandmark(entry);
  const lot = new T.Group();
  lot.scale.setScalar(landmark.scale);
  folderBuilding(lot, landmark, stamp);
  let reach = 0,
    top = 0,
    bottom = Infinity;
  const counts = Object.fromEntries(structures.map((name) => [name, 0])) as Record<Structure, number>;
  for (const part of lot.children) {
    if (part.name in counts) counts[part.name as Structure]++;
    else if (part.name !== 'plaque') continue;
    points(part, (point) => {
      reach = Math.max(reach, Math.hypot(point.x, point.z));
      top = Math.max(top, point.y);
      bottom = Math.min(bottom, point.y);
    });
  }
  return { landmark, lot, reach, top, bottom, counts };
}

function fingerprint(root: T.Object3D) {
  let sum = 0,
    count = 0;
  points(root, ({ x, y, z }) => {
    sum += x * 1.3 + y * 2.9 + z * 4.7;
    count++;
  });
  return [count, sum.toFixed(6)];
}

describe('folder architecture', () => {
  it('keeps the rendered lot and its collision boxes inside the reserved footprint', () => {
    for (const files of [1, 5, 25, 100, 400, 4146]) {
      const entry = files < 100 ? folder('src', '.ts', files) : folder('generated', '.rs', files);
      const { lot, landmark } = survey(entry);
      const limit = landmark.plan.footprint * landmark.scale;
      const corner = new T.Vector3();
      let reach = 0;
      for (const { shape } of walkingObstacles(lot)) {
        for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) {
          corner.set(x, y, z).multiply(shape.halfSize).applyMatrix3(shape.rotation).add(shape.center);
          reach = Math.max(reach, Math.hypot(corner.x, corner.z));
        }
      }
      expect(reach, landmark.plan.tier).toBeGreaterThan(0);
      expect(reach, landmark.plan.tier).toBeLessThanOrEqual(limit);
      batch(lot);
      let rendered = 0;
      points(lot, ({ x, z }) => { rendered = Math.max(rendered, Math.hypot(x, z)); });
      expect(rendered, landmark.plan.tier).toBeGreaterThan(0);
      expect(rendered, landmark.plan.tier).toBeLessThanOrEqual(limit);
      dispose(lot);
    }
  });

  it('exposes each half-terrace step from the garden path up to the podium door', () => {
    const lot = new T.Group();
    folderBuilding(lot, folderLandmark(folder('src', '.ts', 4146)), 42);
    batch(lot);
    lot.updateMatrixWorld();
    const ray = new T.Raycaster(new T.Vector3(), new T.Vector3(0, -1, 0));
    const heights = new Set<number>();
    for (let i = 0; i <= 20; i++) {
      ray.ray.origin.set(0, 0.56, 1.97 - i * 0.02);
      const hit = ray.intersectObject(lot)[0]!;
      heights.add(Math.round(hit.point.y * 100));
    }
    expect([...heights]).toEqual([10, 21, 32, 43, 54]);
    dispose(lot);
  });

  it.each([400, 2000])('shows the ground-floor podium door over the steps from the gate at %i files', (files) => {
    const { lot, landmark: { scale } } = survey(folder('src', '.ts', files));
    lot.updateMatrixWorld(true);
    const door = lot.getObjectByName('podium')!.getObjectByName('street-entrance')!;
    expect(door).toBeInstanceOf(T.Mesh);
    const panel = new T.Box3().setFromObject(door);
    const center = panel.getCenter(new T.Vector3());
    expect(panel.min.y / scale).toBeCloseTo(0.54);
    expect(center.x).toBeCloseTo(0);
    expect(center.z).toBeGreaterThan(0);
    // The lane arrival is in chart units. The path between the lantern piers scales with the lot.
    for (const eye of [
      new T.Vector3(0, WALK_EYE_HEIGHT, 3.9),
      new T.Vector3(0, WALK_EYE_HEIGHT + 0.1 * scale, 2.62 * scale),
    ]) {
      const ray = new T.Raycaster(eye, center.clone().sub(eye).normalize());
      const [hit] = ray.intersectObject(lot);
      expect(hit?.object.id, `from z=${eye.z}, first hit at ${hit?.point.toArray()}`).toBe(door.id);
    }
    dispose(lot);
  });

  it.each(kinds)('keeps %s (%s) bounded while its footprint, skyline and structures grow with tracked files', (path, extension) => {
    let prior: ReturnType<typeof survey> | undefined;
    for (const files of populations) {
      const next = survey(folder(path, extension, files));
      const label = path + ' ' + files;
      expect(next.reach, label).toBeLessThanOrEqual(3.45);
      expect(next.top, label).toBeLessThanOrEqual(6.2);
      expect(next.bottom, label).toBeGreaterThanOrEqual(-0.11);
      if (prior) {
        expect(next.reach, label).toBeGreaterThanOrEqual(prior.reach - 1e-9);
        expect(next.top, label).toBeGreaterThanOrEqual(prior.top - 1e-9);
        for (const name of structures)
          expect(next.counts[name], label + ' ' + name).toBeGreaterThanOrEqual(prior.counts[name]);
        dispose(prior.lot);
      }
      prior = next;
    }
    dispose(prior!.lot);
  });

  it('separates a workshop, a terraced complex, a quarter and a metropolis', () => {
    const lots = [3, 190, 730, 4146].map((files) => survey(folder('crates', '.rs', files)));
    const [shed, complex, quarter, metropolis] = lots;
    expect(lots.map(({ landmark }) => landmark.plan.tier)).toEqual(['shed', 'complex', 'quarter', 'metropolis']);
    expect(lots.map(({ counts }) => [counts.tower, counts.wing, counts.podium]))
      .toEqual([[0, 0, 0], [1, 0, 0], [2, 1, 1], [4, 2, 2]]);
    expect(complex!.top - shed!.top).toBeGreaterThan(0.5);
    expect(quarter!.top - complex!.top).toBeGreaterThan(0.5);
    expect(metropolis!.top - quarter!.top).toBeGreaterThan(0.5);
    expect(metropolis!.top).toBeLessThan(6.2);
    for (const { lot } of lots) dispose(lot);
  });

  it('keeps a major forge taller than a neighbouring observatory complex', () => {
    const forge = survey(folder('generated', '.rs', 4146));
    const observatory = survey(folder('tests', '.rs', 190));
    expect(forge.top - observatory.top).toBeGreaterThan(0.5);
    dispose(forge.lot);
    dispose(observatory.lot);
  });

  it('keeps single-file and tiny folders as one workshop', () => {
    for (const [path, extension] of kinds) {
      for (const files of [0, 1, 4]) {
        const { lot, counts } = survey(folder(path, extension, files));
        expect(counts).toEqual({ centre: 1, annex: 0, tower: 0, wing: 0, terrace: 0, podium: 0 });
        expect(lot.getObjectByName('centre')!.children).toHaveLength(1);
        dispose(lot);
      }
    }
  });

  it('keeps the widest change flag inside the close view throughout an orbit', () => {
    const lot = new T.Group();
    flag(lot, 15);
    let reach = 0;
    points(lot, ({ x, z }) => { reach = Math.max(reach, Math.hypot(x, z)); });
    expect(reach).toBeGreaterThan(0);
    expect(reach).toBeLessThan(7.7 / 2);
    dispose(lot);
  });

  it('builds identical architecture whatever the folder’s change status', () => {
    for (const files of [3, 190, 4146]) {
      const clean = survey(folder('dashboard/web', '.tsx', files));
      const edited = survey(folder('dashboard/web', '.tsx', files, 95));
      expect(edited.landmark).toEqual(clean.landmark);
      expect(fingerprint(edited.lot)).toEqual(fingerprint(clean.lot));
      dispose(clean.lot);
      dispose(edited.lot);
    }
  });

  it('stands every structure on the ground or on the level beneath it', () => {
    const pad = 0.1,
      terrace = 0.22;
    for (const [path, extension] of kinds) {
      for (const files of [3, 60, 190, 730, 4146]) {
        const landmark = folderLandmark(folder(path, extension, files));
        const lot = new T.Group();
        folderBuilding(lot, landmark, 42);
        const { terraces, podium } = landmark.plan;
        let terraceLevel = 0,
          podiumLevel = 0;
        for (const part of lot.children) {
          if (!structures.includes(part.name as Structure)) continue;
          let low = Infinity;
          points(part, ({ y }) => { low = Math.min(low, y); });
          const label = path + ' ' + files + ' ' + part.name;
          if (part.name === 'terrace' || part.name === 'podium' || part.name === 'centre') {
            const floor = part.name === 'terrace' ? pad + terrace * terraceLevel++
              : part.name === 'podium' ? pad + terrace * terraces + FLOOR * podiumLevel++
              : pad + terrace * terraces + FLOOR * podium;
            expect(low, label).toBeGreaterThanOrEqual(floor - 0.02);
            expect(low, label).toBeLessThanOrEqual(floor + 0.03);
          } else {
            // Outbuildings, towers and wings stand on the grounds, on foundations down to the soil.
            expect(low, label).toBeGreaterThanOrEqual(-0.02);
            expect(low, label).toBeLessThanOrEqual(pad + 0.03);
          }
        }
        dispose(lot);
      }
    }
  });

  it('batches a metropolis into a bounded number of draws', () => {
    for (const [path, extension] of kinds) {
      const lot = new T.Group();
      folderBuilding(lot, folderLandmark(folder(path, extension, 4146)), 42);
      batch(lot);
      let draws = 0;
      lot.traverse((part) => { draws += Number(part instanceof T.Mesh); });
      expect(draws, path).toBeLessThanOrEqual(24);
      dispose(lot);
    }
  });

  it('keeps the central garden gate open through eye and head height', () => {
    for (const [path, extension] of kinds) {
      for (const files of [3, 60, 190, 730, 4146]) {
        const landmark = folderLandmark(folder(path, extension, files));
        const lot = new T.Group();
        lot.scale.setScalar(landmark.scale);
        folderBuilding(lot, landmark, 42);
        const blocked: string[] = [];
        points(lot, ({ x, y, z }) => {
          const along = z / landmark.scale;
          if (Math.abs(x) < 0.22 && y > 0.16 && y < 1.46 * landmark.scale && along > 1.95 && along < 2.75)
            blocked.push([x, y, along].map((n) => n.toFixed(2)).join());
        });
        expect(blocked, path + ' ' + files).toEqual([]);
        dispose(lot);
      }
    }
  });

  it('fronts a podium roof with a balustrade and corner pedestals clear of the centre building', () => {
    const boxes = (root: T.Object3D, keep: (box: T.Box3) => boolean) => {
      const found: T.Box3[] = [];
      root.traverse((part) => {
        if (!(part instanceof T.Mesh)) return;
        const bounds = new T.Box3().setFromObject(part).expandByScalar(-0.004);
        if (keep(bounds)) found.push(bounds);
      });
      return found;
    };
    for (const [path, extension] of kinds) {
      for (const files of [730, 4146]) {
        const landmark = folderLandmark(folder(path, extension, files));
        const lot = new T.Group();
        folderBuilding(lot, landmark, 42);
        lot.updateWorldMatrix(true, true);
        const roof = 0.1 + 0.22 * landmark.plan.terraces + FLOOR * landmark.plan.podium;
        const deck = new T.Box3();
        const parapet: T.Box3[] = [];
        for (const storey of lot.children.filter((part) => part.name === 'podium')) {
          deck.union(new T.Box3().setFromObject(storey));
          parapet.push(...boxes(storey, (b) => b.min.y > roof - 0.01));
        }
        const label = path + ' ' + files;
        const front = parapet.filter((b) => b.max.y > roof + 0.14 && b.max.z > deck.max.z - 0.3);
        expect(front.some((b) => b.max.x < -0.5), label).toBe(true);
        expect(front.some((b) => b.min.x > 0.5), label).toBe(true);
        const centre = boxes(lot.getObjectByName('centre')!, () => true);
        for (const part of parapet) expect(centre.some((b) => b.intersectsBox(part)), label).toBe(false);
        dispose(lot);
      }
    }
  });

  it('clears street trees from a large complex but keeps every garden tree around a file', () => {
    vi.stubGlobal('Path2D', class { moveTo() {} bezierCurveTo() {} quadraticCurveTo() {} });
    const workshop: RepositoryEntry = {
      path: 'crates/api/src/lib.rs', extension: '.rs', folder: false, files: 1, changed: 0,
    };
    const city = folder('crates', '.rs', 4146);
    const town = new T.Group();
    fileStreet(town, [workshop, city], 42, 28, 42);
    town.updateWorldMatrix(true, true);
    const trunks = (name: string) => {
      const lot = town.getObjectByName(name)!;
      const inverse = lot.matrixWorld.clone().invert();
      const found: T.Vector3[] = [];
      lot.traverse((part) => {
        // Count each planted tree once, independently of its bark-coloured
        // roots and branches. The semantic group shares the tree's ground anchor.
        if (part.name === 'trunk-and-branches') found.push(part.getWorldPosition(new T.Vector3()).applyMatrix4(inverse));
      });
      return found;
    };
    expect(trunks(workshop.path)).toHaveLength(6);
    const landmark = folderLandmark(city);
    const clear = landmark.plan.footprint * landmark.scale + 0.45;
    const kept = trunks(city.path);
    expect(kept.length).toBeLessThan(6);
    for (const { x, z } of kept) expect(Math.hypot(x, z)).toBeGreaterThanOrEqual(clear);
    dispose(town);
  });
});
