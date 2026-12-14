import * as T from 'three';
import { leafBlade } from './craftedProps.ts';
import { group, shape, tau, v } from './models.ts';
import { brush } from './paint.ts';
import { finishSurface } from './surfaces.ts';
import { canopyMass } from './vegetation.ts';

const up = v(0, 1, 0), face = v(0, 0, 1);

// The same tapered, furrowed stem serves trunks, roots and branches. Its base
// stays at y=0 and its radius never exceeds one, including the bark ridges.
function stemGeometry(sides: number, rings: number) {
  const geometry = new T.CylinderGeometry(0.28, 1, 1, sides, rings);
  const position = geometry.getAttribute('position');
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i), z = position.getZ(i), y = position.getY(i) + 0.5;
    const angle = Math.atan2(z, x);
    const groove = 0.92 + 0.08 * Math.cos(angle * 4 + y * 0.75);
    position.setXYZ(i, x * groove + 0.05 * y * (1 - y), y, z * groove);
  }
  geometry.computeVertexNormals();
  geometry.userData.shared = true;
  return geometry;
}

const stem = stemGeometry(8, 3), twig = stemGeometry(5, 1);
const firTier = (() => {
  const geometry = new T.LatheGeometry([
    [0, -0.5], [0.88, -0.5], [0.94, -0.46], [0.81, -0.34], [0.67, -0.17],
    [0.48, 0.04], [0.28, 0.25], [0.1, 0.43], [0, 0.5],
  ].map(([r, y]) => new T.Vector2(r, y)), 12);
  const position = geometry.getAttribute('position');
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i), y = position.getY(i), z = position.getZ(i);
    const edge = Math.cos(Math.atan2(z, x) * 6);
    const skirt = 0.91 + 0.09 * edge;
    position.setXYZ(i, x * skirt, y + (y < -0.34 ? (1 - edge) * 0.025 : 0), z * skirt);
  }
  geometry.computeVertexNormals();
  geometry.userData.shared = true;
  return geometry;
})();

const appleSkin = (() => {
  const geometry = new T.SphereGeometry(1, 12, 8);
  const position = geometry.getAttribute('position');
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i), y = position.getY(i), z = position.getZ(i);
    const lobe = 0.96 + 0.04 * Math.cos(5 * Math.atan2(z, x)) * (1 - y * y);
    position.setXYZ(i, x * lobe, y * 0.97 - (y > 0 ? 0.13 * y ** 10 : 0), z * lobe);
  }
  geometry.computeVertexNormals();
  geometry.userData.shared = true;
  return geometry;
})();
const peel = new T.MeshStandardMaterial({ roughness: 0.38 });
peel.userData.shared = true;

function branch(parent: T.Object3D, color: string, start: T.Vector3, end: T.Vector3, radius: number) {
  const limb = shape(parent, radius < 0.03 ? twig : stem, color,
    start.x, start.y, start.z, radius, start.distanceTo(end), radius);
  limb.quaternion.setFromUnitVectors(up, end.clone().sub(start).normalize());
  return limb;
}

function trunk(parent: T.Group, height: number, radius: number, base: number, color: string) {
  const wood = group(parent);
  wood.name = 'trunk-and-branches';
  shape(wood, stem, color, 0, base, 0, radius, height, radius);
  // Root ridges taper into the original trunk disc, so path clearance at the
  // ground does not grow when the visible bark becomes more articulated.
  for (let i = 0; i < 5; i++) {
    const a = i * tau / 5;
    branch(wood, i % 2 ? '#80563c' : color, v(0, base + 0.25, 0),
      v(Math.cos(a) * radius * 0.82, base + 0.024, Math.sin(a) * radius * 0.82), radius * 0.1);
  }
  return wood;
}

type Crown = readonly [number, number, number, number, number, number];

// Each new crown fits inside the former ellipsoid. Seeded leaf angles change
// surface detail without moving the tree, its silhouette centers, or its lanes.
function broadCrown(parent: T.Group, crown: Crown, colors: readonly string[], random: () => number, shade: number) {
  const [x, y, z, rx, ry, rz] = crown;
  const cluster = group(parent, x, y, z);
  cluster.scale.set(rx, ry, rz);
  shape(cluster, canopyMass, colors[Math.max(0, shade - 1)]!, 0, 0, 0, 0.68, 0.66, 0.68);
  const turn = random() * tau;
  for (let i = 0; i < 8; i++) {
    const a = turn + i * 2.39996;
    const y = 1 - 2 * (i + 0.5) / 8, r = Math.sqrt(1 - y * y);
    const direction = v(Math.cos(a) * r, y, Math.sin(a) * r);
    const leaf = leafBlade(cluster, colors[Math.min(colors.length - 1, Math.max(1, shade + (i % 3 === 0 ? 1 : 0)))]!,
      direction.x * 0.73, direction.y * 0.73, direction.z * 0.73, 0.16, 0.24, 0.085);
    leaf.quaternion.setFromUnitVectors(face, direction);
    leaf.rotateZ(a + random() * 0.4);
  }
}

function willowCrown(parent: T.Group, wood: T.Group, crown: Crown, colors: readonly string[], random: () => number, shade: number) {
  const [x, y, z, rx, ry, rz] = crown;
  const cluster = group(parent, x, y, z), stems = group(wood, x, y, z);
  cluster.scale.set(rx, ry, rz); stems.scale.copy(cluster.scale);
  shape(cluster, canopyMass, colors[Math.max(0, shade - 1)]!, 0, 0.3, 0, 0.58, 0.48, 0.58);
  const turn = random() * tau;
  for (let i = 0; i < 2; i++) {
    const a = turn + i * Math.PI, dx = Math.cos(a), dz = Math.sin(a);
    const start = v(dx * 0.31, 0.54, dz * 0.31), bend = v(dx * 0.63, 0.12, dz * 0.63);
    const tip = v(dx * 0.57, -0.68, dz * 0.57);
    branch(stems, '#705238', start, bend, 0.017);
    branch(stems, '#705238', bend, tip, 0.012);
    for (let j = 0; j < 3; j++) {
      const at = bend.clone().lerp(tip, j / 3);
      const leaf = leafBlade(cluster, colors[Math.min(colors.length - 1, shade + j % 2)]!,
        at.x + dx * 0.045, at.y - 0.09, at.z + dz * 0.045, 0.063, 0.22, 0.065);
      leaf.quaternion.setFromUnitVectors(up, v(dx * 0.22, -1, dz * 0.22).normalize());
      leaf.rotateY(a);
    }
  }
}

/** Fits the original street-tree footprint; the caller owns placement and scale. */
export function streetTree(parent: T.Object3D, kind: number, seed: number, colors: readonly string[]) {
  const tree = group(parent), leaves = group(tree);
  tree.name = ['oak', 'fir', 'willow'][kind] ?? 'oak';
  leaves.name = 'foliage';
  const random = brush(seed), wood = trunk(tree, 1.42, 0.14, 0.01, '#664130');
  if (kind === 1) {
    // The three original tiers keep their heights and radii, with scalloped
    // bough edges and individual needle sprays replacing smooth cone skirts.
    for (let j = 0; j < 3; j++) {
      const crown = group(leaves, 0, 1.4 + j * 0.53, 0), radius = 1 - j * 0.18;
      crown.scale.set(radius, 1.68, radius);
      shape(crown, firTier, colors[j + 1]!, 0, 0, 0);
      const turn = random() * tau;
      for (let k = 0; k < 9; k++) {
        const a = turn + k * tau / 9, level = k % 2 ? -0.08 : -0.28;
        const reach = k % 2 ? 0.35 : 0.57;
        const leaf = leafBlade(crown, colors[Math.min(4, j + 2)]!, Math.cos(a) * reach,
          level, Math.sin(a) * reach, 0.095, 0.24, 0.055);
        leaf.quaternion.setFromUnitVectors(up, v(Math.cos(a), -0.24, Math.sin(a)).normalize());
        leaf.rotateY(a);
      }
    }
  } else {
    for (let j = 0; j < 8; j++) {
      const x = Math.cos(j * 2.4) * 0.57, z = Math.sin(j * 2.4) * 0.57;
      const y = 1.31 + j * 0.19, height = kind === 2 ? 1.08 : 0.81;
      const crown: Crown = [x, y, z, 0.72, height, 0.74];
      const shade = 1 + Math.floor(j / 2);
      branch(wood, j % 2 ? '#80563c' : '#664130', v(0, 0.87 + j * 0.047, 0), v(x, y, z), 0.07 - j * 0.004);
      if (kind === 2) willowCrown(leaves, wood, crown, colors, random, shade);
      else broadCrown(leaves, crown, colors, random, shade);
    }
  }
  finishSurface(wood, 'timber');
  finishSurface(leaves, 'foliage');
  return tree;
}

/** Orchard actors retain the nine named fruit anchors used by the village. */
export function orchardTree(parent: T.Object3D) {
  const tree = group(parent), leaves = group(tree);
  tree.name = 'apple-tree'; leaves.name = 'foliage';
  const wood = trunk(tree, 1.94, 0.19, 0, '#7d4434'), random = brush(917);
  const colors = ['#31522c', '#507535', '#60863b', '#88aa40', '#afbb55'];
  for (const [j, side] of [-1, 1].entries()) {
    branch(wood, '#824938', v(0, 1.05, 0), v(side * 0.54, 2.05, 0), 0.11);
    broadCrown(leaves, [side * 0.54, 2, 0, 0.98, 0.94, 1.08], colors, random, j + 1);
  }
  broadCrown(leaves, [0, 2.56, 0, 1.13, 0.88, 0.88], colors, random, 3);
  for (let i = 0; i < 9; i++) {
    const a = i * 2.4;
    const fruit = group(tree, 1.01 * Math.sin(a), 1.98 + 0.48 * Math.cos(a), 0.85 + 0.13 * Math.sin(i));
    fruit.name = 'apple';
    const skin = shape(fruit, appleSkin, peel, 0, 0, 0, 0.16, 0.175, 0.15);
    skin.userData.tint = i % 3 ? '#dc4731' : '#fc9e37';
    const stalk = group(fruit), leaf = group(fruit);
    branch(stalk, '#5d402d', v(0, 0.13, 0), v(0.018, 0.206, 0), 0.013);
    leafBlade(leaf, '#bfd551', 0.057, 0.18, 0, 0.047, 0.074, 0.037).rotation.z = -0.89;
    finishSurface(stalk, 'timber');
    finishSurface(leaf, 'foliage');
  }
  finishSurface(wood, 'timber');
  finishSurface(leaves, 'foliage');
  return tree;
}
