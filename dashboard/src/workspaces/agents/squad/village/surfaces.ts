import * as T from 'three';

export type SurfaceKind = 'plaster' | 'timber' | 'stone' | 'terracotta' | 'fabric' | 'metal' | 'earth';

// A small immutable material library is shared by all districts. Instance colours
// keep the semantic palette; grain does not allocate a material per stone or leaf.
const materials = new Map<SurfaceKind | `recessed:${SurfaceKind}` | `painted:${SurfaceKind}`, T.MeshStandardMaterial>();
const settings: Record<SurfaceKind, { roughness: number; metalness: number; relief: number }> = {
  plaster: { roughness: 0.93, metalness: 0, relief: 0.018 },
  timber: { roughness: 0.76, metalness: 0, relief: 0.023 },
  stone: { roughness: 0.88, metalness: 0, relief: 0.026 },
  terracotta: { roughness: 0.79, metalness: 0, relief: 0.015 },
  fabric: { roughness: 0.98, metalness: 0, relief: 0.009 },
  metal: { roughness: 0.42, metalness: 0.38, relief: 0.004 },
  earth: { roughness: 1, metalness: 0, relief: 0.018 },
};

function grain(kind: SurfaceKind) {
  const side = 128, data = new Uint8Array(side * side * 4);
  let seed = 0x76ba93;
  const noise = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    const u = x / side, v = y / side;
    const fine = (noise() + noise() - 1) * 0.13;
    const broad = Math.sin(u * Math.PI * 8 + Math.sin(v * Math.PI * 4)) * 0.055 +
      Math.sin(u * Math.PI * 2 + Math.cos(v * Math.PI * 6)) * 0.075;
    const pores = noise() < 0.025 ? -0.2 : 0;
    const height = kind === 'timber'
      ? 0.56 + 0.14 * Math.sin(u * Math.PI * 44 + 0.9 * Math.sin(v * Math.PI * 4)) + fine * 0.4
      : kind === 'fabric'
        ? 0.57 + (Math.sin(x * Math.PI / 2) + Math.sin(y * Math.PI / 2)) * 0.07 + fine * 0.3
        : kind === 'metal'
          ? 0.6 + Math.sin(v * Math.PI * 80) * 0.025 + fine * 0.25
          : kind === 'earth'
            ? 0.51 + broad + fine * 1.8 + (noise() < 0.14 ? 0.25 : 0)
          : kind === 'terracotta'
            ? 0.57 + broad + fine * 0.65 + pores * 0.35
            : 0.57 + broad + fine + pores;
    const value = Math.round(T.MathUtils.clamp(height, 0, 1) * 255), at = (y * side + x) * 4;
    data[at] = data[at + 1] = data[at + 2] = value;
    data[at + 3] = 255;
  }
  const texture = new T.DataTexture(data, side, side, T.RGBAFormat);
  texture.name = 'bramblewick-' + kind + '-grain';
  texture.wrapS = texture.wrapT = T.RepeatWrapping;
  texture.magFilter = T.LinearFilter;
  texture.minFilter = T.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

export function surface(kind: SurfaceKind) {
  const prior = materials.get(kind);
  if (prior) return prior;
  const { roughness, metalness, relief } = settings[kind];
  const material = new T.MeshStandardMaterial({ color: 0xffffff, roughness, metalness,
    bumpMap: grain(kind), bumpScale: relief });
  material.name = 'bramblewick-' + kind;
  // The same subtle grain darkens pores without baking a different colour map
  // for each instance. Its normal relief remains ordinary Three.js bump mapping.
  material.onBeforeCompile = shader => {
    shader.fragmentShader = shader.fragmentShader.replace('#include <color_fragment>',
      '#include <color_fragment>\n#ifdef USE_BUMPMAP\n' +
      'diffuseColor.rgb *= 0.80 + 0.35 * texture2D(bumpMap, vBumpMapUv).r;\n#endif');
  };
  material.customProgramCacheKey = () => 'bramblewick-surface-grain-v1';
  materials.set(kind, material);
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
  return material;
}

/** Shared grain for authored vertex paint, still multiplied by each instance's tint. */
export function paintedSurface(kind: SurfaceKind) {
  const key = `painted:${kind}` as const;
  const prior = materials.get(key);
  if (prior) return prior;
  const source = surface(kind), material = source.clone();
  material.name = source.name + '-painted';
  material.vertexColors = true;
  material.onBeforeCompile = source.onBeforeCompile;
  material.customProgramCacheKey = source.customProgramCacheKey;
  materials.set(key, material);
  return material;
}

/** Retexture painted model parts, retaining image labels and luminous accents. */
export function finishSurface(root: T.Object3D, kind: SurfaceKind,
  include: (mesh: T.Mesh<T.BufferGeometry, T.Material>) => boolean = () => true) {
  root.traverse(part => {
    if (!(part instanceof T.Mesh) || Array.isArray(part.material) ||
      part.material instanceof T.MeshBasicMaterial || part.material.transparent ||
      !part.geometry.hasAttribute('uv') ||
      ('vertexColors' in part.material && part.material.vertexColors) ||
      ('map' in part.material && part.material.map) ||
      !(typeof part.userData.tint === 'string' || (part instanceof T.InstancedMesh && part.instanceColor)) ||
      !include(part)) return;
    part.material = surface(kind);
    part.castShadow = part.receiveShadow = true;
  });
}

export function sharedSurface(material: T.Material) {
  return [...materials.values()].includes(material as T.MeshStandardMaterial);
}
