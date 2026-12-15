import { Group, Mesh, type Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { dispose } from './models.ts';

const assets = {
  streets: () => new URL('./interiors/streets.glb.gz', import.meta.url),
  house: () => new URL('./interiors/house.glb.gz', import.meta.url),
  garden: () => new URL('./interiors/garden.glb.gz', import.meta.url),
  workshop: () => new URL('./interiors/workshop.glb.gz', import.meta.url),
};
type Asset = keyof typeof assets;
export type Loading = 'loading' | 'unavailable' | 'ready';

export async function readBuilding(asset: Asset, signal: AbortSignal) {
  const response = await fetch(assets[asset](), { signal });
  if (!response.ok) throw new Error('Missing building model');
  const packed = await response.arrayBuffer();
  const bytes = new Uint8Array(packed)[0] === 0x1f
    ? await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
    : packed;
  signal.throwIfAborted();
  const { scene } = await new GLTFLoader().parseAsync(bytes, '');
  scene.traverse(node => {
    if (node instanceof Mesh) {
      node.castShadow = true;
      node.receiveShadow = true;
    }
  });
  return scene;
}

export function interiors(parent: Object3D, height: number, wake: () => void) {
  const controller = new AbortController();
  const loaded = new Map<Asset, Group>();
  const pending = new Map<Asset, Promise<Group>>();
  const stage = new Group();
  stage.position.y = height;
  parent.add(stage);
  let generation = 0;
  function hide() {
    generation++;
    stage.clear();
  }
  function model(asset: Asset) {
    let job = pending.get(asset);
    if (!job) {
      job = readBuilding(asset, controller.signal).then(scene => {
        if (controller.signal.aborted) dispose(scene);
        else loaded.set(asset, scene);
        return scene;
      }, error => {
        pending.delete(asset);
        throw error;
      });
      pending.set(asset, job);
    }
    return job;
  }
  return {
    stage,
    hide,
    show(assets: Exclude<Asset, 'streets'>[], status?: (value: Loading) => void) {
      const visit = ++generation;
      // The prior room stays intact while the new GLBs decode. Publish the
      // shell and its working-file overlays together, before the next draw.
      function replace(scenes: Group[]) {
        if (visit !== generation) return;
        stage.clear();
        if (scenes.length) stage.add(...scenes);
        status?.(scenes.length ? 'ready' : 'unavailable');
        wake();
      }
      if (assets.every(asset => loaded.has(asset))) {
        replace(assets.map(asset => loaded.get(asset)!));
        return;
      }
      status?.('loading');
      void Promise.all(assets.map(model)).then(replace, () => replace([]));
    },
    close() {
      hide();
      controller.abort();
      for (const scene of loaded.values()) dispose(scene);
      loaded.clear();
      pending.clear();
      stage.removeFromParent();
    },
  };
}
