import { type Group, Mesh, type Object3D } from 'three';
import type { HomeStyle } from './architecture.ts';
import { houseNames } from './history.ts';
import { readBuilding } from './interiors.ts';
import { dispose } from './models.ts';
import { streetHouse } from './streetHouse.ts';

export type StreetKit = ReturnType<typeof streetKit>;
export type Facades = (style: HomeStyle) => Object3D;

// A resident and a file can use the same mesh. Replacing a resident, changing a
// street or switching cameras must never retire the other view's GPU buffers.
export function streetKit() {
  const controller = new AbortController();
  let source: Group | undefined;
  let facades: Facades | undefined;
  let pending: Promise<Facades | undefined> | undefined;
  let house: Group | undefined;
  let furnishing: Promise<Group | undefined> | undefined;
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
    return facades;
  }
  function load() {
    if (controller.signal.aborted) return Promise.resolve(undefined);
    return pending ??= read().catch(() => undefined);
  }
  async function readHouse() {
    if (!await load() || controller.signal.aborted) return;
    const model = await readBuilding('house', controller.signal);
    if (!source || controller.signal.aborted || !model.getObjectByName('Study_5_•_Oak')) {
      dispose(model);
      return;
    }
    house = streetHouse(model, source.getObjectByName('library')!);
    share(house, true);
    source.add(house);
    return house;
  }
  return {
    load,
    loadHouse() {
      if (controller.signal.aborted) return Promise.resolve(undefined);
      return furnishing ??= readHouse().catch(() => undefined);
    },
    get house() { return house; },
    get current() { return facades; },
    close() {
      controller.abort();
      if (source) {
        share(source, false);
        dispose(source);
      }
      house = undefined;
      furnishing = undefined;
      source = undefined;
      facades = undefined;
      pending = undefined;
    },
  };
}
