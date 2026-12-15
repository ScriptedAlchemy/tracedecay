import { symbolOrbits } from './symbolOrbits';
import type { FieldScene, SceneBody } from '../../viz/graph/fieldRenderers/scene.ts';

interface Position { x: number; y: number }
export interface Seat extends Position { body: SceneBody; radius: number }
export interface Camera extends Position { scale: number }

export interface Atlas {
  seats: Map<string, Seat>;
  columns: number;
  rows: number;
  fit: number;
  close: number;
  opening: Camera;
}

export function orderedBodies(scene: FieldScene): SceneBody[] {
  const bodies = scene.bodies.filter((body) => body.role === 'body');
  if (scene.columns) {
    return bodies.sort((a, b) => Math.round(a.x) - Math.round(b.x) || b.y - a.y || a.id.localeCompare(b.id));
  }
  // Keep each connected component together, starting with its busiest symbol.
  const remaining = new Map(bodies.sort((a, b) => (b.mass ?? -1) - (a.mass ?? -1) || a.id.localeCompare(b.id))
    .map((body) => [body.id, body]));
  const ordered: SceneBody[] = [];
  for (const first of remaining.values()) {
    remaining.delete(first.id);
    const queue = [first];
    for (const body of queue) {
      ordered.push(body);
      for (const id of scene.neighbors.get(body.id) ?? []) {
        const adjacent = remaining.get(id);
        if (adjacent) {
          remaining.delete(id);
          queue.push(adjacent);
        }
      }
    }
  }
  return ordered;
}

// One unit is the pitch of two lens mounts. Framing and picking use these
// same addresses at every zoom. Camera movement never feeds back into packing.
export function arrangeAtlas(
  scene: FieldScene, bodies: readonly SceneBody[], width: number, height: number,
): Atlas {
  if (!scene.columns && bodies.length > 1) return symbolOrbits(scene, bodies, width, height);
  const count = bodies.length;
  const aspect = width / Math.max(height, 1);
  const columns = count <= 3 && aspect < 0.84
    ? 1 : Math.max(1, Math.min(count, Math.ceil(Math.sqrt(count * aspect))));
  const rows = Math.max(1, Math.ceil(count / columns));
  const fit = Math.min(width / (columns + 0.08), height / (rows + (count === 1 ? 0.08 : 0.22)));
  const close = Math.min(width, height);
  const seats = new Map<string, Seat>();
  const ceiling = bodies.reduce((max, body) => Math.max(max, body.mass ?? 0), 1);
  bodies.forEach((body, index) => {
    const row = Math.floor(index / columns);
    const col = index % columns;
    const rowSize = Math.min(columns, count - row * columns);
    const x = col + (columns - rowSize) / 2;
    // Raise the far edge slightly, keeping nameplates clear of the next row.
    const lift = rows === 1 && columns > 1 ? Math.min(0.16, Math.max(0, height / fit - 1)) : 0.045;
    const y = row + lift * (0.5 - x / Math.max(columns - 1, 1));
    const fraction = Math.sqrt((body.mass ?? 0) / ceiling);
    seats.set(body.id, { body, x, y: columns === 1 ? row : y, radius: 0.235 + 0.16 * fraction });
  });

  // A shared git directory gets exactly one socket, above its first pair
  // of checkouts. Never connect projects on proximity or label alone.
  for (const body of scene.bodies) {
    if (body.role !== 'hub') continue;
    const members = (scene.neighbors.get(body.id) ?? []).map((id) => seats.get(id))
      .filter((seat): seat is Seat => !!seat).sort((a, b) => a.y - b.y);
    const [first, second] = members;
    if (!first || !second) continue;
    const sideBySide = second.y - first.y < 0.5;
    seats.set(body.id, {
      body, radius: 0.06,
      x: sideBySide ? (first.x + second.x) / 2 : first.x - 0.42,
      y: sideBySide ? first.y - 0.17 : first.y + 0.38,
    });
  }

  // Dense registries open at a readable working distance. Fit is deliberately
  // available even when individual labels would collapse below reading size.
  const pitch = Math.min(width / Math.max(1, Math.round(width / 215)),
    height / Math.max(1, Math.round(height / 215)));
  const scale = count <= 4 ? fit : Math.max(fit, Math.min(pitch, close, width / Math.min(columns, 2)));
  const opening = {
    scale,
    x: Math.min((columns - 1) / 2, Math.max(0, width / scale / 2 - 0.5)),
    y: Math.min((rows - 1) / 2, Math.max(0, height / scale / 2 - 0.5)),
  };
  return { seats, columns, rows, fit, close, opening };
}

export function frameSeats(atlas: Atlas, focus: ReadonlySet<string> | null, width: number, height: number): Camera {
  const selected = focus && [...focus].map((id) => atlas.seats.get(id))
    .filter((seat): seat is Seat => seat?.body.role === 'body');
  if (!selected?.length) return atlas.opening;
  const xs = selected.map((seat) => seat.x);
  const ys = selected.map((seat) => seat.y);
  const left = Math.min(...xs), right = Math.max(...xs);
  const top = Math.min(...ys), bottom = Math.max(...ys);
  return {
    x: (left + right) / 2,
    y: (top + bottom) / 2,
    scale: Math.min(width / (right - left + 1.05), height / (bottom - top + 1.08)),
  };
}
