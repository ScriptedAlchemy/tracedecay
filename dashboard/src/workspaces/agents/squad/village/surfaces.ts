import * as T from 'three';

export type SurfaceKind = 'plaster' | 'timber' | 'stone' | 'terracotta' | 'fabric' | 'metal' | 'earth' |
  'leather' | 'fur' | 'foliage' | 'paper';

// The same authored surface is reused by instances and vertex-painted meshes.
// Variation multiplies their semantic colour; it never bakes a role or work
// state into the material. All maps are periodic and need no network load.
const materials = new Map<string, T.MeshStandardMaterial>();
const shared = new Set<T.Material>();
const textures = new Map<SurfaceKind, { map: T.DataTexture; bumpMap: T.DataTexture; roughnessMap: T.DataTexture }>();
const settings: Record<SurfaceKind, { roughness: number; metalness: number; relief: number }> = {
  plaster: { roughness: 0.97, metalness: 0, relief: 0.013 },
  timber: { roughness: 0.85, metalness: 0, relief: 0.021 },
  stone: { roughness: 0.97, metalness: 0, relief: 0.025 },
  terracotta: { roughness: 0.88, metalness: 0, relief: 0.014 },
  fabric: { roughness: 1, metalness: 0, relief: 0.005 },
  metal: { roughness: 0.43, metalness: 0.72, relief: 0.002 },
  earth: { roughness: 1, metalness: 0, relief: 0.021 },
  leather: { roughness: 0.9, metalness: 0, relief: 0.011 },
  fur: { roughness: 1, metalness: 0, relief: 0.009 },
  foliage: { roughness: 0.8, metalness: 0, relief: 0.008 },
  paper: { roughness: 1, metalness: 0, relief: 0.004 },
};
const side = 256, tau = Math.PI * 2;

function noise(x: number, y: number, period: number) {
  x = (x % period + period) % period;
  y = (y % period + period) % period;
  let value = Math.imul(x + 19, 374761393) ^ Math.imul(y + 47, 668265263);
  value = Math.imul(value ^ (value >>> 13), 1274126177);
  return ((value ^ (value >>> 16)) >>> 0) / 4294967296;
}

function field(u: number, v: number, period: number) {
  const x = u * period, y = v * period, ix = Math.floor(x), iy = Math.floor(y);
  const smooth = (n: number) => n * n * (3 - 2 * n);
  const a = smooth(x - ix), b = smooth(y - iy);
  return T.MathUtils.lerp(
    T.MathUtils.lerp(noise(ix, iy, period), noise(ix + 1, iy, period), a),
    T.MathUtils.lerp(noise(ix, iy + 1, period), noise(ix + 1, iy + 1, period), a), b);
}

function texture(data: Uint8Array, name: string, colour = false) {
  const map = new T.DataTexture(data, side, side, T.RGBAFormat);
  map.name = name;
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.magFilter = T.LinearFilter;
  map.minFilter = T.LinearMipmapLinearFilter;
  map.generateMipmaps = true;
  map.anisotropy = 4;
  if (colour) map.colorSpace = T.LinearSRGBColorSpace;
  map.needsUpdate = true;
  return map;
}

function surfaceMaps(kind: SurfaceKind) {
  const prior = textures.get(kind);
  if (prior) return prior;
  const colour = new Uint8Array(side * side * 4);
  const relief = new Uint8Array(side * side * 4);
  const rough = new Uint8Array(side * side * 4);
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    const u = x / side, v = y / side;
    const broad = field(u, v, 4), grain = field(u, v, 24), fine = noise(x, y, side);
    let height = 0.44 + broad * 0.17 + grain * 0.09 + (fine - 0.5) * 0.07;
    switch (kind) {
      case 'timber': {
        const wander = Math.sin(v * tau * 2) * 0.55 + Math.sin(v * tau * 5) * 0.13;
        const rings = Math.sin(u * tau * 21 + wander + broad * 1.2);
        const fibres = Math.sin(u * tau * 83 + Math.sin(v * tau * 3)) * 0.025;
        height = 0.52 + rings * 0.11 + fibres + (fine - 0.5) * 0.035;
        break;
      }
      case 'fabric': {
        const warp = Math.cos(u * tau * 32), weft = Math.cos(v * tau * 32);
        const over = Math.sin(u * tau * 16) * Math.sin(v * tau * 16);
        height = 0.52 + (warp * (1 + over * 0.35) + weft * (1 - over * 0.35)) * 0.047;
        height += (fine - 0.5) * 0.022;
        break;
      }
      case 'metal':
        height = 0.55 + Math.sin(v * tau * 96) * 0.012 + (fine - 0.5) * 0.025;
        break;
      case 'earth':
        height = 0.36 + broad * 0.18 + grain * 0.28 + (fine - 0.5) * 0.16;
        break;
      case 'terracotta':
        height = 0.46 + broad * 0.15 + grain * 0.055 + (fine - 0.5) * 0.055;
        break;
      case 'leather': {
        const pebble = Math.sin(u * tau * 36 + grain * 1.7) * Math.sin(v * tau * 36 + broad * 1.2);
        height = 0.48 + Math.sqrt(Math.abs(pebble)) * 0.15 + (fine - 0.5) * 0.025;
        break;
      }
      case 'fur':
        height = 0.54 + Math.sin(u * tau * 78 + Math.sin(v * tau * 4) * 1.6) * 0.065;
        height += Math.sin(v * tau * 22 + u * tau * 6) * 0.018 + (fine - 0.5) * 0.03;
        break;
      case 'foliage': {
        const rib = Math.abs(u - 0.5);
        const veins = Math.max(0, Math.cos((v * 10 + rib * 5) * tau)) ** 12;
        height = 0.49 + Math.exp(-rib * 100) * 0.19 + veins * (0.5 - rib) * 0.11 + (fine - 0.5) * 0.018;
        break;
      }
      case 'paper':
        height = 0.52 + grain * 0.06 + (fine - 0.5) * 0.055;
        break;
      case 'stone':
        height += (grain < 0.22 ? -0.08 : 0) + (fine < 0.035 ? -0.08 : 0);
        break;
      case 'plaster':
        height += (fine < 0.025 ? -0.07 : 0);
        break;
    }
    const at = (y * side + x) * 4;
    const tone = kind === 'paper' ? 0.965 + grain * 0.03 :
      kind === 'metal' ? 0.96 + grain * 0.035 : 0.91 + (height - 0.4) * 0.24;
    const value = Math.round(T.MathUtils.clamp(height, 0, 1) * 255);
    const tint = Math.round(T.MathUtils.clamp(tone, 0, 1) * 255);
    // Smooth crests catch highlights; pores, grain and fibres remain matte.
    const finish = Math.round(T.MathUtils.clamp(0.81 + (1 - height) * 0.2 + (fine - 0.5) * 0.07, 0, 1) * 255);
    for (let c = 0; c < 3; c++) {
      colour[at + c] = tint;
      relief[at + c] = value;
      rough[at + c] = finish;
    }
    colour[at + 3] = relief[at + 3] = rough[at + 3] = 255;
  }
  const maps = {
    map: texture(colour, 'bramblewick-' + kind + '-colour', true),
    bumpMap: texture(relief, 'bramblewick-' + kind + '-relief'),
    roughnessMap: texture(rough, 'bramblewick-' + kind + '-roughness'),
  };
  textures.set(kind, maps);
  return maps;
}

export function surface(kind: SurfaceKind, vertexColors = false) {
  const key = kind + (vertexColors ? '-painted' : '');
  const prior = materials.get(key);
  if (prior) return prior;
  const { roughness, metalness, relief } = settings[kind];
  const material = new T.MeshStandardMaterial({ color: 0xffffff, roughness, metalness,
    vertexColors, ...surfaceMaps(kind), bumpScale: relief });
  material.name = 'bramblewick-' + key;
  materials.set(key, material);
  shared.add(material);
  return material;
}

/** Keep flush grout behind its paving in the depth buffer, without moving the walk surface. */
export function recessedSurface(kind: SurfaceKind) {
  const key = `recessed:${kind}` as const;
  const prior = materials.get(key);
  if (prior) return prior;
  const source = surface(kind), material = source.clone();
  material.name = source.name + '-recessed';
  material.onBeforeCompile = source.onBeforeCompile;
  material.customProgramCacheKey = source.customProgramCacheKey;
  material.polygonOffset = true;
  material.polygonOffsetFactor = 1;
  material.polygonOffsetUnits = 1;
  materials.set(key, material);
  shared.add(material);
  return material;
}

/** Retexture model parts while retaining their colours, image labels and light. */
export function finishSurface(root: T.Object3D, kind: SurfaceKind,
  include: (mesh: T.Mesh<T.BufferGeometry, T.Material>) => boolean = () => true) {
  root.traverse(part => {
    if (!(part instanceof T.Mesh) || Array.isArray(part.material) ||
      part.material instanceof T.MeshBasicMaterial || part.material.transparent ||
      !part.geometry.hasAttribute('uv') ||
      // Only the default painted plaster needs a finish. Preserve authored terrain.
      (part.material.vertexColors && part.material !== surface('plaster', true)) ||
      ('map' in part.material && part.material.map && !sharedSurface(part.material)) ||
      !(typeof part.userData.tint === 'string' || (part instanceof T.InstancedMesh && part.instanceColor)) ||
      !include(part)) return;
    part.material = surface(kind, part.geometry.hasAttribute('color'));
    part.castShadow = part.receiveShadow = true;
  });
}

export function sharedSurface(material: T.Material) {
  return shared.has(material);
}
