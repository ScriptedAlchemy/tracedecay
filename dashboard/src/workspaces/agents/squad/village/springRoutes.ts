import { Box3, MathUtils, Ray, Vector3 } from 'three';
import { OBB } from 'three/examples/jsm/math/OBB.js';
import type { RepositoryRoute } from './repositoryScene.ts';
import type { WalkPose } from './walkRoad.ts';
import type { WalkObstacle, walkSurface } from './walking.ts';

// The village footpaths share dimensions with the built river and stairs. The
// repository scene gets all land and crossings from repositoryScene instead.
export const river = { left: 2.25, right: 10.45, crossing: -7.7, width: 2.12, water: -0.65 };
export const stairs = { first: 10.6, depth: 0.34, nosing: 0.0115, height: 0.143, count: 12 };
export const terrace = stairs.height * stairs.count;
export const hallLanding = 3.1;
export const upper = { x: -6.35, first: 17.4, count: 16 };
export const summit = terrace + stairs.height * upper.count;
export const plaza = upper.first + upper.count * stairs.depth;

// Three courses of the east parapet open onto a flush timber apron.
export const landing = { edge: 8.15, center: 3.46, half: 2.16, opening: 0.81 };
export const quay = { slope: 0.108, capWidth: 0.42, capY: 0.058, capHeight: 0.127 };

export function bank(z: number) {
  return river.left - quay.slope * Math.max(0, z + 6.5) + 5.7 * MathUtils.smoothstep(-z, 9, 16);
}

const springZ = -23.3;
export const plunge = { x: (bank(springZ) + river.right) / 2, z: springZ };

// Sixteen risers from either bank, with a level landing over the navigation channel.
export const bridgeSteps = { count: 36, rise: 0.17, flight: 16, depth: (river.right - river.left) / 36 };

export function deck(x: number) {
  const run = Math.min(x - river.left, river.right - x);
  return MathUtils.clamp(Math.ceil(run / bridgeSteps.depth), 0, bridgeSteps.flight) * bridgeSteps.rise;
}

// The handrail and follow camera climb continuously between step centers.
export function parapet(x: number) {
  const run = Math.min(x - river.left, river.right - x);
  return MathUtils.clamp(run / bridgeSteps.depth + 0.5, 0, bridgeSteps.flight) * bridgeSteps.rise;
}

export function stairHeight(z: number, uphill = false) {
  const flight = (first: number, count: number) =>
    MathUtils.clamp(Math.ceil((-z - first + stairs.nosing) / stairs.depth), 0, count) * stairs.height;
  return flight(stairs.first, stairs.count) + (uphill ? flight(upper.first, upper.count) : 0);
}

export type Look = { yaw: number; pitch: number; lift?: number; view?: 'harbor' | 'overlook' };
export type Viewpoint = { readonly target: Vector3; readonly distance: number; readonly elevation: number; readonly yaw: number };

type Surface = ReturnType<typeof walkSurface>;
export type GroundedRoute = { readonly points: readonly Vector3[]; readonly near: number; readonly far: number };

/** Follow a rendered gate-to-gate polyline; smoothing must never leave its deck. */
export function springRoute(path: string, route: GroundedRoute, surface: Surface) {
  const points = route.points.filter((point, i, all) => !i ||
    Math.hypot(point.x - all[i - 1]!.x, point.z - all[i - 1]!.z) > 1e-8);
  if (points.length < 2 || !(surface.unit > 0) || points.some(point =>
    ![point.x, point.y, point.z].every(Number.isFinite))) return undefined;
  const distances = [0];
  for (let i = 1; i < points.length; i++) distances.push(distances[i - 1]! +
    Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.z - points[i - 1]!.z));
  const span = distances[distances.length - 1]!;
  // Walk's speed and lateral limits are expressed in sixteenth-model units.
  const unit = 16 * surface.unit, length = span / unit;
  const near = MathUtils.clamp(route.near / unit, 0, length);
  const far = MathUtils.clamp(route.far / unit, near, length);
  function center(distance: number) {
    const along = MathUtils.clamp(distance, 0, span);
    let segment = 1;
    while (segment < points.length - 1 && distances[segment]! < along) segment++;
    const from = points[segment - 1]!, to = points[segment]!;
    const extent = distances[segment]! - distances[segment - 1]!;
    const at = from.clone().lerp(to, (along - distances[segment - 1]!) / extent);
    return { at, direction: to.clone().sub(from).setY(0).normalize() };
  }
  // repositoryScene certifies obstacle clearance. This extra bounded check
  // rejects missing deck data instead of inventing an interpolated floor.
  const checks = Math.ceil(span / (surface.unit * 0.4));
  if (checks > 4096) return undefined;
  for (let i = 0; i <= checks; i++) {
    const { at } = center(span * i / checks);
    if (surface.height(at.x, at.z) === undefined) return undefined;
  }
  function sample(distance: number, side = 0) {
    const along = MathUtils.clamp(distance * unit, 0, span);
    const { at, direction } = center(along);
    const y = surface.height(at.x, at.z);
    if (y === undefined) return undefined;
    at.y = y;
    // A lateral control can reach a corner or railing before reaching its
    // nominal limit. Use the same swept movement as Free roam to stop there.
    const lateral = surface.move(at, -direction.z * side * unit, direction.x * side * unit);
    at.set(lateral.x, lateral.y, lateral.z);
    const ahead = center(along + 1.1 * surface.unit).at;
    const behind = center(along - 1.1 * surface.unit).at;
    return { at, yaw: Math.atan2(ahead.x - behind.x, behind.z - ahead.z),
      facing: Math.atan2(direction.x, direction.z) };
  }
  return { path, length, near, far, position: (pose: WalkPose) => sample(pose.distance, pose.side) };
}

/** Select direct, physically admitted neighbours. */
export function springRoads(origin: string | undefined, routes: readonly RepositoryRoute[], surface: Surface) {
  return routes.flatMap(route => {
    if (route.from !== origin && route.to !== origin) return [];
    const reverse = route.to === origin;
    const span = route.points.slice(1).reduce((sum, p, i) => sum + Math.hypot(
      p.x - route.points[i]!.x, p.z - route.points[i]!.z), 0);
    const road = springRoute(reverse ? route.from : route.to, {
      points: reverse ? [...route.points].reverse() : route.points,
      near: reverse ? span - route.far : route.near,
      far: reverse ? span - route.near : route.far,
    }, surface);
    return road ? [{ ...road, id: route.id }] : [];
  });
}

/** A follow camera is clipped by actual geometry, independent of world origin. */
export function streetCamera(at: Vector3, yaw: number, aspect: number, look: Look | undefined,
  surface: Pick<Surface, 'unit' | 'height'>, obstacles: readonly WalkObstacle[], viewpoint?: Viewpoint) {
  const unit = surface.unit;
  const portrait = MathUtils.smoothstep(1.52 - aspect, 0, 1.1);
  const angle = (viewpoint?.yaw ?? yaw) + (look?.yaw ?? 0);
  const back = viewpoint ? viewpoint.distance * (1 + portrait * 0.25) : (3.65 + portrait * 0.35) * unit;
  const anchor = viewpoint?.target.clone() ?? at.clone().add(new Vector3(0, 1.04 * unit, 0));
  const destination = (viewpoint?.target ?? at).clone().add(new Vector3(-Math.sin(angle) * back,
    viewpoint ? viewpoint.elevation * (1 + portrait * 0.15) : (1.8 + 0.3 * portrait) * unit, Math.cos(angle) * back));
  const direction = destination.clone().sub(anchor), distance = direction.length();
  const ray = new Ray(anchor, direction.normalize());
  const bounds = new Box3(), shape = new OBB(), hit = new Vector3();
  const padding = 0.18 * unit;
  let clear = distance;
  for (const obstacle of obstacles) {
    bounds.copy(obstacle.bounds).expandByScalar(padding);
    if (!ray.intersectsBox(bounds)) continue;
    shape.copy(obstacle.shape);
    shape.halfSize.addScalar(padding);
    if (shape.containsPoint(anchor)) {
      clear = 0;
      break;
    }
    if (!shape.intersectRay(ray, hit)) continue;
    clear = Math.min(clear, Math.max(0, anchor.distanceTo(hit) - 0.06 * unit));
  }
  // A higher neighbouring plateau can also occlude the camera. Water is not
  // walkable terrain, but the camera may remain above it while following a road.
  for (let offset = 0.15 * unit; offset < clear; offset += 0.15 * unit) {
    ray.at(offset, hit);
    const floor = surface.height(hit.x, hit.z);
    if (floor === undefined || floor < hit.y - padding) continue;
    clear = Math.max(0, offset - 0.15 * unit);
    break;
  }
  ray.at(clear, destination);
  const target = viewpoint?.target ?? at;
  const horizontal = Math.max(1.2 * unit, Math.hypot(destination.x - target.x, destination.z - target.z));
  const targetHeight = target.y + ((viewpoint ? 0 : 1.08) + (look?.pitch ?? 0) * 3) * unit;
  return { x: destination.x, y: destination.y, z: destination.z, angle,
    pitch: Math.atan2(targetHeight - destination.y, horizontal),
    fov: (look?.view === 'overlook' ? 45 : look?.view === 'harbor' ? 49 : 58) + 20 * portrait };
}
