import { MathUtils, PerspectiveCamera, Vector3, type Object3D } from 'three';
import type { InteriorView } from './program.ts';

// Shared by the gallery baked into each street shell and its dynamic benches.
// Each workshop occupies the cellar below the same foundation. The maximum
// shell height is 3.516 and even the lowest plot has 1.69 of terrain depth.
/** How far the traveller has walked in. A board is read from the door. */
export const pace = (view: InteriorView) => 'definition' in view ? view.distance : 1;
/** A pinned change hangs in the same room as a function's workshop. */
export const indoors = (view: InteriorView) => 'definition' in view || ('file' in view && !!view.board);

export function fitRoom(root: Object3D, file: boolean) {
  root.position.set(0, file ? 0 : -1.57, file ? .99 : -.12);
  root.scale.setScalar(file ? .459 : .215);
  root.updateWorldMatrix(true, false);
}

export function frameRoom(camera: PerspectiveCamera, view: InteriorView, root: Object3D, width: number, height: number) {
  const stacked = width <= 750;
  const local = (x: number, y: number, z: number) => root.localToWorld(new Vector3(x, y, z));
  if (!indoors(view)) {
    // Stay in the lane, facing the same frontage from either side. Allow room
    // below for touch controls and to the right for the desktop directory.
    const panel = stacked ? 0 : Math.min(width * .34, 400) + width * .015;
    const available = width - panel;
    const span = Math.max(4.05 / (stacked ? .46 : .96), 4.66 * height / available);
    camera.fov = MathUtils.radToDeg(2 * Math.atan(span / 6.4));
    camera.position.copy(local(.14, 3.35, 8.05));
    camera.lookAt(local(0, 2.85, .86));
    camera.setViewOffset(width, height, panel / 2, stacked ? height * .20 : 0, width, height);
  } else {
    camera.position.copy(local(0, 1.76, 5.55 - pace(view)));
    camera.lookAt(local(0, 1.05, -1.5));
    camera.fov = width / height < .8 ? 78 : 54;
    camera.setViewOffset(width, height, stacked ? 0 : Math.min(width * .16, 204),
      stacked ? height * .18 : 0, width, height);
  }
  camera.updateMatrixWorld();
}
