import * as T from 'three';
import { batch, box, group } from './models.ts';
import { finishSurface } from './surfaces.ts';
import type { RoadGrade } from './worldmap.ts';

const grades: readonly RoadGrade[] = ['rural', 'track', 'cobbled', 'avenue'];
/** Links can share a stretch. It shows the busiest route over it, not a combined count. */
export const busier = (a: RoadGrade | undefined, b: RoadGrade) =>
  a && grades.indexOf(a) > grades.indexOf(b) ? a : b;

// The walking surface ignores anything this thin. The bed lies on the lane's
// own paving, so recorded traffic never adds a step, an obstacle or a path.
const thickness = .01;
const setts = ['#8b8f96', '#a3a6aa', '#747981', '#b4b1a9'];
const flags = ['#e0a63f', '#cf8f30', '#ecb95a', '#d99a38'];

export type WornStretch = { a: T.Vector3; b: T.Vector3; grade: RoadGrade };

/** Turn and pitch a frame along one stretch of road. Local z runs from a to b. */
export function stretch(parent: T.Object3D, a: T.Vector3, b: T.Vector3) {
  const size = a.distanceTo(b);
  const run = group(parent, (a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
  run.rotation.set(-Math.asin((b.y - a.y) / size), Math.atan2(b.x - a.x, b.z - a.z), 0, 'YXZ');
  return { run, size };
}

/** Pave the verge of a verified code link by its recorded journeys. A rural
 * link keeps the bare conduit. Each busier grade is wider and differently laid,
 * so it reads from the overview and without relying on color alone. */
export function roadWear(parent: T.Group, stretches: Iterable<WornStretch>) {
  const wear = group(parent);
  wear.name = 'road-wear';
  const earth = group(wear), stone = group(wear);
  for (const { a, b, grade } of stretches) {
    if (grade === 'rural' || a.distanceTo(b) < .001) continue;
    const { run, size } = stretch(grade === 'track' ? earth : stone, a, b);
    const slab = (color: string, x: number, top: number, z: number, width: number, length: number) =>
      box(run, color, x, top - thickness / 2, z, width, thickness, length);
    // Busier beds sit a hair higher and cover a quieter one where they overlap.
    function courses(colors: readonly string[], rows: readonly number[], width: number, length: number, top: number) {
      const count = Math.max(1, Math.round(size / length));
      const step = size / count;
      for (const [row, x] of rows.entries()) {
        for (let i = 0; i < count; i++)
          slab(colors[(i * 3 + row * 5 + (i >> 1)) % colors.length]!, x, top, (i + .5) * step - size / 2, width, step - .025);
      }
    }
    if (grade === 'track') {
      slab('#7a4a28', 0, .01, 0, .68, size + .03);
      for (const side of [-1, 1]) slab('#4a2c19', side * .245, .014, 0, .1, size + .03);
    } else if (grade === 'cobbled') {
      slab('#4b4e55', 0, .011, 0, .9, size + .04);
      courses(setts, [-.37, -.22, .22, .37], .13, .25, .016);
    } else {
      slab('#7d5423', 0, .013, 0, 1.24, size + .05);
      courses(flags, [-.42, -.23, .23, .42], .17, .5, .017);
      for (const side of [-1, 1]) slab('!#fff3cf', side * .575, .019, 0, .07, size + .05);
    }
  }
  finishSurface(earth, 'earth');
  finishSurface(stone, 'stone');
  batch(wear);
}
