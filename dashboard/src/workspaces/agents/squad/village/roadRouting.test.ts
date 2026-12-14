import { describe, expect, it } from 'vitest';
import { routeRoad, type RoadObstacle, type RoadPoint } from './roadRouting.ts';

function clearance(path: readonly RoadPoint[], obstacles: readonly RoadObstacle[], margin = 0.08) {
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]!, b = path[i]!;
    const dx = b.x - a.x, dz = b.z - a.z;
    for (const p of obstacles) {
      const dot = (p.x - a.x) * dx + (p.z - a.z) * dz;
      const t = Math.max(0, Math.min(1, dot / (dx * dx + dz * dz)));
      expect(Math.hypot(p.x - a.x - t * dx, p.z - a.z - t * dz), JSON.stringify({ a, b, p }))
        .toBeGreaterThanOrEqual(p.radius + margin - 1e-6);
    }
  }
}

describe('routing an existing world graph edge', () => {
  it('keeps a clear edge straight and leaves endpoints/inputs unchanged', () => {
    const a = Object.freeze({ x: 0, z: 0 }), b = Object.freeze({ x: 3, z: 0 });
    const obstacles = Object.freeze([Object.freeze({ x: 1.5, z: 2, radius: 0.4 })]);
    expect(routeRoad(a, b, obstacles)).toEqual([a, b]);
    expect(routeRoad(a, b, [])).toEqual([a, b]);
  });

  it('routes a long edge around an occupied middle plot instead of crossing its building cap', () => {
    const obstacles = [{ x: 1.5, z: 0, radius: 0.42 }];
    const from = { x: 0, z: 0 }, to = { x: 3, z: 0 };
    const path = routeRoad(from, to, obstacles)!;
    expect(path.length).toBeGreaterThan(2);
    expect(path[0]).toEqual(from);
    expect(path.at(-1)).toEqual(to);
    clearance(path, obstacles);
  });

  it('is deterministic across obstacle order and duplicate observations', () => {
    const obstacles = [{ x: 1.1, z: 0, radius: 0.4 }, { x: 2.2, z: -0.25, radius: 0.47 },
      { x: 2.1, z: 0.8, radius: 0.35 }];
    const a = { x: 0, z: 0 }, b = { x: 3.5, z: 0 };
    const first = routeRoad(a, b, obstacles)!;
    expect(routeRoad(a, b, [...obstacles].reverse().concat(obstacles[0]!))).toEqual(first);
    clearance(first, obstacles);
  });

  it('accepts endpoint caps but never ignores other occupied caps', () => {
    const from = { x: 0, z: 0 }, to = { x: 3, z: 0 };
    const middle = { x: 1.5, z: 0.1, radius: 0.45 };
    const path = routeRoad(from, to, [{ ...from, radius: 0.5 }, middle, { ...to, radius: 0.5 }])!;
    expect(path.length).toBeGreaterThan(2);
    clearance(path, [middle]);
  });

  it('handles a bounded36-site region without taking shortcuts through occupied caps', () => {
    const obstacles = Array.from({ length: 36 }, (_, i) => ({ x: i % 6, z: Math.floor(i / 6) - 2.5, radius: 0.4 }));
    const path = routeRoad({ x: -1.5, z: 0 }, { x: 6.5, z: 0 }, obstacles)!;
    expect(path).not.toBeNull();
    expect(path.length).toBeLessThanOrEqual(36 * 8 + 2);
    clearance(path, obstacles);
  });

  it('takes a separate route around an existing bridge instead of creating a crossing junction', () => {
    const from = { x: -2, z: 0 }, to = { x: 2, z: 0 };
    const corridor = { from: { x: 0, z: -1 }, to: { x: 0, z: 1 }, radius: 0.06 };
    const path = routeRoad(from, to, [], 0.08, [corridor])!;
    expect(path.length).toBeGreaterThan(2);
    expect(path[0]).toEqual(from);
    expect(path.at(-1)).toEqual(to);
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1]!, b = path[i]!;
      if (a.x * b.x > 0 || a.x === b.x) continue;
      const z = a.z + (b.z - a.z) * -a.x / (b.x - a.x);
      expect(Math.abs(z)).toBeGreaterThanOrEqual(1.14 - 1e-6);
    }
    expect(routeRoad(from, to, [], 0.08, [corridor, { ...corridor, from: corridor.to, to: corridor.from }])).toEqual(path);
  });

  it('uses a different shoreline at a shared graph endpoint while reserving the existing span', () => {
    const from = { x: 0, z: 0 }, to = { x: 3, z: 0 };
    const other = { x: 1.5, z: 0, radius: 0.4 };
    const path = routeRoad(from, to, [{ ...from, radius: 0.4 }, other, { ...to, radius: 0.4 }], 0.08,
      [{ from: { x: 0.36, z: 0 }, to: { x: 1.14, z: 0 }, radius: 0.06 }])!;
    expect(path).not.toBeNull();
    expect(path[0]).toEqual(from);
    expect(path.at(-1)).toEqual(to);
    expect(Math.abs(path[1]!.z)).toBeGreaterThan(0.1);
    expect(path.slice(1, -1).every(p => Math.hypot(p.x, p.z) >= 0.4 - 1e-6)).toBe(true);
    clearance(path, [other]);
  });

  it('withholds an unsafe corridor placement instead of allowing an unrelated endpoint to join it', () => {
    const corridor = { from: { x: -1, z: 0 }, to: { x: 1, z: 0 }, radius: 0.06 };
    expect(routeRoad({ x: 0, z: 0 }, { x: 2, z: 1 }, [], 0.08, [corridor])).toBeNull();
    expect(routeRoad({ x: 0, z: 2 }, { x: 2, z: 2 }, [], 0.08, Array.from({ length: 97 }, () => corridor))).toBeNull();
    expect(routeRoad({ x: 0, z: 2 }, { x: 2, z: 2 }, [], 0.08, [{ ...corridor, radius: NaN }])).toBeNull();
  });

  it('declines invalid, unbounded or blocked routes rather than returning an unsafe straight line', () => {
    const a = { x: 0, z: 0 }, b = { x: 4, z: 0 };
    expect(routeRoad(a, b, [{ x: 0.1, z: 0, radius: 0.4 }])).toBeNull();
    expect(routeRoad(a, b, [{ x: NaN, z: 0, radius: 0.4 }])).toBeNull();
    expect(routeRoad(a, b, [{ x: 2, z: 0, radius: -1 }])).toBeNull();
    expect(routeRoad(a, b, [], -0.1)).toBeNull();
    expect(routeRoad(a, b, Array.from({ length: 37 }, (_, i) => ({ x: i + 1, z: 5, radius: 0.3 })))).toBeNull();
    const ring = Array.from({ length: 8 }, (_, i) => ({
      x: Math.cos(i * Math.PI / 4), z: Math.sin(i * Math.PI / 4), radius: 0.7,
    }));
    expect(routeRoad(a, b, ring)).toBeNull();
  });
});
