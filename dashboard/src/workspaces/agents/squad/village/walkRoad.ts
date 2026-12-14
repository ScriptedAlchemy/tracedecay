import type { crossing } from './atlasTerrain.ts';
import type { Plot } from './Repository.tsx';
import type { WorldMap } from './worldmap.ts';

export type WalkPose = { path: string; distance: number; side: number; facing: 1 | -1 };
export type RoadBounds = Pick<ReturnType<typeof walkRoad>, 'path' | 'near' | 'far' | 'length'>;
export type Road = RoadBounds & {
  id?: string;
  heading?: number;
  constrainSide?: (distance: number, side: number) => number;
  position?: (pose: WalkPose) => { yaw: number } | undefined;
};

export function walkOrigin(world: WorldMap, plots: readonly Plot[], slots: ReadonlyMap<string, number>) {
  const origin = world.order.find(key => (world.land.get(key)?.degree ?? 0) > 0);
  if (!origin || !plots.some(plot => plot.key === origin && plot.entry?.path === origin && plot.entry.files > 0)) return;
  const slot = slots.get(origin);
  if (slot !== undefined && Number.isSafeInteger(slot) && slot >= 0 && slot < 6) return origin;
}

export function roadBearing(road: Road) {
  if (road.heading !== undefined) return Math.atan2(Math.sin(road.heading), -Math.cos(road.heading));
  return road.position?.({ path: road.path, distance: 0, side: 0, facing: 1 })?.yaw;
}

const gateDepth = 0.014;

export function walkZone(road: Road, distance: number) {
  if (!distance) return 'Graph junction';
  if (distance >= road.length - gateDepth) return 'Gate';
  if (distance < road.near) return 'Approach';
  return distance <= road.far ? 'Bridge' : 'Courtyard';
}

export function restorePose(pose: WalkPose, before: RoadBounds, road: Road): WalkPose {
  const at = pose.distance;
  if (!at || (before.length === road.length && before.near === road.near && before.far === road.far)) return pose;
  const zone = walkZone(before, at);
  let distance: number;
  if (zone === 'Gate') {
    distance = road.length <= gateDepth ? road.length : Math.max(road.length - gateDepth, road.length - (before.length - at));
  } else if (zone === 'Approach') {
    distance = road.near * (at / before.near);
  } else if (zone === 'Bridge') {
    const fraction = before.far === before.near ? 0 : (at - before.near) / (before.far - before.near);
    distance = at === before.far ? road.far : road.near + (road.far - road.near) * fraction;
  } else {
    const fraction = (at - before.far) / (before.length - gateDepth - before.far);
    distance = road.far + Math.max(0, road.length - gateDepth - road.far) * fraction;
  }
  return advance(road, { ...pose, distance }, 0, 0, 0);
}

export function walkRoad(path: string, bridge: ReturnType<typeof crossing>, length: number) {
  const { start, end, sections, span, deck } = bridge;
  const heading = Math.atan2(end.x - start.x, end.z - start.z);
  const dx = Math.sin(heading),
    dz = Math.cos(heading);
  const near = Math.hypot(start.x, start.z);
  const far = near + span;
  function floor(distance: number) {
    if (distance < near) return start.y + 0.0095;
    if (distance > far) return end.y + 0.0095;
    const section = ((distance - near) / span) * sections;
    const a = Math.min(sections - 1, Math.floor(section));
    const low = deck(a / sections),
      high = deck((a + 1) / sections);
    return low + (high - low) * (section - a) + 0.0045;
  }
  return { path, heading, dx, dz, near, far, length, floor };
}

export function advance(road: Road, pose: WalkPose, forward: number, right: number, dt: number) {
  const stride = (0.235 * Math.min(0.08, Math.max(0, dt))) / Math.max(1, Math.hypot(forward, right));
  const distance = Math.min(road.length, Math.max(0, pose.distance + forward * stride));
  const verge = Math.max(0, road.near - distance - 0.04, distance - road.far - 0.04);
  const limit = Math.min(distance, 0.012 + Math.min(0.008, verge * 0.25));
  const lateral = Math.max(-limit, Math.min(limit, pose.side + right * stride));
  const side = road.constrainSide?.(distance, lateral) ?? lateral;
  if (distance === pose.distance && side === pose.side) return pose;
  const facing = distance === pose.distance ? pose.facing : distance > pose.distance ? 1 : -1;
  return { path: road.path, distance, side, facing } as const;
}
