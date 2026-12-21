import { CubicBezierCurve3, CurvePath, LineCurve3, MathUtils, type Group, type Vector3 } from 'three';
import { assignBerths, harbor, type Vessel } from './harbor.ts';
import { group, v } from './models.ts';
import { river } from './springRoutes.ts';

// All three berths share a single passage. Straighten out before the bow
// reaches the arch, then turn in the wide pool short of the glasshouse.
const channel = (river.left + river.right) / 2;
const upstream = river.crossing - 2.95;
const leg = 5500, turn = 1500;

function fairway(side: number) {
  const route = new CurvePath<Vector3>();
  const join = v(channel, river.water, -5.3);
  if (side) {
    route.add(new CubicBezierCurve3(
      v(channel + side * 2.36, river.water, -2.94),
      v(channel + side * 0.49, river.water, -2.94),
      v(channel, river.water, -3.48), join,
    ));
  } else route.add(new LineCurve3(v(channel, river.water, -0.22), join));
  route.add(new LineCurve3(join, v(channel, river.water, upstream)));
  return route;
}

export function coastalHarbor(town: Group) {
  const berths = [-1, 0, 1].map(side => {
    const carrier = group(town);
    const path = fairway(side);
    // The approaches differ in length but all meet just before the arch.
    const approach = path.getCurveLengths()[0]! / path.getLength();
    // A common scale preserves relative PR sizes including the largest open PR.
    const build = harbor(carrier, [{ position: v(), yaw: 0, scale: 0.625 }]);
    function position(t: number, rotation: number) {
      carrier.position.copy(path.getPoint(t));
      const heading = path.getTangent(t);
      carrier.rotation.y = Math.atan2(heading.x, heading.z) + rotation;
    }
    position(0, 0);
    return { carrier, position, approach, build, boat: undefined as Vessel | undefined };
  });
  let trip: { berth: typeof berths[number]; last: number; elapsed: number; mode?: 'sail' | 'stills' | 'hold' } | undefined;

  return {
    moor(boats: readonly Vessel[]) {
      // A fresh scene has no local hulls to remember vacant slots across replay.
      const placed = boats.every(boat => boat.berth !== undefined)
        ? berths.map((_, index) => boats.find(boat => boat.berth === index))
        : assignBerths(berths.map(b => b.boat), boats);
      let changed = false;
      for (const [i, berth] of berths.entries()) {
        const boat = placed[i];
        if (berth.boat?.id !== boat?.id) {
          if (trip?.berth === berth) trip = undefined;
          berth.position(0, 0);
        }
        berth.boat = boat;
        // Apply a changed draft or size only once the returning hull is tied up.
        if (trip?.berth === berth) continue;
        changed = berth.build(boat ? [boat] : []) || changed;
      }
      return changed;
    },
    sail(id: string, now: number) {
      const berth = berths.find(b => b.boat?.id === id);
      if (!berth || trip) return false;
      trip = { berth, last: now, elapsed: 0 };
      return true;
    },
    advance(now: number, reduced: boolean) {
      if (!trip) return false;
      // A suspended canvas must not skip the bridge or the return leg.
      // Once reduced motion takes over, never restart a sweep mid-passage.
      trip.mode ??= reduced ? 'stills' : 'sail';
      const frame = Math.max(0, now - trip.last);
      trip.last = now;
      if (trip.mode === 'sail' && reduced) {
        trip.mode = 'hold';
        trip.elapsed = 0;
        return true;
      }
      trip.elapsed += trip.mode === 'sail' ? Math.min(frame, 250) : frame;
      const { mode, elapsed } = trip;
      if (mode === 'hold' && elapsed < 800) return true;
      if (mode === 'stills' && elapsed < 1600) {
        // Show the two sides of the passage without sweeping the boat across the screen.
        trip.berth.position(elapsed < 800 ? trip.berth.approach : 1, 0);
      } else if (mode !== 'sail' || elapsed >= 2 * (leg + turn)) {
        trip.berth.position(0, 0);
        if (trip.berth.boat) trip.berth.build([trip.berth.boat]);
        trip = undefined;
      } else {
        const returning = elapsed >= leg + turn;
        const local = returning ? elapsed - leg - turn : elapsed;
        const t = MathUtils.smoothstep(local, 0, leg);
        const rotation = Math.PI * MathUtils.smoothstep(local, leg, leg + turn);
        trip.berth.position(returning ? 1 - t : t, returning ? Math.PI + rotation : rotation);
      }
      return true;
    },
    get positions() {
      return new Map(berths.flatMap(({ boat, carrier }) => boat ? [[boat.id, carrier.position] as const] : []));
    },
    get sailing() { return trip !== undefined; },
  };
}
