import * as T from 'three';
import { laneSpacing } from './avenue.ts';
import { avenueX } from './streetDistance.ts';
import { laneBend, streetHeight, type DistrictSite } from './coastalDistrict.ts';
import { ball, batch, beam, box, disc, group, shape, v } from './models.ts';
import { finishSurface } from './surfaces.ts';
import type { WorldRoute } from './worldmap.ts';

const copper = '#b05b32', brass = '#efb551', iron = '#413839';
const wheel = new T.TorusGeometry(.143, .023, 6, 24);
wheel.userData.shared = true;

// Start at the actual rail on the mounted house. Work in the house frame so
// the same fitting faces the street on both sides, including on a bend.
function standpipe(parent: T.Group, site: DistrictSite, rail: T.Object3D) {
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
  mount.updateMatrix();
  return foot.applyMatrix4(mount.matrix);
}

// A trunk can carry many different relations. Mark only the last stretch
// at each gate, where the direction relative to that building is unambiguous.
function importPlate(parent: T.Group, site: DistrictSite, incoming: boolean, outgoing: boolean) {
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

export function conduits(parent: T.Group, sites: Iterable<DistrictSite>, links: readonly WorldRoute[],
  homes: ReadonlyMap<string, { rail: T.Object3D | undefined }>) {
  const byPath = new Map<string, DistrictSite>();
  for (const site of sites) if (site.entry) byPath.set(site.entry.path, site);
  const taps = new Set<DistrictSite>();
  const incoming = new Set<DistrictSite>(), outgoing = new Set<DistrictSite>();
  for (const link of links) {
    const a = byPath.get(link.from), b = byPath.get(link.to);
    if (!a || !b || a === b || !link.edges.length) continue;
    taps.add(a);
    taps.add(b);
    for (const source of link.importers) {
      outgoing.add(source === link.from ? a : b);
      incoming.add(source === link.from ? b : a);
    }
    const route = group(parent);
    route.name = link.id;
    const bends = [v(a.x, a.y, a.z)];
    let gap: number | undefined;
    function along(site: DistrictSite, from: number, to: number) {
      const count = Math.max(1, Math.ceil(Math.abs(to - from)));
      for (let i = 0; i <= count; i++) {
        const x = T.MathUtils.lerp(from, to, i / count);
        bends.push(v(x, site.y, site.lane + laneBend(x, site.lane)));
      }
    }
    if (a.lane !== b.lane) {
      along(a, a.x, avenueX(a.lane));
      // A distant featured address may be millions of pages ahead. Draw
      // separate runs on each loaded bank instead of spanning unseen land.
      const start = a.lane;
      const direction = Math.sign(b.lane - start);
      const span = Math.abs(b.lane - a.lane);
      const reach = 6 * laneSpacing;
      function trace(from: number, to: number) {
        for (let d = from; d < to; ++d) {
          const z = start + direction * d;
          bends.push(v(avenueX(z), streetHeight(z), z));
        }
      }
      if (span <= 2 * reach) trace(1, span);
      else {
        trace(1, reach + 1);
        gap = bends.length;
        trace(span - reach, span);
      }
      along(b, avenueX(b.lane), b.x);
    } else along(a, a.x, b.x);
    bends.push(v(b.x, b.y, b.z));
    for (const [i, bend] of bends.entries()) {
      bend.y += .012;
      const previous = bends[i - 1];
      if (previous && i !== gap && !previous.equals(bend)) beam(route, '#d39136', previous, bend, .028);
      ball(route, '!#ffe29e', bend.x, bend.y, bend.z, .066, .032, .066);
    }
  }
  for (const site of taps) {
    const rail = homes.get(site.key)?.rail;
    if (!rail?.parent) continue;
    if (incoming.has(site) || outgoing.has(site)) importPlate(parent, site, incoming.has(site), outgoing.has(site));
    const foot = standpipe(parent, site, rail);
    const inlet = v(site.x, site.y + .012, site.z);
    foot.y = inlet.y;
    beam(parent, '#d39136', inlet, foot, .028);
    const collar = inlet.lerp(foot, .73);
    disc(parent, brass, collar.x, collar.y, collar.z, .068, .04);
  }
  finishSurface(parent, 'metal');
  batch(parent);
}
