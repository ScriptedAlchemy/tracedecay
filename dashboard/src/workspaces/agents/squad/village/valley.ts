import * as T from 'three';
import { orchardCenter, stream } from './geography.ts';
import { brush } from './paint.ts';
import { tau } from './models.ts';

// One cubic per footpath: its start, two controls and end, as x and z pairs.
export type Lane = readonly [number, number, number, number, number, number, number, number];

// The ground the town already stands on. Relief and planting keep off it, so
// homes, walks, boats and the orchard stay on the plane they were laid out on.
export const kept = { plotHalf: 8.2, plotBack: 12, plotFront: 10.2, lane: 1.3, bank: 3.5, orchard: 8.6 };

export type Form = 'native' | 'round' | 'spire' | 'shrub';
export interface Plant {
  x: number;
  y: number;
  z: number;
  scale: number;
  tone: number;
  form: Form;
}
export interface Rock {
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
  d: number;
  turn: number;
  lean: number;
  shade: number;
  moss: boolean;
  standing: boolean;
}
export interface Tuft {
  x: number;
  z: number;
  scale: number;
  tone: number;
}

const smooth = T.MathUtils.smoothstep;
const clamp = T.MathUtils.clamp;
// Beyond this distance the valley wall has finished rising.
const reach = 30;
const finest = 170;
const bench = 2.1;
// The painted light comes low from the south-west, the way the town's sun does.
const glow = new T.Vector3(-0.62, 0.55, 0.56).normalize();

export function roads(centers: readonly T.Vector3[]) {
  const lanes: Lane[] = [];
  // Keep the footpaths off the plots. Join neighboring clearings along their central greens.
  for (const { x, z } of centers)
    for (const b of centers) {
      if (b.x > x && b.x - x < 30 && Math.abs(z - b.z) < 8)
        lanes.push([x, z, x + 9, z + 2, b.x - 9, b.z - 2, b.x, b.z]);
      if (b.z > z && b.z - z < 34 && Math.abs(x - b.x) < 6)
        lanes.push([x, z, x - 2, z + 13, b.x + 2, b.z - 13, b.x, b.z]);
    }
  return lanes;
}

export function bridges(centers: readonly T.Vector3[]) {
  const depths = centers.map((p) => p.z);
  const crossings: number[] = [];
  for (let k = Math.round(Math.min(...depths) / 29); k <= Math.round(Math.max(...depths) / 29); k++)
    crossings.push(k * 29);
  return crossings;
}

function grain(seed: number) {
  const lattice = (x: number, z: number) => {
    let n = Math.imul(x, 0x27d4eb2d) ^ Math.imul(z, 0x165667b1) ^ seed;
    n = Math.imul(n ^ (n >>> 15), 0x2c1b3c6d);
    n = Math.imul(n ^ (n >>> 12), 0x297a2d39);
    return ((n ^ (n >>> 15)) >>> 0) / 4294967296;
  };
  return (x: number, z: number) => {
    const ix = Math.floor(x),
      iz = Math.floor(z);
    const u = smooth(x - ix, 0, 1),
      w = smooth(z - iz, 0, 1);
    const a = lattice(ix, iz),
      b = lattice(ix + 1, iz),
      c = lattice(ix, iz + 1);
    return a + (b - a) * u + (c - a) * w + (a - b - c + lattice(ix + 1, iz + 1)) * u * w;
  };
}

// Fine rules across the town, widening toward the rim where nothing needs detail.
function rules(from: number, to: number, half: number, fine: number) {
  const count = Math.ceil((to - from) / fine);
  const lines = Array.from({ length: count + 1 }, (_, i) => from + ((to - from) * i) / count);
  for (const side of [-1, 1]) {
    const outer: number[] = [];
    for (let at = side < 0 ? -from : to, step = fine; at < half - 0.01; ) {
      step = Math.min(step * 1.4, 6);
      at = half - at < step * 1.5 ? half : at + step;
      outer.push(at * side);
    }
    if (side < 0) lines.unshift(...outer.reverse());
    else lines.push(...outer);
  }
  return lines;
}

// The last rule at or before a value, leaving room for the next one.
function seek(lines: readonly number[], value: number) {
  let low = 0,
    high = lines.length - 2;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (lines[mid]! <= value) low = mid;
    else high = mid - 1;
  }
  return low;
}

function toSegment(x: number, z: number, ax: number, az: number, bx: number, bz: number) {
  const dx = bx - ax,
    dz = bz - az;
  const t = clamp(((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1), 0, 1);
  return Math.hypot(x - ax - dx * t, z - az - dz * t);
}

export type Valley = ReturnType<typeof valley>;
export type LandscapeUse = 'agent-hub' | 'preview';

// A river valley fitted around the town. The floor is the existing plane; the
// slopes begin beyond it and climb highest behind the village, away from the camera.
export function valley(centers: readonly T.Vector3[], seed: number, use: LandscapeUse = 'agent-hub') {
  const extent = Math.max(...centers.map((p) => Math.max(Math.abs(p.x), Math.abs(p.z))));
  const size = extent * 3 + 62,
    half = size / 2;
  const grove = orchardCenter(centers);
  // A roster is not a code graph. Decorative connections belong only to an
  // explicitly requested model preview; live hubs preserve independent plots.
  const lanes = use === 'preview' ? roads(centers) : [];
  const crossings = use === 'preview' ? bridges(centers) : [];
  const west = Math.min(...centers.map((p) => p.x)),
    east = Math.max(...centers.map((p) => p.x)),
    north = Math.min(...centers.map((p) => p.z)),
    south = Math.max(...centers.map((p) => p.z));
  const frame = {
    west: Math.max(-half, Math.min(west - kept.plotHalf, grove.x - kept.orchard) - 14),
    east: Math.min(half, east + kept.plotHalf + 14),
    north: Math.max(-half, north - kept.plotBack - 14),
    south: Math.min(half, south + kept.plotFront + 14),
  };
  const fine = Math.max(1, (frame.east - frame.west) / finest, (frame.south - frame.north) / finest);
  const xs = rules(frame.west, frame.east, half, fine),
    zs = rules(frame.north, frame.south, half, fine);
  const nx = xs.length,
    nz = zs.length;

  // Distance beyond the plots, footpaths and orchard. The river is exact, so it stays out of the grid.
  const field = new Float32Array(nx * nz).fill(reach);
  function stamp(
    x0: number,
    x1: number,
    z0: number,
    z1: number,
    margin: number,
    distance: (x: number, z: number) => number,
  ) {
    for (let j = seek(zs, z0 - margin); j < nz && zs[j]! <= z1 + margin; j++)
      for (let i = seek(xs, x0 - margin); i < nx && xs[i]! <= x1 + margin; i++) {
        const d = distance(xs[i]!, zs[j]!);
        if (d < field[j * nx + i]!) field[j * nx + i] = d;
      }
  }
  for (const { x: cx, z: cz } of centers)
    stamp(
      cx - kept.plotHalf,
      cx + kept.plotHalf,
      cz - kept.plotBack,
      cz + kept.plotFront,
      reach,
      (x, z) =>
        Math.hypot(
          Math.max(Math.abs(x - cx) - kept.plotHalf, 0),
          Math.max(cz - kept.plotBack - z, z - cz - kept.plotFront, 0),
        ),
    );
  stamp(grove.x, grove.x, grove.z, grove.z, reach + kept.orchard, (x, z) =>
    Math.max(0, Math.hypot(x - grove.x, z - grove.z) - kept.orchard),
  );
  // A level approach keeps the orchard in a dell instead of behind a ridge.
  const gate = centers.reduce((a, b) => (a.distanceToSquared(grove) < b.distanceToSquared(grove) ? a : b));
  stamp(
    Math.min(grove.x, gate.x),
    Math.max(grove.x, gate.x),
    Math.min(grove.z, gate.z),
    Math.max(grove.z, gate.z),
    reach + 3,
    (x, z) => Math.max(0, toSegment(x, z, grove.x, grove.z, gate.x, gate.z) - 3),
  );
  for (const [ax, az, bx, bz, cx, cz, dx, dz] of lanes) {
    let px = ax,
      pz = az;
    for (let i = 1; i <= 10; i++) {
      const t = i / 10,
        u = 1 - t;
      const x = u * u * u * ax + 3 * u * u * t * bx + 3 * u * t * t * cx + t * t * t * dx,
        z = u * u * u * az + 3 * u * u * t * bz + 3 * u * t * t * cz + t * t * t * dz;
      const fromX = px,
        fromZ = pz;
      // A path shapes the ground beside it, then gives way to the plots it joins.
      stamp(
        Math.min(fromX, x),
        Math.max(fromX, x),
        Math.min(fromZ, z),
        Math.max(fromZ, z),
        10 + kept.lane,
        (qx, qz) => {
          const d = Math.max(0, toSegment(qx, qz, fromX, fromZ, x, z) - kept.lane);
          return d > 4 ? d + 2 * (d - 4) : d;
        },
      );
      px = x;
      pz = z;
    }
  }

  const broad = grain(seed),
    rolling = grain(seed ^ 0x5bd1e995),
    fineGrain = grain(seed ^ 0x1b873593);
  const heights = new Float32Array(nx * nz);
  for (let j = 0; j < nz; j++)
    for (let i = 0; i < nx; i++) {
      const x = xs[i]!,
        z = zs[j]!;
      // Every triangle that touches kept ground has all three corners on the plane.
      const spacing = Math.max(
        xs[Math.min(i + 1, nx - 1)]! - x,
        x - xs[Math.max(i - 1, 0)]!,
        zs[Math.min(j + 1, nz - 1)]! - z,
        z - zs[Math.max(j - 1, 0)]!,
      );
      const t = Math.min(field[j * nx + i]!, Math.abs(x - stream(z)) - kept.bank) - 1.6 * spacing;
      if (t <= 0) continue;
      const rise = 1.3 - 0.72 * smooth(z, frame.north, frame.south);
      const lift = smooth(t, 0, 2.4) * 0.45 * (0.35 + fineGrain(x / 6.5, z / 6.5));
      const wall = smooth(t, 2.5, 22) * (3.6 + 7.4 * broad(x / 38, z / 38)) * rise;
      const roll = smooth(t, 1.5, 9) * 2 * (rolling(x / 15, z / 15) - 0.3) * rise;
      // Benches with short bluffs between them give the slopes a carved profile.
      const raw = Math.max(0, wall + roll),
        tier = raw / bench + 0.12 * (fineGrain(x / 9, z / 9) - 0.5);
      const stepped = bench * (Math.floor(tier) + smooth(tier - Math.floor(tier), 0.58, 0.97));
      const rim = smooth(Math.min(half - Math.abs(x), half - Math.abs(z)), 0, 16);
      heights[j * nx + i] = (lift + raw + 0.62 * (Math.max(0, stepped) - raw)) * rim;
    }

  const count = nx * nz;
  const position = new Float32Array(count * 3),
    uv = new Float32Array(count * 2),
    color = new Float32Array(count * 3);
  for (let j = 0; j < nz; j++)
    for (let i = 0; i < nx; i++) {
      const n = j * nx + i;
      position.set([xs[i]!, heights[n]!, zs[j]!], n * 3);
      uv.set([xs[i]! / size + 0.5, 0.5 - zs[j]! / size], n * 2);
    }
  const index = new (count > 65535 ? Uint32Array : Uint16Array)((nx - 1) * (nz - 1) * 6);
  for (let j = 0, at = 0; j < nz - 1; j++)
    for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i,
        b = a + 1,
        c = a + nx;
      index.set([a, c, b, b, c, c + 1], at);
      at += 6;
    }
  const surface = new T.BufferGeometry();
  surface.setAttribute('position', new T.BufferAttribute(position, 3));
  surface.setAttribute('uv', new T.BufferAttribute(uv, 2));
  surface.setIndex(new T.BufferAttribute(index, 1));
  surface.computeVertexNormals();
  // The same triangles the surface draws, so whatever stands here stands on it.
  function height(x: number, z: number) {
    if (Math.abs(x) > half || Math.abs(z) > half) return 0;
    const i = seek(xs, x),
      j = seek(zs, z);
    const u = (x - xs[i]!) / (xs[i + 1]! - xs[i]!),
      w = (z - zs[j]!) / (zs[j + 1]! - zs[j]!);
    const a = heights[j * nx + i]!,
      b = heights[j * nx + i + 1]!,
      c = heights[(j + 1) * nx + i]!,
      d = heights[(j + 1) * nx + i + 1]!;
    return u + w <= 1 ? a + u * (b - a) + w * (c - a) : d + (1 - u) * (c - d) + (1 - w) * (b - d);
  }
  // Distance beyond the plots, footpaths and orchard.
  function path(x: number, z: number) {
    const i = seek(xs, clamp(x, -half, half)),
      j = seek(zs, clamp(z, -half, half));
    const u = clamp((x - xs[i]!) / (xs[i + 1]! - xs[i]!), 0, 1),
      w = clamp((z - zs[j]!) / (zs[j + 1]! - zs[j]!), 0, 1);
    const a = field[j * nx + i]!,
      b = field[j * nx + i + 1]!,
      c = field[(j + 1) * nx + i]!,
      d = field[(j + 1) * nx + i + 1]!;
    return a + (b - a) * u + (c - a) * w + (a - b - c + d) * u * w;
  }
  // The grid knows the footpaths. Plots, the orchard and the river are measured exactly.
  function clearance(x: number, z: number) {
    let gap = Math.min(
      path(x, z),
      Math.abs(x - stream(z)) - kept.bank,
      Math.hypot(x - grove.x, z - grove.z) - kept.orchard,
    );
    for (const c of centers)
      gap = Math.min(
        gap,
        Math.max(Math.abs(x - c.x) - kept.plotHalf, c.z - kept.plotBack - z, z - c.z - kept.plotFront),
      );
    return gap;
  }
  // Paint the relief into the mesh: lit shoulders, shaded folds and the shadow each bluff throws.
  const normal = surface.getAttribute('normal');
  const run = Math.hypot(glow.x, glow.z);
  for (let n = 0; n < count; n++) {
    const x = position[n * 3]!,
      high = heights[n]!,
      z = position[n * 3 + 2]!;
    const facing = normal.getX(n) * glow.x + normal.getY(n) * glow.y + normal.getZ(n) * glow.z - glow.y;
    let shadow = 0;
    for (let k = 1; k <= 5; k++) {
      const d = k * 1.5;
      if (height(x + (glow.x / run) * d, z + (glow.z / run) * d) > high + (d * glow.y) / run + 0.25) shadow++;
    }
    const crest = smooth(high, 0.4, 9);
    const tone = clamp(1 + 0.95 * facing + 0.16 * crest, 0.5, 1.42) * (1 - 0.055 * shadow);
    color.set([tone + 0.04 * crest, tone, tone - 0.06 * crest + 0.02 * shadow], n * 3);
  }
  surface.setAttribute('color', new T.BufferAttribute(color, 3));
  const steep = (x: number, z: number) =>
    Math.hypot(height(x + 0.8, z) - height(x - 0.8, z), height(x, z + 0.8) - height(x, z - 0.8)) / 1.6;
  return { size, extent, lanes, crossings, use, grove, frame, surface, height, path, clearance, steep };
}

export type Planting = ReturnType<typeof planting>;

// Groves with meadow between them, outcrops on the shoulders and a varied bank.
// Everything is placed once from the seed and stands clear of the kept ground.
export function planting(vale: Valley, centers: readonly T.Vector3[], seed: number) {
  const r = brush(seed + 77);
  const limit = vale.size / 2 - 3;
  const { frame } = vale;
  const plants: Plant[] = [],
    rocks: Rock[] = [],
    reeds: Tuft[] = [],
    pads: Tuft[] = [],
    drifts: Tuft[] = [];
  // Each plot brings its own few trees. However large the town grows, the valley
  // around it is planted with a bounded number more.
  const wild = 900;
  let most = Infinity;
  const taken = new Map<number, number[]>();
  const cell = (x: number, z: number) => (Math.floor(x / 4) + 2048) * 4096 + Math.floor(z / 4) + 2048;
  function claim(x: number, z: number, radius: number) {
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++) {
        const near = taken.get(cell(x + i * 4, z + j * 4));
        if (!near) continue;
        for (let k = 0; k < near.length; k += 3)
          if (Math.hypot(x - near[k]!, z - near[k + 1]!) < Math.min(4, radius + near[k + 2]!)) return false;
      }
    const key = cell(x, z);
    taken.set(key, [...(taken.get(key) ?? []), x, z, radius]);
    return true;
  }
  function plant(x: number, z: number, scale: number, tone: number, form: Form, margin = 0.3) {
    if (plants.length >= most || Math.abs(x) > limit || Math.abs(z) > limit) return;
    if (vale.clearance(x, z) < margin || !claim(x, z, (form === 'shrub' ? 0.42 : 0.6) * scale)) return;
    plants.push({ x, y: vale.height(x, z), z, scale, tone, form });
  }
  function rock(x: number, z: number, w: number, standing = false) {
    if (Math.abs(x) > limit || Math.abs(z) > limit || vale.clearance(x, z) < 0.3 + w * 0.6) return;
    if (!claim(x, z, w * 0.75)) return;
    const h = standing ? w * (2.6 + r() * 1.2) : w * (0.55 + r() * 0.5);
    rocks.push({
      x,
      y: vale.height(x, z) + h * (standing ? 0.72 : 0.4),
      z,
      w: w * (0.85 + r() * 0.4),
      h,
      d: w * (0.7 + r() * 0.45),
      turn: r() * tau,
      lean: (r() - 0.5) * (standing ? 0.24 : 0.7),
      shade: Math.floor(r() * 4),
      moss: r() < 0.42,
      standing,
    });
  }
  function outcrop(x: number, z: number, size: number) {
    for (let k = 0, n = 2 + Math.floor(r() * 3); k < n; k++) {
      const a = r() * tau,
        d = k ? size * (0.75 + r() * 0.9) : 0;
      rock(x + Math.cos(a) * d, z + Math.sin(a) * d * 0.8, k ? size * (0.3 + r() * 0.42) : size);
    }
  }
  // Most of the planting frames the town; the rest wanders off toward the rim.
  function somewhere() {
    const wide = r() < 0.35;
    const x = wide ? (r() * 2 - 1) * limit : frame.west - 16 + r() * (frame.east - frame.west + 32),
      z = wide ? (r() * 2 - 1) * limit : frame.north - 16 + r() * (frame.south - frame.north + 32);
    return { x: clamp(x, -limit, limit), z: clamp(z, -limit, limit) };
  }

  for (const { x, z } of centers) {
    const accent = r() < 0.4 ? 2 + Math.floor(r() * 2) : Math.floor(r() * 2);
    for (const s of [-1, 1]) {
      // A broken hedge behind the houses and a copse at each corner leave the sides open.
      for (let i = 0, n = 2 + Math.floor(r() * 3); i < n; i++)
        plant(
          x + s * (2.3 + r() * 6.4),
          z - kept.plotBack - 0.45 - r() * 1.1,
          0.72 + r() * 1.25,
          i === 1 ? accent : Math.floor(r() * 2),
          r() < 0.82 ? 'native' : 'round',
        );
      for (const [depth, spread] of [
        [-8.6, 4.4],
        [4.8, 4.9],
      ] as const) {
        for (let i = 0, n = 1 + Math.floor(r() * 2.4); i < n; i++)
          plant(
            x + s * (kept.plotHalf + 0.45 + r() * 1.3),
            z + depth + r() * spread,
            0.76 + r() * 0.9,
            i ? Math.floor(r() * 2) : accent,
            r() < 0.74 ? 'native' : r() < 0.6 ? 'round' : 'spire',
          );
        plant(
          x + s * (kept.plotHalf + 0.4 + r()),
          z + depth + r() * spread,
          0.6 + r() * 0.6,
          accent,
          'shrub',
        );
      }
      if (r() < 0.3)
        plant(
          x + s * (kept.plotHalf + 0.6 + r()),
          z - 3 + r() * 6,
          0.7 + r() * 0.5,
          Math.floor(r() * 2),
          'round',
        );
    }
  }

  most = plants.length + wild;

  // One ring of standing stones on a shoulder beside the town gives the valley a place of its own.
  let ring: { x: number; z: number; high: number } | undefined;
  for (let i = 0; i < 60; i++) {
    const { x, z } = somewhere();
    const gap = vale.clearance(x, z);
    if (gap < 8 || gap > 22 || z < frame.north || z > frame.south || vale.steep(x, z) > 0.4) continue;
    const high = vale.height(x, z);
    if (high > (ring?.high ?? 0)) ring = { x, z, high };
  }
  if (ring && claim(ring.x, ring.z, 1)) {
    for (let k = 0; k < 7; k++)
      rock(ring.x + Math.cos(k * 0.9) * 3.4, ring.z + Math.sin(k * 0.9) * 2.9, 0.6 + r() * 0.2, true);
    drifts.push({ x: ring.x, z: ring.z, scale: 2.4, tone: 0 });
  }

  const groves: { x: number; z: number; radius: number }[] = [];
  const wanted = clamp(Math.round(vale.extent * 0.8), 18, 60);
  for (let tries = 0; groves.length < wanted && tries < wanted * 16; tries++) {
    const { x, z } = somewhere();
    const radius = 2.4 + r() * 3.2;
    const front = z > frame.south - 14;
    if (vale.clearance(x, z) < 5.5 || (front && r() < 0.45)) continue;
    if (groves.some((g) => Math.hypot(g.x - x, g.z - z) < 9 + radius + g.radius)) continue;
    groves.push({ x, z, radius });
    const tone = r() < 0.22 ? 2 + Math.floor(r() * 2) : Math.floor(r() * 2);
    const pick = r();
    const form: Form = pick < 0.6 ? 'native' : pick < 0.82 ? 'round' : 'spire';
    const n = 3 + Math.floor(r() * 4 + radius * 0.5);
    // The tallest trees stand in the middle and the grove thins toward its edge.
    for (let k = 0; k < n; k++) {
      const a = k * 2.4 + r() * 0.8,
        d = radius * Math.sqrt((k + 0.25) / n);
      plant(
        x + Math.cos(a) * d,
        z + Math.sin(a) * d * 0.85,
        clamp((2.05 - 1.1 * (d / radius)) * (0.82 + r() * 0.36), 0.7, 2.5) * (front ? 0.78 : 1),
        r() < 0.8 ? tone : Math.floor(r() * 2),
        r() < 0.85 ? form : r() < 0.5 ? 'native' : 'round',
        1.2,
      );
    }
    for (let k = 0, m = 1 + Math.floor(r() * 3); k < m; k++) {
      const a = r() * tau,
        d = radius + 0.4 + r() * 0.8;
      plant(x + Math.cos(a) * d, z + Math.sin(a) * d * 0.85, 0.7 + r() * 0.6, tone, 'shrub', 0.8);
    }
    if (r() < 0.3) outcrop(x + radius + 1, z + (r() - 0.5) * radius, 0.5 + r() * 0.5);
    if (r() < 0.55)
      drifts.push({ x: x - radius - 2 * r(), z: z + radius * r(), scale: 1 + r(), tone: Math.floor(r() * 4) });
  }

  // Woods gather on the valley sides in long masses and leave meadow between them.
  const cover = grain(seed ^ 0x3c6ef372),
    kind = grain(seed ^ 0x7f4a7c15);
  const x0 = Math.max(-limit, frame.west - 34),
    x1 = Math.min(limit, frame.east + 34),
    z0 = Math.max(-limit, frame.north - 34),
    z1 = Math.min(limit, frame.south + 26);
  // Thin the woods evenly when the valley is too wide to plant it all.
  const pitch = Math.max(
    2.9,
    Math.sqrt(((x1 - x0) * (z1 - z0) * 0.26) / Math.max(120, most - plants.length - 90)),
  );
  for (let gz = z0; gz < z1; gz += pitch)
    for (let gx = x0; gx < x1; gx += pitch) {
      const x = gx + r() * pitch * 0.9,
        z = gz + r() * pitch * 0.9;
      if (vale.clearance(x, z) < 6.5) continue;
      const high = vale.height(x, z);
      const thick =
        cover(x / 23, z / 23) +
        0.16 * smooth(high, 1, 8) -
        0.14 * smooth(z, frame.south - 8, frame.south + 12) -
        0.57;
      if (thick < 0 || vale.steep(x, z) > 0.95) continue;
      const stand = kind(x / 46, z / 46),
        accent = r();
      const tone = accent < 0.1 ? 2 + Math.floor(r() * 2) : stand < 0.5 ? 0 : 1;
      if (thick < 0.035 && r() < 0.6) plant(x, z, 0.8 + r() * 0.7, tone, 'shrub', 1);
      else
        plant(
          x,
          z,
          clamp(1.05 + 6 * thick, 1.05, 2.05) * (0.8 + r() * 0.45),
          tone,
          accent > 0.93 ? 'round' : kind(x / 31 + 9, z / 31) > 0.62 ? 'spire' : 'native',
          1,
        );
    }

  const crags = clamp(Math.round(vale.extent * 0.9), 20, 64);
  for (let found = 0, tries = 0; found < crags && tries < crags * 20; tries++) {
    const { x, z } = somewhere();
    if (vale.clearance(x, z) < 4 || vale.steep(x, z) < 0.3) continue;
    outcrop(x, z, 0.9 + r() * 1.1);
    found++;
  }

  // Small things fill the gaps between plots without closing them.
  let pockets = 0;
  for (let gz = frame.north + 14; gz < frame.south - 14 && pockets < 240; gz += 6.5)
    for (let gx = frame.west + 14; gx < frame.east - 14 && pockets < 240; gx += 6.5) {
      const x = gx + r() * 5,
        z = gz + r() * 5;
      const gap = vale.clearance(x, z),
        pick = r();
      if (gap < 1.3 || gap > 6) continue;
      pockets++;
      if (pick < 0.4) outcrop(x, z, 0.42 + r() * 0.4);
      else if (pick < 0.75)
        for (let k = 0; k < 2; k++)
          plant(x + r() * 1.6, z + r() * 1.2, 0.6 + r() * 0.7, Math.floor(r() * 4), 'shrub', 0.5);
      else if (pick < 0.9) plant(x, z, 0.7 + r() * 0.4, Math.floor(r() * 2), 'round', 0.8);
      if (r() < 0.5) drifts.push({ x: x + 1, z: z + 0.6, scale: 0.7 + r() * 0.6, tone: Math.floor(r() * 4) });
    }

  // Boulders, reed beds and lily pads break the bank between bridges and leave the channel to the boats.
  const crossings = vale.crossings;
  for (let z = -limit, steps = 0; z < limit && steps < 240; z += 2.2 + r() * 1.6, steps++)
    for (const s of [-1, 1]) {
      const pick = r(),
        edge = stream(z);
      if (crossings.some((b) => Math.abs(z - b) < 3.6) || vale.path(edge + s * 2.6, z) < 0.6) continue;
      if (pick < 0.3)
        for (let k = 0, n = 1 + Math.floor(r() * 2.5); k < n; k++) {
          const w = 0.28 + r() * 0.36,
            h = w * (0.6 + r() * 0.4),
            at = z + r() * 1.6;
          rocks.push({
            x: stream(at) + s * (2.3 + r() * 0.7),
            y: h * 0.25,
            z: at,
            w,
            h,
            d: w * (0.8 + r() * 0.4),
            turn: r() * tau,
            lean: (r() - 0.5) * 0.5,
            shade: Math.floor(r() * 4),
            moss: r() < 0.5,
            standing: false,
          });
        }
      else if (pick < 0.6)
        reeds.push({ x: edge + s * (2.2 + r() * 0.4), z, scale: 0.8 + r() * 0.5, tone: Math.floor(r() * 3) });
      else if (pick < 0.7)
        pads.push({ x: edge + s * (1.75 + r() * 0.2), z, scale: 0.8 + r() * 0.4, tone: Math.floor(r() * 3) });
      else if (pick < 0.82) drifts.push({ x: edge + s * (3.3 + r() * 0.6), z, scale: 1 + r(), tone: 4 });
    }

  for (let k = 0; k < 6; k++)
    drifts.push({
      x: vale.grove.x + Math.cos(k * 1.05) * (6 + r() * 2),
      z: vale.grove.z + Math.sin(k * 1.05) * (6 + r() * 2),
      scale: 0.9 + r() * 0.7,
      tone: Math.floor(r() * 4),
    });
  return { plants, rocks, reeds, pads, drifts };
}
