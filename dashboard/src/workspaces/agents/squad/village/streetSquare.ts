import { CylinderGeometry, type Group } from 'three';
import type { SquareGround } from './coastalDistrict.ts';
import { ball, box, disc, group, point, shape, tau } from './models.ts';
import { brush } from './paint.ts';
import { water } from './streetCreeks.ts';
import { finishSurface } from './surfaces.ts';
import { canopyMass, canopyTree, meadowClump } from './vegetation.ts';

const stones = ['#b79b83', '#c9ad92', '#a38b78', '#d4bc9f'];
const timber = '#7b4c30';
const ring = new CylinderGeometry(1, 1.06, 1, 16, 1, true);
ring.userData.shared = true;

const corner = 1.5;
/** How far a square reaches from the middle of its lane, with rounded outer corners. */
export function squareReach({ left, right, depth }: SquareGround, x: number) {
  const inset = Math.max(0, corner - Math.min(x - left, right - x));
  return depth - corner + Math.sqrt(Math.max(0, corner * corner - inset * inset));
}

function basin(root: Group, radius: number, height: number) {
  shape(root, ring, stones[0]!, 0, height / 2, 0, radius, height, radius);
  const blocks = Math.ceil(radius * 9);
  for (let i = 0; i < blocks; i++) {
    const angle = tau * i / blocks;
    const cap = box(root, stones[i % stones.length]!, Math.cos(angle) * radius, height, Math.sin(angle) * radius,
      .2, .13, tau * radius / blocks - .02);
    cap.rotation.y = -angle;
  }
  disc(root, water(true), 0, height - .16, 0, radius - .08, .04);
}

function well(root: Group) {
  basin(root, .68, .62);
  for (const side of [-1, 1]) box(root, timber, side * .72, 1.05, 0, .11, 2.1, .11);
  box(root, '#5e3825', 0, 1.62, 0, 1.5, .09, .09);
  for (const side of [-1, 1]) {
    const slope = box(root, '#a4513b', 0, 2.2, side * .34, 1.86, .07, .86);
    slope.rotation.x = side * .62;
  }
  box(root, '#6d402b', 0, 2.44, 0, 1.94, .09, .12);
  disc(root, '#8a5c36', .16, 1.12, 0, .14, .24);
  box(root, '#d8c49a', .16, 1.42, 0, .025, .4, .025);
}

function fountain(root: Group) {
  basin(root, 1.35, .46);
  disc(root, stones[1]!, 0, .55, 0, .24, 1.1);
  disc(root, stones[3]!, 0, 1.12, 0, .68, .13);
  disc(root, water(true), 0, 1.18, 0, .58, .04);
  disc(root, stones[2]!, 0, 1.42, 0, .13, .5);
  ball(root, stones[3]!, 0, 1.76, 0, .2);
}

function shadeTree(root: Group, seed: number, scale: number) {
  const tree = canopyTree(root, seed, seed & 1 ? 'blossom' : 'green');
  tree.scale.setScalar(scale);
  tree.position.y = .3 - .03 * scale;
  disc(root, '#6f5238', 0, .17, 0, .7, .3);
  for (let i = 0; i < 8; i++) {
    const angle = tau * i / 8;
    const seat = box(root, stones[i % stones.length]!, Math.cos(angle) * .76, .2, Math.sin(angle) * .76, .24, .4, .58);
    seat.rotation.y = -angle;
  }
}

function bench(root: Group) {
  box(root, timber, 0, .36, 0, 1.25, .07, .36);
  for (const x of [-.48, .48]) box(root, '#51342a', x, .17, 0, .09, .34, .3);
}

// Each package gets one civic centrepiece, sized by its square. These props
// say nothing about the code. The lane and its camera corridor stay clear.
export function squareDetails(parent: Group, seed: number, ground: SquareGround, y: number, center: (x: number) => number) {
  const random = brush(seed ^ 0x51a7e);
  const { side, left, right, lots } = ground;
  const root = group(parent);
  root.name = 'package-square';
  const middle = (left + right) / 2, width = right - left;
  const place = (x: number, depth: number) => {
    const spot = group(root, x, y, center(x) + side * depth);
    if (side > 0) spot.rotation.y = Math.PI;
    return spot;
  };

  const centre = place(middle, lots > 1 ? 4.6 : 4.8);
  centre.name = 'square-centrepiece';
  if (lots === 1) well(centre);
  else if (lots === 2) shadeTree(centre, seed, 3.3);
  else fountain(centre);
  if (lots === 2) well(place(left + 1.9, 5));
  if (lots === 3) for (const x of [left + 2.6, right - 2.6]) shadeTree(place(x, 4.9), seed ^ Math.round(x * 8), 3);
  if (lots > 1) bench(place(right - (lots === 2 ? 1.8 : 5.2), 5.5));

  // A low planted wall follows the rounded far edge and leaves the front open.
  const edge: { x: number; z: number }[] = [];
  const inner = corner - .14;
  const rim = (x: number, depth: number) => edge.push({ x, z: center(x) + side * depth });
  const turns = 5, count = Math.ceil((width - 2 * corner) / .5);
  for (let i = 0; i < turns; i++) {
    const angle = Math.PI / 2 * i / turns;
    rim(left + corner - inner * Math.cos(angle), ground.depth - corner + inner * Math.sin(angle));
  }
  for (let i = 0; i <= count; i++) rim(left + corner + (width - 2 * corner) * i / count, ground.depth - .14);
  for (let i = turns - 1; i >= 0; i--) {
    const angle = Math.PI / 2 * i / turns;
    rim(right - corner + inner * Math.cos(angle), ground.depth - corner + inner * Math.sin(angle));
  }
  for (const [i, b] of edge.entries()) {
    const a = edge[i - 1];
    if (!a) continue;
    const dx = b.x - a.x, dz = b.z - a.z;
    const length = Math.hypot(dx, dz);
    const block = group(root, a.x + dx / 2, y, a.z + dz / 2);
    block.rotation.y = -Math.atan2(dz, dx);
    box(block, stones[Math.floor(random() * stones.length)]!, 0, .21, 0, length - .015, .46, .27);
    box(block, '#dcc3a0', 0, .47, 0, length, .08, .35);
    if (i % 3 === 1) {
      const shrub = shape(block, canopyMass, random() < .5 ? '#577934' : '#8aa544', 0, .56, 0, .3, .2, .19);
      shrub.rotation.y = random() * tau;
    } else if (i % 3 === 2) {
      const flowers = meadowClump(block, Math.floor(random() * 0x100000000));
      flowers.position.y = .48;
    }
  }
  // Two finials mark the opening from the avenue and from the overview.
  for (const x of [left + .22, right - .22]) {
    const pier = place(x, 2.8);
    box(pier, stones[1]!, 0, .5, 0, .34, 1, .34);
    box(pier, '#dcc3a0', 0, 1.03, 0, .46, .1, .46);
    point(pier, '#8f4a37', 0, 1.24, 0, .2, .34);
  }
  finishSurface(root, 'stone', mesh => stones.includes(mesh.userData.tint as string) && mesh.geometry !== ring);
}
