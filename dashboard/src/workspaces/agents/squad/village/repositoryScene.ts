import * as T from 'three';
import { squadHash } from '../layout.ts';
import type { RepositoryEntry } from '../model.ts';
import { atlas } from './atlas.ts';
import { landingInset, perimeterInset } from './atlasTerrain.ts';
import { folderLandmark } from './estateLayout.ts';
import { fileBuilding, flag, folderBuilding } from './fileStreet.ts';
import { group, v } from './models.ts';
import { staticRaycastBounds } from './raycast.ts';
import type { Plot } from './Repository.tsx';
import { walkingObstacles, walkSurface } from './walking.ts';
import type { WorldMap } from './worldmap.ts';

export type RepositoryModel = (lot: T.Group, entry: RepositoryEntry, seed: number) => void;
export interface RepositoryRoute {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly points: readonly T.Vector3[];
  /** Cumulative horizontal scene distance at the first and last bridge landing. */
  readonly near: number;
  readonly far: number;
}

const width = 28, depth = 40;
const length = (points: readonly T.Vector3[]) => points.slice(1).reduce((sum, p, i) =>
  sum + Math.hypot(p.x - points[i]!.x, p.z - points[i]!.z), 0);

type Cap = ReturnType<typeof atlas>['caps'] extends Map<number, infer C> ? C : never;

const gateOffsetInLotUnits = 3.9;

// The same polygon and 0.76 inset draw the district's perimeter lane in streets().
function approach(cap: Cap, landing: T.Vector3, gate: T.Vector3) {
  const local = cap.outline.map(point => point.clone().sub(cap.center).multiplyScalar(perimeterInset));
  const angle = Math.atan2(landing.x - cap.center.x, landing.z - cap.center.z);
  const ray = new T.Ray(v(), v(0, 0, 1));
  let front = v();
  for (let i = 0; i < local.length; i++) {
    const point = v();
    if (ray.distanceSqToSegment(local[i]!, local[(i + 1) % local.length]!, point) < 1e-10 && point.z > 0) {
      front = point;
      break;
    }
  }
  const corners = local.map(point => ({ point, angle: Math.atan2(point.x, point.z) }))
    .filter(p => p.angle > Math.min(0, angle) && p.angle < Math.max(0, angle))
    .sort((a, b) => Math.sign(angle) * (a.angle - b.angle));
  const end = landing.clone().sub(cap.center).multiplyScalar(perimeterInset / landingInset);
  return [gate.clone(), ...[front, ...corners.map(p => p.point), end].map(p => p.add(cap.center)), landing.clone()];
}

function groundRoute(points: readonly T.Vector3[], surface: ReturnType<typeof walkSurface>) {
  const grounded: T.Vector3[] = [];
  for (let i = 0; i < points.length; i++) {
    const from = points[Math.max(0, i - 1)]!, to = points[i]!;
    const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.z - from.z) / (surface.unit * 0.12)));
    for (let step = i ? 1 : 0; step <= steps; step++) {
      const point = from.clone().lerp(to, step / steps);
      const y = surface.grounded(point.x, point.z);
      if (y === undefined) return null;
      point.y = y;
      const prior = grounded.at(-1);
      if (prior) {
        const moved = surface.move(prior, point.x - prior.x, point.z - prior.z);
        if (Math.hypot(moved.x - point.x, moved.z - point.z) > surface.unit * 0.002) return null;
      }
      if (!prior || prior.distanceToSquared(point) > 1e-12) grounded.push(point);
    }
  }
  return grounded;
}

/** One scene geometry authority for overview, free movement and guided street views. */
export function repositoryScene(plots: readonly Plot[], seed: number, slots: ReadonlyMap<string, number>,
  world: WorldMap, model: RepositoryModel = (lot, entry, stamp) => {
    if (entry.folder) folderBuilding(lot, folderLandmark(entry), stamp);
    else fileBuilding(lot, entry, stamp);
  }) {
  const root = new T.Group(), capacity = Math.max(6, plots.length,
    ...plots.map(plot => (slots.get(plot.key) ?? -1) + 1));
  const files = Array<number>(capacity).fill(0);
  for (const plot of plots) {
    const slot = slots.get(plot.key);
    if (slot !== undefined && plot.entry) files[slot] = plot.entry.files;
  }
  const chart = atlas(capacity, seed, v(0, 0, depth * 0.07), width, depth, files, {
    land: new Map([...world.land].filter(([path]) => slots.has(path)).map(([path, fact]) => [slots.get(path)!, fact])),
    routes: world.routes.filter(route => slots.has(route.from) && slots.has(route.to))
      .map(route => ({ ...route, from: slots.get(route.from)!, to: slots.get(route.to)! })),
  });
  root.add(chart.surface);
  const buildings = group(root);
  const sites = new Map<string, { lot: T.Group; size: number; gate: T.Vector3 }>();
  for (const plot of plots) {
    const slot = slots.get(plot.key), entry = plot.entry;
    if (slot === undefined || !entry || !chart.caps.has(slot)) continue;
    const at = chart.positions[slot]!, lot = group(buildings, at.x, at.y, at.z);
    lot.name = plot.key;
    const size = chart.scale * (entry.folder ? folderLandmark(entry).scale : 1);
    lot.scale.setScalar(size);
    model(lot, entry, squadHash(plot.key) ^ seed);
    if (entry.changed) flag(lot, entry.changed);
    staticRaycastBounds(lot);
    sites.set(plot.key, { lot, size, gate: chart.caps.get(slot)!.center.clone().add(v(0, 0, gateOffsetInLotUnits * chart.scale)) });
  }
  root.updateMatrixWorld(true);
  const obstacles = [...chart.obstacles, ...walkingObstacles(buildings, chart.ground)];
  const surface = walkSurface(chart.ground, obstacles, chart.scale);
  const snapToGate = (point: T.Vector3 | undefined, gate: T.Vector3) => {
    if (point && point.distanceTo(gate) < 1e-9) point.copy(gate);
  };
  for (const site of sites.values()) {
    const y = surface.grounded(site.gate.x, site.gate.z);
    if (y !== undefined && Math.abs(y - site.gate.y) >= 1e-9) site.gate.y = y;
  }
  const paths = new Map([...slots].map(([path, slot]) => [slot, path]));
  const roads: [string, string][] = [], routes: RepositoryRoute[] = [];
  for (const [index, [a, b]] of chart.roads.entries()) {
    const from = paths.get(a)!, to = paths.get(b)!;
    roads.push([from, to]);
    const bridge = chart.paths[index]!.slice(1, -1);
    const origin = approach(chart.caps.get(a)!, bridge[0]!, sites.get(from)!.gate);
    const destination = approach(chart.caps.get(b)!, bridge.at(-1)!, sites.get(to)!.gate).reverse();
    const points = groundRoute([...origin, ...bridge.slice(1, -1), ...destination], surface);
    if (!points) continue;
    snapToGate(points[0], sites.get(from)!.gate);
    snapToGate(points.at(-1), sites.get(to)!.gate);
    const edge = world.routes.find(route => (route.from === from && route.to === to) ||
      (route.from === to && route.to === from))!;
    routes.push({ id: edge.id, from, to, points, near: length(origin), far: length(origin) + length(bridge) });
  }
  return { root, buildings, sites, roads, routes, scale: chart.scale, ground: chart.ground, obstacles, surface, water: chart.water, caps: chart.caps };
}
