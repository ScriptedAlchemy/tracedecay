import type { crossing } from './atlasTerrain.ts';

export type WalkPose = { path: string; distance: number; side: number; facing: 1 | -1 };
export type Road = Pick<ReturnType<typeof walkRoad>, 'path' | 'near' | 'far' | 'length'> & {
  constrainSide?: (distance: number, side: number) => number;
};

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
