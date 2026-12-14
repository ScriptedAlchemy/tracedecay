import * as T from 'three';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { bevelBox, group, shape } from './models.ts';
import { finishSurface } from './surfaces.ts';

// Shared low-poly clay tile: the rounded lip is geometry, so roof courses keep their
// silhouette and contact shadows at street level. All tiles batch into one draw.
const profile = new T.Shape();
profile.moveTo(-0.5, -0.035);
profile.lineTo(0.5, -0.035);
profile.lineTo(0.5, 0);
profile.quadraticCurveTo(0, 0.2, -0.5, 0);
profile.closePath();
const tile = mergeVertices(new T.ExtrudeGeometry(profile, {
  depth: 0.97, bevelEnabled: true, bevelThickness: 0.015, bevelSize: 0.012, bevelSegments: 2, curveSegments: 6,
}));
// The dressed edge uses the same normalized envelope as the plain tile.
tile.computeBoundingBox();
const bounds = tile.boundingBox!.clone();
tile.translate(-bounds.min.x, -bounds.min.y, -bounds.min.z);
tile.scale(1 / (bounds.max.x - bounds.min.x), 0.135 / (bounds.max.y - bounds.min.y),
  1 / (bounds.max.z - bounds.min.z));
tile.translate(-0.5, -0.035, -0.5);

export const clay = ['#ae4930', '#c65b35', '#d36c3c', '#b95032', '#df7c45'] as const;

/** A gabled roof's two slopes, centred on a ridge running along z. */
export function tiledGable(parent: T.Object3D, width: number, depth: number, eave: number, rise: number,
  colors: readonly string[] = clay, overhang = 0.15) {
  const roof = group(parent, 0, eave + rise, 0);
  roof.name = 'clay-roof';
  const angle = Math.atan2(rise, width / 2);
  // Leave the wooden rake visible and reserve space for the curved tile lip;
  // roof detail must not enlarge the lot's collision/planting footprint.
  const length = (width / 2 + overhang - Math.min(0.09, width * 0.05)) / Math.cos(angle);
  const span = depth + 2 * overhang;
  const rows = Math.max(3, Math.min(9, Math.ceil(length / 0.29)));
  const columns = Math.max(3, Math.min(14, Math.ceil(span / 0.3)));
  const step = length / rows, across = span / columns;
  for (const side of [-1, 1]) {
    const slope = group(roof);
    slope.rotation.z = -side * angle;
    for (let row = 0; row < rows; row++) {
      // Alternate the seams, trimming the half tiles at the rake instead of
      // letting roof detail enlarge the building's advertised footprint.
      const offset = row % 2 ? 0.5 : 0;
      for (let column = -offset; column < columns; column++) {
        const from = Math.max(0, column), to = Math.min(columns, column + 1);
        const tileWidth = (to - from) * across - 0.01;
        const color = colors[(row * 7 + Math.round(column * 2) + 18) % colors.length]!;
        const part = shape(slope, tile, color, side * (row + 0.5) * step,
          0.086 + (rows - row) * 0.002, -span / 2 + ((from + to) / 2) * across,
          tileWidth, Math.min(0.8, tileWidth * 2), step * 1.13);
        part.rotation.y = Math.PI / 2;
      }
    }
  }
  const caps = Math.max(3, Math.ceil(span / 0.32));
  for (let i = 0; i < caps; i++)
    shape(roof, tile, colors[(i + 2) % colors.length]!, 0, 0.105, -span / 2 + ((i + 0.5) * span) / caps,
      0.24, 1.1, span / caps + 0.026);
  for (const end of [-1, 1]) {
    bevelBox(roof, colors[1 % colors.length]!, 0, 0.14, end * (span / 2 - 0.025), 0.19, 0.13, 0.05);
    bevelBox(roof, colors[0]!, 0, 0.11, end * (span / 2 - 0.024), 0.235, 0.045, 0.052);
  }
  finishSurface(roof, 'terracotta', mesh => mesh.geometry === tile);
  return roof;
}
