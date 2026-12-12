import * as T from 'three';
import { region } from './region.ts';
import { paper, brush } from './paint.ts';
import { batch, group, panel, point, v } from './models.ts';

// A folded map has a different scale to the street. Keep the busiest landmarks in the middle
// and use the same page indices for jumping back down to ground level.
export function atlas(count: number, seed: number, middle: T.Vector3, width: number, depth: number) {
  const surface = new T.Group();
  const random = brush(seed);
  const positions: T.Vector3[] = [];
  const size = Math.max(width, depth) * 1.65;
  const { c, dab, finish, wash } = paper(1280, 1280, seed);
  const land = region(seed);
  c.fillStyle = wash([land.water[2]!, land.water[1]!, land.water[0]!, land.water[2]!]);
  c.fillRect(0, 0, 1280, 1280);
  c.translate(640, 640);
  c.scale(1280 / size, 1280 / size);
  for (let i = 0; i < 4900; i++) {
    dab(
      i % 2 ? '#b9eecc3a' : '#15566c27',
      (random() - 0.5) * size,
      (random() - 0.5) * size,
      size * (0.001 + random() * 0.008),
      0.12 + random() * 0.36,
      -0.08,
    );
  }
  const rows = Math.max(1, Math.round(Math.sqrt((count * depth) / width)));
  const columns = Math.ceil(count / rows);
  const dx = (width * 0.86) / columns,
    dz = (depth * 0.76) / rows;
  const step = Math.min(dx, dz);
  // Stagger the headlands on either bank of a winding channel.
  const sites = Array.from({ length: rows * columns }, (_, i) => {
    const row = Math.floor(i / columns),
      col = i % columns;
    const x = (col - (columns - 1) / 2 + (row % 2 ? 0.12 : -0.12) + (random() - 0.5) * 0.16) * dx;
    const z = (row - (rows - 1) / 2 + 0.14 * Math.sin(col * 1.8) + 0.09 * (random() - 0.5)) * dz;
    return { x, z };
  })
    .sort((a, b) => Math.hypot(a.x, a.z) - Math.hypot(b.x, b.z))
    .slice(0, count);
  for (const [i, site] of sites.entries()) {
    const { x, z } = site;
    positions.push(v(x + middle.x, 0, z + middle.z));
    if (!i) continue;
    const near = sites
      .slice(0, i)
      .sort((a, b) => Math.hypot(a.x - x, a.z - z) - Math.hypot(b.x - x, b.z - z))[0]!;
    const trail = new Path2D();
    trail.moveTo(x, z);
    trail.quadraticCurveTo((near.x + x) * 0.5 + step * 0.38, (near.z + z) * 0.5 - step * 0.25, near.x, near.z);
    for (const [color, w] of [
      ['#345f53', 0.22],
      ['#d5a66a', 0.13],
      ['#f5d188', 0.08],
    ] as const) {
      c.strokeStyle = color;
      c.lineWidth = w * step;
      c.stroke(trail);
    }
  }
  for (const { x, z } of sites) {
    const a = random() * 0.86 - 0.43;
    const radius = step * (0.37 + random() * 0.1);
    const edge = Array.from({ length: 13 }, (_, i) => {
      const angle = (i / 13) * Math.PI * 2;
      return {
        x: x + Math.cos(angle) * radius * 0.81,
        z: z + Math.sin(angle) * radius * 0.61,
        r: radius * (0.18 + 0.2 * random()),
      };
    });
    for (const [color, k, y] of [
      ['#83d6ba', 1.19, 0.12],
      ['#ffdf98', 1.07, 0.09],
      ['#ab7941', 1, 0.075],
      [land.grass[1]!, 0.96, 0],
      [land.grass[2]!, 0.84, 0],
    ] as const) {
      dab(color, x, z + radius * y, radius * k, radius * 0.78 * k, a);
      for (const dot of edge) dab(color, dot.x, dot.z + radius * y, dot.r * k, dot.r * 0.85 * k, a);
    }
    for (let j = 0; j < 96; j++)
      dab(
        j % 2 ? '#25593a33' : '#ecf48a55',
        x + (random() - 0.5) * radius * 1.45,
        z + (random() - 0.5) * radius * 1.09,
        radius * 0.04,
        radius * 0.018,
        a,
      );
    for (let j = 0; j < 9; j++) {
      const side = j % 2 === 0 ? -1 : 1;
      const t = group(
        surface,
        middle.x + x + side * radius * (0.5 + random() * 0.42),
        0,
        middle.z + z + radius * (random() - 0.7) * 0.89,
      );
      const k = radius * (0.11 + random() * 0.17);
      point(
        t,
        ['#255e4f', '#498353', '#305e44', '#db8043'][Math.floor(random() * 4)]!,
        0,
        k * 0.7,
        0,
        k * 0.64,
        k * 1.83,
      );
      point(t, '#71a24a', 0, k * 1.4, 0, k * 0.46, k * 1.36);
    }
  }
  panel(
    surface,
    new T.MeshBasicMaterial({ map: finish(20) }),
    middle.x,
    -0.01,
    middle.z,
    size,
    size,
  ).rotation.x = -Math.PI / 2;
  batch(surface);
  return { surface, positions, scale: Math.max(0.5, step / 12.6) };
}
