import * as T from 'three';
import { avenuePitch, laneSpacing } from './avenue.ts';
import { avenueX } from './streetDistance.ts';
import { laneBend, laneFloor, laneLift, rampCreases, siteColumn, streetHeight, type DistrictSite } from './coastalDistrict.ts';
import { ball, batch, beam, box, disc, group, shape, v } from './models.ts';
import { busier, roadWear, stretch, type WornStretch } from './roadWear.ts';
import { crossLane } from './worldPlan.ts';
import { finishSurface } from './surfaces.ts';
import type { WorldRoute } from './worldmap.ts';

const copper = '#b05b32', brass = '#efb551', iron = '#413839';
const wheel = new T.TorusGeometry(.143, .023, 6, 24);
wheel.userData.shared = true;

// Start at the actual rail on the mounted house. Work in the house frame so
// the same fitting faces the street on both sides, including on a bend.
export function standpipe(parent: T.Group, site: Pick<DistrictSite, 'key'>, rail: T.Object3D) {
  const house = rail.parent!;
  const mount = group(parent);
  mount.name = 'code-standpipe';
  mount.userData.site = site.key;
  house.getWorldPosition(mount.position);
  house.getWorldQuaternion(mount.quaternion);
  const side = Math.sign(rail.position.x);
  const { x, y, z } = rail.position;
  // Keep the riser outside the study bays, leaving the sign and the center steps clear.
  const riser = x + side * .20;
  const depth = z + .22;
  const foot = v(riser, 0, depth);
  const socket = v(x + side * .20, y - .026, z + .066);
  const bends = [foot, v(riser, 1.012, depth), v(socket.x, 1.235, depth), v(socket.x, y - .164, depth), socket];
  for (let i = 1; i < bends.length; i++) beam(mount, copper, bends[i - 1]!, bends[i]!, .071);
  for (const at of bends.slice(1, -1)) ball(mount, copper, at.x, at.y, at.z, .074);
  for (const [height, radius, thickness] of [
    [.047, .161, .1], [.12, .123, .056], [.258, .095, .054], [.56, .094, .039], [.878, .094, .039],
  ] as const) {
    disc(mount, iron, riser, height, depth, radius, thickness);
    disc(mount, brass, riser, height + thickness * .42, depth, radius + .005, thickness * .4);
  }
  disc(mount, brass, socket.x, y - .059, socket.z, .107, .07);
  const valve = group(mount, riser, .718, depth + .128);
  beam(valve, iron, v(0, 0, -.143), v(0, 0, .04), .041);
  shape(valve, wheel, '#b1422b', 0, 0, 0);
  for (let i = 0; i < 6; i++) {
    const angle = i * Math.PI / 3;
    const tip = v(.143 * Math.cos(angle), .143 * Math.sin(angle), 0);
    beam(valve, brass, v(), tip, .014);
    ball(valve, brass, tip.x, tip.y, tip.z, .029);
  }
  beam(valve, brass, v(0, 0, -.024), v(0, 0, .062), .058);
  ball(valve, '!#67e7ff', 0, 0, .064, .033, .033, .019);
  // A flanged sight glass and a mechanical dial sit above the shut-off.
  // A fixed needle avoids implying measured pressure or runtime activity.
  const glass = '!#58d8d1';
  disc(mount, glass, riser, .405, depth, .082, .222);
  for (const h of [.296, .516]) disc(mount, brass, riser, h, depth, .101, .03);
  for (const dx of [-.08, .08]) disc(mount, iron, riser + dx, .406, depth + .046, .011, .232);
  const dial = group(mount, riser, 1.076, depth + .09);
  beam(dial, brass, v(0, 0, -.05), v(0, 0, .05), .151);
  beam(dial, iron, v(0, 0, .04), v(0, 0, .059), .132);
  beam(dial, '!#ffebb0', v(0, 0, .058), v(0, 0, .062), .114);
  for (let i = -3; i <= 3; i++) {
    const a = i * .64;
    const p = (r: number) => v(Math.sin(a) * r, Math.cos(a) * r, .064);
    beam(dial, iron, p(.084), p(.107), .007);
  }
  beam(dial, '#9a2711', v(0, 0, .069), v(-.052, .063, .069), .009);
  ball(dial, iron, 0, 0, .071, .017);
  mount.updateMatrix();
  return foot.applyMatrix4(mount.matrix);
}

// A trunk can carry many different relations. Mark only the last stretch
// at each gate, where the direction relative to that building is unambiguous.
export function importPlate(parent: T.Group, site: Pick<DistrictSite, 'x' | 'y' | 'z' | 'side'>,
  incoming: boolean, outgoing: boolean) {
  const plate = group(parent, site.x, site.y, site.z - site.side * 1.08);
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

// A glazed conduit is recessed into the paving. Only the brass lip, the
// inspection window and direction markers sit above grade (< 6 cm). Adjacent
// links may share a trunk. A crossing is never a new graph junction.
export function inlay(root: T.Object3D, a: T.Vector3, b: T.Vector3, glass: string, collar: boolean) {
  if (a.distanceTo(b) < .001) return;
  const { run, size } = stretch(root, a, b);
  box(run, iron, 0, .003, 0, .266, .028, size + .018);
  box(run, glass, 0, .021, 0, .148, .012, size + .006);
  for (const side of [-1, 1]) beam(run, copper, v(side * .103, .021, -size / 2), v(side * .103, .021, size / 2), .026);
  if (collar) {
    box(run, brass, 0, .038, 0, .282, .022, .06);
    for (const x of [-.101, .101]) disc(run, iron, x, .051, 0, .017, .01);
  }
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
  const marks = new Set<string>();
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
    const route = group(parent);
    route.name = link.id;
    const bends = [v(a.x, a.y, a.z)];
    const from = siteColumn(a), to = siteColumn(b);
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
    const selected = link.traceFrom && link.origins?.includes(link.traceFrom);
    const glass = selected ? '!#31e3da' : '!#317f85';
    if (selected && !gap) inspection = link.traceFrom === link.from ? bends : [...bends].reverse();
    // Put the arrow on the dedicated lead at each gate. Shared centre
    // sections can carry edges in opposite directions.
    for (const [i, end] of bends.entries()) {
      if (!i || i === gap) continue;
      const prev = bends[i - 1]!;
      const p = pointKey(prev), q = pointKey(end);
      const segment = p < q ? p + ':' + q : q + ':' + p;
      const shared = laid.get(segment);
      if (!shared) inlay(route, prev, end, glass, i % 3 === 1);
      laid.set(segment, { a: prev, b: end, grade: busier(shared?.grade, link.grade) });
      if (i !== 1 && i !== bends.length - 1) continue;
      const mid = prev.clone().lerp(end, .5);
      const facing = Math.sign(end.z - prev.z);
      if (!facing) continue;
      for (const from of link.origins ?? []) {
        if (link.importers.has(from) || (selected && from !== link.traceFrom)) continue;
        const d = from === link.from ? facing : -facing;
        const mark = segment + ':' + d;
        if (marks.has(mark)) continue;
        marks.add(mark);
        const z = mid.z + d * .16;
        for (const x of [-.098, .098])
          beam(route, '!#89ffef', v(mid.x + x, mid.y + .039, z - d * .078),
            v(mid.x, mid.y + .039, z + d * .031), .016);
      }
    }
  }
  for (const site of taps) {
    const rail = homes.get(site.key)?.rail;
    if (!rail?.parent) continue;
    if (incoming.has(site) || outgoing.has(site)) importPlate(parent, site, incoming.has(site), outgoing.has(site));
    const foot = standpipe(parent, site, rail);
    const inlet = v(site.x, site.y, site.z);
    foot.y = inlet.y;
    inlay(parent, inlet, foot, inspection ? '!#31e3da' : '!#317f85', true);
    disc(parent, brass, inlet.x, inlet.y + .021, inlet.z, .163, .041);
    disc(parent, iron, inlet.x, inlet.y + .043, inlet.z, .114, .01);
    disc(parent, '!#70dcd9', inlet.x, inlet.y + .05, inlet.z, .075, .006);
  }
  finishSurface(parent, 'metal');
  batch(parent);
  roadWear(parent, laid.values());
  if (inspection) return illuminate(parent, inspection);
}
