import { Group, Mesh, type Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { dispose } from './models.ts';

const assets = {
  streets: () => new URL('./interiors/streets.glb.gz', import.meta.url),
  workshop: () => new URL('./interiors/workshop.glb.gz', import.meta.url),
  gate: () => new URL('./interiors/gate.glb.gz', import.meta.url),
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

// File studies are fitted to the street. Only the workshop has a separate shell.
export function interiors(parent: Object3D, wake: () => void) {
  const controller = new AbortController();
  const stage = new Group();
  parent.add(stage);
  let workshop: Group | undefined;
  let pending: Promise<Group> | undefined;
  let generation = 0;
  function hide() {
    generation++;
    stage.clear();
  }
  async function load() {
    try {
      const shell = await readBuilding('workshop', controller.signal);
      if (controller.signal.aborted) dispose(shell);
      else workshop = shell;
      return shell;
    } finally {
      pending = undefined;
    }
  }
  return {
    stage,
    hide,
    show(status?: (value: Loading) => void) {
      if (controller.signal.aborted) return;
      const visit = ++generation;
      function publish(shell?: Group) {
        if (visit !== generation) return;
        if (shell) stage.add(shell);
        status?.(shell ? 'ready' : 'unavailable');
        wake();
      }
      if (workshop) return publish(workshop);
      status?.('loading');
      pending ??= load();
      void pending.then(publish, () => publish());
    },
    close() {
      hide();
      controller.abort();
      if (workshop) dispose(workshop);
      workshop = undefined;
      stage.removeFromParent();
    },
  };
}
