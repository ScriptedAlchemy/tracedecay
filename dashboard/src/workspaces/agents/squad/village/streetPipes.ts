import * as T from 'three';
import { avenuePitch, laneSpacing } from './avenue.ts';
import { avenueX } from './streetDistance.ts';
import { districtRoute, laneBend, laneFloor, laneLift, rampCreases, siteColumn, streetHeight, type DistrictSite } from './coastalDistrict.ts';
import { batch, box, disc, group, v } from './models.ts';
import { busier, roadWear, type WornStretch } from './roadWear.ts';
import { besideStreet, risers, runnels, verge, type Course, type Drain, type Ground } from './streetRunnels.ts';
import { crossLane } from './worldPlan.ts';
import { finishSurface } from './surfaces.ts';
import type { WorldRoute } from './worldmap.ts';

const brass = '#efb551', iron = '#413839';

// A trunk can carry many different relations. Mark only the last stretch
// at each gate, where the direction relative to that building is unambiguous.
export function importPlate(parent: T.Group, site: Pick<DistrictSite, 'x' | 'y' | 'z' | 'side'>,
  incoming: boolean, outgoing: boolean) {
  const plate = group(parent, site.x, site.y, site.z - site.side * 1.08);
  plate.name = 'import-plate';
  disc(plate, brass, 0, .019, 0, .35, .037);
  disc(plate, iron, 0, .034, 0, .306, .018);
  function arrow(direction: number) {
    const offset = incoming && outgoing ? .139 : 0;
    for (const arm of [-1, 1]) {
      const bar = box(plate, '!#ffda75', arm * .1, .05, direction * offset, .312, .014, .07);
      bar.rotation.y = direction * arm * .72;
    }
  }
  if (incoming) arrow(site.side);
  if (outgoing) arrow(-site.side);
}

// Inspection is a single sweep on an explicitly selected, resolved static
// edge. Equal distance per frame regardless of the direction or segmentation
// of the road. Never span a streaming gap or treat the sweep as telemetry.
function illuminate(parent: T.Group, points: T.Vector3[]) {
  const path = new T.CurvePath<T.Vector3>();
  for (let i = 1; i < points.length; i++) {
    if (!points[i - 1]!.equals(points[i]!)) path.add(new T.LineCurve3(points[i - 1]!, points[i]!));
  }
  const length = path.getLength();
  if (!length) return;
  const preview = group(parent);
  preview.name = 'pipe-inspection';
  const draw = new T.InstancedMesh(new T.IcosahedronGeometry(1, 1),
    new T.MeshBasicMaterial({ color: '#fff6bc' }), 8);
  draw.frustumCulled = false;
  preview.add(draw);
  const transform = new T.Matrix4();
  const duration = T.MathUtils.clamp(length * 180, 1700, 5200);
  let start: number | undefined;
  return (now: number, still: boolean) => {
    start ??= now;
    const fraction = (now - start) / duration;
    if (still || fraction >= 1) {
      preview.visible = false;
      return false;
    }
    for (let i = 0; i < draw.count; i++) {
      const at = path.getPoint(Math.max(0, fraction - i * .104 / length));
      const r = .069 - .005 * i;
      draw.setMatrixAt(i, transform.makeScale(r, .011, r).setPosition(at.x, at.y + .046, at.z));
    }
    draw.instanceMatrix.needsUpdate = true;
    return true;
  };
}

export function conduits(parent: T.Group, sites: Iterable<DistrictSite>, links: readonly WorldRoute[],
  homes: ReadonlyMap<string, { rail: T.Object3D | undefined }>) {
  const byPath = new Map<string, DistrictSite>();
  for (const site of sites) if (site.entry) byPath.set(site.entry.path, site);
  const taps = new Set<DistrictSite>();
  const incoming = new Set<DistrictSite>(), outgoing = new Set<DistrictSite>();
  let inspection: T.Vector3[] | undefined;
  const laid = new Map<string, WornStretch>();
  const courses: Course[] = [];
  const pointKey = (p: T.Vector3) => Math.round(p.x * 1000) + ',' + Math.round(p.z * 1000);
  for (const link of links) {
    const a = byPath.get(link.from), b = byPath.get(link.to);
    if (!a || !b || a === b || !link.edges.length) continue;
    taps.add(a);
    taps.add(b);
    for (const source of link.importers) {
      if (link.traceFrom && link.traceFrom !== source) continue;
      outgoing.add(source === link.from ? a : b);
      incoming.add(source === link.from ? b : a);
    }
    const bends = [v(a.x, a.y, a.z)];
    const from = siteColumn(a), to = siteColumn(b);
    // Both ends share the walker's own floor. Between them the avenue is level across its width.
    const floors = [a, b].map(site => ({ site, floor: districtRoute(site).floor }));
    const ground: Ground = (x, z) => floors.find(({ site }) => Math.abs(z - site.lane) < laneSpacing / 2 &&
      siteColumn({ x, lane: site.lane }) === siteColumn(site))?.floor(x, z);
    const trunk = (site: DistrictSite) => avenueX(site.lane) + siteColumn(site) * avenuePitch;
    let gap: number | undefined;
    function along(site: DistrictSite, from: number, to: number) {
      // Snap intermediate samples to a common grid in lane coordinates.
      // All routes through a section then use exactly the same metalwork.
      const junction = trunk(site);
      const lift = laneLift(site);
      const columns = [from];
      const sign = Math.sign(to - from);
      const start = (from - junction) * sign;
      const last = (to - junction) * sign;
      for (let d = Math.floor(start + .0001) + 1; d < last - .0001; d++) columns.push(junction + d * sign);
      if (from !== to) columns.push(to);
      if (lift) {
        for (const crease of rampCreases(site.lane)) {
          const x = crease + siteColumn(site) * avenuePitch;
          if ((x - from) * (x - to) < 0) columns.push(x);
        }
        columns.sort((a, b) => sign * (a - b));
      }
      for (const x of columns)
        bends.push(v(x, laneFloor(x, site.lane, lift), site.lane + laneBend(x, site.lane)));
    }
    if (a.lane !== b.lane || from !== to) {
      along(a, a.x, trunk(a));
      // Follow the streets between the two lanes. A side avenue is reached
      // along the cross street of its band.
      const legs: { size: number; at: (d: number) => T.Vector3 }[] = [];
      function avenue(column: number, start: number, end: number) {
        const direction = Math.sign(end - start);
        legs.push({ size: Math.abs(end - start), at: d => {
          const z = start + direction * d;
          return v(avenueX(z) + column * avenuePitch, streetHeight(z), z);
        } });
      }
      function cross(lane: number, start: number, end: number) {
        const direction = Math.sign(end - start);
        legs.push({ size: Math.abs(end - start) * avenuePitch, at: d => {
          const x = avenueX(lane) + start * avenuePitch + direction * d;
          return v(x, streetHeight(lane), lane + laneBend(x, lane));
        } });
      }
      const turnA = from ? crossLane(a.lane) : a.lane, turnB = to ? crossLane(b.lane) : b.lane;
      if (from === to && (!from || turnA === turnB)) avenue(from, a.lane, b.lane);
      else {
        // Doors of one band share its cross street. Others meet on the coast avenue.
        const shared = turnA === turnB ? Math.min(from, to) : 0;
        if (from) {
          avenue(from, a.lane, turnA);
          cross(turnA, from, shared);
        }
        avenue(0, turnA, turnB);
        if (to) {
          cross(turnB, shared, to);
          avenue(to, turnB, b.lane);
        }
      }
      // A distant featured address may be millions of pages ahead. Draw
      // separate runs on each loaded bank instead of spanning unseen land.
      const span = legs.reduce((sum, leg) => sum + leg.size, 0);
      const reach = 6 * laneSpacing;
      function trace(from: number, to: number) {
        let before = 0;
        for (const { size, at } of legs) {
          for (let d = Math.max(from, before); d < Math.min(to, before + size); ++d) bends.push(at(d - before));
          before += size;
        }
      }
      if (span <= 2 * reach) trace(1, span);
      else {
        trace(1, reach + 1);
        gap = bends.length;
        trace(span - reach, span);
      }
      along(b, trunk(b), b.x);
    } else along(a, a.x, b.x);
    bends.push(v(b.x, b.y, b.z));
    const traced = link.traceFrom && link.origins?.includes(link.traceFrom);
    // The unloaded gap counts from the other end once a course is turned around.
    for (const from of link.origins ?? []) {
      if (traced && from !== link.traceFrom) continue;
      const ahead = from === link.from;
      courses.push({ ground, points: ahead ? bends : [...bends].reverse(), selected: !!traced,
        gap: gap === undefined ? undefined : ahead ? gap : bends.length - gap });
    }
    if (traced && !gap) inspection = besideStreet(courses.at(-1)!.points, ground);
    for (const [i, end] of bends.entries()) {
      if (!i || i === gap) continue;
      const prev = bends[i - 1]!;
      const p = pointKey(prev), q = pointKey(end);
      const segment = p < q ? p + ':' + q : q + ':' + p;
      laid.set(segment, { a: prev, b: end, grade: busier(laid.get(segment)?.grade, link.grade) });
    }
  }
  const ends: Drain[] = [];
  for (const site of taps) {
    const rail = homes.get(site.key)?.rail;
    if (!rail?.parent) continue;
    if (incoming.has(site) || outgoing.has(site)) importPlate(parent, site, incoming.has(site), outgoing.has(site));
    const own = links.filter(link => link.from === site.entry?.path || link.to === site.entry?.path).length;
    const foot = risers(parent, site, rail, own);
    // Runnels reach the doorstep on both sides. The drain collects them at the basin.
    const door = v(site.x, site.y, site.z), side = Math.sign(foot.x - site.x);
    ends.push({ from: door.clone().add(v(-side * verge, 0, 0)), to: foot.setY(site.y), links: own, selected: !!inspection });
  }
  finishSurface(parent, 'metal', mesh => mesh.parent?.name === 'import-plate');
  batch(parent);
  // Batching would replace the meshes that the walker is told to ignore.
  runnels(parent, courses, ends);
  roadWear(parent, laid.values());
  if (inspection) return illuminate(parent, inspection);
}
