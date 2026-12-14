import * as T from 'three';
import { ball, bevelBox, box, disc, group, point, shape, tau, v } from './models.ts';
import { bridgeBay, bridgePost, rockShelves } from './waterfront.ts';
import { bridgeArch, cobbledStrip, gardenPath, pavingTop } from './stonework.ts';
import { canopyTree, ivyCascade, meadowClump } from './vegetation.ts';
import { brush } from './paint.ts';
import { finishSurface, recessedSurface, surface } from './surfaces.ts';
import type { region } from './region.ts';
import { markFloorDetail, type GroundFace } from './walking.ts';
import type { RoadGrade } from './worldmap.ts';

type Land = ReturnType<typeof region>;
type Island = ReturnType<typeof island>;

function groundGrain(seed: number) {
  const size = 256;
  const data = new Uint8Array(size * size * 4);
  const random = brush(seed ^ 0x3c6ef372);
  for (let pixel = 0; pixel < size * size; pixel++) {
    const tone = Math.round(240 + random() * 15);
    data.set([tone, tone, Math.max(0, tone - 7), 255], pixel * 4);
  }
  for (let i = 0; i < 2400; i++) {
    const x = Math.floor(random() * size), y = Math.floor(random() * size);
    const length = 1 + Math.floor(random() * 3), tone = i % 3 ? 203 : 255;
    for (let k = 0; k < length; k++) {
      const at = (y * size + (x + k) % size) * 4;
      data.set([tone, tone, Math.max(0, tone - 7), 255], at);
    }
  }
  const map = new T.DataTexture(data, size, size);
  map.colorSpace = T.SRGBColorSpace;
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.generateMipmaps = true;
  map.minFilter = T.LinearMipmapLinearFilter;
  map.magFilter = T.LinearFilter;
  map.anisotropy = 4;
  map.needsUpdate = true;
  return map;
}

// Coordinates are measured in plot spacings. Every ledge follows the same headlands,
// but the beach widens in coves and a sloping seam cuts across the exposed rock.
export function island(center: T.Vector3, mass: number, random: () => number, elevation?: number,
  neighbours?: readonly number[]) {
  const height = elevation ?? 0.061 + 0.067 * mass;
  const radius = 0.36 + 0.04 * mass;
  // A supplied profile is repository geography: file count controls radius,
  // directory depth controls elevation, and real graph bearings shape its ports.
  // Only an explicit no-data preview may use an authored random coastline.
  const phase = neighbours === undefined ? tau * random() : 0;
  const outline = Array.from({ length: 20 }, (_, i) => {
    if (neighbours !== undefined) {
      const angle = i * tau / 20;
      const facing = neighbours.reduce((max, bearing) => Number.isFinite(bearing)
        ? Math.max(max, Math.max(0, Math.cos(angle - bearing)) ** 8) : max, 0);
      const r = radius * (1 + 0.08 * facing);
      return v(r * Math.cos(angle), height, r * Math.sin(angle));
    }
    const angle = (i + 0.34 * random()) * tau / 20;
    const r = radius * (1 + 0.115 * Math.sin(3 * angle + phase) + 0.065 * Math.cos(5 * angle - phase) + 0.065 * random());
    return v(r * Math.cos(angle), height, r * Math.sin(angle) * 0.92);
  });
  return { center, outline, height, phase, landings: [] as T.Vector3[] };
}

export function terrain(islands: Island[], land: Land, seed = 0) {
  const vertices: number[] = [], colors: number[] = [];
  const tint = new T.Color();
  function triangle(a: T.Vector3, b: T.Vector3, c: T.Vector3, color: string, light = 1) {
    tint.set(color).multiplyScalar(light);
    for (const p of [a, b, c]) {
      vertices.push(p.x, p.y, p.z);
      colors.push(tint.r, tint.g, tint.b);
    }
  }
  for (const { center, height, outline, phase } of islands) {
    const rings = outline.map((p, i) => {
      const angle = i * tau / outline.length;
      const cove = (1 + Math.sin(2 * angle + phase)) / 2;
      const local = (r: number, y: number) => v(center.x + p.x * r, y, center.z + p.z * r);
      const seam = height * (0.45 + 0.19 * Math.sin(3 * angle + phase));
      return [
        local(1.22 + 0.07 * cove, 0.001), // tidal shelf
        local(1.12 + 0.04 * cove, 0.003),
        local(1.095 + 0.04 * cove, 0.009), // wet sand
        local(1.048, 0.018),
        local(1.025 + 0.05 * cove, seam), // lower cliff, inset bench, upper cliff
        local(0.954 + 0.052 * cove, seam + 0.005),
        local(1.005, height - 0.013),
        local(1, height),
        local(0.86, height),
      ];
    });
    const bands = ['#6eaaa8', '#acccc0', '#d3c4a6', '#777d77', '#b5af98', '#969c8d', '#83935c', land.grass[2]!];
    const grass = new T.Color(land.grass[2]!);
    const shade = grass.clone().lerp(new T.Color(land.grass[0]!), 0.36);
    rings.forEach((ring, i) => {
      const next = rings[(i + 1) % rings.length]!;
      const aspect = Math.sin(i * 1.71 + phase);
      bands.forEach((color, j) => {
        const rock = j >= 3 && j <= 6;
        const shade = 1 + aspect * (rock ? 0.11 : 0.034);
        if (!rock) {
          triangle(ring[j]!, ring[j + 1]!, next[j]!, color, shade);
          triangle(next[j]!, ring[j + 1]!, next[j + 1]!, color, shade);
          return;
        }
        // Fractured limestone is relief below the measured turf edge. Shared
        // strip endpoints remain welded and the upper cap is never perturbed.
        const sample = (u: number, t: number) => {
          const bottom = ring[j]!.clone().lerp(next[j]!, u);
          const top = ring[j + 1]!.clone().lerp(next[j + 1]!, u);
          const p = bottom.lerp(top, t);
          const relief = Math.sin(u * Math.PI) * Math.sin(t * Math.PI) *
            (0.004 + 0.004 * Math.sin(i * 2.1 + j * 1.7 + phase));
          const outward = v(p.x - center.x, 0, p.z - center.z).normalize();
          return p.addScaledVector(outward, relief);
        };
        const across = 4, levels = j === 3 || j === 5 ? 3 : 1;
        for (let x = 0; x < across; x++) for (let y = 0; y < levels; y++) {
          const a = sample(x / across, y / levels), b = sample((x + 1) / across, y / levels);
          const c = sample(x / across, (y + 1) / levels), d = sample((x + 1) / across, (y + 1) / levels);
          const middle = a.clone().add(b).add(c).add(d).multiplyScalar(0.25);
          middle.addScaledVector(v(middle.x - center.x, 0, middle.z - center.z).normalize(),
            0.0015 + 0.002 * (1 + Math.sin(i * 1.4 + x * 2.2 + y + j)));
          const chip = shade * (0.92 + 0.1 * Math.sin(i * 7.1 + x * 3.1 + y * 2 + j));
          triangle(a, c, middle, color, chip * 0.93);
          triangle(c, d, middle, color, chip * 1.08);
          triangle(d, b, middle, color, chip);
          triangle(b, a, middle, color, chip * 0.96);
          // A narrow recessed bed joint makes the strata readable from the
          // walking camera without adding a slab across traversable ground.
          if (y && (x + i) % 3) {
            const seamA = a.clone(), seamB = b.clone();
            const seamC = seamA.clone().lerp(c, 0.08), seamD = seamB.clone().lerp(d, 0.08);
            triangle(seamA, seamC, seamB, '#687063', 0.85);
            triangle(seamB, seamC, seamD, '#687063', 0.85);
          }
        }
      });
      // The landmark sits in a shallow pool of shade even at the map scale where
      // the renderer switches off shadow maps. The buildable cap stays planar.
      const shadowCenter = v(center.x + 0.035, height, center.z - 0.026);
      for (const [p, tone] of [[ring[8]!, grass], [shadowCenter, shade], [next[8]!, grass]] as const) {
        vertices.push(p.x, p.y, p.z);
        colors.push(tone.r, tone.g, tone.b);
      }
      // Broken white crests follow the outer sand line, tapering before the next cove.
      if (Math.cos(i * 1.58 + phase) > -0.12) {
        const crest = ring[1]!.clone().lerp(next[1]!, 0.19);
        const tip = ring[1]!.clone().lerp(next[1]!, 0.9);
        const lip = crest.clone().lerp(ring[0]!, 0.16);
        crest.y = tip.y = lip.y = 0.006;
        triangle(lip, crest, tip, '#e0f2d9');
      }
    });
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(vertices, 3));
  geometry.setAttribute('color', new T.Float32BufferAttribute(colors, 3));
  const uv: number[] = [];
  for (let i = 0; i < vertices.length; i += 3) uv.push(vertices[i]! * 3, vertices[i + 2]! * 3);
  geometry.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  geometry.computeVertexNormals();
  const map = groundGrain(seed);
  const mesh = new T.Mesh(geometry, new T.MeshLambertMaterial({ vertexColors: true, map }));
  mesh.name = 'stratified-shore';
  mesh.receiveShadow = mesh.castShadow = true;
  return mesh;
}

export function shoreline(root: T.Group, site: Island, random: () => number, land: Land, garden = false) {
  const { center, outline, height } = site;
  rockShelves(root, center, outline);
  // Low garden cover and ivy sit outside the cap's shared perimeter lane. The
  // real bridge landing clearances still apply to every added clump.
  for (let i = 0; i < outline.length; i++) {
    const p = outline[i]!, q = outline[(i + 1) % outline.length]!;
    for (let j = 0; j < 2; j++) {
      const at = p.clone().lerp(q, (j + 0.35) / 2);
      const inset = 0.93 + random() * 0.026;
      const x = center.x + at.x * inset, z = center.z + at.z * inset;
      if (site.landings.some(end => Math.hypot(end.x - x, end.z - z) < 0.11)) continue;
      if (Math.abs(x - center.x) < 0.07 && z > center.z) continue;
      const clump = meadowClump(root, Math.floor(random() * 0xffffffff), (i + j) % 3 !== 0);
      clump.position.set(x, height - 0.002, z);
      clump.rotation.y = random() * tau;
      clump.scale.setScalar(0.036 + random() * 0.023);
    }
    if (i % 3 === 1) {
      const at = p.clone().lerp(q, 0.55);
      const x = center.x + at.x * 1.012, z = center.z + at.z * 1.012;
      if (site.landings.some(end => Math.hypot(end.x - x, end.z - z) < 0.105)) continue;
      const ivy = ivyCascade(root, Math.floor(random() * 0xffffffff));
      ivy.position.set(x, height - 0.007, z);
      ivy.rotation.y = Math.atan2(at.x, at.z);
      ivy.scale.set(0.1, Math.min(0.12, height * 0.74), 0.1);
    }
  }
  // A few fallen blocks break the line where the cliff meets the shallows.
  for (const i of [0, 2, 3, 4, 7, 8, 12, 17, 18]) {
    const p = outline[i]!;
    const r = 0.014 + 0.035 * random();
    const coast = 1.045 + random() * 0.075;
    const stone = ball(root, i % 2 ? '#987655' : '#807366', center.x + p.x * coast, height * random() * 0.26,
      center.z + p.z * coast, r, r * 1.26, r * 0.67);
    stone.rotation.set(0.22, random() * tau, -0.24);
  }
  // Two clumps flank the rear of the clearing, with open ground in front of the landmark.
  for (const start of [10, 15]) {
    const count = 2 + Math.floor(random() * 3);
    for (let j = 0; j < count; j++) {
      const p = outline[start + j]!;
      const inset = 0.91 + 0.048 * random();
      const x = center.x + p.x * inset, z = center.z + p.z * inset;
      if (site.landings.some((end) => Math.hypot(end.x - x, end.z - z) < 0.135)) continue;
      if (garden && site.landings.some((end) =>
        (x - center.x) * (end.x - center.x) + (z - center.z) * (end.z - center.z) > 0)) continue;
      const h = 0.13 + 0.09 * random();
      ball(root, land.grass[1]!, x + h * 0.12, height + 0.001, z - h * 0.09, h * 0.39, 0.002, h * 0.28);
      const tone = random();
      const tree = canopyTree(root, Math.floor(random() * 0xffffffff), tone > 0.66 ? 'blossom' : tone > 0.56 ? 'amber' : 'green');
      tree.position.set(x, height, z);
      tree.scale.setScalar(h);
    }
  }
  // A narrow seep spills down an exposed bluff into the tidal pool. Keep it
  // outside the plateau and away from the bridge approaches.
  const spill = outline[4]!;
  const x = center.x + spill.x * 1.04, z = center.z + spill.z * 1.04;
  if (height > 0.09 && !site.landings.some((p) => Math.hypot(p.x - x, p.z - z) < 0.1)) {
    const fall = group(root, x, 0, z);
    fall.rotation.y = Math.atan2(spill.x, spill.z);
    for (let i = -2; i <= 2; i++) {
      const h = height * (0.86 + 0.06 * Math.cos(i));
      box(fall, i % 2 ? '#a2e1e4' : '#d7f2e7', i * 0.006, h / 2 + 0.008, 0.005 * Math.abs(i), 0.005, h, 0.006);
      ball(fall, '#cfede0', i * 0.007, 0.008, 0.024, 0.009, 0.003, 0.017);
    }
  }
}

// Intersect the bridge axis with the actual polygon, then step onto the flat turf.
function landing(site: Island, toward: T.Vector3) {
  const direction = toward.clone().sub(site.center).normalize();
  const ray = new T.Ray(v(0, site.height, 0), direction);
  const hit = v();
  for (const [i, p] of site.outline.entries()) {
    const q = site.outline[(i + 1) % site.outline.length]!;
    if (ray.distanceSqToSegment(p, q, hit) < 1e-12) break;
  }
  return v(site.center.x + hit.x * 0.9, site.height, site.center.z + hit.z * 0.9);
}

// Keep only the stretch from each bridge to the front gate. The unused
// side of a peninsula can stay wooded even in a crowded district.
function lane(site: Island, p: T.Vector3) {
  const angle = Math.atan2(p.x, p.z);
  return site.landings.some((end) => {
    const approach = Math.atan2(end.x - site.center.x, end.z - site.center.z);
    return angle >= Math.min(approach, 0) - 0.18 && angle <= Math.max(approach, 0) + 0.18;
  });
}

// The centre remains level with the walk surface. Only the shoulders taper into
// the bank, and their irregular outline never leaves the admitted road width.
const earthRibbon = (() => {
  const geometry = new T.BufferGeometry(), positions: number[] = [], colors: number[] = [], indices: number[] = [];
  const rows = [-0.5, -0.465, -0.31, -0.2, 0, 0.2, 0.31, 0.465, 0.5];
  const sections = 20;
  for (let i = 0; i <= sections; i++) for (let j = 0; j < rows.length; j++) {
    const x = i / sections - 0.5, z = rows[j]!;
    const edge = j === 0 || j === rows.length - 1;
    const feather = 0.975 + 0.025 * Math.sin(i * 1.7 + j * 2.1);
    positions.push(x, edge ? 0 : 1, edge ? z * feather : z);
    const tone = (edge ? 0.78 : j === 2 || j === 6 ? 0.92 : 1) *
      (0.975 + 0.025 * Math.sin(i * 2.3 + j * 1.7));
    colors.push(tone, tone, tone);
    if (i === sections || j === rows.length - 1) continue;
    const a = i * rows.length + j, b = a + rows.length;
    indices.push(a, a + 1, b, b, a + 1, b + 1);
  }
  geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new T.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
})();

// A paved lane follows the headlands. Every approach meets it on the same
// radial line as its bridge, so the lane also connects sparse diagonal crossings.
function roadStrip(root: T.Group, length: number, width: number, seed: number, grade: RoadGrade | null, edge = 0) {
  if (grade === null) return gardenPath(root, length, width, seed);
  if (grade === 'cobbled' || grade === 'avenue') return cobbledStrip(root, length, width, seed);
  const path = group(root);
  markFloorDetail(path);
  path.name = grade === 'rural' ? 'rural-path' : 'worn-track';
  const random = brush(seed);
  const earth = shape(path, earthRibbon, grade === 'rural' ? '#a18e6c' : '#a89470',
    0, edge, 0, length, pavingTop - edge, width);
  if (random() > 0.5) earth.rotation.y = Math.PI;
  const stones = Math.min(10, Math.max(2, Math.ceil(length / 0.038)));
  for (let i = 0; i < stones; i++) {
    const side = i % 2 ? 1 : -1;
    const chip = ball(path, random() > 0.5 ? '#9b987c' : '#b1a385',
      (i + 0.25 + random() * 0.5) * length / stones - length / 2,
      edge + (pavingTop - edge) * 0.68,
      side * width * (0.435 + random() * 0.018), 0.0012 + random() * 0.0008,
      0.00045, 0.0009 + random() * 0.0006);
    chip.rotation.y = random() * tau;
    chip.material = surface('stone');
  }
  return path;
}

export function streets(root: T.Group, site: Island) {
  const { center, height, outline } = site;
  const plaza = group(root, center.x, height, center.z);
  for (const [i, p] of outline.entries()) {
    const q = outline[(i + 1) % outline.length]!;
    const at = p.clone().lerp(q, 0.5);
    if (!lane(site, at)) {
      if (Math.abs(at.x) < 0.082 && at.z > 0) continue;
      const bush = meadowClump(plaza, i * 971 + Math.round(center.x * 577 + center.z * 991));
      bush.name = 'flowering-border';
      bush.position.set(at.x * 0.87, 0, at.z * 0.87);
      bush.scale.set(0.15, 0.105, 0.14);
      bush.rotation.y = i * 2.39996;
      continue;
    }
    const angle = Math.atan2(p.z - q.z, q.x - p.x);
    const length = p.distanceTo(q);
    const section = group(plaza, (p.x + q.x) * 0.38, 0, (p.z + q.z) * 0.38);
    section.rotation.y = angle;
    // Shared courtyard lanes are ungraded. Only a particular graph edge's
    // landing and bridge can claim its observed infrastructure level.
    roadStrip(section, length * 0.94, 0.06, i * 1777 + Math.round(center.x * 991), null);
  }
  // The front path ends under the workshop's porch, clear of its central pad.
  const end = landing(site, center.clone().add(v(0, 0, 1))).z - center.z;
  const entry = roadStrip(plaza, end - 0.085, 0.075, Math.round(center.z * 991), null);
  entry.position.z = (end + 0.1) / 2;
  entry.rotation.y = Math.PI / 2;
}

function approach(root: T.Group, site: Island, end: T.Vector3, grade: RoadGrade, width: number) {
  site.landings.push(end);
  const path = group(root, end.x, site.height, end.z);
  path.rotation.y = Math.atan2(end.z - site.center.z, site.center.x - end.x);
  const run = Math.hypot(site.center.x - end.x, site.center.z - end.z) * (1 - 0.76 / 0.9);
  roadStrip(path, run + 0.014, width, Math.round((end.x + end.z) * 997), grade).position.x = run / 2;
  if (grade === 'cobbled' || grade === 'avenue') for (const side of [-1, 1]) {
    const threshold = bevelBox(path, '#b7ae94', 0, 0.002, side * (width / 2 - 0.004),
      0.016, 0.004, 0.007);
    threshold.material = surface('stone');
  }
}

export function crossing(root: T.Group, a: Island, b: Island, meadow?: string, grade: RoadGrade = 'rural') {
  const start = landing(a, b.center), end = landing(b, a.center);
  const width = { rural: 0.079, track: 0.09, cobbled: 0.11, avenue: 0.145 }[grade];
  approach(root, a, start, grade, width);
  approach(root, b, end, grade, width);
  return crossingSpan(root, start, end, meadow, grade);
}

/** A bend changes the rendered alignment, never the relation that owns the road. */
export function routedCrossing(root: T.Group, a: Island, b: Island,
  route: readonly { x: number; z: number }[], grade: RoadGrade, meadow?: string) {
  if (route.length <= 2) {
    const bridge = crossing(root, a, b, meadow, grade);
    return { ground: bridge.ground, path: [v(a.center.x, a.height, a.center.z),
      bridge.start, bridge.end, v(b.center.x, b.height, b.center.z)] };
  }
  const start = landing(a, v(route[1]!.x, 0, route[1]!.z));
  const end = landing(b, v(route.at(-2)!.x, 0, route.at(-2)!.z));
  const width = { rural: 0.079, track: 0.09, cobbled: 0.11, avenue: 0.145 }[grade];
  approach(root, a, start, grade, width);
  approach(root, b, end, grade, width);
  const knots = [start, ...route.slice(1, -1).map(p => v(p.x, 0, p.z)), end];
  const lengths = knots.slice(1).map((p, i) => Math.hypot(p.x - knots[i]!.x, p.z - knots[i]!.z));
  const total = lengths.reduce((sum, length) => sum + length, 0);
  let travelled = 0;
  for (let i = 1; i < knots.length - 1; i++) {
    travelled += lengths[i - 1]!;
    knots[i]!.y = start.y + (end.y - start.y) * travelled / total;
  }
  const ground: GroundFace[] = [];
  for (let i = 1; i < knots.length; i++)
    ground.push(...crossingSpan(root, knots[i - 1]!, knots[i]!, undefined, grade,
      i > 1, i < knots.length - 1).ground);
  for (const knot of knots.slice(1, -1)) {
    const radius = width / 2 + 0.006, y = knot.y + 0.0095;
    const deck = disc(root, grade === 'rural' || grade === 'track' ? '#b58e5c' : '#c8b99e',
      knot.x, y - 0.006, knot.z, radius, 0.012);
    deck.name = 'road-bend-deck';
    const center = v(knot.x, y, knot.z);
    for (let i = 0; i < 16; i++) {
      const at = i * tau / 16, next = (i + 1) * tau / 16;
      ground.push([center, v(knot.x + Math.cos(at) * radius, y, knot.z + Math.sin(at) * radius),
        v(knot.x + Math.cos(next) * radius, y, knot.z + Math.sin(next) * radius)]);
    }
  }
  return { ground, path: [v(a.center.x, a.height, a.center.z), ...knots, v(b.center.x, b.height, b.center.z)] };
}

function crossingSpan(root: T.Group, start: T.Vector3, end: T.Vector3, meadow: string | undefined,
  grade: RoadGrade, openStart = false, openEnd = false) {
  const width = { rural: 0.079, track: 0.09, cobbled: 0.11, avenue: 0.145 }[grade];
  const rail = width / 2 - 0.0075;
  const paved = grade === 'cobbled' || grade === 'avenue';
  const span = Math.hypot(end.x - start.x, end.z - start.z);
  const bridge = group(root, start.x, 0, start.z);
  bridge.rotation.y = Math.atan2(start.z - end.z, end.x - start.x);
  const sections = Math.min(9, Math.max(2, Math.ceil(span / 0.15)));
  // A bend is an open junction. End rails otherwise cut across the next span
  // even though both deck surfaces meet, creating a visible and physical barrier.
  const railFrom = openStart ? width * 0.8 : 0;
  const railTo = span - (openEnd ? width * 0.8 : 0);
  const deck = (t: number) => start.y + (end.y - start.y) * t + 0.005 + 0.044 * t * (1 - t);
  const ground: GroundFace[] = [];
  bridge.updateMatrix();
  if (!meadow && paved) bridgeArch(bridge, span, start.y, end.y, width);
  for (let i = 0; i <= sections; i++) {
    const t = i / sections, x = t * span, y = deck(t);
    for (const z of meadow || x < railFrom || x > railTo ? [] : [-rail, rail]) {
      const top = y + 0.036;
      const pier = bevelBox(bridge, paved ? '#aaa68d' : '#684738', x, top / 2 - 0.004, z, 0.012, top + 0.008, 0.012);
      pier.material = surface(paved ? 'stone' : 'timber');
      const cap = bevelBox(bridge, paved ? '#d9cdb0' : '#d7b179', x, top, z, 0.014, 0.005, 0.014);
      cap.material = surface(paved ? 'stone' : 'timber');
      if (!paved) bridgePost(bridge, x, y, z, i === 0 || i === sections);
      if (grade === 'avenue' && (i === 0 || i === sections)) {
        box(bridge, '#685143', x, y + 0.07, z, 0.01, 0.09, 0.01);
        box(bridge, '#ffe6a0', x, y + 0.12, z, 0.02, 0.024, 0.02);
        point(bridge, '#476165', x, y + 0.137, z, 0.021, 0.014);
      }
    }
    if (i === sections) break;
    const run = span / sections, rise = deck((i + 1) / sections) - y;
    const pitch = Math.atan2(rise, run), length = Math.hypot(run, rise);
    // The usable deck stops inside the handrails. Its top follows the same
    // pitched plank sections, rather than a second approximate bridge curve.
    const top = 0.009 / (2 * Math.cos(pitch));
    const half = meadow ? width / 2 - 0.004 : rail - 0.006;
    const corners = [v(x, y + top, -half), v(x + run, y + rise + top, -half),
      v(x + run, y + rise + top, half), v(x, y + top, half)]
      .map((p) => p.applyMatrix4(bridge.matrix));
    ground.push([corners[0]!, corners[1]!, corners[2]!], [corners[0]!, corners[2]!, corners[3]!]);
    if (meadow) {
      // Neighbouring gardens on the same bank share a broad terrace. The
      // channel crossings remain open bridges; this turns the occupied plots
      // into connected headlands without inventing plots for empty slots.
      const bank = 0.13 + 0.022 * Math.sin(Math.PI * (i + 0.5) / sections);
      const h = y + rise / 2 + 0.02;
      box(bridge, i % 2 ? '#999b82' : '#a9a68c', x + run / 2,
        y + rise / 2 - 0.022 - h / (2 * Math.cos(pitch)), 0,
        length * 1.015, h, bank * 2 + 0.026).rotation.z = pitch;
      box(bridge, meadow, x + run / 2, y + rise / 2 - 0.014, 0,
        length * 1.015, 0.006, bank * 2).rotation.z = pitch;
      // Dress the existing supporting bank below its exact turf edge. These
      // shared stone instances break the large cuboid wall into eroded strata;
      // neither the cap nor the walkable shoulders move with the decoration.
      const courses = Math.max(2, Math.min(7, Math.ceil((y + rise / 2) / 0.022)));
      const columns = Math.max(2, Math.min(5, Math.ceil(run / 0.034)));
      for (const side of [-1, 1]) for (let row = 0; row < courses; row++) {
        for (let col = 0; col < columns; col++) {
          const u = (col + 0.5) / columns, top = y + rise * u - 0.019;
          const course = (top + 0.012) / courses;
          const shade = ['#8b8e80', '#a8a48d', '#989981', '#b4ae98'][(col + row * 3 + i) % 4]!;
          const rock = ball(bridge, shade, x + run * u,
            top - (row + 0.6) * course,
            side * (bank + 0.009 + Math.sin(row * 1.7 + col + i) * 0.002),
            run / columns * 0.64, Math.max(0.003, course * 0.41), 0.008 + 0.002 * Math.sin(col + i));
          rock.rotation.set(side * 0.05, side * 0.09, pitch + Math.sin(col + row) * 0.05);
          rock.material = surface('stone');
        }
      }
      const lip = -0.014 + 0.003 / Math.cos(pitch);
      for (const [near, far] of [[-bank, -width / 2 - 0.003], [width / 2 + 0.003, bank]]) {
        const edge = [v(x, y + lip, near), v(x + run, y + rise + lip, near),
          v(x + run, y + rise + lip, far), v(x, y + lip, far)]
          .map((p) => p.applyMatrix4(bridge.matrix));
        ground.push([edge[0]!, edge[1]!, edge[2]!], [edge[0]!, edge[2]!, edge[3]!]);
      }
    }
    const edgeStart = Math.max(x, railFrom), edgeEnd = Math.min(x + run, railTo);
    if (!meadow && edgeEnd > edgeStart) {
      const edgeRun = edgeEnd - edgeStart, edgeRise = rise * edgeRun / run;
      const edgeY = y + rise * (edgeStart - x) / run;
      for (const z of [-rail, rail]) {
        const lower = bevelBox(bridge, paved ? '#aba58e' : '#704933', edgeStart + edgeRun / 2,
          edgeY + edgeRise / 2 - 0.009, z, Math.hypot(edgeRun, edgeRise), 0.017, 0.011);
        lower.rotation.z = pitch;
        lower.material = surface(paved ? 'stone' : 'timber');
        if (paved) {
          const stones = Math.max(2, Math.min(9, Math.ceil(edgeRun / 0.024)));
          for (let row = 0; row < 2; row++) for (let k = 0; k <= stones; k++) {
            const from = Math.max(0, (k - (row ? 0.5 : 0)) / stones);
            const to = Math.min(1, (k + 1 - (row ? 0.5 : 0)) / stones);
            if (to <= from) continue;
            const length = Math.hypot(edgeRun, edgeRise) * (to - from) - 0.0006;
            if (length <= 0) continue;
            const u = (from + to) / 2;
            const block = bevelBox(bridge, (k + row + i) % 3 ? '#aaa58f' : '#beb79f',
              edgeStart + edgeRun * u, edgeY + edgeRise * u + 0.004 + row * 0.0115, z,
              length, 0.01, 0.008);
            block.rotation.z = pitch;
            block.material = surface('stone');
          }
          for (let k = 0; k < stones; k++) {
            const length = Math.hypot(edgeRun, edgeRise) / stones - 0.0005;
            if (length <= 0) continue;
            const u = (k + 0.5) / stones;
            const cap = bevelBox(bridge, (k + i) % 2 ? '#c9bfa5' : '#bfb79f',
              edgeStart + edgeRun * u, edgeY + edgeRise * u + 0.026, z,
              length, 0.005, 0.009);
            cap.rotation.z = pitch;
            cap.material = surface('stone');
          }
        } else {
          const railCap = bevelBox(bridge, '#a3734c', edgeStart + edgeRun / 2,
            edgeY + edgeRise / 2 + 0.026, z, Math.hypot(edgeRun, edgeRise), 0.006, 0.006);
          railCap.rotation.z = pitch;
          railCap.material = surface('timber');
        }
      }
      if (!paved) bridgeBay(bridge, { x: edgeStart, y: edgeY, run: edgeRun, rise: edgeRise },
        i + Number(openStart), sections + Number(openStart) + Number(openEnd), rail);
    }
    const paving = group(bridge, x + run / 2, y + rise / 2, 0);
    markFloorDetail(paving);
    paving.rotation.z = pitch;
    const seed = Math.round(start.x * 977 + start.z * 991) + i * 1777;
    if (paved) {
      // Bridge joints are flush with the walking plane. A depth bias leaves
      // the stone faces visible without making grout gaps into a second floor.
      const jointDepth = 0.0000001;
      const bed = box(paving, '#8f8773', 0, -jointDepth / 2, 0, length, 0.009 - jointDepth, width);
      bed.material = recessedSurface('stone');
      cobbledStrip(paving, length, width, seed).position.y = 0.0045 - pavingTop;
    } else if (meadow) {
      roadStrip(paving, length, width, seed, grade, -0.011).position.y = 0.0045 - pavingTop;
    } else {
      const boards = Math.max(8, Math.min(32, Math.ceil(length / 0.011)));
      const colors = ['#a48358', '#b09164', '#a98a5e', '#b49970', '#9e7d55'];
      for (let j = 0; j < boards; j++) {
        const u = (j + 0.5) / boards;
        // Flush joints keep the continuous walk surface while finer divisions
        // and grain give the deck a believable timber scale.
        const board = box(paving, colors[(j + i * 3) % colors.length]!,
          length * (u - 0.5), 0, 0, length / boards, 0.009, width);
        board.material = surface('timber');
        if (j % 4 === 1) for (const side of [-1, 1]) {
          const peg = bevelBox(paving, '#625c4b', length * (u - 0.5), 0.00455,
            side * width * 0.4, 0.001, 0.0003, 0.001);
          peg.material = surface('metal');
        }
      }
    }
  }
  finishSurface(bridge, paved ? 'stone' : 'timber', part =>
    part.material === surface('plaster') && part.userData.tint !== meadow);
  return { start, end, span, sections, deck, ground };
}
