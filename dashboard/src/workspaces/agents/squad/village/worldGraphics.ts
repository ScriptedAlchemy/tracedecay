import * as T from 'three';
import type { PublicCoast } from './coastalScene.ts';
import { isMaterialTemplate } from './models.ts';
import type { StreetKit } from './streetKit.ts';

type Renderable = T.Mesh | T.Sprite;
type Resource = T.BufferGeometry | T.Material | T.Texture;
type DrawCopy = { copy: Resource; frame: number; maps?: DrawCopy[] };

// Three attaches a context listener to the identities it draws. Keep the
// authored templates out of that registry and retain copies while parked.
// Animated materials, textures, and buffers belong to their world and draw directly.
class DrawResources {
  private readonly resources = new Map<Resource, DrawCopy>();
  private readonly geometryOwners: (Renderable | undefined)[] = [];
  private readonly geometries: (T.BufferGeometry | undefined)[] = [];
  private readonly materialOwners: (Renderable | undefined)[] = [];
  private readonly materials: (T.Material | T.Material[] | undefined)[] = [];
  private readonly materialLists: T.Material[][] = [];
  private boundLists = 0;
  private boundGeometries = 0;
  private boundMaterials = 0;
  private frame = 0;

  private get(source: Resource): DrawCopy {
    const existing = this.resources.get(source);
    if (existing) {
      if (existing.frame !== this.frame) {
        existing.frame = this.frame;
        if (existing.maps) for (const map of existing.maps) map.frame = this.frame;
      }
      return existing;
    }
    const copy = source.clone();
    const entry: DrawCopy = { copy, frame: this.frame };
    this.resources.set(source, entry);
    if (source instanceof T.Material && copy instanceof T.Material) {
      copy.onBeforeCompile = source.onBeforeCompile;
      copy.customProgramCacheKey = source.customProgramCacheKey;
      copy.onBeforeRender = source.onBeforeRender;
      entry.maps = [];
      for (const [name, texture] of Object.entries(source)) {
        if (!(texture instanceof T.Texture)) continue;
        const map = this.get(texture);
        Reflect.set(copy, name, map.copy);
        entry.maps.push(map);
      }
    }
    return entry;
  }

  private readonly material = (source: T.Material) =>
    isMaterialTemplate(source) ? this.get(source).copy as T.Material : source;

  private readonly bind = (part: T.Object3D) => {
    if (!(part instanceof T.Mesh || part instanceof T.Sprite)) return;
    const geometry = part.geometry;
    // Three gives every Sprite the same quad, even across independent worlds.
    if (part instanceof T.Sprite || geometry.userData.shared === true) {
      this.geometryOwners[this.boundGeometries] = part;
      this.geometries[this.boundGeometries++] = geometry;
      part.geometry = this.get(geometry).copy as T.BufferGeometry;
    }
    const source = part.material;
    if (Array.isArray(source)) {
      if (!source.some(isMaterialTemplate)) return;
      const list = this.materialLists[this.boundLists++] ??= [];
      for (const material of source) list.push(this.material(material));
      part.material = list;
    } else {
      if (!isMaterialTemplate(source)) return;
      part.material = this.get(source).copy as T.Material;
    }
    this.materialOwners[this.boundMaterials] = part;
    this.materials[this.boundMaterials++] = source;
  };

  private readonly releaseUnused = (entry: DrawCopy, source: Resource) => {
    if (entry.frame === this.frame) return;
    entry.copy.dispose();
    this.resources.delete(source);
  };

  render(renderer: T.WebGLRenderer, scene: T.Scene, camera: T.Camera) {
    this.frame++;
    try {
      scene.traverse(this.bind);
      renderer.render(scene, camera);
    } finally {
      for (let i = 0; i < this.boundGeometries; i++) {
        this.geometryOwners[i]!.geometry = this.geometries[i]!;
        this.geometryOwners[i] = this.geometries[i] = undefined;
      }
      for (let i = 0; i < this.boundMaterials; i++) {
        this.materialOwners[i]!.material = this.materials[i]!;
        this.materialOwners[i] = this.materials[i] = undefined;
      }
      while (this.boundLists) this.materialLists[--this.boundLists]!.length = 0;
      this.boundGeometries = this.boundMaterials = 0;
      this.resources.forEach(this.releaseUnused);
    }
  }

  close() {
    for (const entry of this.resources.values()) entry.copy.dispose();
    this.resources.clear();
  }
}

const copies = new WeakMap<T.WebGLRenderer, DrawResources>();

export function renderWorld(renderer: T.WebGLRenderer, scene: T.Scene, camera: T.Camera) {
  let resources = copies.get(renderer);
  if (!resources) {
    resources = new DrawResources();
    copies.set(renderer, resources);
  }
  resources.render(renderer, scene, camera);
}

export type WorldGraphics = {
  renderer: T.WebGLRenderer;
  kit: StreetKit;
  coast?: PublicCoast | undefined;
};

export function closeGraphics({ renderer, kit, coast }: WorldGraphics) {
  coast?.dispose();
  kit.close();
  copies.get(renderer)?.close();
  copies.delete(renderer);
  renderer.dispose();
  renderer.forceContextLoss();
}
