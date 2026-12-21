import * as T from 'three';
import { ExtrudeGeometry } from 'three';
import { tau, v } from './models.ts';
import { brush } from './paint.ts';
import { streetClearance } from './coastalDistrict.ts';

// The countryside around the town: layered hill bands, a lake basin to the north,
// weathered crags, grounded tree clusters and distant hilltop settlements.
// Scene fog would turn anything past the town into flat grey, so these materials skip
// fog and bake their own aerial perspective into each colour instead.

const hub = { x: 4, z: -10 };
const lake = { x: 3, z: -36, rx: 20, rz: 12 };
const eye = v(3, 2, -4);
const haze = new T.Color('#a9c5ea');
const water = -0.65;

const land = new T.MeshLambertMaterial({ vertexColors: true, fog: false });
const solid = new T.MeshStandardMaterial({ roughness: 0.93, fog: false });
const glow = new T.MeshBasicMaterial({ fog: false });

const blob = new T.IcosahedronGeometry(1, 1);
const crownPoints = blob.getAttribute('position');
for (let i = 0; i < crownPoints.count; i++) {
  const x = crownPoints.getX(i), y = crownPoints.getY(i), z = crownPoints.getZ(i);
  const angle = Math.atan2(x, z);
  const lobe = 0.88 + 0.12 * Math.cos(angle * 5 + y * 3);
  crownPoints.setXYZ(i, x * lobe, y * (0.94 + 0.06 * Math.cos(angle * 3)), z * lobe);
}
blob.computeVertexNormals();
const lump = new T.IcosahedronGeometry(1, 0);
const tier = new T.CylinderGeometry(0.01, 1, 1, 12, 4);
const needles = tier.getAttribute('position');
for (let i = 0; i < needles.count; i++) {
  const y = needles.getY(i), angle = Math.atan2(needles.getX(i), needles.getZ(i));
  const skirt = 0.86 + 0.14 * Math.cos(angle * 6 + Math.round((y + 0.5) * 4) * 0.6);
  needles.setX(i, needles.getX(i) * skirt);
  needles.setZ(i, needles.getZ(i) * skirt);
  if (y < 0.49 && y > -0.49) needles.setY(i, y + 0.055 * Math.sin(angle * 6));
}
tier.computeVertexNormals();
const trunk = new T.CylinderGeometry(0.62, 1, 1, 6);
const taper = new T.CylinderGeometry(0.76, 1, 1, 16);
const drum = new T.CylinderGeometry(1, 1, 1, 14);
const block = new T.BoxGeometry();
const spire = new T.ConeGeometry(1, 1, 12);
const gable = (() => {
  const s = new T.Shape([new T.Vector2(-0.5, 0), new T.Vector2(0.5, 0), new T.Vector2(0, 0.5)]);
  const g = new ExtrudeGeometry(s, { depth: 1, bevelEnabled: false });
  g.translate(0, 0, -0.5);
  return g;
})();
const rocks = [0, 1, 2].map((k) => {
  const g = new T.CylinderGeometry(0.82, 1, 1, 9, 3);
  const r = brush(91 + k * 17);
  const p = g.attributes.position!;
  const seen = new Map<string, number>();
  for (let i = 0; i < p.count; i++) {
    const key = `${p.getX(i).toFixed(3)},${p.getY(i).toFixed(3)},${p.getZ(i).toFixed(3)}`;
    const push = seen.get(key) ?? 0.8 + r() * 0.36;
    seen.set(key, push);
    const lift = Math.abs(p.getY(i)) > 0.49 ? (r() - 0.5) * 0.18 : (r() - 0.5) * 0.08;
    p.setXYZ(i, p.getX(i) * push, p.getY(i) + lift, p.getZ(i) * push);
  }
  g.computeVertexNormals();
  return g;
});
for (const geometry of [blob, lump, tier, trunk, taper, drum, block, spire, gable, ...rocks]) geometry.userData.shared = true;
for (const material of [land, solid, glow]) material.userData.shared = true;

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

function field(seed: number) {
  const hash = (i: number, j: number) => {
    const s = Math.sin(i * 127.1 + j * 311.7 + seed * 0.013) * 43758.5453;
    return s - Math.floor(s);
  };
  const noise = (x: number, z: number) => {
    const i = Math.floor(x), j = Math.floor(z);
    const fx = x - i, fz = z - j;
    const u = fx * fx * (3 - 2 * fx), w = fz * fz * (3 - 2 * fz);
    const a = hash(i, j), b = hash(i + 1, j), c = hash(i, j + 1), d = hash(i + 1, j + 1);
    return (a + (b - a) * u + (c - a) * w + (a - b - c + d) * u * w) * 2 - 1;
  };
  return (x: number, z: number, octaves = 4) => {
    let sum = 0, amp = 0.55, f = 1;
    for (let o = 0; o < octaves; o++) {
      sum += amp * noise(x * f + o * 17.3, z * f - o * 9.1);
      amp *= 0.5;
      f *= 2.03;
    }
    return sum;
  };
}

function inLake(x: number, z: number) {
  const d = Math.hypot((x - lake.x) / lake.rx, (z - lake.z) / lake.rz);
  return smoothstep(1.16, 0.86, d);
}

function aerial(color: T.ColorRepresentation, x: number, y: number, z: number, extra = 0) {
  const d = Math.hypot(x - eye.x, (y - eye.y) * 0.5, z - eye.z);
  const k = Math.min(0.72, Math.max(0, d - 22) / 174 + extra);
  return new T.Color(color).lerp(haze, k);
}

function put(parent: T.Object3D, geo: T.BufferGeometry, material: T.Material, tint: T.Color,
  x: number, y: number, z: number, w: number, h = w, d = w) {
  const m = new T.Mesh(geo, material);
  m.userData.tint = `#${tint.getHexString()}`;
  m.position.set(x, y, z);
  m.scale.set(w, h, d);
  parent.add(m);
  return m;
}

type Band = {
  inner: number; outer: number; rings: number; segments: number; crest: number;
  low: number; high: number; freq: number; rough: number;
  grass: string[]; rock: string; peak: string; mist: number;
};

const bands: Band[] = [
  { inner: 22, outer: 46, rings: 28, segments: 240, crest: 0.66, low: 1.6, high: 6.8, freq: 0.055, rough: 1.5,
    grass: ['#4c8532', '#73a63a', '#9fc046', '#c6cf58'], rock: '#c2946a', peak: '#c9c776', mist: 0 },
  { inner: 40, outer: 64, rings: 17, segments: 240, crest: 0.58, low: 7, high: 17, freq: 0.04, rough: 3.4,
    grass: ['#356f43', '#4f8848', '#74a453', '#98b862'], rock: '#58737d', peak: '#b9b98a', mist: 0.04 },
  { inner: 58, outer: 84, rings: 14, segments: 190, crest: 0.6, low: 15, high: 31, freq: 0.03, rough: 5.5,
    grass: ['#4f8a7c', '#6896a0', '#87a7bb', '#a6b8cf'], rock: '#9a91b0', peak: '#e4e4f0', mist: 0.08 },
];

function hills(seed: number) {
  const n = field(seed);
  const ridge = field(seed + 77);
  return bands.map((b, layer) => {
    const span = b.outer - b.inner;
    const height = (x: number, z: number) => {
      const r = Math.hypot(x - hub.x, z - hub.z);
      const t = (r - b.inner) / span;
      const crest = b.low + (b.high - b.low) * (0.5 + 0.6 * n(x * b.freq, z * b.freq, 3));
      const rise = smoothstep(0, b.crest, t) * (1 - 0.35 * smoothstep(b.crest, 1, t));
      const crag = (1 - Math.abs(ridge(x * b.freq * 2.6, z * b.freq * 2.6, 3))) * b.rough;
      let h = -2.6 + (crest + 2.6) * rise + crag * smoothstep(0.08, 0.5, t) - b.rough * 0.45;
      if (layer === 0) {
        // Farmed terraces step some of the nearer slopes; their risers read as dry-stone walls.
        const step = smoothstep(0.08, 0.32, n(x * 0.028 + 40, z * 0.028, 2)) * smoothstep(0.6, 1.2, h);
        if (step > 0) {
          const f = h / 0.9, floor = Math.floor(f);
          h += (0.9 * (floor + smoothstep(0.72, 1, f - floor)) - h) * step;
        }
        h -= (h + 3.2) * inLake(x, z);
      }
      return T.MathUtils.lerp(h, Math.min(h, water - 1), streetClearance(x, z));
    };
    return { band: b, height };
  });
}

function terrain(parent: T.Object3D, band: Band, height: (x: number, z: number) => number, seed: number) {
  const r = brush(seed);
  const { inner, outer, rings, segments } = band;
  const count = (segments + 1) * (rings + 1);
  const position = new Float32Array(count * 3), color = new Float32Array(count * 3);
  const flowers = field(seed + 5);
  const c = new T.Color();
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * tau;
    for (let j = 0; j <= rings; j++) {
      const radius = inner + (outer - inner) * Math.pow(j / rings, 0.9);
      const x = hub.x + Math.sin(a) * radius, z = hub.z - Math.cos(a) * radius;
      const y = height(x, z);
      const k = i * (rings + 1) + j;
      position.set([x, y, z], k * 3);
      const e = 0.9;
      const slope = Math.hypot(height(x + e, z) - height(x - e, z), height(x, z + e) - height(x, z - e)) / (2 * e);
      const lift = smoothstep(band.low * 0.2, band.high * 1.05, y);
      const g = band.grass;
      const patch = flowers(x * 0.09 + 13, z * 0.09, 2);
      c.set(g[Math.max(0, Math.min(3, Math.floor(lift * 2.6 + patch * 1.6 + r() * 0.7)))]!);
      c.multiplyScalar(0.72 + 0.34 * r());
      c.lerp(new T.Color(band.rock), smoothstep(0.85, 1.5, slope) * 0.64);
      if (band.mist >= 0.08) c.lerp(new T.Color(band.peak), smoothstep(0.62, 1, lift) * 0.7);
      if (!band.mist) {
        const bloom = flowers(x * 0.21, z * 0.21, 2);
        if (slope < 0.5 && bloom > 0.3) c.lerp(new T.Color(bloom > 0.42 ? '#f2b4c4' : '#f4e7a8'), 0.42);
        if (y < water + 0.3) c.lerp(new T.Color('#c7ad83'), 0.7);
      }
      c.copy(aerial(c, x, y, z, band.mist));
      color.set([c.r, c.g, c.b], k * 3);
    }
  }
  const index: number[] = [];
  for (let i = 0; i < segments; i++) for (let j = 0; j < rings; j++) {
    const a = i * (rings + 1) + j, b = a + rings + 1;
    index.push(a, b, a + 1, b, b + 1, a + 1);
  }
  const geo = new T.BufferGeometry();
  geo.setAttribute('position', new T.BufferAttribute(position, 3));
  geo.setAttribute('color', new T.BufferAttribute(color, 3));
  geo.setIndex(index);
  geo.computeVertexNormals();
  const mesh = new T.Mesh(geo, land);
  mesh.name = geo.name = 'hillside';
  parent.add(mesh);

  return groundSampler(position, band);
}

function groundSampler(position: Float32Array, { rings, segments }: Band) {
  // Trees and villages need the triangle surface. The noise field between
  // vertices can sit above a valley or below a rendered ridge.
  const ray = new T.Ray(v(), v(0, -1, 0));
  const a = v(), b = v(), c = v(), d = v(), hit = v();
  return (x: number, z: number) => {
    const angle = Math.atan2(x - hub.x, hub.z - z);
    const sector = Math.floor((angle + tau) * segments / tau) % segments;
    const first = sector * (rings + 1);
    ray.origin.set(x, 64, z);
    a.fromArray(position, first * 3);
    b.fromArray(position, (first + rings + 1) * 3);
    for (let j = 1; j <= rings; j++) {
      c.fromArray(position, (first + j) * 3);
      d.fromArray(position, (first + rings + 1 + j) * 3);
      if (ray.intersectTriangle(a, b, c, false, hit) || ray.intersectTriangle(b, d, c, false, hit)) return hit.y;
      a.copy(c);
      b.copy(d);
    }
    return water;
  };
}

function broadleaf(parent: T.Object3D, r: () => number, x: number, y: number, z: number, s: number, palette: string[],
  crown: T.BufferGeometry = blob) {
  put(parent, trunk, solid, aerial('#6a4a35', x, y, z), x, y + 0.45 * s, z, 0.15 * s, 1.1 * s, 0.15 * s);
  const lobes = 5 + Math.floor(r() * 3);
  for (let k = 0; k < lobes; k++) {
    const a = k * 2.4 + r();
    const out = k ? (0.38 + r() * 0.16) * s : 0;
    const size = (k ? 0.5 + r() * 0.2 : 0.78) * s;
    const yy = y + (k ? 0.95 + r() * 0.75 : 1.3) * s;
    put(parent, crown, solid, aerial(palette[(k + Math.floor(r() * 2)) % palette.length]!, x, yy, z),
      x + Math.cos(a) * out, yy, z + Math.sin(a) * out, size, size * 0.82, size).rotation.y = r() * tau;
  }
}

function fir(parent: T.Object3D, r: () => number, x: number, y: number, z: number, s: number) {
  const shade = ['#2f5a3e', '#3b6a44', '#2b5040', '#46754a'][Math.floor(r() * 4)]!;
  put(parent, trunk, solid, aerial('#5b3f31', x, y, z), x, y + 0.3 * s, z, 0.11 * s, 0.9 * s, 0.11 * s);
  for (let k = 0; k < 3; k++) {
    const w = (0.82 - k * 0.2) * s, yy = y + (0.95 + k * 0.62) * s;
    const m = put(parent, tier, solid, aerial(k ? shade : '#284a38', x, yy, z), x, yy, z, w, w * 1.15, w);
    m.rotation.y = r() * tau;
  }
}

function forest(parent: T.Object3D, height: (x: number, z: number) => number, band: Band, seed: number,
  clusters: number, scale: number, firs: number) {
  const r = brush(seed);
  const verge = brush(seed + 733);
  const leafy = [['#4f7f37', '#6f9a3f', '#94b54b'], ['#3f6d3c', '#5c8a43', '#7aa34c']];
  for (let c = 0; c < clusters; c++) {
    const a = r() * tau;
    const radius = band.inner + (band.outer - band.inner) * (0.25 + r() * 0.4);
    const cx = hub.x + Math.sin(a) * radius, cz = hub.z - Math.cos(a) * radius;
    const trees = 5 + Math.floor(r() * 7);
    const conifer = r() < firs;
    for (let k = 0; k < trees; k++) {
      const x = cx + (r() - 0.5) * 3.6 * scale, z = cz + (r() - 0.5) * 3.6 * scale;
      const y = height(x, z);
      const e = 0.8;
      const slope = Math.hypot(height(x + e, z) - height(x - e, z), height(x, z + e) - height(x, z - e)) / (2 * e);
      if (y < water + 0.5 || slope > 0.95) continue;
      const s = scale * (0.8 + r() * 0.55);
      // Low foliage breaks up the silhouettes where distant trunks meet
      // slopes outside the town's shadow map.
      const ground = y - 0.18 * s;
      const shade = ['#315631', '#477034', '#739040'][k % 3]!;
      put(parent, lump, solid, aerial(shade, x, y, z), x, y, z,
        s * (0.66 + verge() * 0.55), s * (0.26 + verge() * 0.23), s * 0.71).rotation.y = verge() * tau;
      if (conifer && r() < 0.85) fir(parent, r, x, ground, z, s * 1.2);
      else broadleaf(parent, r, x, ground, z, s, leafy[Math.floor(r() * 2)]!, lump);
    }
  }
}

function crag(parent: T.Object3D, r: () => number, x: number, z: number, base: number, top: number,
  w: number, d: number, cap = true) {
  // Clustered weathered columns: warm sandstone ledges over darker, shaded footings.
  const strata = ['#ddb487', '#c08f62', '#ecca9c', '#ad7f5a', '#d3a576', '#b98d6b'];
  const footing = ['#8f6c58', '#7f6152', '#9a7a62'];
  put(parent, rocks[0]!, solid, aerial('#94725c', x, base, z), x, (base + top) / 2 - 0.3, z,
    w * 0.78, top - base - 0.6, d * 0.78).rotation.y = r() * tau;
  const columns = Math.max(3, Math.round((w + d) * 1.6));
  for (let c = 0; c < columns; c++) {
    const a = (c / columns) * tau + r() * 0.3;
    const cx = x + Math.cos(a) * w * (0.55 + r() * 0.2), cz = z + Math.sin(a) * d * (0.55 + r() * 0.2);
    const reach = top - (r() < 0.35 ? r() * (top - base) * 0.35 : r() * 0.3);
    const tiers = 2 + Math.floor(r() * 3);
    const step = (reach - base) / tiers;
    const girth = 0.55 + r() * 0.55 + Math.min(w, d) * 0.12;
    for (let k = 0; k < tiers; k++) {
      const yy = base + step * (k + 0.5);
      const shade = k === 0 ? footing[Math.floor(r() * 3)]! : strata[Math.floor(r() * strata.length)]!;
      const g = girth * (1.05 - (k / tiers) * 0.3) * (0.85 + r() * 0.3);
      put(parent, rocks[Math.floor(r() * 3)]!, solid, aerial(shade, cx, yy, cz),
        cx + (r() - 0.5) * 0.3, yy, cz + (r() - 0.5) * 0.3, g, step * 1.12, g * (0.8 + r() * 0.3)).rotation.y = r() * tau;
    }
    if (reach < top - 0.6 && r() < 0.7)
      put(parent, blob, solid, aerial('#7ea343', cx, reach, cz), cx, reach + 0.05, cz, girth * 0.75, 0.24, girth * 0.75);
    if (tiers > 2 && r() < 0.55) {
      const yy = base + step * (1 + Math.floor(r() * (tiers - 1)));
      const ox = Math.cos(a) * girth * 0.8, oz = Math.sin(a) * girth * 0.8;
      put(parent, blob, solid, aerial(r() < 0.5 ? '#5f8c3a' : '#87ab48', cx, yy, cz), cx + ox, yy, cz + oz,
        0.35 + r() * 0.3, 0.45 + r() * 0.35, 0.35 + r() * 0.3);
    }
  }
  for (let k = 0; k < 5; k++) {
    const a = r() * tau, s = 0.3 + r() * 0.45;
    put(parent, rocks[k % 3]!, solid, aerial(footing[k % 3]!, x, base, z),
      x + Math.cos(a) * (w + 0.4), Math.max(base, water - 0.2) + s * 0.25, z + Math.sin(a) * (d + 0.4), s, s * 0.9, s * 1.1)
      .rotation.y = r() * tau;
  }
  if (!cap) return;
  put(parent, blob, solid, aerial('#86a845', x, top, z), x, top - 0.02, z, w * 0.72, 0.3, d * 0.72);
  for (let k = 0; k < 7; k++) {
    const a = k * 0.9 + r();
    put(parent, blob, solid, aerial(['#6c963e', '#9cba4f', '#5c8638'][k % 3]!, x, top, z),
      x + Math.cos(a) * w * 0.66, top - 0.2 - r() * 0.45, z + Math.sin(a) * d * 0.66, 0.4, 0.55, 0.4);
  }
}

function house(parent: T.Object3D, x: number, y: number, z: number, w: number, h: number, d: number,
  turn: number, roof: string, wall = '#f2e3c4') {
  const p = new T.Group();
  p.position.set(x, y, z);
  p.rotation.y = turn;
  parent.add(p);
  put(p, block, solid, aerial('#a28f78', x, y, z), 0, -0.4, 0, w * 1.04, 1, d * 1.04);
  put(p, block, solid, aerial(wall, x, y, z), 0, h / 2, 0, w, h, d);
  put(p, block, solid, aerial('#7a4a32', x, y, z), 0, h * 0.97, 0, w * 1.02, h * 0.06, d * 1.02);
  put(p, gable, solid, aerial(roof, x, y, z), 0, h, 0, w * 1.16, Math.min(w, d) * 1.3, d * 1.12);
  put(p, block, glow, aerial('#ffd57a', x, y, z, -0.1), 0, h * 0.5, d / 2 + 0.01, w * 0.22, h * 0.26, 0.02);
  return p;
}

function tower(parent: T.Object3D, x: number, y: number, z: number, r: number, h: number, roof: string,
  wall = '#e7d6b8') {
  put(parent, drum, solid, aerial(wall, x, y, z), x, y + h / 2, z, r, h, r);
  put(parent, drum, solid, aerial('#a99880', x, y, z), x, y + h + 0.06, z, r * 1.12, 0.14, r * 1.12);
  put(parent, spire, solid, aerial(roof, x, y, z), x, y + h + 0.13 + r * 1.1, z, r * 1.2, r * 2.2, r * 1.2);
  put(parent, block, solid, aerial('#c84d3a', x, y, z), x + r * 0.3, y + h + r * 2.4, z, r * 0.55, r * 0.3, 0.03);
}

function summit(height: (x: number, z: number) => number, band: Band, a: number) {
  let best = { x: 0, z: 0, y: -Infinity };
  for (let radius = band.inner + 4; radius < band.outer - 3; radius += 0.5) {
    const x = hub.x + Math.sin(a) * radius, z = hub.z - Math.cos(a) * radius;
    const y = height(x, z);
    if (y > best.y) best = { x, z, y };
  }
  return best;
}

function settlement(parent: T.Object3D, r: () => number, height: (x: number, z: number) => number,
  x: number, z: number, homes: number, spread: number, castle: boolean) {
  const roofs = ['#c3573a', '#d06a42', '#b44a3b', '#9a5d52'];
  const top = height(x, z);
  if (castle) {
    const y = top - 0.4;
    put(parent, block, solid, aerial('#b49e82', x, y, z), x, y - 0.6, z, 4.6, 2, 3.6);
    put(parent, block, solid, aerial('#e5d3b2', x, y, z), x, y + 1.6, z, 2.4, 3.2, 2);
    put(parent, gable, solid, aerial('#6b7896', x, y, z), x, y + 3.2, z, 2.6, 2.4, 2.2);
    for (const [dx, dz] of [[-1.9, -1.4], [1.9, -1.4], [-1.9, 1.4], [1.9, 1.4]] as const)
      tower(parent, x + dx, y, z + dz, 0.55, 3.4 + r() * 0.8, '#5d6b8f');
    tower(parent, x + 0.4, y + 2.5, z - 0.2, 0.5, 2.6, '#55638a');
    for (const [dx, dz, w, d] of [[0, -1.4, 3.8, 0.35], [0, 1.4, 3.8, 0.35], [-1.9, 0, 0.35, 2.8], [1.9, 0, 0.35, 2.8]] as const)
      put(parent, block, solid, aerial('#d8c4a2', x, y, z), x + dx, y + 0.9, z + dz, w, 1.8, d);
  }
  for (let k = 0; k < homes; k++) {
    const a = k * 2.4 + r(), d = (castle ? 3.2 : 0.6) + Math.sqrt((k + 1) / homes) * spread;
    const hx = x + Math.cos(a) * d, hz = z + Math.sin(a) * d * 0.8;
    const y = height(hx, hz);
    const slope = Math.abs(height(hx + 0.7, hz) - height(hx - 0.7, hz)) + Math.abs(height(hx, hz + 0.7) - height(hx, hz - 0.7));
    if (y < water + 0.6 || slope > 0.9) continue;
    const s = 0.75 + r() * 0.45;
    house(parent, hx, y - 0.15, hz, 1.2 * s, 1 * s, 1 * s, r() * 0.8 - 0.4, roofs[k % roofs.length]!);
  }
  if (!castle) tower(parent, x, top - 0.2, z, 0.38, 2.6, '#c9573c');
}

function bluff(parent: T.Object3D, r: () => number) {
  // The lodge stands on this headland at y 5.67; its plateau stays flat at that height.
  const x = 14.8, z = -28, top = 5.67;
  crag(parent, r, x, z, -1.6, top - 0.2, 5.6, 4.2, false);
  crag(parent, r, x + 3.6, z - 2.2, -1.4, 3.2, 2.6, 2.2);
  crag(parent, r, x - 4.2, z - 1.4, -1.4, 2.1, 2.1, 1.8);
  put(parent, drum, solid, aerial('#8aa94a', x, top, z), x, top - 0.16, z, 3.9, 0.34, 3.2);
  for (let k = 0; k < 16; k++) {
    const a = (k / 16) * tau + r() * 0.2;
    put(parent, blob, solid, aerial(['#6f9a3e', '#9bba4f', '#58833a'][k % 3]!, x, top, z),
      x + Math.cos(a) * 3.85, top - 0.45 - r() * 0.7, z + Math.sin(a) * 3.15, 0.55 + r() * 0.3, 0.8 + r() * 0.5, 0.55);
  }
  for (const [dx, dz, s] of [[-2.6, -1.9, 0.75], [2.9, -1.2, 0.85], [2.2, -2.4, 0.7], [-3.1, 0.5, 0.6]] as const)
    broadleaf(parent, r, x + dx, top - 0.2, z + dz, s, ['#4f7f37', '#6f9a3f', '#94b54b']);
}

export function springHills(parent: T.Group, seed: number) {
  const root = new T.Group();
  root.name = 'countryside';
  parent.add(root);
  const r = brush(seed + 404);
  const layers = hills(seed).map(({ band, height }, k) => ({
    band, height: terrain(root, band, height, seed + k * 31),
  }));
  const [near, mid] = layers;
  forest(root, near!.height, near!.band, seed + 1, 100, 1.05, 0.3);
  forest(root, mid!.height, mid!.band, seed + 2, 110, 1.7, 0.62);
  const grove = brush(seed + 815);
  for (let i = 0; i < 160; i++) {
    const x = grove() * 36 - 14, z = -51 - grove() * 8;
    const at = mid!.height(x, z);
    if (at > 0.8) fir(root, grove, x, at - 0.55, z, 0.52 + grove() * 0.72);
  }
  bluff(root, r);
  // Weathered sandstone along the lake's far shore and around its islands.
  for (let k = 0; k < 26; k++) {
    const a = -1.25 + (k / 25) * 2.5 + (r() - 0.5) * 0.08;
    const x = lake.x + Math.sin(a) * lake.rx * 0.98, z = lake.z - Math.cos(a) * lake.rz * 0.98;
    const top = Math.max(1.2, near!.height(x, z) + 0.8 + r() * 1.6);
    crag(root, r, x, z, -1.8, top, 1.4 + r() * 1.3, 1.2 + r() * 0.9);
  }
  crag(root, r, 7.2, -43.5, -1.8, 1.1, 1.5, 1.2);
  crag(root, r, -9.5, -44, -1.8, 1.6, 1.8, 1.5);
  // Distant hamlets and a castle sit on real crests along bearings the street cameras face.
  for (const [layer, a, homes, castle] of [[mid!, 0.235, 6, true], [near!, 1.52, 8, false],
    [near!, 0.79, 7, false], [mid!, -0.62, 5, false], [near!, -1.0, 6, false]] as const) {
    const top = summit(layer.height, layer.band, a);
    settlement(root, r, layer.height, top.x, top.z, homes, castle ? 3 : 2.6, castle);
  }
}
