import { Box3, BoxGeometry, InstancedMesh, Matrix4, Mesh, Triangle, Vector3, type Object3D, type PerspectiveCamera } from 'three';
import { walkableLayer } from './models.ts';
import { river } from './springRoutes.ts';
import { staticInstances } from './staticDetails.ts';
import { WALK_EYE_HEIGHT, obstacleBox, treadFaces, walkStep, walkSurface,
  type GroundFace, type GroundPoint, type WalkControl, type WalkObstacle, type WalkPose } from './walking.ts';

function localSurface(root: Object3D, center: GroundPoint) {
  const ground: GroundFace[] = [], water: GroundFace[] = [], obstacles: WalkObstacle[] = [];
  const area = new Box3().setFromCenterAndSize(new Vector3().copy(center), new Vector3(12, 16, 12));
  const bounds = new Box3(), transform = new Matrix4(), identity = new Matrix4();
  const a = new Vector3(), b = new Vector3(), c = new Vector3(), normal = new Vector3();
  function collect(mesh: Mesh, world: Matrix4) {
    const geometry = mesh.geometry;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const box = geometry.boundingBox;
    if (!box || !area.intersectsBox(bounds.copy(box).applyMatrix4(world))) return;
    const creek = mesh.name === 'creek-water';
    // Each hillside surrounds the town. Its bounding box fills the hollow
    // centre, so only nearby facets can obstruct the walk. Batching retains
    // the geometry but replaces its mesh.
    const hillside = geometry.name === 'hillside';
    if (!creek && !hillside && !mesh.layers.isEnabled(walkableLayer)) {
      if (bounds.max.y - bounds.min.y <= .01) return;
      if (geometry instanceof BoxGeometry && geometry.parameters.depthSegments > 1) {
        const rows = new Map<number, Box3>();
        const points = geometry.getAttribute('position');
        for (let i = 0; i < points.count; i++) {
          a.fromBufferAttribute(points, i);
          const row = rows.get(a.z) ?? new Box3();
          rows.set(a.z, row.expandByPoint(a));
        }
        let previous: Box3 | undefined;
        for (const z of [...rows.keys()].sort((a, b) => a - b)) {
          const row = rows.get(z)!;
          if (previous) {
            const slab = previous.union(row);
            if (area.intersectsBox(bounds.copy(slab).applyMatrix4(world))) obstacles.push(obstacleBox(slab, world));
          }
          previous = row;
        }
      } else obstacles.push(obstacleBox(box, world));
      return;
    }
    const position = geometry.getAttribute('position'), index = geometry.index;
    const count = index?.count ?? position.count;
    const vertex = (point: Vector3, i: number) =>
      point.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(world);
    for (let i = 0; i < count; i += 3) {
      vertex(a, i);
      vertex(b, i + 1);
      vertex(c, i + 2);
      if (!area.intersectsBox(bounds.makeEmpty().expandByPoint(a).expandByPoint(b).expandByPoint(c))) continue;
      if (hillside) {
        if (bounds.max.y - bounds.min.y > .01) obstacles.push(obstacleBox(bounds, identity));
        continue;
      }
      if (Triangle.getNormal(a, b, c, normal).y < Math.SQRT1_2) continue;
      (creek ? water : ground).push([a.clone(), b.clone(), c.clone()]);
    }
  }
  function visit(part: Object3D) {
    if (!part.visible || part.name === 'actor' || part.userData.actorId) return;
    const treads = treadFaces(part);
    if (treads) {
      const world = (point: GroundPoint) => new Vector3().copy(point).applyMatrix4(part.matrixWorld);
      for (const [a, b, c] of treads) ground.push([world(a), world(b), world(c)]);
    }
    if (part instanceof InstancedMesh) {
      const matrices = staticInstances.get(part);
      const count = matrices?.count ?? part.count;
      for (let i = 0; i < count; i++) {
        if (matrices) transform.fromArray(matrices.array, i * 16);
        else part.getMatrixAt(i, transform);
        collect(part, transform.premultiply(part.matrixWorld));
      }
    } else if (part instanceof Mesh) collect(part, part.matrixWorld);
    for (const child of part.children) visit(child);
  }
  root.updateWorldMatrix(true, true);
  visit(root);
  const creek = water.length ? walkSurface(water, [], 1) : undefined;
  return walkSurface(ground, obstacles, 1, (x, z) => creek?.height(x, z) ?? river.water);
}

export function streetWalking(scene: Object3D) {
  let local: { center: GroundPoint; surface: ReturnType<typeof localSurface> } | undefined;
  function around(point: GroundPoint) {
    if (!local || Math.hypot(point.x - local.center.x, point.z - local.center.z) > 4)
      local = { center: { x: point.x, y: point.y, z: point.z }, surface: localSurface(scene, point) };
    return local.surface;
  }
  return {
    invalidate() { local = undefined; },
    start(at: GroundPoint, bearing: number): WalkPose | undefined {
      const y = around(at).grounded(at.x, at.z, at);
      if (y !== undefined) return { x: at.x, y, z: at.z, bearing, tilt: -.1 };
    },
    step(at: WalkPose, forward: number, turn: number, seconds: number) {
      const surface = around(at);
      if (surface.grounded(at.x, at.z, at) === undefined) return;
      const keys = new Set<WalkControl>();
      if (forward) keys.add(forward > 0 ? 'forward' : 'back');
      if (turn) keys.add(turn > 0 ? 'turn-right' : 'turn-left');
      return walkStep(at, keys, seconds, surface);
    },
  };
}

export function frameOnFoot(camera: PerspectiveCamera, pose: WalkPose) {
  const at = new Vector3(pose.x, pose.y, pose.z);
  camera.position.copy(at);
  camera.position.y += WALK_EYE_HEIGHT;
  camera.rotation.set(pose.tilt, -pose.bearing, 0, 'YXZ');
  camera.fov = 75;
  camera.updateProjectionMatrix();
  return { at, angle: pose.bearing, facing: Math.PI - pose.bearing };
}
