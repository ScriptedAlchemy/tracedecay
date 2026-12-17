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
  const controller = new AbortController();
  let source: Group | undefined;
  let facades: Facades | undefined;
  let pending: Promise<Facades | undefined> | undefined;
  function share(models: Group, shared: 'world' | false) {
    models.traverse(part => {
      if (part instanceof Mesh) {
        part.geometry.userData.shared = shared;
        part.material.userData.shared = shared;
      }
    });
  }
  async function read() {
    const models = await readBuilding('streets', controller.signal);
    const missing = Object.keys(houseNames).some(name => !models.getObjectByName(name)?.getObjectByName(name + '_studies'));
    if (controller.signal.aborted || missing) {
      dispose(models);
      return;
    }
    share(models, 'world');
    source = models;
    facades = style => models.getObjectByName(style)!.clone();
    return facades;
  }
  return {
    load() {
      if (controller.signal.aborted) return Promise.resolve(undefined);
      return pending ??= read().catch(() => undefined);
    },
    get current() { return facades; },
    close() {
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
