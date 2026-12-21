import { Box3, Mesh, Triangle, Vector3, type BufferGeometry, type Matrix4, type Object3D } from 'three';
import { OBB } from 'three/examples/jsm/math/OBB.js';

export type GroundPoint = { x: number; y: number; z: number };
export type GroundFace = readonly [GroundPoint, GroundPoint, GroundPoint];
export type WalkPose = { x: number; y: number; z: number; bearing: number; tilt: number };
export type WalkControl = 'forward' | 'back' | 'left' | 'right' | 'turn-left' | 'turn-right';
export type WalkObstacle = { bounds: Box3; shape: OBB };
export type WalkCollider = WalkObstacle | { bounds: Box3; shape: Triangle };

// The camera and collision share eye height. One body radius above the eyes
// reserves head clearance instead of allowing a low overhang through the camera.
export const WALK_EYE_HEIGHT = 1.3;

const floorDetails = new WeakSet<Object3D>();
const treads = new WeakMap<Object3D, GroundFace[]>();

export const treadFaces = (part: Object3D) => treads.get(part);

export function markTread(part: Object3D, faces = rectangularGround(0, 0, 1, 1, 0.5)) {
  treads.set(part, faces);
}

/** Decorative tread takes its support from GroundFaces and adds no body barrier. */
export function markFloorDetail(root: Object3D) {
  floorDetails.add(root);
}

export function walkStep(pose: WalkPose, controls: ReadonlySet<WalkControl>, seconds: number,
  surface: ReturnType<typeof walkSurface>): WalkPose {
  // Consume normal low-rate frames, but discard time spent suspended.
  const elapsed = seconds > 0.2 ? 0.05 : Math.max(0, seconds);
  const bearing = pose.bearing + (Number(controls.has('turn-right')) - Number(controls.has('turn-left'))) * elapsed * 1.6;
  const forward = Number(controls.has('forward')) - Number(controls.has('back'));
  const side = Number(controls.has('right')) - Number(controls.has('left'));
  const speed = surface.unit * 2.4 * elapsed / Math.max(1, Math.hypot(forward, side));
  const position = surface.move(pose,
    (Math.sin(bearing) * forward + Math.cos(bearing) * side) * speed,
    (-Math.cos(bearing) * forward + Math.sin(bearing) * side) * speed);
  return { ...position, bearing, tilt: pose.tilt };
}

// The cap triangles and bridge sections come from the same geometry as the scene.
// Water and cliff faces are deliberately absent from this traversable surface.
export function walkSurface(faces: readonly GroundFace[], obstacles: readonly WalkCollider[], unit: number,
  waterLevel?: (x: number, z: number) => number) {
  const radius = unit * 0.16;
  const step = unit * 0.3;
  const start = new Vector3(), delta = new Vector3(), point = new Vector3(), closest = new Vector3();
  const normal = new Vector3(), triangle = new Triangle();
  const floors = faces.map(([a, b, c]) => ({
    a, b, c,
    minX: Math.min(a.x, b.x, c.x), maxX: Math.max(a.x, b.x, c.x),
    minZ: Math.min(a.z, b.z, c.z), maxZ: Math.max(a.z, b.z, c.z),
  }));
  type Bounds = { minX: number; maxX: number; minZ: number; maxZ: number };
  function indexXZ<Entry>(entries: readonly Entry[], bounds: (entry: Entry) => Bounds, padding = 0) {
    const cell = unit * 2, empty: readonly Entry[] = [];
    const fallback: Entry[] = [];
    const columns = new Map<number, Map<number, Entry[]>>();
    if (!(cell > 0) || !Number.isFinite(cell)) return { fallback: entries,
      at: (_x: number, _z: number) => empty };
    for (const entry of entries) {
      const { minX, maxX, minZ, maxZ } = bounds(entry);
      // The narrow phase compares x + radius with min rather than subtracting
      // radius from min. Cover rounding differences at bucket boundaries.
      const guard = padding ? Number.EPSILON * 16 * Math.max(1, cell, Math.abs(padding),
        Math.abs(minX), Math.abs(maxX), Math.abs(minZ), Math.abs(maxZ)) : 0;
      const left = Math.floor((minX - padding - guard) / cell);
      const right = Math.floor((maxX + padding + guard) / cell);
      const near = Math.floor((minZ - padding - guard) / cell);
      const far = Math.floor((maxZ + padding + guard) / cell);
      // Large floors and walls remain in a linear fallback. Each ordinary
      // entry contributes at most 64 references, regardless of scene extent.
      if (![left, right, near, far].every(Number.isSafeInteger) || right < left || far < near ||
        (right - left + 1) * (far - near + 1) > 64) {
        fallback.push(entry);
        continue;
      }
      for (let x = left; x <= right; x++) {
        let column = columns.get(x);
        if (!column) columns.set(x, column = new Map());
        for (let z = near; z <= far; z++) {
          let bucket = column.get(z);
          if (!bucket) column.set(z, bucket = []);
          bucket.push(entry);
        }
      }
    }
    return { fallback, at: (x: number, z: number): readonly Entry[] =>
      Number.isFinite(x) && Number.isFinite(z)
        ? columns.get(Math.floor(x / cell))?.get(Math.floor(z / cell)) ?? empty : entries };
  }
  const floorIndex = indexXZ(floors, floor => floor);
  const obstacleIndex = indexXZ(obstacles, ({ bounds: { min, max } }) =>
    ({ minX: min.x, maxX: max.x, minZ: min.z, maxZ: max.z }), radius * 1.25);
  function height(x: number, z: number) {
    let top: number | undefined;
    const nearby = floorIndex.at(x, z);
    for (let pass = 0; pass < 2; pass++) for (const { a, b, c, minX, maxX, minZ, maxZ } of
      (pass ? floorIndex.fallback : nearby)) {
      if (x < minX || x > maxX || z < minZ || z > maxZ) continue;
      const denominator = (b.z - c.z) * (a.x - c.x) + (c.x - b.x) * (a.z - c.z);
      if (Math.abs(denominator) < 1e-12) continue;
      const u = ((b.z - c.z) * (x - c.x) + (c.x - b.x) * (z - c.z)) / denominator;
      const v = ((c.z - a.z) * (x - c.x) + (a.x - c.x) * (z - c.z)) / denominator;
      if (u < -1e-7 || v < -1e-7 || u + v > 1 + 1e-7) continue;
      const y = a.y * u + b.y * v + c.y * (1 - u - v);
      top = top === undefined ? y : Math.max(top, y);
    }
    return top !== undefined && waterLevel && top <= waterLevel(x, z) ? undefined : top;
  }
  // Find the outward normal at a missing rim sample. Projecting onto the
  // nearest supported triangle also works on diagonal and curved decks.
  function rimNormal(x: number, y: number, z: number) {
    point.set(x, 0, z);
    let best = radius * radius;
    for (const bucket of [floorIndex.at(x, z), floorIndex.fallback]) {
      for (const { a, b, c } of bucket) {
        if (Math.min(a.y, b.y, c.y) > y + step || Math.max(a.y, b.y, c.y) < y - step) continue;
        triangle.a.set(a.x, 0, a.z);
        triangle.b.set(b.x, 0, b.z);
        triangle.c.set(c.x, 0, c.z);
        triangle.closestPointToPoint(point, closest);
        const distance = point.distanceToSquared(closest);
        if (distance < best) {
          best = distance;
          normal.subVectors(point, closest);
        }
      }
    }
  }
  // Advance to the sphere's first possible contact with the separating
  // plane. An unresolved grazing contact is blocked conservatively.
  function blocked(shape: WalkCollider['shape']) {
    let t = 0;
    for (let attempt = 0; attempt < 12; attempt++) {
      point.copy(start).addScaledVector(delta, t);
      if (shape instanceof Triangle) shape.closestPointToPoint(point, closest);
      else shape.clampPoint(point, closest);
      normal.subVectors(point, closest);
      const distance = normal.length();
      if (distance <= radius) return true;
      const closing = -delta.dot(normal) / distance;
      if (closing <= 0 || distance - radius > closing * (1 - t)) return false;
      t += (distance - radius) / closing;
    }
    return true;
  }
  function grounded(x: number, z: number, from?: GroundPoint) {
    normal.set(0, 0, 0);
    const y = height(x, z);
    if (y === undefined || (from && Math.abs(y - from.y) > step)) return;
    for (let i = 0; i < 8; i++) {
      const angle = i * Math.PI / 4;
      const ex = x + Math.cos(angle) * radius, ez = z + Math.sin(angle) * radius;
      const edge = height(ex, ez);
      if (edge === undefined || Math.abs(edge - y) > step) {
        if (from) rimNormal(ex, y, ez);
        return;
      }
    }
    const origin = from ?? { x, y, z };
    // The longest substep is half a radius. Its midpoint bucket therefore
    // covers the entire swept sphere with a quarter radius of extra padding.
    const nearby = obstacleIndex.at((x + origin.x) / 2, (z + origin.z) / 2);
    for (let pass = 0; pass < 2; pass++) for (const { bounds: { min, max }, shape } of
      (pass ? obstacleIndex.fallback : nearby)) {
      // A tread we can step off is also a valid step up. Test the landing
      // separately when descending so the higher origin cannot mask a wall.
      if (max.y <= Math.max(y, origin.y) + step || min.y >= Math.max(y, origin.y) + unit * WALK_EYE_HEIGHT + radius) continue;
      if (Math.max(x, origin.x) + radius < min.x || Math.min(x, origin.x) - radius > max.x ||
        Math.max(z, origin.z) + radius < min.z || Math.min(z, origin.z) - radius > max.z) continue;
      start.set(origin.x, Math.max(min.y, Math.min(max.y, origin.y + unit * 0.72)), origin.z);
      delta.set(x, Math.max(min.y, Math.min(max.y, y + unit * 0.72)), z).sub(start);
      if (blocked(shape)) return;
      // A sloping slab can be clear at the torso but touch the camera.
      if (max.y > Math.min(y, origin.y) + unit * WALK_EYE_HEIGHT - radius) {
        start.set(origin.x, origin.y + unit * WALK_EYE_HEIGHT, origin.z);
        delta.set(x, y + unit * WALK_EYE_HEIGHT, z).sub(start);
        if (blocked(shape)) return;
      }
    }
    return y;
  }
  function move(from: GroundPoint, x: number, z: number) {
    const distance = Math.hypot(x, z);
    const count = Math.max(1, Math.ceil(distance / (radius * 0.5)));
    const position = { ...from };
    const dx = x / count, dz = z / count;
    function advance(x: number, z: number) {
      const y = grounded(position.x + x, position.z + z, position);
      if (y === undefined || (y < position.y && grounded(position.x + x, position.z + z) === undefined)) return false;
      position.x += x;
      position.y = y;
      position.z += z;
      return true;
    }
    for (let i = 0; i < count; i++) {
      if (advance(dx, dz)) continue;
      const lengthSq = normal.x ** 2 + normal.z ** 2;
      if (!lengthSq) break;
      const along = (dx * normal.z - dz * normal.x) / lengthSq;
      if (!advance(along * normal.z, -along * normal.x)) break;
    }
    return position;
  }
  return { height, grounded, move, unit };
}

export function obstacleBox(box: Box3, matrix: Matrix4): WalkObstacle {
  const a = new Vector3(), b = new Vector3(), c = new Vector3();
  const u = new Vector3(), v = new Vector3(), w = new Vector3();
  const extent = (axis: Vector3) => Math.abs(axis.dot(a)) + Math.abs(axis.dot(b)) + Math.abs(axis.dot(c));
  const bounds = box.clone().applyMatrix4(matrix);
  const shape = new OBB().fromBox3(box).applyMatrix4(matrix);
  // OBB.applyMatrix4 only translates its centre. An offset geometry must
  // follow the full transform, just like the broad-phase bounds.
  bounds.getCenter(shape.center);
  // Three stores a reflection in the sign of the first extent.
  shape.halfSize.x = Math.abs(shape.halfSize.x);
  shape.rotation.extractBasis(a, b, c);
  if (Math.max(Math.abs(a.dot(b)), Math.abs(a.dot(c)), Math.abs(b.dot(c))) > 1e-7) {
    // Nonuniform parent scales can shear a rotated child. Fit a
    // conservative orthogonal box to the three transformed half-edges.
    u.copy(a);
    w.crossVectors(a, b).normalize();
    v.crossVectors(w, u);
    a.multiplyScalar(shape.halfSize.x);
    b.multiplyScalar(shape.halfSize.y);
    c.multiplyScalar(shape.halfSize.z);
    shape.rotation.set(u.x, v.x, w.x, u.y, v.y, w.y, u.z, v.z, w.z);
    shape.halfSize.set(extent(u), extent(v), extent(w));
    bounds.setFromCenterAndSize(shape.center, a.set(
      Math.abs(u.x) * shape.halfSize.x + Math.abs(v.x) * shape.halfSize.y + Math.abs(w.x) * shape.halfSize.z,
      Math.abs(u.y) * shape.halfSize.x + Math.abs(v.y) * shape.halfSize.y + Math.abs(w.y) * shape.halfSize.z,
      Math.abs(u.z) * shape.halfSize.x + Math.abs(v.z) * shape.halfSize.y + Math.abs(w.z) * shape.halfSize.z,
    ).multiplyScalar(2));
  }
  return { bounds, shape };
}

// Collect before instancing so a distant building cannot turn a whole batch's
// bounding box into an invisible wall. The world transform includes rotation and scale.
export function walkingObstacles(root: Object3D, ground?: GroundFace[]) {
  root.updateWorldMatrix(true, true);
  const boxes: WalkObstacle[] = [];
  const measured = new Set<BufferGeometry>();
  function visit(part: Object3D) {
    if (floorDetails.has(part)) return;
    const faces = ground && treads.get(part);
    if (ground && faces) {
      const world = (point: GroundPoint) => new Vector3().copy(point).applyMatrix4(part.matrixWorld);
      for (const [a, b, c] of faces) ground.push([world(a), world(b), world(c)]);
    }
    if (part instanceof Mesh) {
      // Repeated trim and roof pieces share geometry; each placement still gets
      // its own obstacle, and every new collection refreshes changed vertices.
      if (!measured.has(part.geometry)) {
        part.geometry.computeBoundingBox();
        measured.add(part.geometry);
      }
      if (part.geometry.boundingBox) {
        boxes.push(obstacleBox(part.geometry.boundingBox, part.matrixWorld));
      }
    }
    for (const child of part.children) visit(child);
  }
  visit(root);
  return boxes;
}

export function rectangularGround(x: number, z: number, width: number, depth: number, y = 0): GroundFace[] {
  const a = new Vector3(x - width / 2, y, z - depth / 2);
  const b = new Vector3(x + width / 2, y, z - depth / 2);
  const c = new Vector3(x + width / 2, y, z + depth / 2);
  const d = new Vector3(x - width / 2, y, z + depth / 2);
  return [[a, b, c], [a, c, d]];
}
