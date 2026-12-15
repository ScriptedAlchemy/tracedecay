import * as T from 'three';
import { type DistrictSite, laneBend, streetHeight, turn } from './coastalDistrict.ts';
import { box, shape } from './models.ts';
import { brush } from './paint.ts';
import { canopyMass, meadowClump } from './vegetation.ts';

export type Front = Pick<DistrictSite, 'x' | 'side'>;

// Sweep a single strip along the same bend as districtRoute. Widen its two
// banks independently: a spare lot across from a door stays a meadow.
export function streetRoad(parent: T.Group, seed: number, paving: T.Material, start: number,
  lane: number, left: number, right: number, fronts: readonly Front[]) {
  const y = streetHeight(lane), middle = lane - start;
  const stamp = seed ^ Math.imul(lane, 0x45d9f3b);
  const phase = brush(stamp)() * Math.PI * 2;
  const cap = 1.68;
  function bank(x: number, side: number) {
    const bend = laneBend(x);
    const wave = Math.sin(x * 1.48 + side * phase) * .105 + Math.sin(x * 4.3 - phase) * .04;
    const end = Math.min(0, x - left) / cap;
    let width = (.97 + wave + .43 * T.MathUtils.smoothstep(x, right - 1.5, right))
      * Math.sqrt(Math.max(0, 1 - end * end));
    for (const front of fronts) {
      const dx = Math.abs(x - front.x);
      if (side !== front.side || dx >= 1.44) continue;
      // The threshold is straight across the facade even on a tight bend.
      const sill = turn + .78 - .12 * dx * dx + side * (laneBend(front.x) - bend);
      width = T.MathUtils.lerp(sill, width, T.MathUtils.smoothstep(dx, .72, 1.44));
    }
    return middle + bend + side * width;
  }

  const steps = Math.ceil((right - left + cap) * 10);
  const strip = new T.PlaneGeometry(1, 1, steps, 1);
  const position = strip.getAttribute('position'), uv = strip.getAttribute('uv');
  for (const side of [-1, 1]) {
    const random = brush(stamp ^ side);
    let prevX = left - cap, prevZ = bank(prevX, side);
    for (let i = 0; i <= steps; i++) {
      const x = T.MathUtils.lerp(left - cap, right, i / steps), z = bank(x, side);
      const index = side < 0 ? i : i + steps + 1;
      position.setXYZ(index, x, y, z);
      uv.setXY(index, (x + 10) / 20, (6 - start % 32 - z) / 32);
      // Measure along the contour so the edging turns up each apron instead
      // of cutting across it. Leave breaks where turf meets the cobbles.
      const dx = x - prevX, dz = z - prevZ, length = Math.hypot(dx, dz);
      if (length < .33) continue;
      if (random() < .82) {
        const tint = ['#c7a47f', '#ba9271', '#a18d79', '#ddbd91'][Math.floor(random() * 4)]!;
        const stone = box(parent, tint, x - dx / 2, y, z - dz / 2, length - .025, .07 + random() * .05, .13 + random() * .06);
        stone.rotation.y = -Math.atan2(dz, dx);
      }
      prevX = x;
      prevZ = z;
    }

    // Low planting in the spaces between approaches; no new destinations.
    for (let x = right - .68; x > left - 2.45; x -= .76 + random() * .54) {
      if (fronts.some(front => front.side === side && Math.abs(front.x - x) < 1.82)) continue;
      const z = middle + laneBend(x) + side * (1.55 + random() * .35);
      const shrub = shape(parent, canopyMass, random() < .5 ? '#628739' : '#8ba644',
        x, y, z + side * .24, .35 + random() * .3, .16 + random() * .21, .4);
      shrub.rotation.y = random() * Math.PI;
      const flowers = meadowClump(parent, Math.floor(random() * 0x100000000), random() < .78);
      flowers.scale.setScalar(1.1 + random() * .4);
      flowers.position.set(x, y - .04, z);
    }
  }
  strip.computeVertexNormals();
  shape(parent, strip, paving, 0, 0, 0);
}
