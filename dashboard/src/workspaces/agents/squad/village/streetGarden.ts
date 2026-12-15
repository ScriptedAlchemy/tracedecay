import type { Group } from 'three';
import { box, group, shape, tau } from './models.ts';
import { brush } from './paint.ts';
import type { Front } from './streetRoad.ts';
import { finishSurface } from './surfaces.ts';
import { canopyMass, meadowClump } from './vegetation.ts';

const blossom = [
  ['#bd4669', '#ef7892', '#ffd3c4'],
  ['#ffb08e', '#ffddc4', '#fff8e7'],
  ['#ce476f', '#ffabc8', '#fff2e9'],
];
const leaves = ['#426b39', '#749435', '#457c47', '#95ad48'];

// Share the orchard's small crown mesh for both leaf masses and blossom
// clusters. Tier the colours around a single centre so they read from above.
function floweringShrub(bed: Group, random: () => number, palette: readonly string[], tree: boolean) {
  if (tree) {
    const stem = group(bed);
    box(stem, '#75452a', 0, .21, 0, .074, .49, .074);
    finishSurface(stem, 'timber');
  }
  const h = tree ? .44 : .11;
  const radius = tree ? .41 : .34;
  shape(bed, canopyMass, '#4b813e', 0, h, 0, radius, .245, radius);
  const phase = random() * tau;
  for (let i = 0; i < 6; i++) {
    const angle = phase + i * 2.4;
    const spread = radius * Math.sqrt(1 - i / 6) * .79;
    const size = (.35 + random() * .19) * radius;
    const crown = shape(bed, canopyMass, palette[Math.floor(i / 2)]!,
      Math.cos(angle) * spread, h + .065 + .027 * i, Math.sin(angle) * spread, size, size * .74, size * .92);
    crown.rotation.y = angle;
  }
}

// Keep each bed between its own edge of the lane and the existing porch
// planters. The two fences follow the curve independently of the house.
export function frontGarden(parent: Group, seed: number, front: Front, y: number,
  gate: number, bank: (x: number, side: number) => number) {
  const { x, side, workbench } = front;
  const random = brush(seed);
  const pale = random() < .31;
  const rail = pale ? '#e5ce9a' : '#a06137';
  const wood = pale ? '#b7875d' : '#653b2c';
  const beds = group(parent);
  beds.name = 'front-garden';
  for (const sign of [-1, 1]) {
    // coastalResidents places a workbench, rail and flowers along the
    // house's positive local X axis, mirrored across the lane.
    if (workbench && sign === -side) continue;
    const inner = x + sign * 1.26, outer = x + sign * 2.22;
    const start = bank(inner, side) + side * .31;
    const end = bank(outer, side) + side * .31;
    const dx = outer - inner, dz = end - start;
    const span = Math.hypot(dx, dz);
    const fence = group(beds, inner, y, start);
    fence.rotation.y = -Math.atan2(dz, dx);
    fence.name = 'garden-fence';
    const h = .29 + random() * .175;
    for (const offset of [0, span]) {
      box(fence, wood, offset, h / 2 - .025, 0, .105, h + .05, .105);
      box(fence, rail, offset, h, 0, .145, .057, .145);
      box(fence, '#efb866', offset, h + .04, 0, .087, .039, .087);
    }
    for (const lift of [.31, .75]) box(fence, rail, span / 2, h * lift, 0, span - .103, .066, .066);
    finishSurface(fence, 'timber');

    // Short stone returns frame the path. Stop before the porch planters.
    const run = side * (gate - start) - .66;
    const blocks = Math.ceil(run / .36);
    for (let j = 0; j < blocks; j++) {
      box(beds, pale ? '#bb9574' : '#dbb796', inner, y + .038,
        start + side * (.065 + run * (j + .5) / blocks), .105, .142, run / blocks - .014);
    }

    // A curved bank can leave substantially different planting depths on
    // opposite sides of one door. Keep the tallest crown under eye level.
    const from = (start + end) / 2 + side * .09;
    const depth = side * (gate - from) - .56;
    if (depth < .2) continue;
    const variety = random();
    const palette = blossom[Math.floor(random() * blossom.length)]!;
    const tree = depth > 1.05 && variety < .34;
    const hedge = variety > .78;
    const count = tree ? 1 : depth > 1.28 ? 2 : 1;
    for (let i = 0; i < count; i++) {
      const px = (inner + outer) / 2 + sign * ((i - .5) * .18 + .16 * random());
      const pz = from + side * depth * (i + .5) / count;
      if (hedge || (i === 1 && variety < .57)) {
        shape(beds, canopyMass, leaves[Math.floor(random() * leaves.length)]!,
          px, y + .04, pz, .32 + random() * .11, .18 + random() * .17, depth * .51 / count);
      } else {
        const bush = group(beds, px, y, pz);
        bush.scale.z = Math.min(1, depth / count / (tree ? 1.15 : .99));
        floweringShrub(bush, random, palette, tree);
      }
    }
    if (hedge || variety < .57) {
      const flowers = meadowClump(beds, seed ^ sign);
      flowers.position.set(inner + dx * .32, y + .03, from + side * depth * .31);
      flowers.scale.setScalar(Math.min(depth, 1.27 + random() * .31));
      flowers.rotation.y = random() * Math.PI;
    }
  }
  finishSurface(beds, 'stone', mesh => mesh.parent === beds && mesh.geometry !== canopyMass);
  finishSurface(beds, 'foliage', mesh => mesh.geometry === canopyMass);
}
