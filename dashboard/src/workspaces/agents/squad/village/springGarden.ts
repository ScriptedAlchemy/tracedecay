import * as T from 'three';
import { beam, disc, group, shape, tau, v } from './models.ts';
import { brush, paper } from './paint.ts';
import { bank, millSteps, river, stairs, terrace, upper } from './springRoutes.ts';
import { springHills } from './springLandscape.ts';
import { glowPost, stone } from './springRiver.ts';
import { springLighthouse } from './springLighthouse.ts';
import { leafBlade, leafSpray, stavedBarrel } from './craftedProps.ts';
import { finishSurface } from './surfaces.ts';

const cluster = new T.IcosahedronGeometry(1, 0);
const crown = new T.IcosahedronGeometry(1, 1);
const petal = new T.OctahedronGeometry(1);
for (const geometry of [cluster, crown, petal]) geometry.userData.shared = true;
const greens = ['#204936', '#3a6635', '#668e39', '#9dae3d', '#cbcb60'];
const cherry = ['#8d3c52', '#c6506d', '#f47c97', '#ffa6b3', '#ffd7ce'];

function blossomGeometry() {
  const positions: number[] = [], colors: number[] = [], faces: number[] = [];
  const outline = [
    [-0.61, 0.39, 0.08], [-0.44, 0.76, 0.19], [-0.24, 0.96, 0.22],
    [0, 1, 0.2], [0.24, 0.96, 0.22], [0.44, 0.76, 0.19], [0.61, 0.39, 0.08],
  ] as const;
  for (let k = 0; k < 5; k++) {
    const base = positions.length / 3;
    positions.push(0, 0, 0);
    colors.push(1, 0.48, 0.28);
    for (const [angle, radius, lift] of outline) {
      const a = k * tau / 5 + angle;
      positions.push(Math.cos(a) * radius, Math.sin(a) * radius, lift + radius * (k % 2) * 0.09);
      colors.push(1, 0.68 + radius * 0.32, radius);
    }
    for (let i = 1; i < outline.length; i++) faces.push(base, base + i, base + i + 1);
  }
  const bloom = new T.BufferGeometry();
  bloom.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  bloom.setAttribute('color', new T.Float32BufferAttribute(colors, 3));
  bloom.setIndex(faces);
  bloom.computeVertexNormals();

  const leaf = new T.BufferGeometry();
  leaf.setAttribute('position', new T.Float32BufferAttribute([
    0, 0, 0,
    -0.94, 0.71, 0.34, 0, 0.78, 0.34, 0.94, 0.71, 0.34,
    -0.78, 0.94, 0.72, 0, 1, 0.72, 0.78, 0.94, 0.72,
    0, 0.77, 1,
  ], 3));
  leaf.setAttribute('color', new T.Float32BufferAttribute([
    0.22, 0.31, 0.31,
    0.57, 0.72, 0.64, 0.98, 1, 0.76, 0.61, 0.8, 0.69,
    0.81, 0.9, 0.71, 1.34, 1.19, 0.95, 0.76, 0.86, 0.69,
    1, 1, 0.9,
  ], 3));
  leaf.setIndex([0, 1, 2, 0, 2, 3, 1, 4, 2, 2, 4, 5, 2, 5, 3, 3, 5, 6, 4, 7, 5, 5, 7, 6]);
  leaf.computeVertexNormals();
  const material = new T.MeshStandardMaterial({ vertexColors: true, side: T.DoubleSide, roughness: 0.84 });
  material.userData.shared = true;
  const stem = new T.CylinderGeometry(0.007, 0.011, 1, 3, 1, true);
  for (const geometry of [bloom, leaf, stem]) geometry.userData.shared = true;
  return { bloom, leaf, material, stem };
}
const blossom = blossomGeometry();

export function springSky() {
  const { c, dab, wash, random: r, finish } = paper(2048, 1024, 182);
  c.scale(2 / 3, 2 / 3);
  const air = c.createLinearGradient(0, 0, 0, 1536);
  ([[0, '#2b5aae'], [0.17, '#3670cc'], [0.31, '#4b92ea'], [0.4, '#72b4fb'], [0.455, '#a8d4fd'],
    [0.485, '#dbe9f6'], [0.5, '#ffe3c6'], [0.53, '#fdd9bb'], [0.62, '#f8e7d3'], [1, '#efe3d4']] as const)
    .forEach(([at, color]) => air.addColorStop(at, color));
  c.fillStyle = air;
  c.fillRect(0, 0, 3072, 1536);
  const around = (x: number, reach: number, draw: (x: number) => void) => {
    for (const o of [-3072, 0, 3072]) if (Math.abs(x + o - 1536) < 1536 + reach) draw(x + o);
  };
  const sun = 1600;
  const glow = (x: number, y: number, radius: number, stretch: number, colors: string[]) =>
    around(x, radius * stretch, (cx) => {
      c.save();
      c.translate(cx, y);
      c.scale(stretch, 1);
      const g = c.createRadialGradient(0, 0, 0, 0, 0, radius);
      colors.forEach((v, i) => g.addColorStop(i / (colors.length - 1), v));
      c.fillStyle = g;
      c.fillRect(-radius, -radius, 2 * radius, 2 * radius);
      c.restore();
    });
  glow(sun, 760, 420, 3.2, ['#fff4d6b8', '#ffdcb85c', '#ffcfa81c', '#ffcfa800']);
  glow(sun - 1536, 750, 300, 3.6, ['#e6cdf05e', '#d8c3ee26', '#d8c3ee00']);
  glow(sun, 540, 520, 1.6, ['#fff6e030', '#fff6e000']);
  for (let n = 0; n < 24; n++) {
    const x = r() * 3072, y = 210 + r() * 330, len = 180 + r() * 380, tilt = r() * 0.14 - 0.07;
    const strokes = Array.from({ length: 20 }, () =>
      [r() - 0.5, (r() - 0.5) * 16, 0.1 + r() * 0.22, 1.5 + r() * 5] as const);
    around(x, len, (cx) => strokes.forEach(([u, dy, w, h], j) =>
      dab(j % 3 ? '#ffffff17' : '#ffeedd21', cx + u * len, y + u * len * tilt + dy, len * w, h, tilt)));
  }
  for (let n = 0; n < 40; n++) {
    const x = r() * 3072, y = 702 + r() * 62, w = 110 + r() * 300, h = 4 + r() * 9;
    around(x, w, (cx) => {
      dab('#c7b6e138', cx, y + h * 0.7, w, h);
      dab('#ffe8d24d', cx + w * 0.08, y, w * 0.75, h * 0.55);
    });
  }
  const tint = (a: string, b: string, t: number) =>
    '#' + new T.Color(a).lerp(new T.Color(b), Math.max(0, Math.min(1, t))).getHexString();
  const clouds = Array.from({ length: 26 }, (_, n) =>
    ({ x: (n + r() * 0.7) * 3072 / 26, y: 590 + r() * 165, size: 0.3 + r() * r() * 1.2 }))
    .sort((a, b) => b.y - a.y);
  for (const { x, y, size } of clouds) {
    const w = 250 * size * (1.6 - (y - 590) / 330), h = 112 * size, far = (y - 590) / 165;
    const lit = 0.5 + 0.5 * Math.cos((x - sun) / 3072 * tau);
    const toward = Math.sin((sun - x) / 3072 * tau) < 0 ? -1 : 1;
    const puffs = Array.from({ length: Math.round(10 + size * 14) }, () => {
      const u = r() - 0.5, dome = Math.sqrt(Math.max(0, 1 - 4 * u * u));
      const radius = h * (0.16 + 0.3 * dome) * (0.75 + r() * 0.5);
      return { px: x + u * w, py: y - radius * 0.5 - dome * h * (0.15 + r() * 0.4), radius };
    });
    const shade = tint(tint('#a9b6e0', '#c4a9cf', far * 0.8 + lit * 0.2), '#e9ccd2', far * 0.35);
    const belly = tint(tint('#dce6fb', '#ffd7c2', far + lit * 0.35), '#f4ead8', 0.15);
    const crest = tint('#fffdf8', '#fff1d8', lit * 0.6 + far * 0.3);
    around(x, w, (cx) => {
      const dx = cx - x;
      c.save();
      c.beginPath();
      c.rect(0, 0, 3072, y + h * 0.07);
      c.clip();
      for (const { px, py, radius } of puffs) dab('#ffffff0d', px + dx, py, radius * 1.2, radius * 1.05);
      c.fillStyle = wash([shade + 'cc', shade + 'f2'], y - h, h);
      for (const { px, py, radius } of puffs) {
        c.beginPath();
        c.ellipse(px + dx, py + radius * 0.2, radius * 1.12, radius * 0.92, 0, 0, tau);
        c.fill();
      }
      const body = wash([crest + 'fa', crest + 'f0', belly + 'dd', belly + '00'], y - h * 1.05, h * 1.1);
      for (const { px, py, radius } of puffs)
        dab(body, px + dx - toward * radius * 0.16, py - radius * 0.16, radius * 0.94, radius * 0.8);
      for (const { px, py, radius } of puffs)
        if (py < y - h * 0.3)
          dab(tint('#fffaf0', '#fff0d0', lit) + Math.round(80 + lit * 120).toString(16),
            px + dx - toward * radius * 0.34, py - radius * 0.4, radius * 0.52, radius * 0.38);
      c.restore();
      dab(belly + '55', cx, y + h * 0.04, w * 0.5, h * 0.07);
    });
  }
  const map = finish(3);
  map.mapping = T.EquirectangularReflectionMapping;
  return map;
}

export interface SpringPlanting {
  readonly unit: number;
  readonly sites: readonly { readonly center: T.Vector3; readonly seed: number }[];
  /** Returns the actual flat ground height only when the entire plant fits. */
  readonly clear: (x: number, z: number, radius: number) => number | undefined;
}

export function springGarden(parent: T.Group, seed: number, planting?: SpringPlanting) {
  let r = brush(seed);
  function tree(x: number, y: number, z: number, scale: number, pink = false) {
    const p = group(parent, x, y, z);
    p.name = pink ? 'cherry-tree' : 'oak-tree';
    p.scale.setScalar(scale);
    const wood = pink ? '#714337' : '#674332';
    disc(p, '#7d8660', 0, 0, 0, 0.59, 0.12);
    for (let j = 0; j < 14; j++) {
      const a = j * tau / 14;
      shape(p, cluster, greens[1 + j % 3]!, Math.cos(a) * 0.49, 0.12, Math.sin(a) * 0.49,
        0.28, 0.14 + 0.05 * (j % 4), 0.23);
    }
    const colors = pink ? cherry : greens;
    const foliage = group(p);
    const knee = v(-0.14, 1.66, 0.07), split = v(0.09, 2.4, 0);
    const trunk = beam(p, wood, v(0, -0.18, 0), knee, 0.192);
    beam(p, wood, knee, split, 0.154);
    for (let root = 0; root < 5; root++) {
      const a = root * tau / 5;
      const elbow = v(Math.sin(a) * 0.29, 0.11, Math.cos(a) * 0.29);
      beam(p, wood, v(-0.025, 0.38, 0), elbow, 0.075);
      beam(p, '#845036', elbow, v(Math.sin(a) * 0.51, 0.027, Math.cos(a) * 0.51), 0.04);
    }
    for (let j = 0; j < 10; j++) {
      const a = j * tau / 10, h = 0.43 + 0.33 * Math.sin(j * 2.4);
      const ridge = shape(p, cluster, j % 2 ? '#935737' : '#4f3029',
        0.195 * Math.sin(a) - h * 0.08, h, 0.195 * Math.cos(a) + h * 0.04,
        0.048, 0.75 + h * 0.38, 0.052);
      ridge.quaternion.copy(trunk.quaternion);
      ridge.rotateY(a).rotateX(-0.12 + 0.13 * h);
    }
    for (let i = 0; i < 9; i++) {
      const angle = i * 2.39 + x * 0.7;
      const direction = v(Math.sin(angle), 0, Math.cos(angle));
      const start = i < 6 ? knee.clone().lerp(split, (i % 3) * 0.34) : split;
      const elbow = direction.clone().multiplyScalar(0.65).add(start);
      elbow.y += 0.22 + r() * 0.27;
      const end = direction.multiplyScalar(i < 6 ? 1.23 + r() * 0.45 : 0.61);
      end.y = i < 6 ? 2.8 + r() * 0.53 : 3.84 + r() * 0.42;
      beam(p, wood, start, elbow, 0.095);
      beam(p, '#845036', elbow, end, 0.056);
      if (i < 6) {
        const fork = end.clone().add(v(0.48 * Math.cos(angle), 0.04, -0.48 * Math.sin(angle)));
        beam(p, wood, elbow.clone().lerp(end, 0.52), fork, 0.031);
      }
      const canopy = shape(foliage, crown, colors[1]!, end.x, end.y, end.z, 0.54, 0.36, 0.54);
      canopy.rotation.set(0.36, angle, 0.13, 'YXZ');
      for (let j = 0; j < 11; j++) {
        const lower = j < 3, upper = j >= 8;
        const a = angle + j * 2.4;
        const w = 1.02 + 0.48 * r();
        const radius = upper ? 0.32 : 0.54 + 0.18 * Math.cos(a - angle);
        const lift = upper ? 0.48 + 0.14 * Math.sin(a) : r() * 0.37 - (lower ? 0.44 : 0.06);
        const tuft = leafSpray(foliage, colors[lower ? 1 : upper ? 4 : 2 + j % 2]!, end.x + radius * Math.sin(a),
          end.y + lift, end.z + radius * Math.cos(a), w, w * (upper ? 0.8 : 0.73));
        const tilt = upper ? -0.62 + 0.26 * Math.sin(a) : (lower ? 0.95 : 0.08) - 0.58 * r();
        tuft.rotation.set(tilt, a + 0.39 * Math.sin(j), r() - 0.5, 'YXZ');
      }
    }
    finishSurface(p, 'timber', mesh => [wood, '#845036', '#935737', '#4f3029'].includes(mesh.userData.tint));
    finishSurface(foliage, 'foliage');
  }
  function flowers(x: number, y: number, z: number, size: number, hue: number) {
    const p = group(parent, x, y, z);
    p.name = 'flowers';
    p.scale.setScalar(size);
    const phase = r() * tau;
    const fullness = y === 0 ? 0.5 + 0.5 * Math.sin(z * 4.6 + x + 0.45 * Math.cos(phase)) : 1;
    const drift = Math.sin(z * 3.7 + x * 1.6);
    const color = drift > 0.4 ? '#ff91ae' : drift < -0.65 ? '#ffcd36' : '#fff9ec';
    for (let j = 0; j < 12; j++) {
      const a = phase + j * 2.4, s = (0.13 + r() * 0.12) * (0.55 + 0.45 * fullness);
      const leaf = shape(p, blossom.leaf, blossom.material, Math.sin(a) * 0.064, 0, Math.cos(a) * 0.064,
        0.08, j < 7 ? s * 0.73 : s * 1.21, j < 7 ? 0.24 : 0.15);
      leaf.userData.tint = greens[1 + j % 3];
      leaf.rotation.set(0, a, Math.sin(a * 3) * 0.32, 'YXZ');
    }
    const count = Math.round(5 * fullness);
    for (let j = 0; j < 5; j++) {
      const growth = r();
      if (j >= count) continue;
      const a = phase + j * 2.4, radius = 0.052 + j * 0.04;
      const xx = Math.sin(a) * radius, zz = Math.cos(a) * radius;
      const h = 0.31 + growth * 0.15 - radius * 0.44;
      const stem = shape(p, blossom.stem, '#628437', xx * 0.75, h / 2, zz * 0.75, 1, Math.hypot(h, radius / 2), 1);
      stem.rotation.set(Math.atan2(radius / 2, h), a, 0, 'YXZ');
      const width = 0.065 + 0.032 * growth;
      const head = shape(p, blossom.bloom, blossom.material, xx, h, zz, width);
      head.userData.tint = (hue + j) % 5 === 0 ? '#fff8eb' : color;
      head.rotation.set(-0.52 - 0.75 * growth, Math.sin(a) * 1.25, a, 'YXZ');
      const pollen = shape(p, cluster, '#ffac13', xx, h, zz, width * 0.25, width * 0.25, width * 0.18);
      pollen.quaternion.copy(head.quaternion);
      pollen.translateZ(width * 0.1);
    }
  }
  function tub(x: number, z: number, size: number, hue: number) {
    const p = group(parent, x, 0, z);
    p.scale.setScalar(size);
    p.name = 'barrel';
    stavedBarrel(p, '#ab632e', 0.54, 0.48);
    for (let k = 0; k < 3; k++) flowers(x + Math.cos(k * 2.1) * 0.133 * size, 0.48 * size,
      z + Math.sin(k * 2.1) * 0.133 * size, size * (1 + r() * 0.36), hue + k);
  }

  if (planting) {
    // Decoration follows measured plot positions. The caller excludes every
    // building and rendered road.
    for (const site of planting.sites.slice(0, 12)) {
      r = brush(seed ^ site.seed);
      let trees = 0;
      const phase = r() * tau;
      for (let i = 0; i < 16 && trees < 2; i++) {
        const angle = phase + i * tau / 16;
        const radius = 4.45 * planting.unit;
        const x = site.center.x + Math.cos(angle) * radius;
        const z = site.center.z + Math.sin(angle) * radius;
        const size = (0.27 + 0.04 * r()) * planting.unit;
        const y = planting.clear(x, z, size * 3.4);
        if (y === undefined) continue;
        tree(x, y, z, size, (site.seed + trees) % 2 === 0);
        trees++;
      }
      for (let i = 0; i < 12; i++) {
        const angle = phase + i * tau / 12;
        const radius = (3.65 + r() * 0.9) * planting.unit;
        const x = site.center.x + Math.cos(angle) * radius;
        const z = site.center.z + Math.sin(angle) * radius;
        const size = (0.6 + 0.2 * r()) * planting.unit;
        const y = planting.clear(x, z, 0.28 * size);
        if (y !== undefined) flowers(x, y, z, size, i + site.seed);
      }
    }
    return;
  }

  // The retaining beds climb four steps at a time. Plant roots use the
  // same elevation as the turf, including the last course at the landing.
  function bedHeight(z: number) {
    const tier = Math.floor((-z - stairs.first) / (stairs.depth * 4));
    return Math.max(0, Math.min(3, tier + 1)) * 4 * stairs.height;
  }

  // Leave a clear turning at the timber pier.
  for (let j = 0; j < 68; j++) {
    const z = 2.38 - j * 0.163;
    if (z > -4.9) flowers(bank(z) - 0.21 - 0.14 * r(), 0, z, 0.42 + r() * 0.42, j);
    if (z > 0.14 || (z < -2.75 && z > -6.8)) flowers(-1.88 - r() * 0.54, 0, z, 0.7 + r() * 0.42, j + 2);
  }
  for (const side of [-1, 1]) for (let j = side < 0 ? 0 : 11; j < 21; j++)
    flowers(side * (1.56 + r() * 0.32), bedHeight(-9.45 - j * 0.25), -9.45 - j * 0.25, 0.9 + r(), j);
  glowPost(parent, -1.4, 0, -9.7, 1.35);
  glowPost(parent, 1.12, 0, -10.45, 1.18);
  tub(-1.84, 1.7, 0.77, 0);
  tub(1.22, 2.37, 0.64, 1);
  tub(1.54, -4.58, 1.12, 2);
  tub(-1.64, -3.7, 0.83, 0);
  for (const [x, y, z, scale, pink] of [
    [-3.69, 0, 1.48, 1.25, 1],
    [-3.38, 0, -5.42, 1.29, 0], [-4.7, 0, -11.6, 1.28, 1], [-6.8, 0, -9.8, 1.47, 0],
    [-9.02, terrace, -19.6, 0.72, 0], [5.7, 0, -22.1, 0.94, 0],
    [6.52, 0, -20.1, 0.7, 1], [17.38, 0, -12, 1.45, 1],
    [15.76, 0, -19, 1.15, 0], [16.3, 0, -4.8, 1.23, 0], [14.5, 0, -2.34, 0.84, 0],
  ] as const) tree(x, y, z, scale, !!pink);

  for (const [x, z, width, depth] of [
    [27, -10, 1.4, 17], [19, -23, 2.8, 1.6], [16.65, 3.7, 2.5, 1.3],
    [-18.5, -7, 2.5, 13], [-7, -.6, 2.3, 2.2], [-5, -12.8, 2.7, 2.1],
  ] as const) {
    shape(parent, crown, '#719046', x, -0.08, z, width, 0.23, depth);
    for (let j = 0; j < 110; j++) {
      const angle = j * 2.4;
      const radius = 0.68 + r() * 0.32;
      const xx = x + width * Math.cos(angle) * radius, zz = z + depth * Math.sin(angle) * radius;
      const size = 0.28 + r() * 0.53;
      shape(parent, cluster, greens[j % 4]!, xx, 0.04, zz, size, size * 0.8, size);
      if (j % 4 === 0) flowers(xx, size * 0.52, zz, 0.92, j);
    }
  }
  for (let j = 0; j < 12; j++) {
    tree(j % 2 ? 25.8 + r() * 2 : -16.5, 0, 2.2 - Math.floor(j / 2) * 3.8, 1.2 + r() * 0.8, j % 5 === 2);
  }
  for (const [x, z] of [[-3.89, -6.85], [-4.05, -9.47], [13.76, -6.58],
    [15.65, -9.42], [12.45, -11.52], [15.55, -11.52], [4.6, -13.98]] as const) tub(x, z, 0.87, 2);
  for (let j = 0; j < 22; j++) {
    const a = j * 0.77;
    if (Math.abs(a - 7.7) > 1.47)
      flowers(a > 9 ? river.right + 0.05 * r() : 10.77 + r() * 0.1, a > 9 ? 0.434 : 0, -a, 0.72 + 0.32 * r(), j);
  }

  for (let i = 0; i < 125; i++) {
    const z = 3 - r() * 25;
    const x = i % 2 ? river.right - 0.09 : bank(z) + 0.09;
    const size = 0.08 + r() * 0.31;
    shape(parent, cluster, i % 3 ? '#675e62' : '#8e8584', x, -0.59, z, size * 1.2, size, size * 1.47);
    if (i % 5 === 0) flowers(x, size - 0.54, z, 0.77, 0);
  }
  for (const side of [-1, 1]) {
    const limb = group(parent);
    if (side > 0) limb.position.set(7.3, 0.3, -3.4);
    limb.name = side < 0 ? 'cherry-bough' : 'oak-bough';
    const root = v(side * 3.2, 1.8, 1.42);
    if (side > 0) {
      const trunk = v(3.9, 1.42, 2.8);
      beam(limb, '#513529', v(4.3, -1.6, 3.7), trunk, 0.25);
      beam(limb, '#65432b', trunk, root, 0.17);
      shape(limb, crown, '#917d6a', 4.2, -0.72, 3.5, 0.83, 0.51, 1.15);
    }
    const elbow = v(side * 2.05, 2.74, 1.22);
    const tip = v(side * (side < 0 ? 0.27 : 1.28), 3.12, 0.51);
    beam(limb, '#5d3827', root, elbow, 0.115);
    beam(limb, '#704431', elbow, tip, 0.073);
    const colors = side < 0 ? cherry : greens;
    for (let i = 0; i < 23; i++) {
      const a = elbow.clone().lerp(tip, i / 23);
      const end = a.clone().add(v(r() * 0.48 - 0.24, r() * 0.34 - 0.08, r() * 0.9 - 0.35));
      beam(limb, '#633525', a, end, 0.02);
      const tuft = leafSpray(limb, colors[3]!, end.x, end.y, end.z, 0.68, 0.61);
      tuft.rotation.z = r() - 0.5;
      for (let j = 0; j < 7; j++) {
        const x = end.x + r() * 0.47 - 0.235, y = end.y - 0.29 * r();
        const shade = colors[1 + Math.floor(r() * 4)]!;
        if (side < 0) {
          const d = 0.017 + r() * 0.026;
          for (let k = 0; k < 5; k++) {
            const angle = k * tau / 5;
            shape(limb, cluster, shade, x + Math.cos(angle) * d, y + Math.sin(angle) * d, end.z, d * 0.84, d * 0.87, d * 0.5);
          }
          shape(limb, cluster, '#ffcb50', x, y, end.z - 0.015, d * 0.44);
        } else {
          leafBlade(limb, shade, x, y, end.z, 0.047, 0.084, 0.07).rotation.z = r() * 2 - 1;
        }
      }
    }
  }

  // Step the borders away from the dock walk and leave the bridge axis open.
  r = brush(seed ^ 0xbed);
  for (const [x, north, south, height] of [
    [17.7, -3.4, 1.3, 0.32], [19.5, -5.1, 2.1, 0.64],
    [21.3, -5.6, 3.2, 0.96], [23.1, -4.7, 3.9, 1.28],
    [19.5, -16.2, -11, 0.32], [21.3, -17.5, -10.2, 0.64], [23.1, -16.7, -9.8, 0.96],
  ] as const) {
    const blocks = Math.ceil((south - north) / 1.2);
    const depth = (south - north) / blocks;
    for (let i = 0; i < blocks; i++) {
      const z = north + (i + 0.5) * depth;
      stone(parent, i % 3 ? '#aa907c' : '#bca084', x, height / 2, z, 1.8, height, depth);
      stone(parent, '#ead2a9', x, height, z, 1.83, 0.12, depth);
      stone(parent, '#587335', x, height + 0.07, z, 1.62, 0.09, depth);
      const hue = ['#ff7796', '#fff4ce', '#ffbf39', '#ffabc2'][Math.floor((z + x) * 0.7) % 4]!;
      for (let k = 0; k < 4; k++) {
        const xx = x + (k % 2 ? 0.37 : -0.37) + 0.18 * (r() - 0.5);
        const zz = z + (k < 2 ? -0.25 : 0.25) * depth;
        const h = 0.23 + r() * 0.34;
        shape(parent, cluster, greens[1 + (i + k) % 3]!, xx, height + 0.13, zz, 0.58, h, 0.51);
        for (let j = 0; j < 3; j++) {
          const a = j * tau / 3 + k;
          const bloom = shape(parent, blossom.bloom, blossom.material,
            xx + 0.19 * Math.sin(a), height + 0.13 + h * 0.83, zz + 0.19 * Math.cos(a), 0.11 + 0.06 * r());
          bloom.userData.tint = j === 0 && k === 1 ? '#fff8eb' : hue;
          bloom.rotation.set(-1.08, a, a, 'YXZ');
        }
      }
    }
  }

  r = brush(seed ^ 0x51ee);
  const coast = group(parent);
  coast.name = 'foreshore';
  // Turn the seawalls along the south face, with broken shelves of
  // wave-worn stone below the cap. Keep the river mouth open.
  for (const side of [-1, 1]) {
    const edge = side < 0 ? bank(6) : river.right;
    for (let j = 0; j < 24; j++) {
      if (side < 0 && j < 3) continue;
      const x = edge + side * (0.28 + j * 0.79);
      stone(coast, '#bca084', x, -0.28, 6, 0.8, 0.61, 0.46);
      stone(coast, '#ead2a9', x, 0.055, 6, 0.8, 0.11, 0.53);
      if (j < 2) continue;
      const spread = 0.7 + 0.45 * Math.sin(j * 0.71);
      for (let k = 0; k < 3; k++) {
        const z = 6.1 + spread * k * 0.54;
        const size = (1.05 + r() * 0.61) * (1 - 0.28 * k);
        const high = size * (0.63 + spread * 0.52);
        const rock = shape(coast, crown, ['#988574', '#756974', '#827974'][k]!, x,
          river.water - 0.14, z, size * 0.81, high, size * 0.89);
        rock.rotation.y = r() * tau;
        if (!k && high > 1.02) {
          shape(coast, crown, greens[2]!, x, river.water + high * 0.71, z, size * 0.78, high * 0.23, size * 0.74);
          for (let n = 0; n < 6; n++) {
            const a = n * tau / 6;
            shape(coast, cluster, greens[1 + n % 3]!, x + 0.42 * Math.sin(a), river.water + high * 0.82,
              z + 0.46 * Math.cos(a), 0.34, 0.33 * r() + 0.1, 0.37);
          }
        }
      }
    }
  }

  // Garden walls frame the stair flights, stepped back on the east
  // side to leave the diagonal glasshouse lane clear.
  stairGarden(0, false);
  stairGarden(upper.x, true);
  function stairGarden(center: number, high: boolean) {
    const flight = high ? upper : stairs;
    const floor = high ? terrace : 0;
    for (const side of [-1, 1]) {
      for (let j = center === 0 && side > 0 ? 1 : 0; j < flight.count / 4; j++) {
        const depth = stairs.depth * 4;
        const z = -flight.first - depth * (j + 0.5);
        const y = (j + 1) * stairs.height * 4;
        const width = high || center === millSteps ? 0.77 : side < 0 ? 1.35 : 0.68;
        const x = center + side * (1.4 + width / 2);
        const retaining = group(parent, x, floor, z);
        retaining.name = 'stair-garden';
        for (let row = 0; row < 2 * (j + 1); row++) {
          const h = stairs.height * 2;
          for (const offset of [-1, 1]) {
            stone(retaining, (j + row + offset) % 3 ? '#9f8979' : '#baa387', 0, h * (row + 0.5),
              offset * depth / 4, width, h, depth / 2);
          }
        }
        stone(retaining, '#759042', 0, y - 0.022, 0, width + 0.018, 0.06, depth);
        for (let k = 0; k < 8; k++) {
          const xx = side * (width * 0.5 - 0.12 - r() * 0.16);
          const zz = depth * ((k + 0.5) / 8 - 0.5);
          shape(retaining, cluster, greens[k % 4]!, xx, y, zz, 0.28, 0.16 + r() * 0.21, 0.28);
          if (high && k % 2 === 0) flowers(x, floor + y, z + zz, 0.75 + 0.4 * r(), k);
        }
      }
    }
  }
  // A crown over the exposed quay branch, rooted behind the curb.
  for (let i = 0; i < 24; i++) {
    const a = i * 2.4;
    const x = 10.92 + Math.cos(a) * 0.77, z = -1.18 + Math.sin(a) * 1.05;
    const y = 2.8 + 0.6 * Math.sin(i * 0.68);
    beam(coast, '#65432b', v(10.5, 2.1, -1.98), v(x, y, z), 0.056);
    shape(coast, crown, greens[1 + i % 3]!, x, y, z, 0.7, 0.64, 0.71);
  }
  for (let i = 0; i < 250; i++) {
    const x = r() * 3.24 - 1.8;
    const z = 2.9 - 12 * r();
    const flake = shape(parent, petal, i % 3 ? '#ffa2b2' : '#fff3d3', x,
      0.005 + (i % 7 ? 0 : 1.9 * r()), z, 0.023, 0.005, 0.037);
    flake.rotation.y = r() * tau;
  }
  stairGarden(millSteps, false);
  stairGarden(millSteps, true);
  // A low flowering verge follows the outside of the bend below the mill.
  for (let i = 0; i < 45; i++) {
    const z = 4.6 - i * .34;
    const x = -14.65 + Math.max(0, z) * .52 + .28 * Math.sin(i * .48);
    const size = .54 + .22 * r();
    shape(parent, crown, greens[i % 4]!, x, -.06, z, size, size * .73, .58);
    if (i % 2 === 0) flowers(x + .16, size * .57, z, .88, i);
  }
}

export function ridges(parent: T.Group, seed: number) {
  springHills(parent, seed);
  springLighthouse(group(parent, 13.1, 0, -20.48));
}
