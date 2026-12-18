import * as T from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HomeStyle } from './architecture.ts';
import { lots, stream } from './geography.ts';
import { landmark, landscape } from './landscape.ts';
import { batch, dispose, v } from './models.ts';
import * as paint from './paint.ts';
import { bridges, planting, valley } from './valley.ts';

// The canvas only colours the ground. Geometry and placement need no pixels.
vi.mock('./paint.ts', async (importOriginal) => {
  const real = await importOriginal<typeof paint>();
  const context = new Proxy({}, { get: () => () => undefined, set: () => true });
  return {
    ...real,
    leaves: vi.fn(() => new T.Texture()),
    paper: vi.fn((_width: number, _height: number, seed: number) => ({
      c: context,
      dab: () => undefined,
      wash: () => '#000000',
      random: real.brush(seed),
      finish: () => new T.Texture(),
    })),
  };
});

const styles: HomeStyle[] = ['glasshouse', 'mill', 'observatory', 'library', 'forge', 'cottage'];
type Part = T.Mesh<T.BufferGeometry, T.Material>;

function build(style: HomeStyle, seed: number) {
  const marker = new T.Group();
  landmark(marker, style, seed);
  marker.updateWorldMatrix(true, true);
  const parts: Part[] = [];
  marker.traverse((part) => {
    if (part instanceof T.Mesh) parts.push(part);
  });
  return { marker, parts };
}

function corners(part: Part) {
  const at = part.geometry.getAttribute('position');
  return Array.from({ length: at.count }, (_, i) =>
    v().fromBufferAttribute(at, i).applyMatrix4(part.matrixWorld),
  );
}

// The outline a street shows from the front, in cells a fifth of a unit across.
function silhouette(parts: Part[]) {
  const ray = new T.Raycaster();
  const cells: boolean[] = [];
  for (let y = 0.3; y < 6; y += 0.2)
    for (let x = -3.3; x <= 3.3; x += 0.2) {
      ray.set(v(x, y, 9), v(0, 0, -1));
      cells.push(ray.intersectObjects(parts, false).length > 0);
    }
  return cells;
}

afterEach(() => vi.unstubAllGlobals());

describe('landmark', () => {
  it.each(styles)('keeps a %s within its island and under its signals', (style) => {
    for (const seed of [4, 7, 12, 31]) {
      const { parts } = build(style, seed);
      let top = 0;
      for (const part of parts)
        for (const p of corners(part)) {
          expect(Math.hypot(p.x, p.z), part.geometry.type).toBeLessThanOrEqual(3.3);
          // Stones and tufts bed a little way into the ground. Nothing hangs beneath an island.
          expect(p.y, part.geometry.type).toBeGreaterThanOrEqual(-0.15);
          top = Math.max(top, p.y);
        }
      // Tall enough to find from across the valley, and no taller than the first landmarks were.
      expect(top).toBeGreaterThan(4.6);
      expect(top).toBeLessThan(5.95);
    }
  });

  it.each(styles)('sets a %s on the ground it is given, with no platform beneath it', (style) => {
    for (const seed of [4, 7]) {
      const { parts } = build(style, seed);
      for (const part of parts) {
        const box = new T.Box3().expandByObject(part, true);
        const size = box.getSize(v());
        // A wide, flat slab at the ground would lift the landmark off its island like a counter.
        const slab = box.min.y < 0.2 && size.y < 0.5 && Math.max(size.x, size.z) > 4.3;
        expect(slab, `${part.geometry.type} ${size.toArray().map((n) => n.toFixed(2))}`).toBe(false);
      }
      // What grows and lies around the door reaches past the walls and breaks up the edge.
      const low = parts.filter((part) => new T.Box3().expandByObject(part, true).max.y < 0.5);
      const reach = low.map((part) => Math.hypot(part.getWorldPosition(v()).x, part.getWorldPosition(v()).z));
      expect(low.length).toBeGreaterThanOrEqual(4);
      expect(Math.max(...reach)).toBeGreaterThan(2.3);
      const step = low.filter((part) => Math.abs(part.position.x) < 0.3 && part.position.z > 2.2);
      expect(step.length).toBe(3);
    }
  });

  it('gives all six styles a silhouette of their own', () => {
    // With and without the fir that an odd seed plants behind the building.
    for (const seed of [4, 7]) {
      const outlines = styles.map((style) => silhouette(build(style, seed).parts));
      for (let a = 0; a < styles.length; a++)
        for (let b = a + 1; b < styles.length; b++) {
          let either = 0,
            differ = 0;
          outlines[a]!.forEach((cell, i) => {
            if (cell || outlines[b]![i]) either++;
            if (cell !== outlines[b]![i]) differ++;
          });
          expect(differ / either, `${styles[a]} against ${styles[b]}`).toBeGreaterThan(0.15);
        }
    }
    // The seed changes the dressing and never the building.
    const walls = (seed: number) =>
      build('mill', seed)
        .parts.filter((part) => new T.Box3().expandByObject(part, true).max.y > 3)
        .map((part) => part.matrixWorld.elements.join());
    expect(walls(4)).toEqual(walls(12));
    expect(walls(4).length).toBeGreaterThan(8);
  });

  it('keeps the fir behind a landmark clear of its roof, eaves and outbuildings', () => {
    const local = v();
    for (const style of styles) {
      for (const seed of [7, 41, 1001]) {
        const { marker, parts } = build(style, seed);
        const crowns = parts.filter((part) => ['#2f6b4d', '#43834e'].includes(part.userData.tint));
        expect(crowns, style).toHaveLength(style === 'glasshouse' || style === 'cottage' ? 0 : 2);
        if (!crowns.length) { dispose(marker); continue; }
        const { x, z } = crowns[0]!.position;
        const pierced: string[] = [];
        for (const part of parts) {
          const at = part.position;
          if (Math.hypot(at.x - x, at.z - z) < 0.01 || (Math.hypot(at.x, at.z) > 2.2 && at.y < 0.8)) continue;
          for (const point of corners(part)) {
            for (const crown of crowns) {
              local.copy(point).applyMatrix4(crown.matrixWorld.clone().invert());
              if (Math.abs(local.y) <= 0.5 && Math.hypot(local.x, local.z) < 0.5 - local.y)
                pierced.push(`${part.userData.tint} at ${point.toArray().map((n) => n.toFixed(2))}`);
            }
          }
        }
        expect(pierced, `${style} ${seed}`).toEqual([]);
        dispose(marker);
      }
    }
  });

  it('draws a whole street of landmarks with a handful of shared shapes', () => {
    const distant = new T.Group();
    let parts = 0;
    for (let i = 0; i < 13; i++) {
      const marker = new T.Group();
      marker.position.set(i * 9, 0, 0);
      distant.add(marker);
      landmark(marker, styles[i % 6]!, i + 3);
      parts += build(styles[i % 6]!, i + 3).parts.length;
    }
    batch(distant);
    expect(parts / 13).toBeLessThan(90);
    const draws = distant.children.filter((child) => child instanceof T.InstancedMesh);
    // One draw for each shared shape in each of the two shared paints, however many streets there are.
    expect(draws.length).toBeLessThanOrEqual(12);
    expect(draws.reduce((sum, draw) => sum + (draw as T.InstancedMesh).count, 0)).toBe(parts);
    expect(new Set(draws.map((draw) => (draw as T.InstancedMesh).material)).size).toBeLessThanOrEqual(2);
  });
});

describe('landscape', () => {
  it('renders the agent hub without painted inter-building paths or preset bridges', () => {
    const curves = vi.fn();
    vi.stubGlobal('Path2D', class {
      moveTo() {}
      lineTo() {}
      bezierCurveTo = curves;
      quadraticCurveTo = curves;
    });
    const centers = lots(2), before = centers.map(center => center.toArray());
    const scenery = landscape(centers, 9);
    expect(scenery.name).toBe('agent-hub-garden');
    expect(scenery.getObjectByName('bridge')).toBeUndefined();
    expect(curves).not.toHaveBeenCalled();
    expect(centers.map(center => center.toArray())).toEqual(before);
    dispose(scenery);
  });

  it.each([[2, 'oak'], [4, 'fir'], [3, 'willow']] as const)(
    'places the project’s native trees on existing hub plantings for seed %i (%s)', (seed, species) => {
      vi.stubGlobal('Path2D', class {
        moveTo() {}
        lineTo() {}
        bezierCurveTo() {}
        quadraticCurveTo() {}
      });
      const centers = lots(4);
      const vale = valley(centers, seed, 'agent-hub');
      const { plants } = planting(vale, centers, seed);
      const scenery = landscape(centers, seed);
      const trees = scenery.getObjectsByProperty('name', species);
      expect(trees.length).toBeGreaterThan(0);
      for (const tree of trees) {
        const plant = plants.find(p => p.x === tree.position.x && p.z === tree.position.z);
        expect(plant?.form).toBe('native');
        expect(tree.position.y).toBeCloseTo(plant!.y - 0.1 * plant!.scale);
        expect(tree.scale.y * 3.72).toBeLessThanOrEqual(3 * plant!.scale);
      }
      const draws = scenery.children.filter(child => child instanceof T.InstancedMesh);
      expect(draws.length).toBeLessThanOrEqual(18);
      expect(draws.reduce((sum, draw) => sum + draw.count, 0)).toBeLessThan(9000);
      dispose(scenery);
      vale.surface.dispose();
    },
  );

  it('builds the valley once, in a few batched draws, and schedules nothing', () => {
    const timers = {
      requestAnimationFrame: vi.fn(),
      setInterval: vi.fn(),
      setTimeout: vi.fn(),
    };
    for (const [name, spy] of Object.entries(timers)) vi.stubGlobal(name, spy);
    vi.stubGlobal('Path2D', class {
      moveTo() {}
      lineTo() {}
      bezierCurveTo() {}
      quadraticCurveTo() {}
    });
    const centers = lots(13);
    const scenery = landscape(centers, 9, 'preview');
    for (const spy of Object.values(timers)) expect(spy).not.toHaveBeenCalled();

    const draws = scenery.children.filter((child) => child instanceof T.InstancedMesh);
    scenery.traverse((part) =>
      expect(part instanceof T.Mesh && !(part instanceof T.InstancedMesh)).toBe(false),
    );
    expect(draws.length).toBeLessThanOrEqual(18);
    expect(draws.reduce((sum, draw) => sum + draw.count, 0)).toBeLessThan(9000);
    scenery.traverse((part) => {
      expect(part.onBeforeRender).toBe(T.Object3D.prototype.onBeforeRender);
      expect(part.matrixAutoUpdate).toBe(true);
    });

    // One relief surface carries the painted ground and takes the town's shadows.
    const grounds = draws.filter((draw) => (draw.material as T.MeshLambertMaterial).vertexColors);
    expect(grounds.length).toBe(1);
    const ground = grounds[0]!;
    expect(ground.count).toBe(1);
    expect(ground.receiveShadow).toBe(true);
    expect((ground.material as T.MeshLambertMaterial).map).toBeInstanceOf(T.Texture);
    const box = new T.Box3().setFromBufferAttribute(
      ground.geometry.getAttribute('position') as T.BufferAttribute,
    );
    expect(box.min.y).toBe(0);
    expect(box.max.y).toBeGreaterThan(8);
    const reach = Math.max(...centers.map((p) => Math.max(Math.abs(p.x), Math.abs(p.z)))) * 3 + 62;
    expect(box.max.x - box.min.x).toBeCloseTo(reach, 3);
    expect(box.max.z - box.min.z).toBeCloseTo(reach, 3);

    // Every bridge still spans the river where the footpaths expect it.
    const matrix = new T.Matrix4(),
      at = v();
    const lanterns = new Set<string>();
    for (const draw of draws)
      for (let i = 0; i < draw.count; i++) {
        draw.getMatrixAt(i, matrix);
        at.setFromMatrixPosition(matrix);
        for (const z of bridges(centers))
          if (Math.abs(at.z - z) < 1.3 && Math.abs(at.x - stream(z)) < 3.1 && at.y > 1.2)
            lanterns.add(String(z));
      }
    expect(lanterns.size).toBe(bridges(centers).length);

    const scene = new T.Scene();
    scene.add(scenery);
    dispose(scenery);
    expect(scene.children).toEqual([]);
  });

  it('keeps its shape whatever the region grows', () => {
    vi.stubGlobal('Path2D', class {
      moveTo() {}
      lineTo() {}
      bezierCurveTo() {}
      quadraticCurveTo() {}
    });
    // Seeds chosen to cover oak, fir and willow valleys.
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const scenery = landscape(lots(4), seed, 'preview');
      const draws = scenery.children.filter((child) => child instanceof T.InstancedMesh);
      expect(draws.length).toBeGreaterThan(6);
      expect(draws.length).toBeLessThanOrEqual(18);
    }
  });
});
