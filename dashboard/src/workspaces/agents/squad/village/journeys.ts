import * as T from 'three';
import { squadHash } from '../layout.ts';
import { riverboat, gardenSpirit } from './crafts.ts';
import { stream } from './landscape.ts';
import { ball, batch, dispose, group, v } from './models.ts';
import { boatState, type Destination } from './work.ts';

interface Pier {
  root: T.Group;
  base: T.Vector3;
  state: string;
  seed: number;
  launch: number;
}

export function journeys(scene: T.Scene) {
  const places = new Map<string, Pier>();
  const mail = new T.Group();
  const couriers: { body: T.Group; route: T.QuadraticBezierCurve3; wings: T.Mesh[] }[] = [];
  function update(
    all: ReadonlyMap<string, Destination>,
    selected: string | null,
    resident: string | null,
    homes: ReadonlyMap<string, T.Vector3>,
    centers: T.Vector3[],
    time: number,
    still: boolean,
  ) {
    // A boat uses the pool between two bridges. Bring an overflow link into view on demand.
    const maxBoats = Math.max(2, Math.round(Math.max(...centers.map((p) => Math.abs(p.z))) / 10.5) * 2);
    let boats = 0;
    const entries = [...all.values()];
    const wanted = entries
      .filter(({ item }) => item.kind === 'pr')
      .slice(0, maxBoats)
      .concat(entries.filter(({ item }) => item.kind === 'issue').slice(0, centers.length));
    const chosen = selected && all.get(selected);
    if (chosen && !wanted.includes(chosen)) {
      const i = wanted.map((d) => d.item.kind).lastIndexOf(chosen.item.kind);
      if (i >= 0) wanted[i] = chosen;
    }
    const retain = new Set(wanted.map((d) => d.item.id));
    for (const [key, place] of places)
      if (!retain.has(key)) {
        dispose(place.root);
        places.delete(key);
      }
    const plots = new Set<number>();
    for (const { item, residents } of wanted) {
      let base: T.Vector3;
      if (item.kind === 'pr') {
        const z = (boats % 2 ? -1 : 1) * (Math.floor(boats / 2) + 0.5) * 10.5;
        boats++;
        base = v(stream(z), 0.12, z);
      } else {
        const home = homes.get(residents[0]!.id)!;
        let i = 0,
          nearest = Infinity;
        for (const [j, center] of centers.entries()) {
          const dist = center.distanceToSquared(home);
          if (!plots.has(j) && dist < nearest) {
            i = j;
            nearest = dist;
          }
        }
        plots.add(i);
        base = centers[i]!.clone();
        base.z -= 1.32;
      }
      const state = item.kind === 'pr' ? boatState(item) : 'garden';
      const last = places.get(item.id);
      if (last?.state === state && last.base.equals(base)) continue;
      if (last) dispose(last.root);
      const seed = squadHash(item.id);
      const root = state === 'garden' ? gardenSpirit(scene, seed) : riverboat(scene, state, seed);
      root.position.copy(base);
      batch(root);
      places.set(item.id, {
        root,
        base,
        state,
        seed: seed % 31,
        launch: state === 'merged' && last && last.state !== 'merged' && !still ? time : -Infinity,
      });
    }
    dispose(mail);
    mail.clear();
    couriers.length = 0;
    scene.add(mail);
    const target = selected ? all.get(selected) : undefined;
    for (const [id, place] of places) {
      const members = all.get(id)!.residents;
      if (target ? target.item.id !== id : !resident) continue;
      const color = place.state === 'garden' ? '!#ffb9db' : '!#fff9a4';
      const senders = target ? members : members.filter((a) => a.id === resident);
      for (const sender of senders) {
        const source = homes.get(sender.id)!.clone();
        source.y = 1.8;
        const end = place.base.clone();
        end.y = 2.34;
        const bend = source.clone().lerp(end, 0.5);
        bend.x += 1.24;
        bend.y = 4.2 + Math.min(5, source.distanceTo(end) * 0.18);
        const route = new T.QuadraticBezierCurve3(source, bend, end);
        const n = Math.min(80, Math.ceil(route.getLength() / 0.45));
        for (let i = 1; i < n; i++) {
          const p = route.getPoint(i / n);
          ball(mail, color, p.x, p.y, p.z, i % 4 === 0 ? 0.092 : 0.047);
        }
        for (let i = 0; i < 20; i++) {
          const a = (i * Math.PI) / 10;
          ball(mail, color, source.x + Math.cos(a) * 1.1, 0.08, source.z + Math.sin(a) * 0.95, 0.073);
        }
        if (couriers.length >= 8) continue;
        const body = group(mail);
        ball(body, '#743449', 0, 0, 0, 0.086, 0.09, 0.23);
        const wings = [-1, 1].map((sign) => ball(body, color, sign * 0.18, 0.08, 0, 0.24, 0.053, 0.19));
        couriers.push({ body, route, wings });
      }
    }
    const trails = group(scene);
    for (const obj of [...mail.children]) if (obj instanceof T.Mesh) trails.add(obj);
    batch(trails);
    mail.add(trails);
    return places;
  }
  function tick(t: number) {
    for (const { root, state, base, seed, launch } of places.values()) {
      const u = t * 1.8 + seed;
      root.rotation.z = (state === 'garden' ? 0.045 : 0.036) * Math.sin(u);
      if (state === 'garden') continue;
      const z = base.z + 1.78 * (T.MathUtils.smootherstep(t - launch, 0, 3) - 1);
      root.position.set(stream(z), base.y + 0.052 * Math.cos(u), z);
      root.rotation.y = Math.atan((stream(z + 0.4) - stream(z - 0.4)) / 0.8) + 0.14;
    }
    for (const [i, { body, route, wings }] of couriers.entries()) {
      const at = 0.5 + 0.46 * Math.sin(t * 0.64 + i * 2.1);
      route.getPoint(at, body.position);
      body.lookAt(route.getPoint((at + 0.01) % 1));
      body.scale.setScalar(0.4 + Math.sin(at * Math.PI) * 0.94);
      for (const [side, wing] of wings.entries())
        wing.rotation.z = (side ? 1 : -1) * (0.42 + 0.76 * Math.sin(t * 14 + i));
    }
  }
  return { places, update, tick };
}
