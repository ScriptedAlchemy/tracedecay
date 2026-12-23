import { BoxGeometry, IcosahedronGeometry, type Group } from 'three';
import { avenue, laneBend } from './coastalDistrict.ts';
import { avenueOffset, laneSpacing } from './avenue.ts';
import { box, disc, group, shape, tau } from './models.ts';
import { surface } from './surfaces.ts';
import { brush } from './paint.ts';
import { canopyMass, canopyTree, meadowClump } from './vegetation.ts';

/** The height of the avenue a planting stands beside. */
type Height = (z: number) => number;
const stone = ['#ad8973', '#b29881', '#957868', '#c1a68a'];
const petals = ['#fff1cb', '#f3a5ab', '#ffd97b'];
const plantingSalt = 0x5bd1e995;
const block = new BoxGeometry();
const sprig = new IcosahedronGeometry(1);
block.userData.shared = sprig.userData.shared = true;

// The outer face of each shelf looks down the slope. Stagger the masonry,
// planting and height along the contour, keeping the roots on their own turf.
function plantedWall(parent: Group, seed: number, count: number, base: number, name = 'orchard-bed') {
  const random = brush(seed);
  // Keep lifts and masonry stable when the planting changes.
  const planting = brush(seed ^ plantingSalt);
  const phase = random() * tau;
  const parity = Math.floor(random() * 2);
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(phase + i * .86);
    const lift = base + .35 * wave + random() * .12;
    const bed = group(parent, (i - (count - 1) / 2) * 3, lift, .48 * wave);
    bed.name = name;
    const height = lift + 1.36;
    shape(bed, block, '#857462', 0, -height / 2, 0, 3, height, 3.1);
    shape(bed, block, surface('earth'), 0, -.03, 0, 3, .14, 3.12).userData.tint = '#849e42';
    const petal = petals[Math.floor(planting() * petals.length)]!;
    const plantSeed = Math.floor(planting() * 0x100000000);
    for (let j = 0; j < 4; j++) {
      const x = (j - 1.5) * .75;
      const tint = stone[Math.floor(random() * stone.length)]!;
      shape(bed, block, tint, x, -.34, 1.55, .738, .68, .26);
      shape(bed, block, '#dbc19d', x, .04, 1.56, .742, .14, .38);
      const radius = .31 + random() * .24;
      shape(bed, sprig, j % 2 ? '#52763b' : '#79943c', x, .13, 1.08, .56, radius, .52);
      if (random() < .6)
        shape(bed, sprig, '#477143', x, -.1, 1.69, .28, radius * 1.46, .2);
      for (const dx of [-.16, .1])
        shape(bed, sprig, petal, x + dx, .1 + radius * .83, 1.28 + random() * .14, .13, .12, .14);
    }
    if (i % 2 === parity) {
      const tree = canopyTree(bed, plantSeed, planting() < .5 ? 'blossom' : 'green');
      tree.scale.setScalar(3.4 + random() * 1.9);
      tree.position.set(random() - .5, .01 - .03 * tree.scale.y, -.45);
    } else {
      const flowers = meadowClump(bed, plantSeed);
      flowers.position.set(random() - .5, .04, -.4);
      flowers.scale.setScalar(1.8);
    }
  }
}

// Keep the end garden entirely beyond the last foundation. A longer street
// moves this wall, leaving all of the existing doors in place.
export function streetEnd(parent: Group, seed: number, lane: number, start: number, edge: number, height: Height, east = 0) {
  const x = edge - 2.75;
  const end = group(parent, x, height(lane), lane - start + laneBend(x + east, lane));
  end.name = 'street-end-garden';
  end.rotation.y = Math.PI / 2;
  plantedWall(end, seed ^ Math.imul(lane, 0x53ac7), 4, .97, 'street-end-bed');
}

// A low stone course follows the stepped edge. Each tree stands on the same
// turf as the flowers, with the buried base reaching below the sloping meadow.
function bed(parent: Group, seed: number, width: number, depth: number, lift: number, blossom: boolean) {
  const random = brush(seed);
  const base = group(parent);
  base.name = 'orchard-bed';
  const rx = width / 2, rz = depth / 2;
  const height = lift + 1.36;
  disc(base, '#857263', 0, lift - height / 2, 0, rx, height).scale.z = rz;
  const turf = disc(base, surface('earth'), 0, lift + .03, 0, rx, .12);
  turf.scale.z = rz;
  turf.userData.tint = '#789744';
  // Trace the same twelve facets as the soil cylinder. Two stones per face
  // keep the coping joints aligned even on the narrow upper terraces.
  for (let i = 0; i < 12; i++) {
    const a = tau * i / 12, b = tau * (i + 1) / 12;
    const x = rx * Math.sin(a), z = rz * Math.cos(a);
    const dx = rx * Math.sin(b) - x, dz = rz * Math.cos(b) - z;
    const length = Math.hypot(dx, dz);
    const face = group(base, x, lift, z);
    face.rotation.y = -Math.atan2(dz, dx);
    for (const fraction of [.25, .75]) {
      const tint = stone[Math.floor(random() * stone.length)]!;
      box(face, tint, length * fraction, -.26, 0, length / 2 - .008, .52, .22);
    }
    box(face, '#dbc1a0', length / 2, .045, 0, length, .11, .3);
    const radius = .28 + random() * .28;
    const shrub = shape(face, canopyMass, i % 3 ? '#577934' : '#94ac48',
      length * .4, .12, -.22, radius * 1.35, radius, radius);
    shrub.rotation.y = random() * tau;
    if (i % 3 === 0) {
      const flowers = meadowClump(face, seed + i);
      flowers.scale.setScalar(1.6);
      flowers.position.set(length * .65, .07, -.04);
    }
    if (random() < .7) {
      shape(face, canopyMass, '#497145', length * .3, -.24, .12, radius, radius * 1.35, .19);
    }
  }
  const tree = canopyTree(parent, seed, blossom ? 'blossom' : 'green');
  tree.scale.setScalar(3.5 + random() * 1.6);
  tree.position.set((random() - .5) * .65, lift + .06 - .03 * tree.scale.y, -.1);
}

export function streetOrchard(parent: Group, seed: number, lane: number, start: number, occupied: boolean, height: Height, crossing = false) {
  const garden = group(parent, avenueOffset(lane), height(lane), lane - start);
  garden.name = 'street-orchard';
  const stamp = seed ^ Math.imul(lane, 0x45d9f3b);
  const random = brush(stamp);
  if (occupied) {
    // A cross street leaves the avenue here. Its paving takes the whole verge.
    if (crossing) return;
    const planting = brush(stamp ^ plantingSalt);
    // Keep tall crowns outside the camera sweep back down the avenue.
    // The verge at the fork can still carry low flower beds.
    flowerFields(parent, seed, lane, start, height, true);
    for (const side of [-1, 1]) {
      const z = side * laneSpacing * .32;
      const bank = group(garden, avenue + 8.3 + avenueOffset(lane + z) - avenueOffset(lane), 0, z);
      bank.rotation.y = -Math.PI / 2;
      bed(bank, seed ^ lane * side, 3.7, 3.8, .34 + random() * .46, planting() < .5);
    }
    return;
  }
  // Two offset terraces share the vacant strip between surveyed rows.
  plantedWall(group(garden, -16, 0, 1.8), Math.floor(random() * 0x100000000), 8, .71);
  plantedWall(group(garden, -17.5, 0, -1.3), Math.floor(random() * 0x100000000), 7, 1.58);
}

// Long approaches between surveyed streets have no addresses here. Plant
// the verge without creating a building, agent, graph edge or destination.
export function flowerFields(parent: Group, seed: number, lane: number, start: number, height: Height, eastOnly = false, crossing = false) {
  const random = brush(seed ^ Math.imul(lane, 0x71c3));
  const flowers = ['#f28cab', '#ffbb52', '#efe3bc', '#c498ee'];
  const petal = flowers[Math.floor(random() * flowers.length)]!;
  const bank = group(parent, avenue + avenueOffset(lane), 0, lane - start);
  bank.name = eastOnly ? 'avenue-verge' : 'avenue-garden';
  for (const side of eastOnly ? [1] : crossing ? [-1] : [-1, 1]) {
    // Stagger the two banks. The eastern beds finish before the hillside rises.
    const rows = side < 0 ? 3 : 2;
    const inset = 2 + random() * .65;
    for (let i = 0; i < rows; i++) {
      const z = (i - (rows - 1) / 2) * 3;
      const y = Math.min(height(lane + z - laneSpacing / 2), height(lane + z + laneSpacing / 2)) + .36 + i * .14;
      const length = (side < 0 ? 9 : 3) + random() * 1.5;
      const x = side * (inset + length / 2) + avenueOffset(lane + z) - avenueOffset(lane);
      const bed = group(bank, x, y, z);
      shape(bed, block, '#88694f', 0, -.53, 0, length, 1, 2.36);
      shape(bed, block, '#70933d', 0, -.04, 0, length + .06, .13, 2.4);
      for (let j = 0; j < 3; j++) {
        const tint = stone[Math.floor(random() * stone.length)]!;
        shape(bed, block, tint, -side * length / 2, -.37, (j - 1) * .8, .29, .86, .78);
      }
      shape(bed, block, '#e2c49b', -side * length / 2, .09, 0, .39, .14, 2.48);
      const count = Math.ceil(length / .85);
      for (let j = 0; j < count; j++) {
        const at = length * ((j + .5) / count - .5);
        shape(bed, block, j % 2 ? '#9d816b' : '#b1977b', at, -.36, -1.18,
          length / count - .01, .84, .23);
        for (const row of [-.54, .54]) {
          const h = .29 + random() * .2;
          const leaf = shape(bed, sprig, random() < .5 ? '#496f39' : '#658c32',
            at, .06, row, .56, h, .59);
          leaf.rotation.y = random() * tau;
          for (const offset of [-.18, .18]) {
            shape(bed, sprig, random() < .19 ? '#fff2cb' : petal, at + offset,
              h * .78 + .05, row + random() * .36 - .18, .22, .16, .21);
          }
        }
      }
    }
  }
}
