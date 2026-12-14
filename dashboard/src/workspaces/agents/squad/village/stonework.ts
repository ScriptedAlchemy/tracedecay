import * as T from 'three';
import { OBB } from 'three/examples/jsm/math/OBB.js';
import { bevelBox, group, shape } from './models.ts';
import { brush } from './paint.ts';
import { finishSurface } from './surfaces.ts';
import { markFloorDetail } from './walking.ts';

const stones = ['#d5c4a6', '#c6b99d', '#e4d4b8', '#b9af98', '#d7cbb2'];
const paving = ['#aaa18b', '#b5a78e', '#958f7d', '#b4ad99', '#9d9582', '#b9ad95'];

function dressedStone(outline: readonly (readonly [number, number])[], horizontal: boolean) {
  const profile = new T.Shape(outline.map(([x, y]) => new T.Vector2(x, y)));
  const geometry = new T.ExtrudeGeometry(profile, { depth: 1, bevelEnabled: true,
    bevelSegments: 1, bevelSize: 0.075, bevelThickness: 0.075, steps: 1 });
  geometry.center();
  if (horizontal) geometry.rotateX(-Math.PI / 2);
  geometry.computeBoundingBox();
  const size = geometry.boundingBox!.getSize(new T.Vector3());
  geometry.scale(1 / size.x, 1 / size.y, 1 / size.z);
  geometry.userData.shared = true;
  return geometry;
}
const voussoir = dressedStone([[-0.39, -0.5], [0.39, -0.5], [0.5, 0.5], [-0.5, 0.5]], false);

/** The highest worn face; bridge decks use the same datum as their ground. */
export const pavingTop = 0.0045;

// An asymmetric sett with a rounded shoulder and broad worn face. Its lowest
// ring reaches soil, so tapered bedding cannot expose air underneath an edge.
// No hidden underside or extra foot ring is drawn. All paving reuses this
// geometry, with quarter turns and fitted course dimensions varying its outline.
function wornSett() {
  const corners = [
    [-0.5, -0.31], [-0.3, -0.5], [0.31, -0.48], [0.5, -0.27],
    [0.47, 0.3], [0.27, 0.5], [-0.3, 0.47], [-0.49, 0.26],
  ];
  const outline: number[][] = [];
  for (let i = 0; i < corners.length; i++) {
    const previous = corners[(i + corners.length - 1) % corners.length]!;
    const corner = corners[i]!, next = corners[(i + 1) % corners.length]!;
    for (const neighbor of [previous, next])
      outline.push([corner[0]! * 0.84 + neighbor[0]! * 0.16,
        corner[1]! * 0.84 + neighbor[1]! * 0.16]);
  }
  const positions: number[] = [], uv: number[] = [], index: number[] = [];
  const count = outline.length;
  // Preserve the worn shoulder and crown at 0.004192 and 0.0045 local units.
  for (const [radius, y] of [[1, 0], [0.96, 0.004192 / pavingTop], [0.9, 1]])
    for (const [x, z] of outline) {
      positions.push(x! * radius!, y!, z! * radius!);
      uv.push(x! + 0.5, z! + 0.5);
    }
  for (let ring = 0; ring < 2; ring++) for (let i = 0; i < count; i++) {
    const next = (i + 1) % count, a = ring * count + i, b = ring * count + next;
    index.push(a, a + count, b, b, a + count, b + count);
  }
  positions.push(0, 1, 0);
  uv.push(0.5, 0.5);
  for (let i = 0; i < count; i++) {
    const next = (i + 1) % count;
    index.push(3 * count, 2 * count + next, 2 * count + i);
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  geometry.setIndex(index);
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  return geometry;
}

// The bedding sinks to ground level at an uneven shoulder and at both ends.
// There is no exposed rectangular slab below the garden's individual stones.
function pathBed() {
  const stations = [
    [-0.5, -0.38, 0.37, 0], [-0.43, -0.47, 0.46, 0.94],
    [-0.26, -0.49, 0.48, 1], [-0.06, -0.47, 0.5, 1],
    [0.16, -0.5, 0.47, 1], [0.34, -0.48, 0.49, 1],
    [0.45, -0.44, 0.45, 0.94], [0.5, -0.37, 0.38, 0],
  ];
  const positions: number[] = [], uv: number[] = [], index: number[] = [];
  for (const [x, left, right, height] of stations) {
    for (const [z, y] of [[left!, 0], [left! * 0.84, height!],
      [right! * 0.84, height!], [right!, 0]]) {
      positions.push(x!, y!, z!);
      uv.push(x! * 4 + 0.5, z! + 0.5);
    }
  }
  for (let i = 0; i < stations.length - 1; i++) for (let j = 0; j < 3; j++) {
    const a = i * 4 + j, b = a + 4;
    index.push(a, a + 1, b, a + 1, b + 1, b);
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  geometry.setIndex(index);
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  return geometry;
}

const sett = wornSett(), bedding = pathBed();
for (const geometry of [sett, bedding]) geometry.userData.shared = true;

function laidPath(parent: T.Object3D, length: number, width: number, seed: number, garden: boolean) {
  const root = group(parent), random = brush(seed);
  root.name = garden ? 'garden-path' : 'cobbled-lane';
  markFloorDetail(root);
  if (!(length > 0 && width > 0 && Number.isFinite(length + width))) return root;
  const bed = shape(root, bedding, garden ? '#898568' : '#8b816b', 0, 0, 0,
    length, pavingTop - 0.0007, width);
  bed.name = 'path-bedding';

  const rows = Math.max(1, Math.round(width / 0.015));
  const columns = Math.max(1, Math.ceil(length / 0.019));
  const dx = length / columns, dz = width * 0.91 / rows;
  const joint = Math.min(0.00045, Math.min(dx, dz) * 0.05);
  for (let row = 0; row < rows; row++) {
    const z = (row + 0.5) * dz - width * 0.455;
    const cuts = [-length / 2];
    const stagger = row % 2 ? 0.48 : 0;
    for (let col = 0; col < columns; col++) {
      const cut = (col + stagger + (random() - 0.5) * 0.26) * dx - length / 2;
      if (cut > cuts[cuts.length - 1]! + dx * 0.24 && cut < length / 2 - dx * 0.24) cuts.push(cut);
    }
    cuts.push(length / 2);
    for (let col = 0; col < cuts.length - 1; col++) {
      const left = cuts[col]!, right = cuts[col + 1]!;
      const edge = garden && (row === 0 || row === rows - 1);
      const w = right - left - joint, d = dz - joint - (edge ? dz * random() * 0.09 : 0);
      const turn = Math.floor(random() * 4), swapped = turn % 2 !== 0;
      const stone = shape(root, sett, paving[Math.floor(random() * paving.length)]!,
        (left + right) / 2, 0, z, swapped ? d : w, pavingTop, swapped ? w : d);
      stone.name = 'path-sett';
      stone.rotation.y = turn * Math.PI / 2;
      // Small mineral flecks and occasional moss sit on the flat bedding core.
      // Keep them away from tapered shoulders/ends so their shallow bases stay
      // supported without allocating geometry or adding tall slivers of moss.
      if (col > 0 && random() < (edge ? 0.25 : 0.08)) {
        const moss = edge && random() < 0.65;
        const fleckZ = z + (random() - 0.5) * dz * 0.45;
        const fleckDepth = dz * (0.1 + random() * 0.18);
        if (Math.abs(left) < length * 0.22 && Math.abs(fleckZ) < width * 0.35) {
          const fleck = shape(root, sett, moss ? '#788060' : '#a49a80', left, pavingTop - 0.0007,
            fleckZ, joint * 1.8, 0.00014, fleckDepth);
          fleck.name = moss ? 'path-moss' : 'path-grit';
        }
      }
    }
  }
  finishSurface(root, 'stone');
  finishSurface(bed, 'earth');
  return root;
}

/** A local garden approach has weathered paving, without an edge traffic grade. */
export function gardenPath(parent: T.Object3D, length: number, width: number, seed: number) {
  return laidPath(parent, length, width, seed, true);
}

// The strip runs along local X, with the same exact bounds as the walking lane.
export function cobbledStrip(parent: T.Object3D, length: number, width: number, seed: number) {
  return laidPath(parent, length, width, seed, false);
}

export type PavingFootprint = { root: T.Object3D; length: number; width: number };

/** Fit the ends of adjacent garden courses without laying one stone over another. */
export function joinGardenPaths(root: T.Object3D, reserved: readonly PavingFootprint[] = []) {
  root.updateWorldMatrix(true, true);
  const inverse = root.matrixWorld.clone().invert();
  const stones: T.Mesh[] = [];
  root.traverse(part => { if (part instanceof T.Mesh && part.name === 'path-sett') stones.push(part); });
  const placed: { course: T.Object3D; bounds: T.Box3; shape: OBB }[] = [];
  const basis = new T.Matrix4(), matrix = new T.Matrix4(), scale = new T.Vector3();
  const bounds = new T.Box3(), footprint = new OBB();
  const joint = 0.0001;
  function measure(local: T.Box3, factor = 1) {
    matrix.copy(basis).scale(scale.set(factor, 1, factor));
    bounds.copy(local).applyMatrix4(matrix);
    footprint.fromBox3(local).applyMatrix4(matrix);
    // Three's OBB only translates an offset centre; the fitted footprint must
    // follow the whole scale/rotation just like its broad-phase bounds.
    bounds.getCenter(footprint.center);
    footprint.halfSize.x += joint;
    footprint.halfSize.z += joint;
    bounds.expandByScalar(joint * 2);
  }
  for (const path of reserved) {
    path.root.updateWorldMatrix(true, true);
    basis.multiplyMatrices(inverse, path.root.matrixWorld);
    // The admitted approach owns its whole tread, including rural earth and
    // paved joints. Decorative chips and thresholds do not enlarge that claim.
    measure(new T.Box3(new T.Vector3(-path.length / 2, 0, -path.width / 2),
      new T.Vector3(path.length / 2, pavingTop, path.width / 2)));
    placed.push({ course: path.root, bounds: bounds.clone(), shape: footprint.clone() });
  }
  for (const stone of stones) {
    const course = stone.parent!;
    if (!stone.geometry.boundingBox) stone.geometry.computeBoundingBox();
    const local = stone.geometry.boundingBox!;
    basis.multiplyMatrices(inverse, stone.matrixWorld);
    measure(local);
    // Stones inside a single course already occupy disjoint cells. Only its
    // neighbours at a bend or entrance can need fitting, and all work is local
    // to this courtyard's construction, never retained as walking obstacles.
    const neighbours = placed.filter(other => other.course !== course && other.bounds.intersectsBox(bounds));
    const overlaps = () => neighbours.some(other => footprint.intersectsOBB(other.shape));
    if (overlaps()) {
      let low = 0, high = 1;
      for (let i = 0; i < 9; i++) {
        const middle = (low + high) / 2;
        measure(local, middle);
        if (overlaps()) high = middle;
        else low = middle;
      }
      if (low === 0) {
        stone.removeFromParent();
        continue;
      }
      measure(local, low);
      // A covered centre has no available stone. Do not turn its remaining
      // sliver into tiny rubble; the continuous bedding fills that joint.
      if (Math.min(footprint.halfSize.x, footprint.halfSize.z) * 2 - joint * 2 < 0.006) {
        stone.removeFromParent();
        continue;
      }
      stone.scale.x *= low;
      stone.scale.z *= low;
      stone.updateMatrix();
    }
    placed.push({ course, bounds: bounds.clone(), shape: footprint.clone() });
  }
}

// The masonry sits below the existing pitched deck, keeping its walking surface
// and rail clearance unchanged. The open arch leaves the channel visible below.
export function bridgeArch(parent: T.Object3D, span: number, from: number, to: number, width = 0.079) {
  const masonry = group(parent);
  masonry.name = 'bridge-masonry';
  const count = Math.max(7, Math.min(19, Math.ceil(span / 0.035)));
  const rise = Math.min(0.061, Math.min(from, to) * 0.6);
  for (let i = 0; i < count; i++) {
    const angle = Math.PI * (i + 0.5) / count;
    const x = span * (0.5 - 0.46 * Math.cos(angle));
    const deck = from + (to - from) * x / span;
    const y = deck - 0.018 - rise * (1 - Math.sin(angle));
    const pitch = Math.atan2(rise * Math.cos(angle), span * 0.46 * Math.sin(angle)) + Math.atan2(to - from, span);
    const run = Math.hypot(span * 0.46 * Math.sin(angle), rise * Math.cos(angle)) * Math.PI / count;
    for (const side of [-1, 1]) {
      const stone = shape(masonry, voussoir, stones[i % stones.length]!, x, y, side * (width / 2 - 0.01), run * 0.97, 0.019, 0.025);
      stone.name = 'bridge-arch-stone';
      stone.rotation.z = pitch;
      // The arch's extrados is a second narrow course, beneath the unchanged
      // walkable deck. The gaps between voussoirs remain visible from the bank.
      const rim = bevelBox(masonry, i % 2 ? '#a89f87' : '#c2b59b', x,
        y + 0.009, side * (width / 2 + 0.002), run * 0.94, 0.006, 0.006);
      rim.rotation.z = pitch;
    }
  }
  finishSurface(masonry, 'stone');
}
