import type { Group } from 'three';
import { avenue, laneSpacing, streetHeight } from './coastalDistrict.ts';
import { box, disc, group, shape, tau } from './models.ts';
import { surface } from './surfaces.ts';
import { brush } from './paint.ts';
import { canopyMass, canopyTree, meadowClump } from './vegetation.ts';

const stone = ['#ad8973', '#b29881', '#957868', '#c1a68a'];

// A low stone course follows the stepped edge. Each tree stands on the same
// turf as the flowers, with the buried base reaching below the sloping meadow.
function bed(parent: Group, seed: number, width: number, depth: number, lift: number, blossom: boolean) {
  const random = brush(seed);
  const base = group(parent);
  base.name = 'orchard-bed';
  const rx = width / 2, rz = depth / 2;
  const height = lift + 1;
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

export function streetOrchard(parent: Group, seed: number, lane: number, start: number, occupied: boolean) {
  const garden = group(parent, 0, streetHeight(lane), lane - start);
  garden.name = 'street-orchard';
  const random = brush(seed ^ Math.imul(lane, 0x45d9f3b));
  if (occupied) {
    // Leave the centerline clear for a view back down the lane from Overlook.
    for (const side of [-1, 1]) {
      const bank = group(garden, avenue + 4.4, 0, side * laneSpacing * .32);
      bank.rotation.y = -Math.PI / 2;
      bed(bank, seed ^ lane * side, 3.7, 3.8, .34 + random() * .46, side < 0);
    }
    return;
  }
  // Only the vacant strip between surveyed rows can carry an orchard.
  // Stagger the retaining walls and leave a verge between them and the avenue.
  for (let i = 0; i < 5; i++) {
    const terrace = group(garden, -5.2 - i * 5, 0, (random() - .5) * 2);
    const lift = .46 + Math.sin(i * .8) * .86;
    bed(terrace, Math.floor(random() * 0x100000000), 4.92, 4.4, lift, i % 3 === 0);
    const upper = group(terrace, 0, 0, -2.92);
    bed(upper, Math.floor(random() * 0x100000000), 4.92, 1.46, lift + .64, i % 3 === 1);
  }
}
