import * as T from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { shape, walkableLayer } from './models.ts';
import { brush } from './paint.ts';
import { bridgeSteps, deck, parapet, river } from './springRoutes.ts';
import { leafBlade } from './craftedProps.ts';

const { left, right, width, water } = river;
const middle = (left + right) / 2;
const spring = water - 0.09;
const radius = (right - left) * 0.25;
const coreRadius = radius + 0.045;
const rise = deck(middle) - spring - 0.48;
const limestone = ['#e9c6a3', '#e6bb94', '#d5b2a3', '#d5b7a2', '#e8c9ab', '#c7ae9e'];
const rubble = ['#b69b92', '#b9a99a', '#c9ab9b', '#a3918b', '#c69c7a', '#d4ad96'];
const leaf = new T.OctahedronGeometry();
leaf.userData.shared = true;
const { lerp } = T.MathUtils;

// One small, repeating mineral grain map for all the stone faces.
function grain(random: () => number) {
  const size = 128;
  const data = new Uint8Array(size * size * 4);
  const noise = Float32Array.from({ length: size * size }, () => random() - 0.5);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let tone = 221;
    for (const scale of [1, 2, 8, 16]) {
      const u = x / scale, v = y / scale;
      const i = Math.floor(u), j = Math.floor(v);
      const period = size / scale;
      const at = (a: number, b: number) => noise[(a % period) + (b % period) * size]!;
      tone += 46 * lerp(
        lerp(at(i, j), at(i + 1, j), u - i),
        lerp(at(i, j + 1), at(i + 1, j + 1), u - i), v - j);
    }
    const index = (x + y * size) * 4;
    data.fill(Math.min(255, tone), index, index + 3);
    data[index + 3] = 255;
  }
  const map = new T.DataTexture(data, size, size);
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.magFilter = T.LinearFilter;
  map.minFilter = T.LinearMipmapLinearFilter;
  map.generateMipmaps = true;
  map.needsUpdate = true;
  return map;
}

// Bend a bevelled block around the deck or through the elliptical arch. Keep
// the joint colours and cuts in a single mesh for the shadow and reflection passes.
function masonry(random: () => number) {
  const block = mergeVertices(new RoundedBoxGeometry(1, 1, 1, 1, 0.105));
  const pieces: T.BufferGeometry[] = [];
  function place(tint: string, fit: (u: number, v: number, w: number) => [number, number, number]) {
    const piece = new T.BufferGeometry().copy(block);
    const position = piece.attributes.position!, uv = piece.attributes.uv!;
    const colors = new T.BufferAttribute(new Float32Array(position.count * 3), 3);
    const color = new T.Color(tint);
    const offset = random(), bevel = 0.85 + random() * 0.7;
    const cut = (a: number) => a + 0.5 + Math.sign(a) * (0.5 - Math.abs(a)) * (1 - bevel);
    for (let i = 0; i < position.count; i++) {
      const x = position.getX(i), y = position.getY(i), z = position.getZ(i);
      position.setXYZ(i, ...fit(cut(x), cut(y), cut(z)));
      const edge = Math.max(Math.abs(x), Math.abs(y), Math.abs(z));
      const light = (edge < 0.49 ? 0.65 : 1.04) + 0.24 * y + 0.12 * x;
      colors.setXYZ(i, color.r * light, color.g * light, color.b * light);
      uv.setXY(i, uv.getX(i) * 0.66 + offset, uv.getY(i) * 0.55 + offset);
    }
    piece.setAttribute('color', colors);
    pieces.push(piece);
  }
  function finish(parent: T.Group) {
    const mesh = mergeGeometries(pieces);
    mesh.computeVertexNormals();
    const mineral = grain(random);
    const material = new T.MeshStandardMaterial({ vertexColors: true, map: mineral,
      bumpMap: mineral, bumpScale: 0.018, roughness: 0.94 });
    shape(parent, mesh, material, 0, 0, 0);
    for (const piece of pieces) piece.dispose();
    block.dispose();
  }
  return { place, finish };
}

function core(parent: T.Group) {
  // Continuous bedding under the joints keeps the walking surface within a
  // centimetre of the road even between paving stones.
  const wall = new T.Shape();
  // The approach curves push side-stepping feet slightly past either end.
  const seat = 0.06;
  wall.moveTo(left - seat, spring);
  wall.lineTo(middle - coreRadius, spring);
  wall.absellipse(middle, spring, coreRadius, rise + 0.05, Math.PI, 0, true);
  wall.lineTo(right + seat, spring);
  // Keep the buried seats flat all the way to each first riser. Joining
  // the seat corner directly to the tread would leave a ramp above ground.
  wall.lineTo(right + seat, -0.009);
  wall.lineTo(right, -0.009);
  for (let i = bridgeSteps.count - 1; i >= 0; i--) {
    const x = left + i * bridgeSteps.depth;
    const y = deck(x + bridgeSteps.depth / 2) - 0.009;
    wall.lineTo(x + bridgeSteps.depth, y);
    wall.lineTo(x, y);
  }
  wall.lineTo(left, -0.009);
  wall.lineTo(left - seat, -0.009);
  const depth = width - 0.085;
  const fill = new T.ExtrudeGeometry(wall, { depth, curveSegments: 20, bevelEnabled: false });
  const deckSurface = shape(parent, fill, '#735955', 0, 0, -depth / 2);
  deckSurface.name = 'deck';
  deckSurface.layers.enable(walkableLayer);
}

export function archBridge(bridge: T.Group, seed: number) {
  const r = brush(seed);
  const pick = (palette: string[]) => palette[Math.floor(r() * palette.length)]!;
  const { place, finish } = masonry(r);
  core(bridge);

  // Each flight uses the same tread edges and height as the pedestrian path.
  for (let i = 0; i < bridgeSteps.count; i++) {
    const x = left + bridgeSteps.depth * i;
    const height = deck(x + bridgeSteps.depth / 2);
    const count = i % 2 ? 4 : 5;
    for (let j = 0; j < count; j++) {
      const top = 0.001 + r() * 0.004;
      place(pick(limestone), (u, v, w) => [
        x + u * bridgeSteps.depth,
        height + top + (v - 1) * (bridgeSteps.rise + 0.02),
        width * 0.88 * ((j + w) / count - 0.5),
      ]);
    }
  }

  // The outer ring projects past the spandrels. Each wedge extends into
  // the barrel so the underside reads as stonework from the banks.
  const ring = new T.EllipseCurve(0, 0, radius, rise, Math.PI, 0, true).getSpacedPoints(23);
  for (let i = 1; i < ring.length; i++) {
    const a = ring[i - 1]!, b = ring[i]!;
    const key = i === ring.length / 2;
    for (let j = 0; j < 5; j++) {
      const outside = j === 0 || j === 4;
      const depth = width + (key ? 0.26 : 0.18);
      const thickness = key ? 0.45 : 0.34 + r() * 0.025;
      const face = key ? '#f8d9a9' : pick(limestone);
      place(outside ? face : pick(['#928078', '#857676', '#837374']), (u, v, w) => {
        const x = lerp(a.x, b.x, u), y = lerp(a.y, b.y, u);
        const offset = v * thickness - (key ? 0.035 : 0);
        return [middle + x * (1 + offset / radius), spring + y * (1 + offset / rise), depth * ((j + w) / 5 - 0.5)];
      });
    }
  }

  const foot = (at: number) => spring + (rise + 0.15) *
    Math.sqrt(Math.max(0, 1 - ((at - middle) / (radius + 0.15)) ** 2));
  for (const side of [-1, 1]) {
    // Fit successive courses to the haunches and leave a projecting coping.
    const base = -9;
    for (let row = base; row <= 2; row++) {
      const cap = row === 2;
      const bottom = row * 0.18 - 0.12;
      const depth = cap ? 0.34 : 0.264 + r() * 0.02;
      for (let x = left; x < right;) {
        const end = right - x < 0.71 ? right : x + 0.35 + r() * 0.235;
        const top = bottom + (cap ? 0.143 + r() * 0.018 : 0.187);
        if (foot(x) < parapet(x) + top || foot(end) < parapet(end) + top) {
          const lip = 0.017 * r();
          // Cut the lowest stones square against the arch so their beds stay below water.
          const from = row === base && x > middle ? Math.max(x, middle + coreRadius) : x;
          const to = row === base && x < middle ? Math.min(end, middle - coreRadius) : end;
          place(pick(cap ? limestone : rubble), (u, v, w) => {
            const joint = lerp(from, to, u);
            const at = joint + (v - 0.5) * 0.023 * Math.sin(18 * joint);
            const high = parapet(at) + top;
            const bed = row === base ? spring : Math.max(foot(at), parapet(at) + bottom - 0.004);
            const low = Math.min(high - 0.005, bed);
            return [at, lerp(low, high, v), side * (width / 2 - 0.09 + lip) + depth * (w - 0.5)];
          });
        }
        x = end;
      }
    }
    for (const x of [left, right]) {
      for (let j = 0; j < 4; j++) {
        const cap = j === 3;
        const d = cap ? 0.449 : 0.382;
        place(pick(cap ? limestone : rubble), (u, v, w) => [
          x + (u - 0.5) * d, -0.25 + j * 0.205 + v * (cap ? 0.105 : 0.205), side * width / 2 + (w - 0.5) * d,
        ]);
      }
    }
  }
  finish(bridge);
  greenery(bridge, r);
}

function greenery(bridge: T.Group, r: () => number) {
  const green = ['#646f26', '#b2b739', '#7c9732', '#4f702a', '#9baf43'];
  for (const side of [-1, 1]) {
    // Traces of moss and blossom collect on the sheltered side of the parapets.
    for (let i = 0; i < 24; i++) {
      const x = lerp(left + 0.28, right - 0.28, r());
      const z = side * (width / 2 - 0.244);
      const moss = shape(bridge, leaf, green[i % green.length]!, x, deck(x) + 0.01, z,
        0.024 + 0.058 * r(), 0.012 + r() * 0.009, 0.013 + r() * 0.024);
      moss.rotation.z = Math.atan((deck(x + 0.05) - deck(x - 0.05)) / 0.1);
      const petal = shape(bridge, leaf, i % 3 ? '#f9a7ae' : '#ffdfc4',
        x, deck(x) + 0.007, z * (0.37 + r() * 0.56), 0.024, 0.004, 0.014);
      petal.rotation.set(0, r() * Math.PI, moss.rotation.z, 'ZXY');
    }
    for (const start of [left + 0.52, middle - 1.55, middle + 1.14, right - 0.68]) {
      const x = start + 0.51 * (r() - 0.5);
      const spread = r() < 0.45 ? 1 : 3;
      for (let stem = -spread; stem <= spread; stem++) {
        const length = Math.round((10 - 2 * Math.abs(stem)) * (0.45 + r() * 0.85));
        const root = x + stem * 0.086;
        for (let i = 0; i < length; i++) {
          const dx = (i % 2 ? -1 : 1) * (0.016 + 0.023 * r());
          const size = 0.058 * (1 - i / length * 0.6) * (0.67 + r() * 0.53);
          const y = parapet(root) + 0.24 - i * 0.042;
          const z = side * (width / 2 + (i < 2 ? 0.092 : 0.062) + r() * 0.019);
          const m = leafBlade(bridge, green[Math.floor(r() * green.length)]!,
            root + dx + Math.sin(0.6 * i) * 0.035, y, z, size * 0.78, size * 1.32, size * 0.44);
          m.rotation.set(r() * 0.64, r() - 0.5, dx * 26);
          if (i < 3 && r() < 0.33)
            shape(bridge, leaf, '#f6c64e', root + dx, y + 0.015, z + side * 0.036, 0.021);
        }
      }
    }
  }
}
