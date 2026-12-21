import * as T from 'three';
import { distantFoliage } from './craftedProps.ts';

export const staticInstances = new WeakMap<T.InstancedMesh, T.InstancedBufferAttribute>();

// Three culls whole batches. A single visible flower can otherwise submit
// the entire hillside to a software renderer. Only use on fixed scenery,
// never on moving characters, selectable interiors or shadow passes.
export function staticDetails(root: T.Group) {
  root.updateWorldMatrix(true, true);
  const batches: Array<(view: T.Frustum, camera: T.PerspectiveCamera, scale: number) => void> = [];
  const transform = new T.Matrix4();
  root.traverse(mesh => {
    if (!(mesh instanceof T.InstancedMesh) || mesh.count < 12 || !mesh.instanceColor) return;
    const original = mesh.geometry;
    const distant = distantFoliage(original);
    mesh.computeBoundingSphere();
    const colors = mesh.instanceColor.clone();
    const matrices = mesh.instanceMatrix.clone();
    staticInstances.set(mesh, matrices);
    const spheres = Array.from({ length: mesh.count }, (_, i) => {
      mesh.getMatrixAt(i, transform);
      return mesh.geometry.boundingSphere!.clone().applyMatrix4(transform.premultiply(mesh.matrixWorld));
    });
    batches.push((view, camera, scale) => {
      if (!view.intersectsObject(mesh)) return;
      const m = camera.matrixWorldInverse.elements;
      let count = 0;
      let near = false;
      for (let i = 0; i < spheres.length; i++) {
        const sphere = spheres[i]!;
        if (!view.intersectsSphere(sphere)) continue;
        // Omit details below two pixels across in the drawing buffer.
        const { x, y, z } = sphere.center;
        const depth = -(x * m[2] + y * m[6] + z * m[10] + m[14]);
        if (sphere.radius * scale < 2 * (depth - sphere.radius)) continue;
        // A batch shares its geometry. Keep all six leaf folds at full
        // resolution if even one visible spray is close to the camera.
        if (distant && sphere.radius * scale > 24 * (depth - sphere.radius)) near = true;
        mesh.instanceMatrix.copyAt(count, matrices, i);
        mesh.instanceColor!.copyAt(count, colors, i);
        count++;
      }
      if (distant) mesh.geometry = near ? original : distant;
      mesh.count = count;
      mesh.instanceMatrix.needsUpdate = true;
      mesh.instanceColor!.needsUpdate = true;
    });
  });
  // Animated water can request frames without moving the camera.
  const last = new T.Matrix4();
  const lens = new T.Matrix4();
  let lastScale = -1;
  return (view: T.Frustum, camera: T.PerspectiveCamera, height: number) => {
    const scale = height * camera.projectionMatrix.elements[5];
    if (lastScale === scale && lens.equals(camera.projectionMatrix) && last.equals(camera.matrixWorldInverse)) return;
    lastScale = scale;
    lens.copy(camera.projectionMatrix);
    last.copy(camera.matrixWorldInverse);
    for (const cull of batches) cull(view, camera, scale);
  };
}
