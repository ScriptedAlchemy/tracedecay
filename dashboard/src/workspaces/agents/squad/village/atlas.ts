import * as T from 'three';
import { crossing, island, streets, shoreline, terrain } from './atlasTerrain.ts';
import { batch, group, panel, v } from './models.ts';
import { brush, paper } from './paint.ts';
import { region } from './region.ts';
import { walkingObstacles, type GroundFace } from './walking.ts';

type Island = ReturnType<typeof island>;

export function sea(root: T.Group, seed: number, size: number, islands: Island[], land: ReturnType<typeof region>) {
  const resolution = 768;
  const { c, dab, wash, finish } = paper(resolution, resolution, seed);
  const random = brush(seed);
  c.fillStyle = wash([land.water[2]!, land.water[1]!, land.water[2]!]);
  c.fillRect(0, 0, resolution, resolution);
  c.translate(resolution / 2, resolution / 2);
  c.scale(resolution / size, resolution / size);
  // Wide bands of current break up the open channel. Glints gather in small parallel runs.
  for (let i = 0; i < 95; i++) {
    dab(i % 3 ? '#79cabe16' : '#153e6819', (random() - 0.5) * size, (random() - 0.5) * size,
      size * (0.015 + 0.075 * random()), size * (0.004 + random() * 0.019), -0.11);
  }
  for (const { center, outline } of islands) {
    const r = Math.max(...outline.map((p) => Math.abs(p.x)));
    dab('#194e6426', center.x + 0.025, center.z - 0.026, r * 1.29, r * 1.12, -0.18);
  }
  for (let i = 0; i < 700; i++) {
    const x = (random() - 0.5) * size, z = (random() - 0.5) * size;
    const length = size * (0.0015 + random() * 0.004);
    dab('#c5f1d642', x, z, length, size * 0.00066, -0.08);
    if (i % 3 === 0) dab('#a2decf38', x + length, z + size * 0.0027, length * 0.55, size * 0.00055, -0.08);
  }
  panel(root, new T.MeshBasicMaterial({ map: finish(9) }), 0, -0.001, 0, size, size).rotation.x = -Math.PI / 2;
}

// Minimum-length connections span just the occupied islands, including sparse folder maps.
function bridges(root: T.Group, islands: Island[]) {
  const roads: [Island, Island][] = [];
  const ground: GroundFace[] = [];
  const pending = islands.slice(1).map((site) => ({ site, near: islands[0]!, distance: Infinity }));
  let last = islands[0];
  while (last && pending.length) {
    let closest = 0;
    for (const [index, edge] of pending.entries()) {
      const distance = last.center.distanceToSquared(edge.site.center);
      if (distance < edge.distance) {
        edge.near = last;
        edge.distance = distance;
      }
      if (edge.distance < pending[closest]!.distance) closest = index;
    }
    const [edge] = pending.splice(closest, 1);
    ground.push(...crossing(root, edge!.near, edge!.site).ground);
    roads.push([edge!.near, edge!.site]);
    last = edge!.site;
  }
  return { roads, ground };
}

export function atlas(count: number, seed: number, middle: T.Vector3, width: number, depth: number,
  filesBySlot?: readonly number[]) {
  const surface = new T.Group();
  const random = brush(seed);
  const land = region(seed);
  const targetRows = Math.max(1, Math.min(count, Math.round(Math.sqrt(count * depth / width))));
  const columns = Math.max(1, Math.ceil(count / targetRows));
  const rows = Math.max(1, Math.ceil(count / columns));
  const dx = width * 0.86 / columns, dz = depth * (columns === 2 && rows >= 3 ? 0.9 : 0.8) / rows;
  const step = Math.min(dx, dz);
  surface.position.copy(middle);
  surface.scale.setScalar(step);
  const centers = Array.from({ length: count }, (_, i) => {
    const row = Math.floor(i / columns), col = i % columns;
    const rowLength = Math.min(columns, count - row * columns);
    const stagger = columns > 1 ? (row % 2 ? 0.08 : -0.08) : 0;
    const x = (col - (rowLength - 1) / 2 + stagger + (random() - 0.5) * 0.075) * dx;
    const z = (row - (rows - 1) / 2 + Math.sin(col * 2 + row) * 0.044 + (random() - 0.5) * 0.055) * dz;
    return v(x / step, 0, z / step);
  }).sort((a, b) => a.lengthSq() - b.lengthSq());
  const positions: T.Vector3[] = [];
  const islands: Island[] = [];
  const slots = new Map<Island, number>();
  const props = group(surface);
  for (const [slot, center] of centers.entries()) {
    const at = center.clone().multiplyScalar(step).add(middle);
    positions.push(at);
    const files = filesBySlot?.[slot] ?? 0;
    if (filesBySlot && files <= 0) continue;
    const local = brush(seed ^ Math.imul(slot + 1, 0x85ebca6b));
    const mass = filesBySlot ? Math.min(1, Math.log2(1 + files) / 13) : 0.48 + local() * 0.22;
    const site = island(center, mass, local);
    islands.push(site);
    slots.set(site, slot);
    at.y += site.height * step;
  }
  sea(surface, seed, 2.65 * Math.max(width, depth) / step, islands, land);
  if (islands.length) surface.add(terrain(islands, land));
  const connections = bridges(props, islands);
  const roads = connections.roads.map(([a, b]) => [slots.get(a)!, slots.get(b)!] as const);
  const ground: GroundFace[] = [...connections.ground];
  for (const { center, height, outline } of islands) {
    const cap = v(center.x, height, center.z);
    outline.forEach((p, i) => ground.push([cap,
      v(center.x + p.x, height, center.z + p.z),
      v(center.x + outline[(i + 1) % outline.length]!.x, height, center.z + outline[(i + 1) % outline.length]!.z),
    ]));
  }
  for (const site of islands) {
    streets(props, site);
    shoreline(props, site, brush(seed ^ Math.floor(site.phase * 1e6)), land);
  }
  const obstacles = walkingObstacles(props);
  batch(props);
  const world = (p: { x: number; y: number; z: number }) => v(p.x, p.y, p.z).multiplyScalar(step).add(middle);
  return { surface, positions, roads, scale: step / 14.4, obstacles,
    ground: ground.map(([a, b, c]): GroundFace => [world(a), world(b), world(c)]),
  };
}
