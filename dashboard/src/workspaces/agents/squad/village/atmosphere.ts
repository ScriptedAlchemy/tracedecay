import * as T from 'three';
import { group, tau } from './models.ts';
import type { LandFact } from './worldmap.ts';

// Distant land closes the horizon around the playable shoreline. It stays outside
// every plot and crossing; it is scenery, never an extra repository destination.
export function horizon(parent: T.Object3D, seed: number, radius: number, facts: readonly LandFact[] = []) {
  const root = group(parent);
  root.name = 'valley-horizon';
  const phase = (seed % 997) / 997 * tau;
  const districts = [...facts].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const rings = [1, 1.12, 1.3, 1.57, 1.92, 2.3];
  const segments = 128;
  const positions: number[] = [], colors: number[] = [], indices: number[] = [];
  const grass = new T.Color('#6d8f64'), stone = new T.Color('#a1a18b'), distant = new T.Color('#b0c8d5');
  const color = new T.Color();
  const heightAt = (angle: number, ring: number) => {
    if (!ring) return -0.004 * radius;
    // Each skyline peak repeats one measured district's mass and nesting. Fine
    // crags are decoration; neither a random peak nor a hidden plot is invented.
    let ridge = 0;
    for (const [index, district] of districts.entries()) {
      const delta = Math.atan2(Math.sin(angle - index * tau / districts.length), Math.cos(angle - index * tau / districts.length));
      ridge = Math.max(ridge, (0.32 + district.mass * 0.7 + district.depth * 0.06) *
        Math.exp(-delta * delta / Math.max(0.12, 2.4 / districts.length)));
    }
    const crags = 1 + 0.07 * Math.sin(angle * 19 + ring * 0.5 + phase);
    return radius * (0.025 + ring * 0.036) * ridge * crags;
  };
  for (let ring = 0; ring < rings.length; ring++) {
    for (let segment = 0; segment <= segments; segment++) {
      const angle = segment / segments * tau;
      const coast = 1 + 0.035 * Math.sin(angle * 5 + phase) + 0.025 * Math.cos(angle * 9);
      const r = radius * rings[ring]! * coast;
      const y = heightAt(angle, ring);
      positions.push(Math.sin(angle) * r, y, Math.cos(angle) * r);
      color.copy(grass).lerp(stone, 0.16 + 0.23 * (1 + Math.sin(angle * 13 + ring)) / 2);
      color.lerp(distant, Math.min(0.85, ring * 0.16));
      color.multiplyScalar(0.88 + 0.12 * Math.sin(angle + 1.8));
      colors.push(color.r, color.g, color.b);
      if (ring && segment) {
        const d = ring * (segments + 1) + segment;
        const a = d - segments - 2, b = a + 1, c = d - 1;
        indices.push(a, c, b, b, c, d);
      }
    }
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new T.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  const mesh = new T.Mesh(geometry, new T.MeshLambertMaterial({ vertexColors: true }));
  mesh.name = 'mountain-ridges';
  root.add(mesh);
  return root;
}
