import type { FieldScene, SceneBody } from '../../viz/graph/fieldRenderers/scene';
import type { Atlas, Seat } from './opticalLayout';

// Place the connected components from the centre out. Prefer the free socket
// closest to confirmed neighbours. Only the returned edges become visible wires.
export function symbolOrbits(
  scene: FieldScene, bodies: readonly SceneBody[], width: number, height: number,
): Atlas {
  const shells = Math.ceil((Math.sqrt(bodies.length) - 1) / 2);
  const stretch = Math.min(2, Math.max(.55, width / height));
  const dx = Math.sqrt(stretch), dy = 1 / dx;
  const x = shells * dx, y = shells * dy;
  const columns = 2 * x + 1, rows = 2 * y + 1;
  const close = Math.min(width, height);
  const fit = Math.min(width / (columns + .2), height / (rows + .2));
  const seats = new Map<string, Seat>();
  const max = bodies.reduce((value, body) => Math.max(value, body.mass ?? 0), 1);
  let i = 0;
  for (let ring = 0; ring <= shells; ring++) {
    const count = Math.min(bodies.length - i, Math.max(1, ring * 8));
    const places = Array.from({ length: count }, (_, j) => {
      const a = j * Math.PI * 2 / count + ring * 0.63;
      return { x: x + Math.cos(a) * ring * dx, y: y + Math.sin(a) * ring * dy };
    });
    for (let j = 0; j < count; j++) {
      const body = bodies[i++]!;
      const adjacent = scene.neighbors.get(body.id) ?? [];
      let best = 0, distance = Infinity;
      for (const [k, p] of places.entries()) {
        let cost = 0;
        for (const id of adjacent) {
          const other = seats.get(id);
          if (other) cost += (p.x - other.x) ** 2 + (p.y - other.y) ** 2;
        }
        if (cost < distance) {
          distance = cost;
          best = k;
        }
      }
      const radius = .13 + .30 * Math.sqrt((body.mass ?? 0) / max);
      seats.set(body.id, { ...places[best]!, body, radius });
      places.splice(best, 1);
    }
  }
  return { seats, columns, rows, fit, close, opening: { x, y, scale: fit } };
}
