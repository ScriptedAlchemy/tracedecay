import * as T from 'three';
import { routedCrossing, island, streets, shoreline, terrain } from './atlasTerrain.ts';
import { batch, group, panel, v } from './models.ts';
import { brush, paper } from './paint.ts';
import { region } from './region.ts';
import { walkingObstacles, type GroundFace } from './walking.ts';
import type { LandFact, RoadGrade } from './worldmap.ts';
import { routeRoad, type RoadCorridor } from './roadRouting.ts';

type Island = ReturnType<typeof island>;

function waterRelief(seed: number) {
  const side = 128, data = new Uint8Array(side * side * 4);
  const phase = (seed % 1021) / 1021 * Math.PI * 2;
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    const u = x / side * Math.PI * 2, w = y / side * Math.PI * 2;
    const along = Math.cos(u * 7 + w * 3 + phase) * 0.32 + Math.cos(u * 13 - w * 2) * 0.12;
    const across = Math.cos(w * 17 + u * 2 + phase) * 0.19 + Math.cos(w * 31 - u * 3) * 0.065;
    const normal = v(-along, -across, 1).normalize();
    const at = (y * side + x) * 4;
    data[at] = Math.round((normal.x * 0.5 + 0.5) * 255);
    data[at + 1] = Math.round((normal.y * 0.5 + 0.5) * 255);
    data[at + 2] = Math.round((normal.z * 0.5 + 0.5) * 255);
    data[at + 3] = 255;
  }
  const texture = new T.DataTexture(data, side, side);
  texture.name = 'still-river-ripples';
  texture.wrapS = texture.wrapT = T.RepeatWrapping;
  texture.repeat.set(7, 7);
  texture.generateMipmaps = true;
  texture.minFilter = T.LinearMipmapLinearFilter;
  texture.magFilter = T.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

export function sea(root: T.Group, seed: number, size: number, islands: Island[], land: ReturnType<typeof region>) {
  const resolution = 768;
  const { c, dab, wash, finish } = paper(resolution, resolution, seed);
  const random = brush(seed);
  const channel = new T.Color(land.water[1]!).lerp(new T.Color('#397e94'), 0.8).getStyle();
  c.fillStyle = wash(['#367a96', channel, '#27677e']);
  c.fillRect(0, 0, resolution, resolution);
  c.translate(resolution / 2, resolution / 2);
  c.scale(resolution / size, resolution / size);
  // Wide bands of current break up the open channel. Glints gather in small parallel runs.
  for (let i = 0; i < 125; i++) {
    dab(i % 3 ? '#94cdd30b' : '#18456010', (random() - 0.5) * size, (random() - 0.5) * size,
      size * (0.015 + 0.04 * random()), size * (0.001 + random() * 0.004), -0.11);
  }
  for (const { center, outline } of islands) {
    const r = Math.max(...outline.map((p) => Math.abs(p.x)));
    // Shallows and the reflected bank follow actual land rather than painted
    // channels between unrelated plots. All water remains non-traversable.
    for (let i = 0; i < outline.length; i++) {
      const p = outline[i]!, q = outline[(i + 1) % outline.length]!;
      const at = p.clone().lerp(q, 0.5);
      const angle = Math.atan2(q.z - p.z, q.x - p.x);
      dab('#81b5a766', center.x + at.x * 1.17, center.z + at.z * 1.17,
        p.distanceTo(q) * 0.95, 0.032, angle);
      dab('#214f5363', center.x + at.x * 1.07, center.z + at.z * 1.07,
        p.distanceTo(q) * 0.9, 0.018, angle);
    }
    dab('#274a5333', center.x + 0.025, center.z - 0.026, r * 1.29, r * 1.12, -0.18);
  }
  for (let i = 0; i < 1400; i++) {
    const x = (random() - 0.5) * size, z = (random() - 0.5) * size;
    const length = size * (0.0008 + random() * 0.0027);
    dab(i % 7 ? '#c8e5d44c' : '#fff4c8a8', x, z, length, size * 0.00036, -0.08);
    if (i % 3 === 0) dab('#b8dfd846', x + length, z + size * 0.0027, length * 0.55, size * 0.00035, -0.08);
  }
  const water = panel(root, new T.MeshPhysicalMaterial({ map: finish(3), normalMap: waterRelief(seed),
    normalScale: new T.Vector2(0.74, 0.74), color: '#dfefef', roughness: 0.19, metalness: 0.16,
    clearcoat: 0.48, clearcoatRoughness: 0.17, ior: 1.33 }), 0, -0.001, 0, size, size);
  water.name = 'river-water';
  water.rotation.x = -Math.PI / 2;
  return water;
}

export interface AtlasEvidence {
  readonly land: ReadonlyMap<number, LandFact>;
  readonly routes: readonly { readonly from: number; readonly to: number; readonly grade: RoadGrade; readonly id: string }[];
}

// Only an admitted TraceDecay relation may connect two places. Unconnected
// districts stay unconnected, even when a convenient bridge could fit between them.
function bridges(root: T.Group, islands: ReadonlyMap<number, Island>, land: ReturnType<typeof region>, evidence?: AtlasEvidence) {
  const roads: [Island, Island][] = [];
  const paths: T.Vector3[][] = [];
  const ground: GroundFace[] = [];
  const corridors: RoadCorridor[] = [];
  const obstacles = [...islands.values()].map(site => ({ x: site.center.x, z: site.center.z,
    radius: Math.max(...site.outline.map(point => Math.hypot(point.x, point.z))) }));
  // Reserve short local spans before long detours so an outer road cannot
  // enclose the destination of a shorter road. Stable ties make refresh order
  // irrelevant. This changes physical alignment, never graph connectivity.
  const routes = [...evidence?.routes ?? []].sort((a, b) => a.from - b.from || a.to - b.to || a.id.localeCompare(b.id));
  const span = (edge: typeof routes[number]) => {
    const a = islands.get(edge.from), b = islands.get(edge.to);
    return a && b ? a.center.distanceToSquared(b.center) : Infinity;
  };
  const order = new Map<Island, number>();
  for (const [slot, site] of islands) order.set(site, slot);
  for (const edge of [...routes].sort((a, b) => span(a) - span(b) || routes.indexOf(a) - routes.indexOf(b))) {
    const from = islands.get(edge.from), to = islands.get(edge.to);
    if (!from || !to || from === to) continue;
    const knots = routeRoad(from.center, to.center, obstacles, edge.grade === 'avenue' ? 0.12 : 0.09, corridors);
    if (!knots) continue;
    const a = evidence!.land.get(edge.from), b = evidence!.land.get(edge.to);
    const parent = (path: string) => path.split('/').slice(0, -1).join('/');
    const meadow = a && b && parent(a.path) === parent(b.path) && from.center.distanceToSquared(to.center) < 2.3;
    const route = group(root);
    route.name = 'graph-route:' + edge.id;
    const crossing = routedCrossing(route, from, to, knots, edge.grade, meadow ? land.grass[2] : undefined);
    ground.push(...crossing.ground);
    paths.push(crossing.path);
    roads.push([from, to]);
    // Reserve only the physical bridge. The common island is the actual graph
    // node, so its open approach is the one place two roads may meet.
    const span = crossing.path.slice(1, -1);
    const radius = { rural: 0.06, track: 0.065, cobbled: 0.075, avenue: 0.095 }[edge.grade];
    for (let i = 1; i < span.length; i++) corridors.push({ from: span[i - 1]!, to: span[i]!, radius });
  }
  const indexes = roads.map((_, i) => i).sort((a, b) =>
    order.get(roads[a]![0])! - order.get(roads[b]![0])! || order.get(roads[a]![1])! - order.get(roads[b]![1])!);
  return { roads: indexes.map(i => roads[i]!), ground, paths: indexes.map(i => paths[i]!) };
}

export function atlas(count: number, seed: number, middle: T.Vector3, width: number, depth: number,
  filesBySlot?: readonly number[], evidence?: AtlasEvidence) {
  const surface = new T.Group();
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
    const stagger = columns > 1 ? (row % 2 ? 0.17 : -0.17) : 0;
    const x = (col - (rowLength - 1) / 2 + stagger) * dx;
    const z = (row - (rows - 1) / 2) * dz;
    return v(x / step, 0, z / step);
  }).sort((a, b) => a.lengthSq() - b.lengthSq());
  const positions: T.Vector3[] = [];
  const islands: Island[] = [];
  const slots = new Map<Island, number>();
  const sites = new Map<number, Island>();
  const props = group(surface);
  const occupied = (slot: number) => !filesBySlot || evidence?.land.has(slot) || (filesBySlot[slot] ?? 0) > 0;
  for (const [slot, center] of centers.entries()) {
    const at = center.clone().multiplyScalar(step).add(middle);
    positions.push(at);
    const files = filesBySlot?.[slot] ?? 0;
    if (!occupied(slot)) continue;
    const local = brush(seed ^ Math.imul(slot + 1, 0x85ebca6b));
    const fact = evidence?.land.get(slot);
    const mass = fact?.mass ?? (filesBySlot ? Math.min(1, Math.log2(1 + files) / 13) : 0.5);
    const neighbours = evidence || filesBySlot ? (evidence?.routes ?? []).flatMap(route => {
      const other = route.from === slot ? route.to : route.to === slot ? route.from : undefined;
      if (other === undefined || other === slot || !centers[other] || !occupied(other)) return [];
      return [Math.atan2(centers[other]!.z - center.z, centers[other]!.x - center.x)];
    }) : undefined;
    const site = island(center, mass, local, fact?.elevation, neighbours);
    islands.push(site);
    slots.set(site, slot);
    sites.set(slot, site);
    at.y += site.height * step;
  }
  const waterMesh = sea(surface, seed, 2.65 * Math.max(width, depth) / step, islands, land);
  if (islands.length) surface.add(terrain(islands, land, seed));
  const connections = bridges(props, sites, land, evidence);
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
  surface.updateMatrixWorld(true);
  const water = { height: waterMesh.getWorldPosition(v()).y, bounds: new T.Box3().setFromObject(waterMesh) };
  return { surface, positions, roads, scale: step / 14.4, obstacles, water,
    caps: new Map([...sites].map(([slot, site]) => [slot, {
      center: world(v(site.center.x, site.height, site.center.z)),
      outline: site.outline.map(p => world(v(site.center.x + p.x, site.height, site.center.z + p.z))),
    }])),
    paths: connections.paths.map(path => path.map(world)),
    ground: ground.map(([a, b, c]): GroundFace => [world(a), world(b), world(c)]),
  };
}
