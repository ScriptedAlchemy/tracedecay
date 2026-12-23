import { doorstep } from './streetDistance.ts';

type View = { x: number; y: number; z: number; angle: number; pitch: number; fov: number };

// The outer edge of a gate's notice, in the lot's own metres. `townGate.ts` hangs it.
const reach = 2.46, height = 1.72, front = doorstep.landing + doorstep.threshold - 1;

/** Keep both notices of a gate on screen, however narrow the panel, and the name below the controls of a short one. */
export function townView(view: View, site: { x: number; y: number; z: number; side: number }, aspect: number): View {
  // A short panel has no room above the name, so the lens looks up and the gate hangs lower.
  const short = Math.min(1, Math.max(0, (aspect - .63) / .06)) * Math.min(1, Math.max(0, (1.1 - aspect) / .2));
  // A phone on its side has its dock across the walker's feet, so the lens steps out and looks down.
  const flat = Math.min(1, Math.max(0, (aspect - 2) / .3));
  const pitch = view.pitch + .15 * short - .05 * flat;
  const dz = site.z + site.side * front - view.z, dy = site.y + height - view.y;
  const wide = Math.max(...[-reach, reach].map(x => {
    const dx = site.x + x - view.x;
    const depth = (dx * Math.sin(view.angle) - dz * Math.cos(view.angle)) * Math.cos(pitch) + dy * Math.sin(pitch);
    return Math.abs(dx * Math.cos(view.angle) + dz * Math.sin(view.angle)) / Math.max(.5, depth);
  }));
  // Leave a margin of a twentieth of the width.
  const fov = 2 * Math.atan(wide / .95 / aspect) * 180 / Math.PI;
  return { ...view, pitch, fov: Math.min(112, Math.max(view.fov + 9 * flat, fov)) };
}
