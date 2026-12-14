import { CatmullRomCurve3, MathUtils, Vector3 } from 'three';
import type { WalkPose } from './walkRoad.ts';

export const river = { left: 2.25, right: 10.45, crossing: -7.7, width: 2.12, water: -0.65 };
export const stairs = { first: 10.6, depth: 0.34, height: 0.143, count: 12 };
export const terrace = stairs.height * stairs.count;
export const hallLanding = 0.94;

export function bank(z: number) {
  return river.left - 0.108 * Math.max(0, z + 6.5) + 5.7 * MathUtils.smoothstep(-z, 9, 16);
}

export function deck(x: number) {
  const t = MathUtils.clamp((x - river.left) / (river.right - river.left), 0, 1);
  return 3.52 * t * (1 - t);
}

export function stairHeight(z: number) {
  return MathUtils.clamp(Math.ceil((-z - stairs.first) / stairs.depth), 0, stairs.count) * stairs.height;
}

export type Look = { yaw: number; pitch: number; view?: 'harbor' | 'overlook' };

export function streetCamera(at: Vector3, yaw: number, aspect: number, look?: Look) {
  const portrait = MathUtils.smoothstep(1.52 - aspect, 0, 1.1);
  if (look?.view) {
    const above = look.view === 'overlook';
    const angle = (above ? -0.07 : 0.46) + look.yaw;
    const pitch = Math.min(above ? -0.16 : -0.075, (above ? -0.259 : -0.19) + look.pitch);
    const radius = above ? 22.7 + 7 * portrait : 7.25 + 1.6 * portrait;
    const reach = Math.cos(pitch) * radius;
    return {
      x: (above ? 4.4 : 5.35) - Math.sin(angle) * reach,
      y: (above ? 1.94 : 0.86) - Math.sin(pitch) * radius,
      z: (above ? -9.7 : -3.75) + Math.cos(angle) * reach,
      angle, pitch, fov: (above ? 45 : 49) + 22 * portrait,
    };
  }
  const approach = MathUtils.smoothstep(-at.z, 0, 4);
  const back = 4.25 - 1.12 * approach;
  const bearing = yaw + 0.038 * (1 - approach) + (look?.yaw ?? 0);
  const clearance = 0.58 + 0.64 * MathUtils.smoothstep(-at.z, 4.3, 7.7);
  const limit = Math.asin(MathUtils.clamp((at.x + clearance) / back, -1, 1));
  const constrained = Math.min(bearing, limit);
  const blend = MathUtils.smoothstep(-at.z, 1, 2.6) * (1 - MathUtils.smoothstep(-at.z, 8, 9.4));
  const angle = MathUtils.lerp(bearing, constrained, blend * (1 - MathUtils.smoothstep(at.x, 2, 3)));
  const tilt = look?.pitch ?? 0;
  const height = 1.68 + 0.33 * portrait - tilt * 3.8;
  const pitch = -0.067 - 0.09 * approach - 0.08 * portrait + tilt;
  const x = at.x - Math.sin(angle) * back + 0.15 * (1 - approach);
  const z = at.z + Math.cos(angle) * back;
  const elevation = at.y > 0 && -at.z >= stairs.first
    ? Math.min(terrace, ((-at.z - stairs.first) / stairs.depth + 0.5) * stairs.height)
    : at.y;
  return { x, y: elevation + height, z, angle, pitch, fov: 51 + 23 * portrait + 7 * approach };
}

const approach = [[0, 0], [0, -3], [-0.22, -5]];
const crossing = [...approach, [0.45, -6.94], [2.25, -7.7], [4, -7.7], [9, -7.7], [10.45, -7.7]];
const paths = [
  [...approach, [-0.15, -7.7], [0, -10.6], [0, -stairs.first - stairs.depth * stairs.count - hallLanding]],
  [[0, 0], [-0.4, -0.32], [-1.48, -0.57]],
  [...crossing, [11.7, -8.02], [12.15, -9.55], [12.15, -10.98]],
  [...approach, [0.2, -8], [1.95, -10.3], [3.8, -12.45], [5.7, -14.15]],
  [...approach, [-0.71, -6.67], [-2.1, -7.89], [-3.62, -8.05]],
  [...crossing, [12.1, -7.7], [13.25, -7.7]],
];

export function springRoute(path: string, site: number) {
  const curve = new CatmullRomCurve3(paths[site]!.map(([x, z]) => new Vector3(x, 0, z)));
  const span = curve.getLength();
  const length = span / 16;
  const crosses = site === 2 || site === 5;
  function crossingAt(x: number) {
    let low = 0, high = 1;
    for (let i = 0; i < 16; i++) {
      const mid = (low + high) / 2;
      if (curve.getPointAt(mid).x < x) low = mid;
      else high = mid;
    }
    return high * length;
  }
  const near = crosses ? crossingAt(river.left) : length;
  const far = crosses ? crossingAt(river.right) : length;
  function sample(distance: number, side = 0) {
    const t = MathUtils.clamp(distance / length, 0, 1);
    const at = curve.getPointAt(t);
    const dir = curve.getTangentAt(t);
    at.x -= dir.z * side * 16;
    at.z += dir.x * side * 16;
    at.y = crosses ? deck(at.x) : site === 0 ? stairHeight(at.z) : 0;
    const ahead = curve.getPointAt(Math.min(1, t + 1.4 / span));
    const behind = curve.getPointAt(Math.max(0, t - 1.3 / span));
    const yaw = Math.atan2(ahead.x - behind.x, behind.z - ahead.z) * MathUtils.smoothstep(t, 0, 0.45);
    return { at, yaw, facing: Math.atan2(dir.x, dir.z) };
  }
  return {
    path, site, length, near, far,
    position: (pose: WalkPose) => sample(pose.distance, pose.side),
  };
}
