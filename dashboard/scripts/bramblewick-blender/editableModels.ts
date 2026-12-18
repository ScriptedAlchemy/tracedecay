import type { Object3D } from 'three';

export {
  ball, beam, bevelBox, box, disc, dispose, group, lathe, panel, point, shape, tau, v, walkableLayer, type Paint,
} from '../../src/workspaces/agents/squad/village/models.ts';

export function batch(_root: Object3D) {
  // Runtime batching turns individual meshes into instanced draws and erases their editable pivots.
}
