import { MathUtils, PerspectiveCamera, Vector3, type Object3D } from 'three';
import type { InteriorView } from './program.ts';

// Shared by the gallery baked into each street shell and its dynamic benches.
// Each workshop occupies the cellar below the same foundation. The maximum
// shell height is 3.516 and even the lowest plot has 1.69 of terrain depth.
/** How far the traveller has walked in. A board is read from the door. */
export const pace = (view: InteriorView) => 'definition' in view ? view.distance : 1;
/** A pinned change hangs in the same room as a function's workshop. */
export const indoors = (view: InteriorView) => 'definition' in view || ('file' in view && !!view.board);

/**
 * Where proven editors stand in a function's workshop, in room coordinates. The first is beside the bench.
 * The others stay in front of the side benches however far the traveller walks in, and clear of the selected one.
 */
export const benchSpots = (view: InteriorView) => [
  { x: .86, z: 1.75 - pace(view), turn: -.55 },
  { x: 1.42, z: Math.max(1.3 - pace(view), -.75), turn: -.55 },
  { x: -1.75, z: Math.max(1.2 - pace(view), -.75), turn: .55 },
];

/**
 * Gives each proven editor in a workshop a spot of its own. Whoever has one keeps it while others come and go. A
 * newcomer takes the first spot whose last holder is away, so an editor who is away only briefly finds its own again.
 */
export function takeSpots(held: (string | undefined)[], ids: readonly string[], count: number) {
  const here = new Set<string | undefined>(ids);
  for (const id of ids) {
    if (held.includes(id)) continue;
    for (let i = 0; i < count; i++) {
      if (here.has(held[i])) continue;
      held[i] = id;
      break;
    }
  }
}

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
