import { CatmullRomCurve3, MathUtils, Vector3 } from 'three';
import type { WalkPose } from './walkRoad.ts';
import { pierHeight } from './springPier.ts';
import { millLane, bank, river, plunge, landing as dock, stairs, upper, plaza, hallLanding, deck, parapet, stairHeight, type Look } from './springRoutes.ts';

function orbit(x: number, y: number, z: number, angle: number, pitch: number, radius: number, fov: number) {
  const reach = Math.cos(pitch) * radius;
  return {
    x: x - Math.sin(angle) * reach,
    y: y - Math.sin(pitch) * radius,
    z: z + Math.cos(angle) * reach,
    angle, pitch, fov,
  };
}

export function districtOverlook(at: Vector3, offset: number, aspect: number, look: Look) {
  // Look along the open lane. At either doorstep swing back toward its center
  // so dragging the view cannot put the nearest sign between us and the walker.
  const angle = -Math.PI / 2 - offset * .22 + look.yaw * .4;
  const portrait = MathUtils.smoothstep(1.52 - aspect, 0, 1.1);
  return orbit(at.x, at.y + .8, at.z, angle, -.87 + look.pitch * .7, 16 + 2 * portrait, 50 + 16 * portrait);
}

export function coastalCamera(at: Vector3, yaw: number, aspect: number, look?: Look, arrival = 0) {
  const portrait = MathUtils.smoothstep(1.52 - aspect, 0, 1.1);
  if (look?.view) {
    if (look.view === 'overlook') {
      return orbit(-1 + 4 * portrait, 2.3, -4.5, -.55 + look.yaw,
        Math.min(-.16, -.49 + look.pitch), 37 + 3 * portrait, 46 + 21 * portrait);
    }
    return orbit(6.25, .74, -4.75, .08 + look.yaw, Math.min(-.075, -.285 + look.pitch),
      12.5 + 8 * portrait, 49 + 22 * portrait);
  }
  // Along the east quay the tower is immediately behind the traveller.
  // Slide over the channel to frame both the spring and the water below it.
  const pool = MathUtils.smoothstep(-at.z, 15.3, 19.8) * MathUtils.smoothstep(at.x, 10, 10.8);
  const approach = MathUtils.smoothstep(-at.z, 0, 4);
  const crossing = MathUtils.smoothstep(at.x, river.left - 1.2, river.left + 0.75)
    * (1 - MathUtils.smoothstep(at.x, river.right + 0.3, river.right + 2.25))
    * (1 - MathUtils.smoothstep(Math.abs(at.z - river.crossing), 0.7, 1.9));
  const waterfront = MathUtils.smoothstep(at.x, 7.8, 9) * MathUtils.smoothstep(at.z, -6.6, -4.8);
  const back = MathUtils.lerp(
    MathUtils.lerp(4.25 - 1.12 * approach - 1.25 * crossing, 2.32, waterfront),
    2.65, MathUtils.smoothstep(at.z, 5, 9),
  );
  const bearing = yaw + 0.038 * (1 - approach) + (look?.yaw ?? 0);
  const clearance = 0.58 + 0.64 * MathUtils.smoothstep(-at.z, 4.3, 7.7);
  const limit = Math.asin(MathUtils.clamp((at.x + clearance) / back, -1, 1));
  const constrained = Math.min(bearing, limit);
  const blend = MathUtils.smoothstep(-at.z, 1, 2.6) * (1 - MathUtils.smoothstep(-at.z, 8, 9.4));
  const free = MathUtils.lerp(bearing, constrained, blend * MathUtils.smoothstep(at.x, -8, -5) * (1 - MathUtils.smoothstep(at.x, 2, 3)));
  const angle = MathUtils.lerp(free, yaw + (look?.yaw ?? 0) * 0.45, crossing);
  const tilt = (look?.pitch ?? 0) * (1 - 0.67 * crossing);
  const height = 1.68 + 0.33 * portrait - tilt * 3.8;
  // Leave space below the traveller for a doorstep card on a narrow panel.
  const pitch = -0.13 * MathUtils.smoothstep(at.z, 5, 9) - 0.17 * waterfront - 0.067 - 0.09 * approach - portrait * (0.08 + arrival * 0.36) + tilt;
  const x = at.x - Math.sin(angle) * back + 0.15 * (1 - approach);
  const z = at.z + Math.cos(angle) * back;
  const climb = (first: number, count: number) =>
    MathUtils.clamp((-at.z - first) / stairs.depth + 0.5, 0, count) * stairs.height;
  const elevation = at.x < 1 && -at.z > stairs.first - stairs.depth
    ? climb(stairs.first, stairs.count) + (at.x < -3 ? climb(upper.first, upper.count) : 0)
    : at.y;
  // Ease the camera over the crest before the parapet can hide the descent.
  const floor = MathUtils.lerp(elevation, parapet(at.x), crossing);
  const rise = Math.max(0, parapet(x) - floor);
  const lift = crossing * (0.38 + rise);
  const target = 0.74 + 0.25 * portrait + arrival * 0.42 * portrait;
  const bridgePitch = Math.atan2(target - height - lift, back);
  const pan = look?.yaw ?? 0;
  return {
    x: MathUtils.lerp(x, plunge.x + 0.7 - Math.sin(pan) * 2, pool),
    y: MathUtils.lerp(floor + height + lift, 2.65 - tilt * 2, pool),
    z: z + pool * (1.18 + portrait),
    angle: MathUtils.lerp(angle, 0.036 + pan * 0.6, pool),
    pitch: MathUtils.lerp(MathUtils.lerp(pitch, bridgePitch, crossing), -0.2 + tilt, pool),
    fov: 51 + waterfront * 14 + 23 * portrait + 7 * approach + 12 * crossing + 4 * pool,
  };
}

const approach = [[0, 0], [0, -3], [-0.22, -5]];
const crossing = [...approach, [0.45, -6.94], [2.25, -7.7], [4, -7.7], [9, -7.7], [10.45, -7.7]];
// Pedestrian addresses are entirely independent of the repository graph.
const landing = stairs.first + stairs.depth * stairs.count;
const highSteps = [...approach, [-0.15, -7.7], [0, -stairs.first], [0, -landing]];
const upperLane = [...highSteps, [-0.5, -15.96], [-3.5, -16], [-5.84, -16.18],
  [upper.x, -upper.first], [upper.x, -plaza]];
const paths = {
  hall: [...highSteps, [0, -landing - hallLanding]],
  workshop: [[0, 0], [-0.4, -0.32], [-1.48, -0.57]],
  observatory: [...crossing, [11.65, -8.12], [12.54, -9.46], [13.64, -10.23], [13.84, -10.98]],
  glasshouse: [...approach, [0.2, -8], [1.95, -10.3], [3.8, -12.45], [5.7, -14.15]],
  library: [...approach, [-0.71, -6.67], [-2.1, -7.89], [-3.62, -8.05]],
  pier: [[0, 0], [0, -3.3], [0.35, -4.95], [1.32, -5.7], [2.25, -5.7], [3.96, -5.7]],
  cottage: [...crossing, [12.1, -7.7], [12.84, -7.7]],
  forge: [...upperLane, [upper.x, -24.5]],
  mill: millLane,
  dock: [...crossing, [11.59, -7.41], [12.12, -6.21], [12.37, -3.2], [12.64, 1.1],
    [12.36, 2.86], [11.39, dock.center], [river.right, dock.center], [9.38, 3.25], [9.23, 2.34]],
  falls: [...crossing, [11.32, -8.11], [11.42, -9.6], [11.42, -13.6], [11.48, -17.3],
    [11.45, -19.1], [11.08, -20.18]],
};

export type Address = keyof typeof paths;
export const addresses = Object.keys(paths) as Address[];

export function coastalRoute(path: Address) {
  const points = paths[path];
  const curve = points instanceof CatmullRomCurve3 ? points : new CatmullRomCurve3(points.map(([x, z]) => new Vector3(x, 0, z)));
  const span = curve.getLength();
  const length = span / 16;
  const crosses = path === 'observatory' || path === 'cottage' || path === 'falls' || path === 'dock';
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
  function constrainSide(distance: number, side: number) {
    if (path === 'falls') return MathUtils.clamp(side, -0.008, 0.008);
    if (path === 'pier') return MathUtils.clamp(side, -0.006, 0.006);
    if (path !== 'glasshouse') return side;
    const bend = MathUtils.smoothstep(distance, 0.56, 0.62) - MathUtils.smoothstep(distance, 0.86, 0.91);
    const limit = 0.02 - 0.016 * bend;
    return MathUtils.clamp(side, -limit * (1 - MathUtils.smoothstep(distance, 0.88, 0.93)), limit);
  }
  function floor(x: number, z: number) {
    if (path === 'dock' && z > river.crossing + river.width) return 0;
    if (crosses) return deck(x) + (x > river.left && x < river.right ? 0.005 : 0);
    if (path === 'hall' || path === 'forge' || path === 'mill') return stairHeight(z, path !== 'hall');
    if (path === 'pier') return pierHeight(x - bank(-5.7), z + 5.7);
    return 0;
  }
  function sample(distance: number, side = 0) {
    const t = MathUtils.clamp(distance / length, 0, 1);
    const at = curve.getPointAt(t);
    const dir = curve.getTangentAt(t);
    side = constrainSide(distance, side);
    at.x -= dir.z * side * 16;
    at.z += dir.x * side * 16;
    if (crosses && (path !== 'dock' || distance < far)) at.y = deck(at.x);
    if (path === 'hall') at.y = stairHeight(at.z);
    if (path === 'forge' || path === 'mill') at.y = stairHeight(at.z, true);
    if (path === 'pier') at.y = floor(at.x, at.z);
    const ahead = curve.getPointAt(Math.min(1, t + 1.4 / span));
    const behind = curve.getPointAt(Math.max(0, t - 1.3 / span));
    const yaw = path === 'mill' ? Math.atan2(ahead.x - behind.x, behind.z - ahead.z) * MathUtils.smoothstep(t, 0, .12)
      : path === 'workshop' ? -0.23 * MathUtils.smoothstep(t, 0, 1)
      : Math.atan2(ahead.x - behind.x, behind.z - ahead.z) * MathUtils.smoothstep(t, 0, 0.45);
    // Turn toward the pool as the lane ends, keeping the way back on the same street.
    const turn = path === 'falls' ? MathUtils.smoothstep(t, 0.84, 1) : 0;
    const bearing = MathUtils.lerp(yaw, Math.atan2(plunge.x - at.x, at.z - plunge.z), turn);
    // Look back along the water from the timber apron.
    const view = path === 'dock' && at.z > 1
      ? MathUtils.lerp(yaw, -0.46, MathUtils.smoothstep(t, 0.95, 1)) : bearing;
    return { at, yaw: view, facing: turn ? Math.atan2(Math.sin(bearing), -Math.cos(bearing)) : Math.atan2(dir.x, dir.z) };
  }
  return {
    path, length, near, far, constrainSide, floor,
    position: (pose: WalkPose) => sample(pose.distance, pose.side),
  };
}
