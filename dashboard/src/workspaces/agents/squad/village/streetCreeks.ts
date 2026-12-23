import * as T from 'three';
import { avenueHeight, avenueOffset, laneSpacing } from './avenue.ts';
import { terraceBend } from './coastalDistrict.ts';
import { group, shape } from './models.ts';
import { stone } from './springRiver.ts';
import { river } from './springRoutes.ts';
import { surface } from './surfaces.ts';
import { bandSpan, laneZ } from './worldPlan.ts';

// A creek marks every boundary between two bands, halfway between the last
// terrace of one region and the shore lane of the next. It rises from a
// spring pool in the eastern ridge and runs west under the avenue, which
// crosses it on a level bridge. The coastal band's shore is the sea itself.
export const creekHalfWidth = 2.8;
export const seaFloor = river.water - 2;
const waterDepth = 1.3;
const bedDepth = 1.65;
/** A terrace beside a creek stops this far from the creek's centreline. */
export const terraceSetback = 1.2;
/** The bridge spans the channel with a dry abutment on either bank. */
export const bridgeHalfSpan = creekHalfWidth - .6;
/** The spring sits on the ridge, east of the avenue's retaining wall. */
const springX = 17;
const springBank = springX + 4;

export function creeksBetween(start: number, end: number) {
  const zs: number[] = [];
  const spacing = laneSpacing * bandSpan;
  const first = Math.max(1, Math.ceil((start + laneSpacing / 2 - laneZ(0)) / spacing));
  for (let band = first; ; band++) {
    const z = laneZ(band * bandSpan) - laneSpacing / 2;
    if (z > end) break;
    if (z >= start) zs.push(z);
  }
  return zs;
}

export const creekWater = (z: number) => avenueHeight(z) - waterDepth;

/** How deeply a creek cuts the ground at (x, z): 1 at the bed, 0 beyond the banks. */
export function creekCut(x: number, z: number) {
  const zc = creeksBetween(z - creekHalfWidth, z + creekHalfWidth)[0];
  if (zc === undefined) return { cut: 0, bed: 0 };
  const across = 1 - T.MathUtils.smoothstep(Math.abs(z - zc), creekHalfWidth * .45, creekHalfWidth);
  const along = 1 - T.MathUtils.smoothstep(x - avenueOffset(zc), springX + 1, springBank);
  return { cut: across * along, bed: avenueHeight(zc) - bedDepth };
}

const waters: T.MeshStandardMaterial[] = [];
export function water(opaque = false) {
  return waters[+opaque] ??= Object.assign(new T.MeshStandardMaterial({
    color: '#4f9fb0', roughness: .18, metalness: .05, transparent: !opaque, opacity: opaque ? 1 : .86,
  }), { userData: { shared: 'world' } });
}

// Mesh coordinates are local to the terrain section that starts at `start`.
export function creek(parent: T.Group, start: number, zc: number, seed: number, mouth: number,
  seaward: (x: number) => number, upstream?: number, east = 0) {
  const root = group(parent, 0, 0, zc - start);
  root.name = 'creek';
  const offset = avenueOffset(zc);
  const level = creekWater(zc);
  const spring = offset + springX;
  const length = (upstream ?? offset + springBank) - mouth;
  const center = mouth + length / 2;
  // Carry the sheet under the banks and below the sea. Ending it exactly
  // at sea level leaves both edges exposed as the beach falls away.
  const channel = new T.PlaneGeometry(length, creekHalfWidth * 2, Math.ceil(length));
  const points = channel.getAttribute('position');
  for (let i = 0; i < points.count; i++) {
    const x = center + points.getX(i);
    points.setY(i, points.getY(i) - terraceBend(x + east, zc - laneSpacing / 2, laneSpacing / 2));
    points.setZ(i, (seaFloor + bedDepth - waterDepth - level) * seaward(x));
  }
  channel.computeVertexNormals();
  const sheet = shape(root, channel, water(), center, level, 0);
  sheet.rotation.x = -Math.PI / 2;
  sheet.name = 'creek-water';
  if (upstream !== undefined) return root;
  // The spring pool: a ring of stones where the water leaves the ridge.
  const pool = group(root, spring - .4, level, 0);
  pool.name = 'creek-spring';
  for (let i = 0; i < 9; i++) {
    const angle = i / 9 * Math.PI * 2;
    stone(pool, i % 2 ? '#8c7d6b' : '#a39380', Math.cos(angle) * 1.25, .05, Math.sin(angle) * 1.25,
      .55 + (seed + i) % 3 * .08, .32, .42);
  }
  return root;
}

// The avenue curves between terraces, so every part of the bridge follows
// its offset along z. Vertices stay local to the terrain section.
function swept(parent: T.Group, start: number, a: number, b: number, left: number, right: number,
  base: number, top: number, tint: string) {
  const run = b - a;
  const box = new T.BoxGeometry(1, 1, run, 1, 1, Math.max(1, Math.ceil(run * 4)));
  const points = box.getAttribute('position');
  for (let i = 0; i < points.count; i++) {
    const local = a - start + run / 2 + points.getZ(i), z = start + local;
    points.setXYZ(i, (points.getX(i) < 0 ? left : right) + avenueOffset(z),
      avenueHeight(z) + (points.getY(i) < 0 ? base : top), local);
  }
  box.computeVertexNormals();
  const mesh = shape(parent, box, surface('stone'), 0, 0, 0);
  mesh.userData.tint = tint;
  return mesh;
}

// The avenue keeps its paving across the creek. The deck, its parapets and
// the abutments are scenery; the paving tile above remains the walking surface.
export function avenueBridge(parent: T.Group, start: number, zc: number, westEdge: number, eastEdge: number) {
  const root = group(parent);
  root.name = 'creek-bridge';
  const a = zc - bridgeHalfSpan - .3, b = zc + bridgeHalfSpan + .3;
  swept(root, start, a, b, westEdge - .15, eastEdge + .15, -.36, -.02, '#a2917b');
  // A shallow arch under each edge of the deck leaves the water clear.
  const arch = new T.TorusGeometry(bridgeHalfSpan - .1, .2, 6, 18, Math.PI);
  const y = avenueHeight(zc), offset = avenueOffset(zc);
  for (const x of [westEdge - .05, eastEdge + .05]) {
    const ring = shape(root, arch, surface('stone'), x + offset, y - .38 - (bridgeHalfSpan - .1), zc - start);
    ring.rotation.y = Math.PI / 2;
    ring.userData.tint = '#958571';
  }
  // Low parapets just outside both paving edges; the walker never leaves the deck.
  for (const [left, right] of [[westEdge - .25, westEdge - .07], [eastEdge + .07, eastEdge + .25]] as const) {
    swept(root, start, a + .05, b - .05, left, right, -.02, .44, '#bba486');
    for (const z of [a + .2, b - .2]) {
      stone(root, '#9c8a73', (left + right) / 2 + avenueOffset(z), avenueHeight(z) + .29, z - start, .26, .62, .3);
    }
  }
  return root;
}
