import * as T from 'three';
import { v } from './models.ts';

type Span = { start: number; end: number };

type Grid = 'row' | 'cell';

// Hillsides are drawn in rows. The winding lane and its doorsteps share
// rows, so narrow the paving by world x as well as z.
function indexTriangles(geometry: T.BufferGeometry, world: T.Matrix4, by: Grid, cells: Map<string, Span>) {
  const { index, drawRange: { start, count } } = geometry;
  const positions = geometry.getAttribute('position');
  const end = Math.min(index?.count ?? positions.count, start + count);
  const point = v(), bounds = new T.Box3();
  for (let i = start; i + 2 < end; i += 3) {
    bounds.makeEmpty();
    for (let j = i; j < i + 3; j++)
      bounds.expandByPoint(point.fromBufferAttribute(positions, index ? index.getX(j) : j).applyMatrix4(world));
    // Include both sides of seams and keep the original triangle order.
    const { min, max } = bounds.expandByScalar(1e-6);
    const left = by === 'cell' ? Math.floor(min.x) : 0;
    const right = by === 'cell' ? Math.floor(max.x) : 0;
    for (let x = left; x <= right; x++) for (let z = Math.floor(min.z); z <= Math.floor(max.z); z++) {
      const key = x + ',' + z;
      const span = cells.get(key);
      if (span) {
        span.start = Math.min(span.start, i);
        span.end = Math.max(span.end, i + 3);
      } else cells.set(key, { start: i, end: i + 3 });
    }
  }
}

// Rebuild after streaming changes the mounted meshes or their x/z transforms.
function verticalRay(meshes: T.Mesh[], by: Grid) {
  const spans = new Map<T.BufferGeometry, Map<string, Span>>();
  const world = new T.Matrix4();
  for (const mesh of meshes) {
    const { geometry } = mesh;
    const cells = spans.get(geometry) ?? new Map<string, Span>();
    spans.set(geometry, cells);
    // Draw ranges belong to the geometry. Include every mounted instance.
    if (mesh instanceof T.InstancedMesh) {
      for (let k = 0; k < mesh.count; k++) {
        mesh.getMatrixAt(k, world);
        indexTriangles(geometry, world.premultiply(mesh.matrixWorld), by, cells);
      }
    } else indexTriangles(geometry, mesh.matrixWorld, by, cells);
  }
  const ranges = Array.from(spans, ([geometry, cells]) => ({ geometry, cells, ...geometry.drawRange }));
  return function castAt<A>(x: number, z: number, cast: () => A): A {
    const key = Math.floor(x) + ',' + Math.floor(z);
    try {
      for (const { geometry, cells } of ranges) {
        const span = cells.get(key);
        geometry.setDrawRange(span?.start ?? 0, span ? span.end - span.start : 0);
      }
      return cast();
    } finally {
      for (const { geometry, start, count } of ranges) geometry.setDrawRange(start, count);
    }
  };
}

export function hillsideRay(hills: T.Mesh[]) {
  const castAt = verticalRay(hills, 'row');
  return <A>(z: number, cast: () => A) => castAt(0, z, cast);
}

export const pavingRay = (paving: T.Mesh[]) => verticalRay(paving, 'cell');
