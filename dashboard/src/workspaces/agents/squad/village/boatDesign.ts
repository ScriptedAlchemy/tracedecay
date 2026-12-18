import type { Group, Vector3 } from 'three';
import { BoatSurface, painted } from './boatTimbers.ts';
import { shape, v } from './models.ts';

export type DeckPlan = (boat: Group, accent: string, furled: boolean) => Vector3;

export function sail(boat: Group, topLeft: Vector3, topRight: Vector3, bottomLeft: Vector3,
  bottomRight: Vector3, billow: Vector3, trim: string) {
  const skin = new BoatSurface();
  const at = (u: number, t: number) => topLeft.clone().lerp(topRight, u)
    .lerp(bottomLeft.clone().lerp(bottomRight, u), t)
    .addScaledVector(billow, Math.sin(u * Math.PI) * Math.sin(t * Math.PI));
  const normal = v().subVectors(topRight, bottomLeft).cross(v().subVectors(bottomRight, topLeft)).normalize();
  for (const side of [-1, 1]) {
    const ink = [trim, '#fff0cc', '#ffdfac', '#ffedc7', '#fff1d6', trim];
    const panels = [0, 0.036, 0.267, 0.5, 0.733, 0.964, 1];
    ink.forEach((tone, i) => {
      const a = panels[i]!, b = panels[i + 1]!;
      skin.grid(tone, i === 0 || i === 5 ? 1 : 3, 8, (u, t) =>
        at(a + u * (b - a), t).addScaledVector(normal, 0.003 * side), side < 0);
    });
  }
  shape(boat, skin.finish(), painted, 0, 0, 0).name = 'sail';
}
