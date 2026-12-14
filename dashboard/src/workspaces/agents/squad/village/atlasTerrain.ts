import * as T from 'three';
import { ball, box, group, point, tau, v } from './models.ts';
import { bridgeBay, bridgePost, rockShelves } from './waterfront.ts';
import type { region } from './region.ts';
import type { GroundFace } from './walking.ts';

type Land = ReturnType<typeof region>;
type Island = ReturnType<typeof island>;

// Coordinates are measured in plot spacings. Every ledge follows the same headlands,
// but the beach widens in coves and a sloping seam cuts across the exposed rock.
export function island(center: T.Vector3, mass: number, random: () => number) {
  const height = 0.061 + 0.067 * mass;
  const radius = 0.318 + 0.042 * mass;
  const phase = tau * random();
  const outline = Array.from({ length: 20 }, (_, i) => {
    const angle = (i + 0.34 * random()) * tau / 20;
    const r = radius * (1 + 0.115 * Math.sin(3 * angle + phase) + 0.065 * Math.cos(5 * angle - phase) + 0.065 * random());
    return v(r * Math.cos(angle), height, r * Math.sin(angle) * 0.92);
  });
  return { center, outline, height, phase, landings: [] as T.Vector3[] };
}

export function terrain(islands: Island[], land: Land) {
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
    const bands = ['#59baa9', '#a4ddc2', '#eaca86', '#79564a', '#b99269', '#94735c', '#77944f', land.grass[2]!];
    const grass = new T.Color(land.grass[2]!);
    const shade = grass.clone().lerp(new T.Color(land.grass[0]!), 0.36);
    rings.forEach((ring, i) => {
      const next = rings[(i + 1) % rings.length]!;
      const aspect = Math.sin(i * 1.71 + phase);
      bands.forEach((color, j) => {
        const rock = j >= 3 && j <= 6;
        const shade = 1 + aspect * (rock ? 0.11 : 0.034);
        triangle(ring[j]!, ring[j + 1]!, next[j]!, color, shade);
        triangle(next[j]!, ring[j + 1]!, next[j + 1]!, color, rock ? shade * 0.94 : shade);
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
  geometry.computeVertexNormals();
  const mesh = new T.Mesh(geometry, new T.MeshLambertMaterial({ vertexColors: true }));
  mesh.receiveShadow = mesh.castShadow = true;
  return mesh;
}

export function shoreline(root: T.Group, site: Island, random: () => number, land: Land, garden = false) {
  const { center, outline, height } = site;
  rockShelves(root, center, outline);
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
      if (site.landings.some((end) => Math.hypot(end.x - x, end.z - z) < 0.078)) continue;
      if (garden && site.landings.some((end) =>
        (x - center.x) * (end.x - center.x) + (z - center.z) * (end.z - center.z) > 0)) continue;
      const h = 0.077 + 0.071 * random();
      ball(root, land.grass[1]!, x + h * 0.12, height + 0.001, z - h * 0.09, h * 0.39, 0.002, h * 0.28);
      box(root, '#704c36', x, height + h * 0.16, z, h * 0.105, h * 0.32, h * 0.105);
      const amber = random() > 0.81;
      point(root, amber ? '#b8793f' : '#305e48', x, height + h * 0.51, z, h * 0.33, h * 0.66);
      point(root, amber ? '#d49b4f' : '#4e8456', x - h * 0.02, height + h * 0.75, z, h * 0.24, h * 0.63);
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

// A paved lane follows the headlands. Every approach meets it on the same
// radial line as its bridge, so the lane also connects sparse diagonal crossings.
export function streets(root: T.Group, site: Island) {
  const { center, height, outline } = site;
  const plaza = group(root, center.x, height, center.z);
  for (const [i, p] of outline.entries()) {
    const q = outline[(i + 1) % outline.length]!;
    const at = p.clone().lerp(q, 0.5);
    if (!lane(site, at)) {
      if (Math.abs(at.x) < 0.082 && at.z > 0) continue;
      const bush = group(plaza, at.x * 0.87, 0, at.z * 0.87);
      ball(bush, i % 2 ? '#578341' : '#42734b', 0, 0.017, 0, 0.043, 0.031, 0.036);
      ball(bush, '#7caf4b', 0.019, 0.034, 0.009, 0.024, 0.019, 0.022);
      if (i % 2) ball(bush, '#ffe58b', 0.024, 0.054, 0.009, 0.008);
      continue;
    }
    const angle = Math.atan2(p.z - q.z, q.x - p.x);
    const length = p.distanceTo(q);
    const section = group(plaza, (p.x + q.x) * 0.38, 0, (p.z + q.z) * 0.38);
    section.rotation.y = angle;
    box(section, '#ae7953', 0, 0.001, 0, length * 0.94, 0.004, 0.064);
    box(section, i % 3 ? '#f1cb8a' : '#edc182', 0, 0.003, 0, length * 0.92, 0.003, 0.049);
    for (const x of [-0.23, 0.23])
      box(section, '#ffdfa6', x * length, 0.004, 0.028, length * 0.4, 0.004, 0.01);
  }
  // The front path ends under the workshop's porch, clear of its central pad.
  const end = landing(site, center.clone().add(v(0, 0, 1))).z - center.z;
  box(plaza, '#ecc689', 0, 0.003, (end + 0.1) / 2, 0.075, 0.005, end - 0.085);
  for (const side of [-1, 1]) {
    const x = side * 0.056;
    // A diagonal bridge can meet the front gate. Its landing must not run
    // through a lantern, including the wider cap at the visitor's eye height.
    if (site.landings.some((p) => Math.hypot(p.x - center.x - x, p.z - center.z - end + 0.025) < 0.08)) continue;
    box(plaza, '#78503b', x, 0.032, end - 0.025, 0.009, 0.064, 0.009);
    box(plaza, '#ffdc76', x, 0.066, end - 0.025, 0.018, 0.022, 0.018);
    point(plaza, '#41585d', x, 0.084, end - 0.025, 0.018, 0.016);
  }
}

function approach(root: T.Group, site: Island, end: T.Vector3) {
  site.landings.push(end);
  const path = group(root, end.x, site.height, end.z);
  path.rotation.y = Math.atan2(end.z - site.center.z, site.center.x - end.x);
  const run = Math.hypot(site.center.x - end.x, site.center.z - end.z) * (1 - 0.76 / 0.9);
  box(path, '#f9d898', run / 2, 0.004, 0, run + 0.014, 0.005, 0.064);
  box(path, '#c5915b', 0, 0.006, 0, 0.015, 0.007, 0.077);
}

export function crossing(root: T.Group, a: Island, b: Island) {
  const start = landing(a, b.center), end = landing(b, a.center);
  approach(root, a, start);
  approach(root, b, end);
  const span = Math.hypot(end.x - start.x, end.z - start.z);
  const bridge = group(root, start.x, 0, start.z);
  bridge.rotation.y = Math.atan2(start.z - end.z, end.x - start.x);
  const sections = Math.min(9, Math.max(2, Math.ceil(span / 0.15)));
  const deck = (t: number) => start.y + (end.y - start.y) * t + 0.005 + 0.044 * t * (1 - t);
  const ground: GroundFace[] = [];
  bridge.updateMatrix();
  for (let i = 0; i <= sections; i++) {
    const t = i / sections, x = t * span, y = deck(t);
    for (const z of [-0.032, 0.032]) {
      const top = y + 0.036;
      box(bridge, '#684738', x, top / 2 - 0.004, z, 0.012, top + 0.008, 0.012);
      box(bridge, '#edc38c', x, top, z, 0.014, 0.005, 0.014);
      bridgePost(bridge, x, y, z, i === 0 || i === sections);
    }
    if (i === sections) break;
    const run = span / sections, rise = deck((i + 1) / sections) - y;
    const pitch = Math.atan2(rise, run), length = Math.hypot(run, rise);
    // The usable deck stops inside the handrails. Its top follows the same
    // pitched plank sections, rather than a second approximate bridge curve.
    const top = 0.009 / (2 * Math.cos(pitch));
    const corners = [v(x, y + top, -0.026), v(x + run, y + rise + top, -0.026),
      v(x + run, y + rise + top, 0.026), v(x, y + top, 0.026)]
      .map((p) => p.applyMatrix4(bridge.matrix));
    ground.push([corners[0]!, corners[1]!, corners[2]!], [corners[0]!, corners[2]!, corners[3]!]);
    for (const z of [-0.032, 0.032]) {
      box(bridge, '#704933', x + run / 2, y + rise / 2 - 0.009, z, length, 0.017, 0.011).rotation.z = pitch;
      box(bridge, '#a3734c', x + run / 2, y + rise / 2 + 0.026, z, length, 0.006, 0.006).rotation.z = pitch;
    }
    bridgeBay(bridge, { x, y, run, rise }, i, sections);
    for (let j = 0; j < 4; j++) {
      const u = (j + 0.5) / 4;
      box(bridge, ['#d8a569', '#c68c54', '#e3b879', '#d29d63'][j]!, x + run * u, y + rise * u, 0,
        length * 0.245, 0.009, 0.079).rotation.z = pitch;
    }
  }
  return { start, end, span, sections, deck, ground };
}
