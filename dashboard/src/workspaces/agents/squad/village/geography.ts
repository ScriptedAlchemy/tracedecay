import { v } from './models.ts';
import { brush } from './paint.ts';
import { squadHash } from '../layout.ts';
import { type Resident } from './residents.ts';

export type Street = readonly Resident[];
export const stream = (z: number) => 1.8 * Math.sin(z * 0.105) + 0.64 * Math.cos(z * 0.26);

// Each bank grows in rings. The river and the first row of gardens keep their original addresses.
export function lots(count: number) {
  const centers: ReturnType<typeof v>[] = [];
  const random = brush(90);
  function add(x: number, z: number) {
    if (centers.length === count) return;
    const side = x < 0 ? -1 : 1;
    centers.push(
      v(
        21 * x + side * 2.7 + 1.2 * Math.sin(z * 2.1) + (random() - 0.5) * 1.6,
        0,
        29 * z + Math.sin(4 * x) * 2.3 + (random() - 0.5) * 1.8,
      ),
    );
  }
  add(-0.5, 0);
  add(0.5, 0);
  for (let n = 1; centers.length < count; n++) {
    for (let x = -0.5; x >= -n - 0.5; x--) add(x, -n);
    for (let z = 1 - n; z <= n; z++) add(-n - 0.5, z);
    for (let x = 0.5 - n; x <= n + 0.5; x++) add(x, n);
    for (let z = n - 1; z >= -n; z--) add(n + 0.5, z);
    for (let x = n - 0.5; x >= 0.5; x--) add(x, -n);
  }
  return centers;
}

export function addressOf(row: Resident, center: ReturnType<typeof v>) {
  const direction = row.place % 2 === 0 ? -1 : 1;
  const seed = squadHash(row.actor.id);
  const house = center.clone();
  house.x += direction * (4.64 + 0.44 * Math.sin(seed));
  house.z += (row.place < 2 ? -8.4 : 4.9) + 0.74 * Math.cos(seed);
  const at = house.clone();
  at.z += 3.7;
  at.x -= direction * 0.94;
  return { house, at, angle: -direction * (0.08 + (0.15 * (seed % 7)) / 7) };
}

// Leave an orchard clearing beyond the westernmost plots, level with the main bridge.
export function orchardCenter(centers: readonly ReturnType<typeof v>[]) {
  return v(Math.min(...centers.map((p) => p.x)) - 16, 0, 0);
}
