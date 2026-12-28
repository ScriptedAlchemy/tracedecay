import type * as T from 'three';
import { v } from './models.ts';

// A vertical ray can hit only triangles spanning its world z. The hillsides
// are static during this sweep. Keep a conservative span of the original
// draw order per metre, including both sides of a seam and any bent rows.
function hillsideSpans(hill: T.Mesh) {
  const { geometry } = hill;
  const { index, drawRange: { start, count } } = geometry;
  const positions = geometry.getAttribute('position');
  const end = Math.min(index?.count ?? positions.count, start + count);
  const rows = new Map<number, { start: number; end: number }>();
  const point = v();
  for (let i = start; i + 2 < end; i += 3) {
    let low = Infinity, high = -Infinity;
    for (let j = i; j < i + 3; j++) {
      const z = point.fromBufferAttribute(positions, index ? index.getX(j) : j).applyMatrix4(hill.matrixWorld).z;
      low = Math.min(low, z);
      high = Math.max(high, z);
    }
    for (let z = Math.floor(low - 1e-6); z <= Math.floor(high + 1e-6); z++) {
      const row = rows.get(z);
      if (row) row.end = i + 3;
      else rows.set(z, { start: i, end: i + 3 });
    }
  }
  return { geometry, start, count, rows };
}

export function hillsideRay(hills: T.Mesh[]) {
  const slopes = hills.map(hillsideSpans);
  return function castAtZ<A>(z: number, cast: () => A): A {
    try {
      for (const { geometry, rows } of slopes) {
        const row = rows.get(Math.floor(z));
        geometry.setDrawRange(row?.start ?? 0, row ? row.end - row.start : 0);
      }
      return cast();
    } finally {
      for (const { geometry, start, count } of slopes) geometry.setDrawRange(start, count);
    }
  };
}
