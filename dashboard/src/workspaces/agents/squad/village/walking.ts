import { Box3, Mesh, Sphere, Vector3, type BufferGeometry, type Object3D } from 'three';
import { OBB } from 'three/examples/jsm/math/OBB.js';

export type GroundPoint = { x: number; y: number; z: number };
export type GroundFace = readonly [GroundPoint, GroundPoint, GroundPoint];
export type WalkPose = { x: number; y: number; z: number; bearing: number; tilt: number };
export type WalkControl = 'forward' | 'back' | 'left' | 'right' | 'turn-left' | 'turn-right';
export type WalkObstacle = { bounds: Box3; shape: OBB };

// The camera and collision share eye height. One body radius above the eyes
// reserves head clearance instead of allowing a low overhang through the camera.
export const WALK_EYE_HEIGHT = 1.3;

const floorDetails = new WeakSet<Object3D>();

/** Decorative tread takes its support from GroundFaces and adds no body barrier. */
export function markFloorDetail(root: Object3D) {
  floorDetails.add(root);
}

export function walkStep(pose: WalkPose, controls: ReadonlySet<WalkControl>, seconds: number,
  surface: ReturnType<typeof walkSurface>): WalkPose {
  const elapsed = Math.min(0.05, Math.max(0, seconds));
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
export function walkSurface(faces: readonly GroundFace[], obstacles: readonly WalkObstacle[], unit: number) {
  const radius = unit * 0.16;
  const step = unit * 0.3;
  const body = new Sphere(new Vector3(), radius);
  const floors = faces.map(([a, b, c]) => ({
    a, b, c,
    minX: Math.min(a.x, b.x, c.x), maxX: Math.max(a.x, b.x, c.x),
    minZ: Math.min(a.z, b.z, c.z), maxZ: Math.max(a.z, b.z, c.z),
  }));
  function height(x: number, z: number) {
    let top: number | undefined;
    for (const { a, b, c, minX, maxX, minZ, maxZ } of floors) {
      if (x < minX || x > maxX || z < minZ || z > maxZ) continue;
      const denominator = (b.z - c.z) * (a.x - c.x) + (c.x - b.x) * (a.z - c.z);
      if (Math.abs(denominator) < 1e-12) continue;
      const u = ((b.z - c.z) * (x - c.x) + (c.x - b.x) * (z - c.z)) / denominator;
      const v = ((c.z - a.z) * (x - c.x) + (a.x - c.x) * (z - c.z)) / denominator;
      if (u < -1e-7 || v < -1e-7 || u + v > 1 + 1e-7) continue;
      const y = a.y * u + b.y * v + c.y * (1 - u - v);
      top = top === undefined ? y : Math.max(top, y);
    }
    return top;
  }
  function grounded(x: number, z: number) {
    const y = height(x, z);
    if (y === undefined) return;
    for (let i = 0; i < 8; i++) {
      const angle = i * Math.PI / 4;
      const edge = height(x + Math.cos(angle) * radius, z + Math.sin(angle) * radius);
      if (edge === undefined || Math.abs(edge - y) > step) return;
    }
    for (const { bounds: { min, max }, shape } of obstacles) {
      if (max.y <= y + step || min.y >= y + unit * WALK_EYE_HEIGHT + radius) continue;
      if (x + radius < min.x || x - radius > max.x || z + radius < min.z || z - radius > max.z) continue;
      body.center.set(x, Math.max(min.y, Math.min(max.y, y + unit * 0.72)), z);
      if (shape.intersectsSphere(body)) return;
    }
    return y;
  }
  function move(from: GroundPoint, x: number, z: number) {
    const distance = Math.hypot(x, z);
    const count = Math.max(1, Math.ceil(distance / (radius * 0.5)));
    const position = { ...from };
    const dx = x / count, dz = z / count;
    function advance(x: number, z: number) {
      const y = grounded(position.x + x, position.z + z);
      if (y === undefined || Math.abs(y - position.y) > step) return false;
      position.x += x;
      position.y = y;
      position.z += z;
      return true;
    }
    for (let i = 0; i < count; i++) {
      if (advance(dx, dz)) continue;
      if (dx) advance(dx, 0);
      if (dz) advance(0, dz);
    }
    return position;
  }
  return { height, grounded, move, unit };
}

// Collect before instancing so a distant building cannot turn a whole batch's
// bounding box into an invisible wall. The world transform includes rotation and scale.
export function walkingObstacles(root: Object3D) {
  root.updateWorldMatrix(true, true);
  const boxes: WalkObstacle[] = [];
  const measured = new Set<BufferGeometry>();
  function visit(part: Object3D) {
    if (floorDetails.has(part)) return;
    if (part instanceof Mesh) {
      // Repeated trim and roof pieces share geometry; each placement still gets
      // its own obstacle, and every new collection refreshes changed vertices.
      if (!measured.has(part.geometry)) {
        part.geometry.computeBoundingBox();
        measured.add(part.geometry);
      }
      if (part.geometry.boundingBox) {
        const bounds = part.geometry.boundingBox.clone().applyMatrix4(part.matrixWorld);
        const shape = new OBB().fromBox3(part.geometry.boundingBox).applyMatrix4(part.matrixWorld);
        // OBB.applyMatrix4 only translates its centre. An offset geometry must
        // follow the full transform, just like the broad-phase bounds.
        bounds.getCenter(shape.center);
        boxes.push({ bounds, shape });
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
