import * as T from 'three';
import { beam, box, disc, group, panel, point, shape, tau, v } from './models.ts';
import { brush, paper } from './paint.ts';
import { bank, river, terrace } from './springRoutes.ts';
import { glowPost, stone } from './springRiver.ts';

const cluster = new T.IcosahedronGeometry(1, 0);
const crown = new T.IcosahedronGeometry(1, 1);
const petal = new T.OctahedronGeometry(1);
const greens = ['#204936', '#3a6635', '#668e39', '#9dae3d', '#cbcb60'];
const cherry = ['#8d3c52', '#c6506d', '#f47c97', '#ffa6b3', '#ffd7ce'];

function blossomGeometry() {
  const vertices: number[] = [];
  const center = v(0, 0, -0.17);
  for (let k = 0; k < 5; k++) {
    const a = k * tau / 5;
    const tip = (angle: number, radius: number) =>
      v(Math.cos(a + angle) * radius, Math.sin(a + angle) * radius, radius - 0.8);
    const ring = [center, tip(-0.51, 0.68), tip(-0.28, 1), tip(0.28, 1), tip(0.51, 0.68)];
    for (let i = 0; i < ring.length; i++) {
      const from = ring[i]!, to = ring[(i + 1) % ring.length]!;
      vertices.push(...from.toArray(), ...to.toArray(), ...tip(0, 0.64).setZ(0.24).toArray());
    }
  }
  const geo = new T.BufferGeometry();
  geo.setAttribute('position', new T.Float32BufferAttribute(vertices, 3));
  geo.computeVertexNormals();
  return geo;
}
const blossom = blossomGeometry();

export function springSky() {
  const { c, dab, wash, random: r, finish } = paper(2048, 1024, 182);
  c.scale(2 / 3, 2 / 3);
  c.fillStyle = wash(['#254d99', '#407dd5', '#6aaaff', '#c3e3ff', '#fff1d4'], 438, 366);
  c.fillRect(0, 0, 3072, 1536);
  for (let n = 0; n < 79; n++) {
    const x = r() * 3072;
    const y = 552 + r() * 194;
    const size = 0.17 + r() * 0.52;
    for (let j = 0; j < 33; j++) {
      const u = r() - 0.5, h = (1 - 3.5 * u * u) * size * (15 + r() * 21);
      const cy = y - h * (0.31 + r() * 0.47);
      dab(wash(['#fffdf2ed', '#fffaffef', '#c4daf6d9', '#daedff24'], cy - h, 2 * h),
        x + u * 145 * size, cy, h * 1.38, h);
    }
  }
  const map = finish(3);
  map.mapping = T.EquirectangularReflectionMapping;
  return map;
}

function leaves(palette: string[], bloom: boolean) {
  const { c, dab, random: r, finish } = paper(320, 320, bloom ? 714 : 73);
  for (let i = 0; i < 540; i++) {
    const a = r() * tau, radius = Math.sqrt(r()) * 133;
    const x = 160 + Math.cos(a) * radius, y = 160 + Math.sin(a) * radius;
    const shade = Math.max(0, Math.min(4, Math.floor(3.4 - y / 89 + r() * 2)));
    const d = 3.2 + r() * 10;
    if (bloom && i > 370) {
      for (let k = 0; k < 5; k++) {
        const t = k * tau / 5;
        dab(palette[shade]!, x + Math.cos(t) * d * 0.64, y + Math.sin(t) * d * 0.64, d * 0.67, d * 0.53, t);
      }
      dab('#ffca72', x, y, d * 0.24);
    } else {
      dab(palette[shade]!, x, y, d * 1.32, d * 0.75, a);
    }
  }
  c.globalCompositeOperation = 'source-atop';
  const light = c.createLinearGradient(0, 243, 50, 47);
  light.addColorStop(0, '#2c15384d');
  light.addColorStop(1, '#fff1ba24');
  c.fillStyle = light;
  c.fillRect(0, 0, 320, 320);
  return new T.MeshLambertMaterial({ map: finish(9), alphaTest: 0.48, side: T.DoubleSide });
}

export interface SpringPlanting {
  readonly unit: number;
  readonly sites: readonly { readonly center: T.Vector3; readonly seed: number }[];
  /** Returns the actual flat ground height only when the entire plant fits. */
  readonly clear: (x: number, z: number, radius: number) => number | undefined;
}

export function springGarden(parent: T.Group, seed: number, planting?: SpringPlanting) {
  let r = brush(seed);
  // Live plots may have no safe tree placement. Allocate leaf textures only
  // when a tree actually joins the scene, so scene disposal owns every map.
  const faces: T.MeshLambertMaterial[] = [];
  function tree(x: number, y: number, z: number, scale: number, pink = false) {
    const p = group(parent, x, y, z);
    p.name = pink ? 'cherry-tree' : 'oak-tree';
    p.scale.setScalar(scale);
    const wood = '#633b2b';
    disc(p, '#7d8660', 0, 0, 0, 0.59, 0.12);
    for (let j = 0; j < 14; j++) {
      const a = j * tau / 14;
      shape(p, cluster, greens[1 + j % 3]!, Math.cos(a) * 0.49, 0.12, Math.sin(a) * 0.49,
        0.28, 0.14 + 0.05 * (j % 4), 0.23);
    }
    const colors = pink ? cherry : greens;
    const materialIndex = pink ? 1 : 0;
    const mat = faces[materialIndex] ??= leaves(colors, pink);
    const knee = v(-0.14, 1.66, 0.07), split = v(0.09, 2.4, 0);
    beam(p, wood, v(0, -0.18, 0), knee, 0.192);
    beam(p, wood, knee, split, 0.166);
    for (let i = 0; i < 9; i++) {
      const angle = i * 2.39;
      const direction = v(Math.sin(angle), 0, Math.cos(angle));
      const start = i % 2 ? knee : split;
      const elbow = direction.clone().multiplyScalar(0.65).add(start);
      elbow.y += 0.22 + r() * 0.27;
      const end = direction.multiplyScalar(i < 6 ? 1.23 + r() * 0.45 : 0.61);
      end.y = i < 6 ? 2.8 + r() * 0.53 : 3.84 + r() * 0.42;
      beam(p, wood, start, elbow, 0.095);
      beam(p, wood, elbow, end, 0.067);
      shape(p, crown, colors[1]!, end.x, end.y, end.z, 0.65, 0.46, 0.65);
      for (let j = 0; j < 11; j++) {
        const a = j * 2.4, radius = j < 8 ? 0.74 : 0.33;
        const w = 0.98 + 0.64 * r();
        const tuft = panel(p, mat, end.x + radius * Math.sin(a),
          end.y + (j < 8 ? r() * 0.67 - 0.25 : 0.72), end.z + radius * Math.cos(a), w, w * 0.85);
        tuft.rotation.order = 'YXZ';
        tuft.rotation.set(j < 8 ? -0.25 + r() * 0.52 : -0.96, a, r() * 0.6 - 0.3);
      }
    }
  }
  function flowers(x: number, y: number, z: number, size: number, hue: number) {
    const color = ['#ffe4ad', '#fff2eb', '#f892a3', '#ffbf22', '#ce7dc4'][hue % 5]!;
    const p = group(parent, x, y, z);
    p.name = 'flowers';
    p.scale.setScalar(size);
    for (let j = 0; j < 12; j++) {
      const a = j * 2.4, s = 0.077 + r() * 0.088;
      const leaf = shape(p, petal, greens[j % 4]!, Math.sin(a) * 0.13, s * 0.67, Math.cos(a) * 0.13,
        0.062, s * 1.46, 0.059);
      leaf.rotation.set(Math.cos(a) * 0.93, 0, -Math.sin(a) * 0.93);
    }
    for (let j = 0; j < 6; j++) {
      const a = j * 2.4;
      const xx = Math.sin(a) * 0.17, zz = Math.cos(a) * 0.17, h = 0.24 + r() * 0.17;
      shape(p, petal, '#588041', xx, h / 2, zz, 0.013, h / 2, 0.013);
      shape(p, blossom, color, xx, h, zz, 0.081).rotation.set(-0.83, 0, a);
      shape(p, petal, '#ffac1c', xx, h + 0.015, zz + 0.014, 0.028);
    }
  }
  function tub(x: number, z: number, size: number, hue: number) {
    const p = group(parent, x, 0, z);
    p.scale.setScalar(size);
    p.name = 'barrel';
    disc(p, '#914d26', 0, 0.24, 0, 0.257, 0.48);
    for (let j = 0; j < 13; j++) {
      const a = j * tau / 13;
      box(p, j % 3 ? '#ab632e' : '#884422', 0.246 * Math.sin(a), 0.25, 0.246 * Math.cos(a),
        0.113, 0.503, 0.05).rotation.y = a;
    }
    for (const h of [0.074, 0.42]) disc(p, '#614039', 0, h, 0, 0.28, 0.044);
    for (let k = 0; k < 3; k++) flowers(x + Math.cos(k * 2.1) * 0.133 * size, 0.48 * size,
      z + Math.sin(k * 2.1) * 0.133 * size, size * (1 + r() * 0.36), hue + k);
  }

  if (planting) {
    // Decoration follows measured plot positions. The caller excludes every
    // building and rendered road; this branch creates no land or connection.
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

  // The standalone garden preset keeps its authored riverbank composition.
  for (let j = 0; j < 68; j++) {
    const z = 2.38 - j * 0.163;
    if (z > -6.15) flowers(bank(z) - 0.21 - 0.14 * r(), 0, z, 0.42 + r() * 0.42, j);
    if (z > 0.14 || (z < -2.75 && z > -6.8)) flowers(-1.88 - r() * 0.54, 0, z, 0.7 + r() * 0.42, j + 2);
  }
  for (const side of [-1, 1]) for (let j = side < 0 ? 0 : 9; j < 21; j++)
    flowers(side * (1.56 + r() * 0.32), Math.max(0, j * 0.093 - 0.36), -9.45 - j * 0.25,
      0.9 + r(), j);
  glowPost(parent, -1.4, 0, -9.7, 1.35);
  glowPost(parent, 1.12, 0, -10.45, 1.18);
  tub(-1.84, 1.7, 0.77, 0);
  tub(1.22, 2.37, 0.64, 1);
  tub(1.65, -5.35, 1.12, 2);
  tub(-1.64, -3.7, 0.83, 0);
  for (const [x, y, z, scale, pink] of [
    [-3.29, 0, 1.48, 1.46, 1],
    [-3.38, 0, -5.42, 1.29, 0], [-4.7, 0, -11.6, 1.76, 1], [-6.8, 0, -9.8, 1.47, 0],
    [-5.1, terrace, -17.4, 1.76, 0], [4.62, terrace, -19.4, 1.17, 0],
    [6.52, 0, -18.7, 0.94, 1], [15.09, 0, -12, 1.45, 1],
    [13.6, 0, -19, 1.15, 0], [15, 0, -5.1, 1.85, 0], [11.52, 0, -3.34, 1.29, 0],
  ] as const) tree(x, y, z, scale, !!pink);

  for (const [x, z, width, depth] of [
    [20.5, -10, 4.8, 20], [16.65, -16.5, 5.5, 3.3], [16.65, -1.3, 5.5, 4.65],
    [-12, -7, 5.4, 13], [-7, 2.1, 2.4, 3.5], [-5, -12.8, 2.7, 2.1],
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
    tree(j % 2 ? 18.8 + r() * 2 : -8.7, 0, 2.2 - Math.floor(j / 2) * 3.8, 1.2 + r() * 0.8, j % 5 === 2);
  }
  for (const [x, z] of [[-3.89, -6.85], [-4.05, -9.47], [13.76, -6.58],
    [13.76, -8.83], [13.31, -11.52], [11.05, -11.52], [4.6, -13.98]] as const) tub(x, z, 0.87, 2);
  for (let j = 0; j < 22; j++) {
    const a = j * 0.77;
    if (Math.abs(a - 7.7) > 1.47)
      flowers(10.77 + r() * 0.1, 0, -a, 0.85 + 0.4 * r(), j);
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
      const tuft = panel(limb, faces[side < 0 ? 1 : 0]!, end.x, end.y, end.z, 0.68, 0.61);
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
          shape(limb, cluster, shade, x, y, end.z, 0.047, 0.084, 0.038).rotation.z = r() * 2 - 1;
        }
      }
    }
  }

  for (let i = 0; i < 250; i++) {
    const x = r() * 3.24 - 1.8;
    const z = 2.9 - 12 * r();
    const flake = shape(parent, petal, i % 3 ? '#ffa2b2' : '#fff3d3', x,
      0.005 + (i % 7 ? 0 : 1.9 * r()), z, 0.023, 0.005, 0.037);
    flake.rotation.y = r() * tau;
  }
}

export function ridges(parent: T.Group, seed: number) {
  const r = brush(seed);
  for (let i = 0; i < 108; i++) {
    const a = i * tau / 108;
    const distance = 35 + r() * 22;
    const x = Math.sin(a) * distance, z = Math.cos(a) * distance;
    const h = 7 + 4 * Math.sin(a * 9) + r() * 4;
    shape(parent, crown, i % 3 ? '#547889' : '#648482', x, -4, z, 10, h + 4, 10);
    for (let j = 0; j < 12; j++) {
      const tx = x * 0.8 + r() * 6 - 3, tz = z * 0.8 + r() * 6 - 3;
      const y = Math.min(0.65, h * 0.46 - 4);
      shape(parent, cluster, '#628440', tx, y, tz, 2.6, 2.4, 2.6);
      point(parent, greens[j % 3]!, tx, y + 2.2, tz, 0.52 + r() * 0.85, 2.3 + r() * 4.2);
    }
  }
  const bluff = group(parent, 14.8, 0, -28);
  shape(bluff, crown, '#76889b', 0, -1, 0, 7, 7, 4.8);
  shape(bluff, crown, '#7d9d57', 0, 5.18, 0, 3.7, 0.99, 2.85);
  for (let i = 0; i < 32; i++) {
    const angle = i * 2.4;
    const x = 3.9 * Math.cos(angle), z = 2.4 * Math.sin(angle);
    shape(bluff, cluster, greens[i % 3]!, x, 4.75, z, 0.95, 1, 0.99);
    point(bluff, greens[i % 3]!, x, 5.7, z, 0.57, 1 + r() * 1.7);
  }
  for (const side of [-1, 1]) {
    const pier = group(parent, side * 10 + 5, 0, -22);
    stone(pier, '#a58568', 0, 0.47, 0, 3, 0.94, 2.3);
    disc(pier, '#f4dfb3', 0, 2.3, 0, 0.63, 3.1);
    disc(pier, '#524765', 0, 3.93, 0, 0.93, 0.22);
    disc(pier, '!#ffdd83', 0, 4.33, 0, 0.48, 0.72);
    point(pier, '#c84d32', 0, 5.13, 0, 0.89, 1.01);
  }
}
