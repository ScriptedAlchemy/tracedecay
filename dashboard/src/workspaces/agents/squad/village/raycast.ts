import * as T from 'three';

type Item = { index: number; box: T.Box3; center: T.Vector3 };
type Branch = { box: T.Box3; items?: readonly Item[]; children?: readonly Branch[] };

function branch(items: Item[]): Branch {
  const box = items.reduce((bounds, item) => bounds.union(item.box), new T.Box3());
  if (items.length <= 12) return { box, items };
  const size = box.getSize(new T.Vector3());
  const axis = size.x >= size.y && size.x >= size.z ? 'x' : size.y >= size.z ? 'y' : 'z';
  items.sort((a, b) => a.center[axis] - b.center[axis] || a.index - b.index);
  const middle = Math.floor(items.length / 2);
  return { box, children: [branch(items.slice(0, middle)), branch(items.slice(middle))] };
}

/**
 * Prune a finished static model. Rebuild after descendant, vertex or instance
 * edits; moving the model or its ancestors needs no rebuild.
 */
export function staticRaycastBounds(root: T.Object3D) {
  root.updateWorldMatrix(true, true);
  const measured = new Set<T.BufferGeometry>();
  root.traverse(part => {
    if (!(part instanceof T.Mesh)) return;
    if (!measured.has(part.geometry)) {
      part.geometry.computeBoundingBox();
      part.geometry.computeBoundingSphere();
      measured.add(part.geometry);
    }
    if (part instanceof T.InstancedMesh || part instanceof T.SkinnedMesh) {
      part.computeBoundingBox();
      part.computeBoundingSphere();
    }
  });
  const inverse = new T.Matrix4(), ray = new T.Ray();
  const bounds = new T.Box3().setFromObject(root).applyMatrix4(inverse.copy(root.matrixWorld).invert());
  root.raycast = caster => ray.copy(caster.ray).applyMatrix4(inverse.copy(root.matrixWorld).invert()).intersectsBox(bounds);
}

/** Preserve Three.js hit semantics while avoiding a scan of every garden/roof instance. */
export function indexedRaycast(mesh: T.InstancedMesh<T.BufferGeometry, T.Material>) {
  const local = new T.Raycaster(), world = new T.Matrix4();
  const native = mesh.raycast, setMatrix = mesh.setMatrixAt;
  const inverse = new T.Matrix4(), matrix = new T.Matrix4(), ray = new T.Ray();
  const proxy = new T.Mesh(mesh.geometry, mesh.material), hits: T.Intersection[] = [];
  let tree: Branch | undefined, dirty = true, count = mesh.count, version = -1, geometry = mesh.geometry;
  let instances = mesh.instanceMatrix, instanceVersion = -1;
  let positions = geometry.getAttribute('position');
  mesh.setMatrixAt = function(index, value) {
    dirty = true;
    this.boundingBox = this.boundingSphere = null;
    return setMatrix.call(this, index, value);
  };
  mesh.raycast = function(caster, intersects) {
    if (this.morphTexture || this.geometry.morphAttributes.position?.length) {
      native.call(this, caster, intersects);
      return;
    }
    const position = this.geometry.getAttribute('position');
    const nextVersion = position instanceof T.InterleavedBufferAttribute ? position.data.version : position?.version ?? -1;
    if (dirty || count !== this.count || version !== nextVersion || positions !== position || geometry !== this.geometry ||
      instances !== this.instanceMatrix || instanceVersion !== this.instanceMatrix.version) {
      this.geometry.computeBoundingBox();
      if (version !== nextVersion || positions !== position || geometry !== this.geometry) this.geometry.computeBoundingSphere();
      const boxes: Item[] = [];
      for (let index = 0; index < this.count; index++) {
        this.getMatrixAt(index, matrix);
        const box = this.geometry.boundingBox!.clone().applyMatrix4(matrix);
        boxes.push({ index, box, center: box.getCenter(new T.Vector3()) });
      }
      tree = branch(boxes);
      dirty = false; count = this.count; version = nextVersion; geometry = this.geometry;
      instances = this.instanceMatrix; instanceVersion = instances.version;
      positions = position;
    }
    proxy.geometry = this.geometry;
    proxy.material = this.material;
    ray.copy(caster.ray).applyMatrix4(inverse.copy(this.matrixWorld).invert());
    const candidates: number[] = [];
    const visit = (node: Branch) => {
      if (!ray.intersectsBox(node.box)) return;
      for (const child of node.children ?? []) visit(child);
      for (const item of node.items ?? []) {
        if (!ray.intersectsBox(item.box)) continue;
        candidates.push(item.index);
      }
    };
    visit(tree!);
    // Keep native instance order for coincident surfaces with equal distance.
    for (const index of candidates.sort((a, b) => a - b)) {
      this.getMatrixAt(index, matrix);
      // Under shear the longest basis vector underestimates a transformed
      // sphere. Test in geometry space and apply near/far in world units.
      world.multiplyMatrices(this.matrixWorld, matrix);
      local.ray.copy(caster.ray).applyMatrix4(inverse.copy(world).invert());
      proxy.raycast(local, hits);
      for (const hit of hits) {
        hit.point.applyMatrix4(world);
        hit.distance = hit.point.distanceTo(caster.ray.origin);
        if (hit.distance < caster.near || hit.distance > caster.far) continue;
        hit.instanceId = index;
        hit.object = this;
        intersects.push(hit);
      }
      hits.length = 0;
    }
  };
}
