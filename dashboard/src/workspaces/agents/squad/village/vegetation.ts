import * as T from 'three';
import { beam, group, shape, tau, v } from './models.ts';
import { brush } from './paint.ts';
import { finishSurface } from './surfaces.ts';

export const canopyMass = new T.IcosahedronGeometry(1, 1);
const palettes = {
  green: ['#294b31', '#3f6837', '#648c3d', '#94ad4a', '#c0c66c'],
  blossom: ['#954f68', '#c56e91', '#e99fba', '#f7c1ce', '#ffe1d9'],
  amber: ['#765932', '#9c773b', '#bd9649', '#d4b164', '#e4c77d'],
} as const;

// Two closed, folded leaves share one sprig. Dense crowns retain their silhouette
// without transparent cards, per-leaf materials, or one instance for every leaf.
function leafGeometry() {
  const rim = [v(0, 0.11, -1), v(0.4, 0.03, -0.52), v(0.53, -0.035, 0.24),
    v(0, 0.13, 1), v(-0.53, -0.035, 0.24), v(-0.4, 0.03, -0.52)];
  const positions: number[] = [];
  for (let i = 0; i < rim.length; i++) {
    const next = rim[(i + 1) % rim.length]!;
    positions.push(...rim[i]!.toArray(), 0, 0.2, 0, ...next.toArray(),
      ...next.toArray(), 0, 0.14, 0, ...rim[i]!.toArray());
  }
  const paired: number[] = [];
  for (const side of [-1, 1]) {
    const transform = new T.Matrix4().makeTranslation(side * 0.35, 0, 0)
      .multiply(new T.Matrix4().makeRotationY(side * 0.22))
      .multiply(new T.Matrix4().makeScale(0.85, 1, 0.9));
    for (let i = 0; i < positions.length; i += 3)
      paired.push(...v(positions[i]!, positions[i + 1]!, positions[i + 2]!).applyMatrix4(transform).toArray());
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(paired, 3));
  geometry.setAttribute('uv', new T.Float32BufferAttribute(paired.flatMap((_, i) =>
    i % 3 ? [] : [(paired[i]! + 1) / 2, (paired[i + 2]! + 1) / 2]), 2));
  geometry.computeVertexNormals();
  return geometry;
}

function blossomGeometry() {
  const positions: number[] = [];
  for (let i = 0; i < 5; i++) {
    const angle = i * tau / 5;
    const at = (turn: number, radius: number, y: number) =>
      v(Math.cos(angle + turn) * radius, y, Math.sin(angle + turn) * radius);
    const center = at(0, 0.52, 0.17);
    const rim = [at(-0.45, 0.22, 0), at(-0.27, 1, 0.035),
      at(0.27, 1, 0.035), at(0.45, 0.22, 0)];
    for (let k = 0; k < rim.length; k++) {
      const next = rim[(k + 1) % rim.length]!;
      positions.push(...rim[k]!.toArray(), ...center.toArray(), ...next.toArray(),
        ...next.toArray(), ...center.clone().setY(-0.025).toArray(), ...rim[k]!.toArray());
    }
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new T.Float32BufferAttribute(positions.flatMap((_, i) =>
    i % 3 ? [] : [(positions[i]! + 1) / 2, (positions[i + 2]! + 1) / 2]), 2));
  geometry.computeVertexNormals();
  return geometry;
}

const leaf = leafGeometry();
const blossom = blossomGeometry();
const pollen = new T.OctahedronGeometry(1);
for (const geometry of [canopyMass, leaf, blossom, pollen]) geometry.userData.shared = true;

function bloom(parent: T.Object3D, color: string, x: number, y: number, z: number, radius: number, turn: number) {
  const petals = shape(parent, blossom, color, x, y, z, radius, radius, radius);
  petals.rotation.set(0.18 * Math.sin(turn), turn, 0.22 * Math.cos(turn));
  shape(parent, pollen, '#efc15b', x, y + radius * 0.16, z, radius * 0.16, radius * 0.12, radius * 0.16);
}

export const canopyRadius = 0.44;

/** Static, branch-supported canopy. Root is at the soil; height <=1 and radius <=.44.
 * The scene owns positioning, scale, route clearance, batching and disposal. */
export function canopyTree(parent: T.Object3D, seed: number, tone: keyof typeof palettes = 'green'): T.Group {
  const tree = group(parent);
  tree.name = 'canopy-tree';
  const random = brush(seed);
  const colors = palettes[tone];
  const turn = random() * tau;
  const trunk = group(tree);
  trunk.name = 'trunk';
  const bend = v(Math.sin(turn) * 0.045, 0.5, Math.cos(turn) * 0.045);
  beam(trunk, '#6b4b37', v(0, 0.03, 0), bend, 0.039);
  beam(trunk, '#9b754b', v(0.017, 0.06, 0.018), bend.clone().add(v(0.012, -0.04, 0.009)), 0.007);
  for (let i = 0; i < 3; i++) {
    const a = turn + (i * Math.PI * 2) / 3;
    beam(trunk, '#79583c', v(0, 0.13, 0), v(Math.sin(a) * 0.11, 0.018, Math.cos(a) * 0.11), 0.021);
  }
  const crown = group(tree);
  crown.name = 'canopy';
  const branches = group(tree);
  branches.name = 'branches';
  const crowns = [
    [0, 0.8, 0, 0.22, 0.2, 0.22],
    [-0.19, 0.7, 0.03, 0.22, 0.17, 0.2],
    [0.19, 0.73, -0.05, 0.21, 0.19, 0.21],
    [-0.06, 0.85, -0.15, 0.19, 0.15, 0.21],
    [0.06, 0.77, 0.19, 0.2, 0.18, 0.21],
  ] as const;
  for (const [i, [x, y, z, rx, ry, rz]] of crowns.entries()) {
    const tip = v(x, y - 0.07, z).applyAxisAngle(v(0, 1, 0), turn);
    beam(branches, i % 2 ? '#79583c' : '#6b4b37', bend.clone().multiplyScalar(0.8), tip, 0.023);
    const center = v(x, y, z).applyAxisAngle(v(0, 1, 0), turn);
    const clump = shape(crown, canopyMass, colors[0]!, center.x, center.y, center.z, rx * 0.52, ry * 0.52, rz * 0.52);
    clump.rotation.y = turn;
    // Leaves sit around the branch-supported crown, including its underside.
    // The measured envelope is unchanged even though the outline is no longer
    // a handful of smooth balls. Count is fixed, independent of frame rate.
    for (let j = 0; j < 14; j++) {
      const a = j * 2.39996 + turn;
      const h = 1 - 2 * (j + 0.5) / 14, rim = Math.sqrt(1 - h * h);
      const xx = center.x + Math.cos(a) * rx * rim * 0.82;
      const yy = center.y + ry * h * 0.82;
      const zz = center.z + Math.sin(a) * rz * rim * 0.82;
      const outward = v(Math.cos(a) * rim, h, Math.sin(a) * rim);
      const size = 0.048 + random() * 0.014;
      const tuft = shape(crown, leaf, colors[Math.min(4, Math.max(1, 2 + Math.round(h * 2)))]!,
        xx, yy, zz, size, size * 0.6, size);
      tuft.quaternion.setFromUnitVectors(v(0, 1, 0), outward);
      tuft.rotateY(a);
      if (tone === 'blossom' && j % 2 === 0) {
        const flowers = group(crown, xx, yy, zz);
        flowers.quaternion.setFromUnitVectors(v(0, 1, 0), outward);
        bloom(flowers, colors[3 + (i + j) % 2]!, 0, 0.008, 0, 0.037, a);
      }
    }
  }
  finishSurface(trunk, 'timber');
  finishSurface(branches, 'timber');
  finishSurface(crown, 'foliage');
  return tree;
}

/** Small real leaves, stems and flowers; radius <= .28, height <= .44. */
export function meadowClump(parent: T.Object3D, seed: number, flowering = true) {
  const root = group(parent);
  root.name = flowering ? 'wildflower-clump' : 'meadow-grass';
  const random = brush(seed);
  for (let i = 0; i < 11; i++) {
    const angle = i * 2.39996, radius = 0.025 + random() * 0.075;
    const length = 0.08 + random() * 0.07;
    const blade = shape(root, leaf, palettes.green[1 + i % 4]!, Math.sin(angle) * radius,
      0.04 + length * 0.62, Math.cos(angle) * radius, 0.025 + random() * 0.014, 0.022, length);
    blade.rotation.set(-0.7 - random() * 0.45, angle, 0.1 * Math.sin(angle));
  }
  if (flowering) for (let i = 0; i < 5; i++) {
    const angle = i * 2.39996;
    const x = Math.sin(angle) * 0.13, z = Math.cos(angle) * 0.13;
    const height = 0.25 + random() * 0.13;
    beam(root, '#648144', v(x * 0.7, 0.025, z * 0.7), v(x, height, z), 0.006);
    bloom(root, ['#fff4d5', '#f3aac0', '#e7b64e', '#e8c8e9', '#fff5e5'][i]!,
      x, height, z, 0.042 + random() * 0.018, angle);
  }
  finishSurface(root, 'foliage', mesh => [leaf, blossom, pollen].includes(mesh.geometry));
  return root;
}

/** Drapes down an existing rock face; the caller keeps it outside walkable turf. */
export function ivyCascade(parent: T.Object3D, seed: number) {
  const root = group(parent);
  root.name = 'cliff-ivy';
  const random = brush(seed);
  for (let stem = 0; stem < 3; stem++) {
    let from = v((stem - 1) * 0.11, 0, 0);
    const length = 0.52 + random() * 0.45;
    for (let i = 1; i <= 9; i++) {
      const to = v((stem - 1) * 0.11 + Math.sin(i * 1.2 + stem) * 0.034,
        -length * i / 9, Math.cos(i * 0.85 + stem) * 0.024);
      const middle = from.clone().lerp(to, 0.5);
      const vine = shape(root, pollen, '#567244', middle.x, middle.y, middle.z, 0.006, from.distanceTo(to) / 2, 0.006);
      vine.quaternion.setFromUnitVectors(v(0, 1, 0), to.clone().sub(from).normalize());
      for (const side of [-1, 1]) {
        const blade = shape(root, leaf, palettes.green[1 + (i + stem) % 4]!,
          to.x + side * 0.04, to.y + 0.018, to.z + 0.012, 0.05, 0.018, 0.057);
        blade.rotation.set(Math.PI / 2, side * 0.6, side * 0.6);
      }
      from = to;
    }
  }
  finishSurface(root, 'foliage');
  return root;
}
