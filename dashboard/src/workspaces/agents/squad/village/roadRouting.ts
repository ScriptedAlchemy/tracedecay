export interface RoadPoint { readonly x: number; readonly z: number }
export interface RoadObstacle extends RoadPoint { readonly radius: number }
export interface RoadCorridor { readonly from: RoadPoint; readonly to: RoadPoint; readonly radius: number }

const SIDES = 8;
const LIMIT = 36;
const CORRIDOR_LIMIT = 96;
const NODE_LIMIT = 512;
const EPSILON = 1e-7;
const distance = (a: RoadPoint, b: RoadPoint) => Math.hypot(a.x - b.x, a.z - b.z);
const finite = (p: RoadPoint) => Number.isFinite(p.x) && Number.isFinite(p.z);

function segmentDistance(a: RoadPoint, b: RoadPoint, p: RoadPoint) {
  const dx = b.x - a.x, dz = b.z - a.z;
  const span = dx * dx + dz * dz;
  const t = span ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / span)) : 0;
  return Math.hypot(a.x + dx * t - p.x, a.z + dz * t - p.z);
}

function segmentGap(a: RoadPoint, b: RoadPoint, c: RoadPoint, d: RoadPoint) {
  const cross = (p: RoadPoint, q: RoadPoint, r: RoadPoint) =>
    (q.x - p.x) * (r.z - p.z) - (q.z - p.z) * (r.x - p.x);
  const ac = cross(a, b, c), ad = cross(a, b, d), ca = cross(c, d, a), cb = cross(c, d, b);
  if ((ac < 0 && ad > 0 || ac > 0 && ad < 0) && (ca < 0 && cb > 0 || ca > 0 && cb < 0)) return 0;
  return Math.min(segmentDistance(a, b, c), segmentDistance(a, b, d), segmentDistance(c, d, a), segmentDistance(c, d, b));
}

/** Wayfinding for one already-authoritative graph edge. Knots are geometry,
 * never new repository connections. Uses a bounded visibility graph around
 * inflated island caps and previously reserved bridge corridors. Corridors end
 * at their island landings: a shared graph node remains a legal place to meet,
 * while unrelated spans cannot silently become a junction. Returns null rather
 * than drawing through an obstacle or exceeding the bounded search. */
export function routeRoad(from: RoadPoint, to: RoadPoint, obstacles: readonly RoadObstacle[],
  clearance = 0.08, corridors: readonly RoadCorridor[] = []): readonly RoadPoint[] | null {
  if (!finite(from) || !finite(to) || !Number.isFinite(clearance) || clearance < 0
    || obstacles.some((p) => !finite(p) || !Number.isFinite(p.radius) || p.radius < 0)
    || corridors.length > CORRIDOR_LIMIT || corridors.some((p) => !finite(p.from) || !finite(p.to)
      || !Number.isFinite(p.radius) || p.radius < 0)) return null;
  const endpoints = obstacles.filter((p) => distance(p, from) < EPSILON || distance(p, to) < EPSILON);
  const seen = new Set<string>();
  const caps = obstacles.filter((p) => {
    // Callers may include the two endpoint islands: a route starts on their caps.
    if (distance(p, from) < EPSILON || distance(p, to) < EPSILON) return false;
    const key = JSON.stringify([p.x, p.z, p.radius]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map((p) => ({ ...p, radius: p.radius + clearance }))
    .sort((a, b) => a.x - b.x || a.z - b.z || a.radius - b.radius);
  const lanes = corridors.map((p) => {
    const reversed = p.from.x > p.to.x || p.from.x === p.to.x && p.from.z > p.to.z;
    return { from: reversed ? p.to : p.from, to: reversed ? p.from : p.to, radius: p.radius + clearance };
  }).sort((a, b) => a.from.x - b.from.x || a.from.z - b.from.z || a.to.x - b.to.x || a.to.z - b.to.z || a.radius - b.radius)
    .filter((p, i, all) => !i || JSON.stringify(p) !== JSON.stringify(all[i - 1]));
  if (caps.length > LIMIT || caps.some((p) => distance(from, p) < p.radius || distance(to, p) < p.radius)
    || lanes.some((p) => segmentDistance(p.from, p.to, from) < p.radius
      || segmentDistance(p.from, p.to, to) < p.radius)) return null;
  const visible = (a: RoadPoint, b: RoadPoint) =>
    caps.every((p) => segmentDistance(a, b, p) + EPSILON >= p.radius)
    && lanes.every((p) => segmentGap(a, b, p.from, p.to) + EPSILON >= p.radius);
  const start = { x: from.x, z: from.z }, end = { x: to.x, z: to.z };
  if (visible(start, end)) return [start, end];

  const nodes: RoadPoint[] = [start, end];
  function add(p: RoadPoint) {
    // An intermediate knot must be outside the endpoint cap, otherwise moving
    // its first segment to the actual shoreline would reverse that segment.
    if (endpoints.every((cap) => distance(p, cap) + EPSILON >= cap.radius)
      && caps.every((cap) => distance(p, cap) + EPSILON >= cap.radius)
      && lanes.every((lane) => segmentDistance(lane.from, lane.to, p) + EPSILON >= lane.radius)
      && !nodes.some((node) => distance(node, p) < EPSILON)) nodes.push(p);
  }
  // Shared endpoint caps supply legal departure bearings when an existing
  // bridge occupies the most direct shoreline. They are waypoints, not walls.
  for (const cap of [...caps, ...(lanes.length ? endpoints : [])]) {
    // Circumscribe the inflated circle: adjacent chords also retain clearance.
    const radius = (cap.radius + EPSILON * 4) / Math.cos(Math.PI / SIDES);
    for (let i = 0; i < SIDES; i++) {
      const angle = i * Math.PI * 2 / SIDES;
      const p = { x: cap.x + Math.cos(angle) * radius, z: cap.z + Math.sin(angle) * radius };
      add(p);
    }
  }
  for (const lane of lanes) {
    const bearing = Math.atan2(lane.to.z - lane.from.z, lane.to.x - lane.from.x);
    const radius = (lane.radius + EPSILON * 4) / Math.cos(Math.PI / SIDES);
    for (const [end, side] of [[lane.from, 1], [lane.to, -1]] as const) {
      // The two circumscribed semicircles also provide the long side tangents.
      for (let i = 0; i <= SIDES / 2; i++) {
        const angle = bearing + side * Math.PI / 2 + i * Math.PI * 2 / SIDES;
        add({ x: end.x + Math.cos(angle) * radius, z: end.z + Math.sin(angle) * radius });
      }
    }
  }
  if (nodes.length > NODE_LIMIT) return null;
  const edges: { to: number; distance: number }[][] = nodes.map(() => []);
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      if (!visible(nodes[i]!, nodes[j]!)) continue;
      const span = distance(nodes[i]!, nodes[j]!);
      edges[i]!.push({ to: j, distance: span });
      edges[j]!.push({ to: i, distance: span });
    }
  }
  const costs = nodes.map(() => Infinity), previous = nodes.map(() => -1), done = new Set<number>();
  costs[0] = 0;
  while (done.size < nodes.length) {
    let current = -1;
    for (let i = 0; i < nodes.length; i++)
      if (!done.has(i) && (current < 0 || costs[i]! < costs[current]! - EPSILON)) current = i;
    if (current < 0 || !Number.isFinite(costs[current]!)) return null;
    if (current === 1) {
      const path: RoadPoint[] = [];
      for (let at = 1; at >= 0; at = previous[at]!) path.push(nodes[at]!);
      return path.reverse();
    }
    done.add(current);
    for (const edge of edges[current]!) {
      const next = costs[current]! + edge.distance;
      if (next < costs[edge.to]! - EPSILON) {
        costs[edge.to] = next;
        previous[edge.to] = current;
      }
    }
  }
  return null;
}
