import { CatmullRomCurve3, MathUtils, Vector3 } from 'three';
import type { WalkPose } from './walkRoad.ts';
import { pierHeight } from './springPier.ts';
import { bank, river, stairs, terrace, hallLanding, deck, parapet, stairHeight, type Look } from './springRoutes.ts';

export function coastalCamera(at: Vector3, yaw: number, aspect: number, look?: Look, arrival = 0) {
  const portrait = MathUtils.smoothstep(1.52 - aspect, 0, 1.1);
  if (look?.view) {
    const above = look.view === 'overlook';
    const angle = (above ? -0.14 : 0.13) + look.yaw;
    const pitch = Math.min(above ? -0.16 : -0.075, (above ? -0.435 : -0.285) + look.pitch);
    const radius = above ? 24.5 + 7 * portrait : 12.5 + 1.6 * portrait;
    const reach = Math.cos(pitch) * radius;
    return {
      x: (above ? 4.4 : 6.25) - Math.sin(angle) * reach,
      y: (above ? 3.52 : 0.74) - Math.sin(pitch) * radius,
      z: (above ? -9.7 : -4.75) + Math.cos(angle) * reach,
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
  // Leave space below the traveller for a doorstep card on a narrow panel.
  const pitch = -0.067 - 0.09 * approach - portrait * (0.08 + arrival * 0.36) + tilt;
  const x = at.x - Math.sin(angle) * back + 0.15 * (1 - approach);
  const z = at.z + Math.cos(angle) * back;
  // Looking downhill, lift the camera over the flight behind the walker.
  if (Math.abs(at.z - river.crossing) < 1.9 && at.x >= river.left - 0.5 && at.x <= river.right + back) {
    const floor = parapet(at.x);
    const lift = Math.max(0, parapet(x) - floor);
    const slope = (parapet(at.x + 0.8) - parapet(at.x - 0.8)) / 1.6;
    return { x, y: floor + height + lift, z, angle,
      pitch: pitch - Math.atan2(lift, back) + Math.max(0, slope) * 0.12, fov: 62 + 21 * portrait };
  }
  const elevation = at.y > 0 && -at.z >= stairs.first
    ? Math.min(terrace, ((-at.z - stairs.first) / stairs.depth + 0.5) * stairs.height)
    : at.y;
  return { x, y: elevation + height, z, angle, pitch, fov: 51 + 23 * portrait + 7 * approach };
}

const approach = [[0, 0], [0, -3], [-0.22, -5]];
const crossing = [...approach, [0.45, -6.94], [2.25, -7.7], [4, -7.7], [9, -7.7], [10.45, -7.7]];
// Pedestrian addresses are entirely independent of the repository graph.
const paths = {
  hall: [...approach, [-0.15, -7.7], [0, -stairs.first], [0, -stairs.first - stairs.depth * stairs.count - hallLanding]],
  workshop: [[0, 0], [-0.4, -0.32], [-1.48, -0.57]],
  observatory: [...crossing, [11.7, -8.02], [12.15, -9.55], [12.15, -10.98]],
  glasshouse: [...approach, [0.2, -8], [1.95, -10.3], [3.8, -12.45], [5.7, -14.15]],
  library: [...approach, [-0.71, -6.67], [-2.1, -7.89], [-3.62, -8.05]],
  pier: [[0, 0], [0, -3.3], [0.35, -4.95], [1.32, -5.7], [2.25, -5.7], [3.96, -5.7]],
  cottage: [...crossing, [12.1, -7.7], [13.25, -7.7]],
};

export type Address = keyof typeof paths;
export const addresses = Object.keys(paths) as Address[];

export function coastalRoute(path: Address) {
  const curve = new CatmullRomCurve3(paths[path].map(([x, z]) => new Vector3(x, 0, z)));
  const span = curve.getLength();
  const length = span / 16;
  const crosses = path === 'observatory' || path === 'cottage';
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
    if (path === 'pier') side = MathUtils.clamp(side, -0.006, 0.006);
    at.x -= dir.z * side * 16;
    at.z += dir.x * side * 16;
    if (crosses) at.y = deck(at.x);
    if (path === 'hall') at.y = stairHeight(at.z);
    if (path === 'pier') at.y = pierHeight(at.x - bank(-5.7));
    const ahead = curve.getPointAt(Math.min(1, t + 1.4 / span));
    const behind = curve.getPointAt(Math.max(0, t - 1.3 / span));
    const yaw = path === 'workshop' ? -0.23 * MathUtils.smoothstep(t, 0, 1)
      : Math.atan2(ahead.x - behind.x, behind.z - ahead.z) * MathUtils.smoothstep(t, 0, 0.45);
    return { at, yaw, facing: Math.atan2(dir.x, dir.z) };
  }
  return {
    path, length, near, far,
    position: (pose: WalkPose) => sample(pose.distance, pose.side),
  };
}
