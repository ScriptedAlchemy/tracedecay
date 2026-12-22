import { type Group, Mesh, type Object3D, Raycaster, Vector3 } from 'three';
import type { HomeStyle } from './architecture.ts';
import { houseNames } from './history.ts';
import { readBuilding } from './interiors.ts';
import { dispose } from './models.ts';
import { doorstep } from './streetDistance.ts';
import { gateParts, type GateParts } from './townGate.ts';

export type StreetKit = ReturnType<typeof streetKit>;
export type Facades = (style: HomeStyle) => Object3D;

// A resident and a file can use the same mesh. Replacing a resident, changing a
// street or switching cameras must never retire the other view's GPU buffers.
export function streetKit() {
  const controller = new AbortController();
  let source: Group | undefined;
  let facades: Facades | undefined;
  let pending: Promise<Facades | undefined> | undefined;
  let gate: Group | undefined;
  let raising: Promise<GateParts | undefined> | undefined;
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
    models.updateMatrixWorld(true);
    const probe = new Raycaster(new Vector3(0, .012, 4), new Vector3(0, 0, -1));
    for (const name of Object.keys(houseNames)) {
      const shell = models.getObjectByName(name);
      const studies = shell?.getObjectByName(name + '_studies');
      const step = studies && probe.intersectObject(studies)[0];
      if (controller.signal.aborted || !shell || !step) {
        dispose(models);
        return;
      }
      shell.position.z += doorstep.threshold - step.point.z;
    }
    share(models, 'world');
    source = models;
    facades = style => models.getObjectByName(style)!.clone();
    return facades;
  }
  async function readGate() {
    const model = await readBuilding('gate', controller.signal);
    const parts = gateParts(model);
    if (controller.signal.aborted || !parts) {
      dispose(model);
      return;
    }
    share(model, 'world');
    gate = model;
    return parts;
  }
  return {
    /** Town gates load only once a project's lot comes near. */
    gate() {
      if (controller.signal.aborted) return Promise.resolve(undefined);
      return raising ??= readGate().catch(() => undefined);
    },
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
      if (gate) {
        share(gate, false);
        dispose(gate);
      }
      gate = undefined;
      raising = undefined;
      source = undefined;
      facades = undefined;
      pending = undefined;
    },
  };
}
