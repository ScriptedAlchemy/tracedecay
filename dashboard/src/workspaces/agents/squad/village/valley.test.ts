import * as T from 'three';
import { describe, expect, it } from 'vitest';
import { addressOf, lots, orchardCenter, stream } from './geography.ts';
import type { Resident } from './residents.ts';
import { bridges, kept, planting, roads, valley, type Lane } from './valley.ts';

const towns = [1, 13, 50];
const seeds = [9, 4242];

function build(count: number, seed: number) {
  const centers = lots(count);
  const vale = valley(centers, seed, 'preview');
  return { centers, vale, plan: planting(vale, centers, seed) };
}

function along([ax, az, bx, bz, cx, cz, dx, dz]: Lane, t: number) {
  const u = 1 - t;
  return {
    x: u * u * u * ax + 3 * u * u * t * bx + 3 * u * t * t * cx + t * t * t * dx,
    z: u * u * u * az + 3 * u * u * t * bz + 3 * u * t * t * cz + t * t * t * dz,
  };
}

function toLanes(lanes: readonly Lane[], x: number, z: number) {
  let nearest = Infinity;
  for (const lane of lanes)
    for (let i = 0; i <= 40; i++) {
      const p = along(lane, i / 40);
      nearest = Math.min(nearest, Math.hypot(p.x - x, p.z - z));
    }
  return nearest;
}

const inPlot = (centers: readonly T.Vector3[], x: number, z: number, slack = 0) =>
  centers.some(
    (c) =>
      Math.abs(x - c.x) <= kept.plotHalf + slack &&
      z - c.z >= -kept.plotBack - slack &&
      z - c.z <= kept.plotFront + slack,
  );

describe('valley', () => {
  it('keeps the live agent hub free of guessed connections and reserves roads for explicit previews', () => {
    const centers = lots(2);
    expect(roads(centers).length).toBeGreaterThan(0);
    expect(bridges(centers).length).toBeGreaterThan(0);
    const hub = valley(centers, 9);
    expect(hub.use).toBe('agent-hub');
    expect(hub.lanes).toEqual([]);
    expect(hub.crossings).toEqual([]);
    for (const center of centers) expect(hub.height(center.x, center.z)).toBe(0);
    const preview = valley(centers, 9, 'preview');
    expect(preview.lanes).toEqual(roads(centers));
    expect(preview.crossings).toEqual(bridges(centers));
    hub.surface.dispose();
    preview.surface.dispose();
  });

  it.each(towns)('leaves the plots, walks, orchard and river of %i streets on their plane', (count) => {
    const { centers, vale } = build(count, 9);
    const grove = orchardCenter(centers);
    const raised: string[] = [];
    const flat = (x: number, z: number, what: string) => {
      if (vale.height(x, z) !== 0) raised.push(`${what} ${x.toFixed(1)},${z.toFixed(1)}`);
    };
    for (const c of centers) {
      for (let x = -kept.plotHalf; x <= kept.plotHalf; x += 0.6)
        for (let z = -kept.plotBack; z <= kept.plotFront; z += 0.6) flat(c.x + x, c.z + z, 'plot');
      // Homes, gates and the walk each resident takes to the green.
      for (const place of [0, 1, 2, 3]) {
        const { house, at } = addressOf({ place, actor: { id: 'resident-' + place } } as Resident, c);
        const lane = c.x + Math.sign(house.x - c.x) * 1.86;
        for (let u = 0; u <= 1; u += 0.05) {
          flat(lane + (at.x - lane) * u * u, at.z + (c.z - at.z) * (1 - u) ** 2, 'walk');
          flat(house.x + (u - 0.5) * 5.4, house.z, 'home');
        }
      }
    }
    for (const lane of vale.lanes)
      for (let i = 0; i <= 60; i++) {
        const p = along(lane, i / 60);
        for (const side of [-0.7, 0, 0.7]) flat(p.x + side * kept.lane, p.z + side * kept.lane, 'footpath');
      }
    for (let z = -vale.size / 2; z <= vale.size / 2; z += 0.5)
      for (let x = -kept.bank; x <= kept.bank; x += 0.5) flat(stream(z) + x, z, 'river');
    for (let a = 0; a < 6.3; a += 0.2)
      for (let d = 0; d <= kept.orchard; d += 0.8)
        flat(grove.x + Math.cos(a) * d, grove.z + Math.sin(a) * d, 'orchard');
    expect(raised).toEqual([]);

    // The drawn surface agrees: no vertex on kept ground leaves the plane.
    const position = vale.surface.getAttribute('position');
    let lifted = 0;
    for (let i = 0; i < position.count; i++) {
      const x = position.getX(i),
        z = position.getZ(i);
      const keep =
        inPlot(centers, x, z) ||
        Math.abs(x - stream(z)) <= kept.bank ||
        Math.hypot(x - grove.x, z - grove.z) <= kept.orchard;
      if (keep && position.getY(i) !== 0) lifted++;
      expect(position.getY(i)).toBeGreaterThanOrEqual(0);
    }
    expect(lifted).toBe(0);
  });

  it.each(seeds)('carves benches and bluffs that rise behind the town (seed %i)', (seed) => {
    for (const count of [13, 50]) {
      const { vale } = build(count, seed);
      const position = vale.surface.getAttribute('position');
      const color = vale.surface.getAttribute('color');
      const { frame, size } = vale;
      let top = 0,
        slopes = 0,
        gentle = 0,
        bluff = 0,
        outside = 0,
        raised = 0,
        dark = Infinity,
        bright = 0;
      const north: number[] = [],
        south: number[] = [];
      for (let i = 0; i < position.count; i++) {
        const x = position.getX(i),
          y = position.getY(i),
          z = position.getZ(i);
        top = Math.max(top, y);
        dark = Math.min(dark, color.getY(i));
        bright = Math.max(bright, color.getY(i));
        if (Math.abs(x) > size / 2 - 18 || Math.abs(z) > size / 2 - 18) continue;
        if (vale.clearance(x, z) > 8) {
          outside++;
          if (y > 1) raised++;
        }
        if (y > 1) {
          slopes++;
          const steep = vale.steep(x, z);
          if (steep < 0.2) gentle++;
          if (steep > 0.7) bluff++;
        }
        if (x < frame.west || x > frame.east) continue;
        if (z > frame.north - 10 && z < frame.north + 6) north.push(y);
        if (z > frame.south - 6 && z < frame.south + 10) south.push(y);
      }
      const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
      expect(top).toBeGreaterThan(8);
      expect(top).toBeLessThan(18);
      expect(raised / outside).toBeGreaterThan(0.8);
      // Level benches to stand on, with short steep faces between them.
      expect(gentle / slopes).toBeGreaterThan(0.4);
      expect(bluff / slopes).toBeGreaterThan(0.04);
      // The far wall stands tall behind the town and the near one stays low in front of it.
      expect(mean(north)).toBeGreaterThan(mean(south) * 1.5);
      // The relief is painted into the surface, so it reads without any shadow pass.
      expect(dark).toBeLessThan(0.7);
      expect(bright).toBeGreaterThan(1.2);
      for (const edge of [-size / 2, size / 2]) {
        expect(vale.height(edge, 0.3 * size)).toBe(0);
        expect(vale.height(0.3 * size, edge)).toBe(0);
      }
    }
  });

  it('stands every tree and stone on the surface that is drawn', () => {
    const { vale, plan } = build(13, 9);
    const ground = new T.Mesh(vale.surface, new T.MeshBasicMaterial({ side: T.DoubleSide }));
    const ray = new T.Raycaster();
    const down = new T.Vector3(0, -1, 0);
    const planted = plan.plants.filter((_, i) => i % 23 === 0);
    expect(planted.length).toBeGreaterThan(30);
    expect(planted.some((p) => p.y > 3)).toBe(true);
    for (const { x, y, z } of planted) {
      ray.set(new T.Vector3(x, 60, z), down);
      expect(ray.intersectObject(ground)[0]!.point.y).toBeCloseTo(y, 3);
      expect(vale.height(x, z)).toBeCloseTo(y, 6);
    }
    for (const rock of plan.rocks.filter((k) => !k.standing)) {
      const floor = vale.height(rock.x, rock.z);
      expect(rock.y).toBeGreaterThanOrEqual(floor);
      expect(rock.y - rock.h).toBeLessThan(floor);
    }
  });

  it.each(towns)('plants %i streets without crowding a plot, a walk, the orchard or the river', (count) => {
    const { centers, vale, plan } = build(count, 9);
    const grove = orchardCenter(centers);
    const crossings = bridges(centers);
    const lanes = roads(centers);
    expect(lanes).toEqual(vale.lanes);
    for (const p of plan.plants) {
      const where = `${p.form} ${p.x.toFixed(1)},${p.z.toFixed(1)}`;
      expect(inPlot(centers, p.x, p.z, 0.25), where).toBe(false);
      expect(Math.abs(p.x - stream(p.z)), where).toBeGreaterThan(kept.bank + 0.25);
      expect(Math.hypot(p.x - grove.x, p.z - grove.z), where).toBeGreaterThan(kept.orchard + 0.25);
      expect(toLanes(lanes, p.x, p.z), where).toBeGreaterThan(kept.lane);
      expect(Math.max(Math.abs(p.x), Math.abs(p.z)), where).toBeLessThan(vale.size / 2);
    }
    for (const k of plan.rocks) {
      const where = `rock ${k.x.toFixed(1)},${k.z.toFixed(1)}`;
      const reach = Math.max(k.w, k.d);
      expect(inPlot(centers, k.x, k.z), where).toBe(false);
      expect(Math.hypot(k.x - grove.x, k.z - grove.z), where).toBeGreaterThan(kept.orchard);
      // Boats keep the whole channel. Stones only ever line its banks.
      expect(Math.abs(k.x - stream(k.z)) - reach, where).toBeGreaterThan(1.2);
      expect(toLanes(lanes, k.x, k.z), where).toBeGreaterThan(0.9);
    }
    for (const tuft of [...plan.reeds, ...plan.pads]) {
      const from = Math.abs(tuft.x - stream(tuft.z));
      expect(from).toBeGreaterThan(1.7);
      expect(from).toBeLessThan(kept.bank);
      expect(inPlot(centers, tuft.x, tuft.z)).toBe(false);
    }
    // Nothing on the bank blocks a bridge or the path that crosses it.
    for (const item of [...plan.rocks, ...plan.reeds, ...plan.pads])
      if (Math.abs(item.x - stream(item.z)) < kept.bank)
        for (const z of crossings) expect(Math.abs(item.z - z)).toBeGreaterThan(1.9);
  });

  it('varies its groves, stone and riverbank and leaves meadow between them', () => {
    for (const seed of seeds) {
      const { vale, plan } = build(13, seed);
      expect(new Set(plan.plants.map((p) => p.form))).toEqual(new Set(['native', 'round', 'spire', 'shrub']));
      expect(new Set(plan.plants.map((p) => p.tone)).size).toBe(4);
      const sizes = plan.plants.filter((p) => p.form !== 'shrub').map((p) => p.scale);
      expect(Math.max(...sizes) / Math.min(...sizes)).toBeGreaterThan(2.5);
      // One ring of standing stones, and outcrops of several sizes.
      const standing = plan.rocks.filter((k) => k.standing);
      expect(standing.length).toBe(7);
      const middle = standing.reduce((at, k) => at.add(new T.Vector3(k.x / 7, 0, k.z / 7)), new T.Vector3());
      for (const k of standing) expect(Math.hypot(k.x - middle.x, k.z - middle.z)).toBeLessThan(4.5);
      const widths = plan.rocks.filter((k) => !k.standing).map((k) => k.w);
      expect(Math.max(...widths) / Math.min(...widths)).toBeGreaterThan(4);
      expect(plan.rocks.some((k) => k.moss)).toBe(true);
      expect(plan.rocks.filter((k) => Math.abs(k.x - stream(k.z)) < kept.bank).length).toBeGreaterThan(5);
      expect(plan.reeds.length).toBeGreaterThan(10);
      expect(plan.pads.length).toBeGreaterThan(2);
      expect(plan.drifts.some((d) => d.tone === 4)).toBe(true);

      // Trees gather into woods rather than an even scatter: most cells of the valley stay open.
      const cells = new Map<string, number>();
      const { frame } = vale;
      for (const p of plan.plants)
        if (p.form !== 'shrub' && vale.clearance(p.x, p.z) > 6.5) {
          const key = Math.floor(p.x / 8) + ':' + Math.floor(p.z / 8);
          cells.set(key, (cells.get(key) ?? 0) + 1);
        }
      let open = 0,
        all = 0;
      for (let x = frame.west - 30; x < frame.east + 30; x += 8)
        for (let z = frame.north - 30; z < frame.south + 22; z += 8) {
          if (vale.clearance(x + 4, z + 4) < 6.5) continue;
          all++;
          if (!cells.has(Math.floor(x / 8) + ':' + Math.floor(z / 8))) open++;
        }
      expect(open / all).toBeGreaterThan(0.3);
      expect(open / all).toBeLessThan(0.8);
      expect(Math.max(...cells.values())).toBeGreaterThanOrEqual(5);
    }
  });

  it('bounds the surface and the wild planting however large the town grows', () => {
    const counts = new Map<number, number>();
    for (const count of [13, 50, 200]) {
      const { centers, vale, plan } = build(count, 9);
      const near = plan.plants.filter((p) => inPlot(centers, p.x, p.z, 2.5)).length;
      expect(vale.surface.getAttribute('position').count).toBeLessThan(45000);
      expect(vale.surface.index!.count / 3).toBeLessThan(90000);
      expect(plan.plants.length - near).toBeLessThanOrEqual(900);
      expect(plan.plants.length).toBeLessThanOrEqual(900 + 16 * count);
      expect(plan.rocks.length).toBeLessThan(700);
      expect(plan.reeds.length + plan.pads.length).toBeLessThan(250);
      expect(plan.drifts.length).toBeLessThan(300);
      counts.set(count, plan.plants.length);
    }
    expect(counts.get(200)! / counts.get(13)!).toBeLessThan(200 / 13 / 4);
  });

  it('lays the same valley out again from the same seed', () => {
    const a = build(13, 9),
      b = build(13, 9),
      other = build(13, 10);
    expect(b.plan).toEqual(a.plan);
    expect([...b.vale.surface.getAttribute('position').array]).toEqual([
      ...a.vale.surface.getAttribute('position').array,
    ]);
    expect(other.plan.plants).not.toEqual(a.plan.plants);
  });
});
