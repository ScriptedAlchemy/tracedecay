import { type Group, Mesh, type Object3D } from 'three';
import type { HomeStyle } from './architecture.ts';
import { houseNames } from './history.ts';
import { readBuilding } from './interiors.ts';
import { dispose } from './models.ts';

export type StreetKit = ReturnType<typeof streetKit>;
export type Facades = (style: HomeStyle) => Object3D;

// A resident and a file can use the same mesh. Replacing a resident, changing a
// street or switching cameras must never retire the other view's GPU buffers.
export function streetKit() {
  let wake: (() => void) | undefined;
  const controller = new AbortController();
  let source: Group | undefined;
  let facades: Facades | undefined;
  let pending: Promise<Facades | undefined> | undefined;
  function share(models: Group, shared: boolean) {
    models.traverse(part => {
      if (part instanceof Mesh) {
        part.geometry.userData.shared = shared;
        part.material.userData.shared = shared;
      }
    });
  }
  async function read() {
    const models = await readBuilding('streets', controller.signal);
    if (controller.signal.aborted || Object.keys(houseNames).some(name => !models.getObjectByName(name))) {
      dispose(models);
      return;
    }
    share(models, true);
    source = models;
    facades = style => models.getObjectByName(style)!.clone();
    wake?.();
    return facades;
  }
  return {
    onReady(callback?: () => void) { wake = callback; },
    load() {
      if (controller.signal.aborted) return Promise.resolve(undefined);
      return pending ??= read().catch(() => undefined);
    },
    get current() { return facades; },
    close() {
      wake = undefined;
      controller.abort();
      if (source) {
        share(source, false);
        dispose(source);
      }
      source = undefined;
      facades = undefined;
      pending = undefined;
    },
  };
}
