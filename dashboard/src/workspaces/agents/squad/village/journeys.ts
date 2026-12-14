import * as T from 'three';
import { weather } from './overgrowth.ts';
import { boatWear, type Wear } from './wear.ts';
import { squadHash } from '../layout.ts';
import { boatDesign, gardenSpirit, riverboat } from './crafts.ts';
import { appleTree, distress } from './signals.ts';
import { orchardCenter, stream } from './geography.ts';
import { ball, batch, box, dispose, group, v } from './models.ts';
import { boatScales, boatState, failedCI, workName, type Destination } from './work.ts';

interface Pier {
  root: T.Group;
  base: T.Vector3;
  state: string;
  label: string | undefined;
  seed: number;
  launch: number;
  failed: boolean;
  layer: number | undefined;
  wear: Wear;
}

export function courier(mail: T.Object3D, color: string) {
  const body = group(mail);
  ball(body, '#743449', 0, 0, 0, 0.086, 0.09, 0.23);
  const wings = [-1, 1].map((sign) => ball(body, color, sign * 0.18, 0.08, 0, 0.24, 0.053, 0.19));
  return { body, wings };
}

export function journeys(scene: T.Object3D) {
  let orchard: T.Group | undefined;
  const places = new Map<string, Pier>();
  const berths = new Map<string, number>();
  const mail = new T.Group();
  let focus: string | undefined;
  let departed = -Infinity;
  const couriers: { body: T.Group; route: T.QuadraticBezierCurve3; wings: T.Mesh[] }[] = [];
  function assignBerths(
    all: ReadonlyMap<string, Destination>, entries: Destination[], priority: string | undefined, maxBoats: number,
  ) {
    const boats = entries.filter((d) => d.item.kind === 'pr');
    for (const [id, berth] of berths)
      if (berth >= maxBoats || all.get(id)?.item.kind !== 'pr') berths.delete(id);
    const arrivals = boats.filter((d) => !berths.has(d.item.id))
      .sort((a, b) => a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0);
    const occupied = new Set(berths.values());
    let free = 0;
    let overflowBerth = maxBoats - 1;
    for (const { item } of arrivals) {
      while (occupied.has(free)) free++;
      if (free >= maxBoats) break;
      overflowBerth = free;
      berths.set(item.id, free++);
    }
    if (priority && all.get(priority)?.item.kind === 'pr' && !berths.has(priority)) {
      for (const [id, berth] of berths)
        if (berth === overflowBerth) berths.delete(id);
      berths.set(priority, overflowBerth);
    }
  }

  function update(
    all: ReadonlyMap<string, Destination>,
    selected: string | null,
    resident: string | null,
    homes: ReadonlyMap<string, T.Vector3>,
    centers: T.Vector3[],
    time: number,
    still: boolean,
    operatorDestination?: string,
  ) {
    const priority = selected ?? operatorDestination;
    const nextFocus = JSON.stringify([selected, resident]);
    if (focus !== nextFocus) departed = still ? -Infinity : time;
    focus = nextFocus;
    // A boat uses the pool between two bridges. Bring an overflow link into view on demand.
    const maxBoats = Math.max(2, Math.round(Math.max(...centers.map((p) => Math.abs(p.z))) / 29) * 4);
    const entries = [...all.values()];
    const scale = boatScales(entries);
    const wanted: Destination[] = [];
    function add(candidates: Destination[], cap: number) {
      const shown = candidates.slice(0, cap);
      const chosen = priority && all.get(priority);
      if (chosen && candidates.includes(chosen) && !shown.includes(chosen)) shown[cap - 1] = chosen;
      wanted.push(...shown);
    }
    assignBerths(all, entries, priority, maxBoats);
    for (const id of berths.keys()) wanted.push(all.get(id)!);
    add(
      entries.filter((d) => d.item.kind === 'issue' && d.residents.length),
      centers.length,
    );
    const wild = entries.filter((d) => d.item.kind !== 'pr' && !d.residents.length);
    const grove = orchardCenter(centers);
    const showGrove = wild.length > 0 || homes.size === 0;
    if (orchard && (!showGrove || !orchard.position.equals(grove))) {
      dispose(orchard);
      orchard = undefined;
    }
    if (showGrove && !orchard) {
      orchard = group(scene, grove.x, grove.y, grove.z);
      for (const x of [-4.2, -1.58, 1.58, 4.2]) appleTree(orchard, x, -2.39 + 0.64 * Math.cos(x));
      for (const side of [-1, 1]) appleTree(orchard, side * 5.21, 1.03);
      for (let j = -12; j <= 12; j++)
        ball(orchard, j % 2 ? '#dfb569' : '#e7ce91', j * 0.38, 0.06, 2.13 + j * j * 0.009, 0.23, 0.068, 0.2);
      batch(orchard);
    }
    add(wild, 3);
    let bud = 0;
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
        const berth = berths.get(item.id)!;
        const slot = Math.floor(berth / 2);
        const z = (berth % 2 ? -1 : 1) * (Math.floor(slot / 2) * 29 + (slot % 2 ? 19 : 7));
        base = v(stream(z), 0.12, z);
      } else if (!residents.length) {
        base = grove.clone();
        base.x = [0, -3, 3][bud++]! + grove.x;
        base.z = bud === 1 ? 1 : 0.19;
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
      const gardener = state === 'garden' && residents.length === 1 && residents[0]?.threadId ? residents[0] : undefined;
      const last = places.get(item.id);
      const label = item.kind === 'pr' ? workName(item) : undefined;
      const failed = failedCI(item);
      const layer = item.kind === 'pr' ? item.stack?.layers.find((l) => l.id === item.id)?.position : undefined;
      const wear = item.kind === 'pr' ? boatWear(item).level : 0;
      if (last?.state === state && last.root.scale.x === scale(item.id) && last.label === label && last.root.userData.actorId === gardener?.id &&
        last.root.userData.threadId === gardener?.threadId && last.wear === wear && last.failed === failed && last.layer === layer && last.base.equals(base))
        continue;
      if (last) dispose(last.root);
      const seed = squadHash(item.id);
      const root = state === 'garden' ? gardenSpirit(scene, seed, !!gardener) : riverboat(scene, state, seed, label, boatDesign(seed));
      if (gardener) root.userData = { actorId: gardener.id, threadId: gardener.threadId };
      weather(root, wear, 'boat');
      // Indigo pennants belong only to verified native stacks. The inspector
      // gives the exact position when more than four layers share the mast.
      if (layer) {
        const mast = root.getObjectByName('pennant')!.position;
        const pennant = group(root, mast.x, mast.y + 0.29, mast.z);
        box(pennant, '#503040', 0, 0.32, 0, 0.045, 0.72, 0.045);
        for (let n = 0; n < Math.min(4, layer); n++)
          box(pennant, '!#9582ff', -0.27, 0.58 - n * 0.154, 0, 0.53, 0.11, 0.06);
      }
      if (failed) distress(root, 0.28, 3.37, 0.28, 1.07);
      root.scale.setScalar(scale(item.id));
      root.position.copy(base);
      batch(root);
      places.set(item.id, {
        root,
        base,
        state,
        label,
        seed: seed % 31,
        failed,
        layer,
        wear,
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
      if (target && !members.length) {
        for (let j = 0; j < 32; j++) {
          const a = (j * Math.PI) / 16;
          ball(
            mail,
            '!#fff1a8',
            place.base.x + 1.31 * Math.cos(a),
            0.11,
            place.base.z + 1.31 * Math.sin(a),
            0.055,
          );
        }
      }
      const color = place.state === 'garden' ? '!#ffb9db' : '!#fff9a4';
      const senders = target ? members : members.filter((a) => a.id === resident);
      for (const sender of senders.slice(0, 8)) {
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
        if (!sender.threadId || couriers.length >= 8) continue;
        const { body, wings } = courier(mail, color);
        body.userData = { actorId: sender.id, threadId: sender.threadId };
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
    for (const { body, route, wings } of couriers) {
      const at = T.MathUtils.smoothstep(t - departed, 0, 1.35);
      body.visible = at < 1;
      if (!body.visible) continue;
      route.getPoint(at, body.position);
      body.lookAt(route.getPoint(Math.min(at + 0.01, 1)));
      body.scale.setScalar(0.4 + Math.sin(at * Math.PI) * 0.94);
      for (const [side, wing] of wings.entries())
        wing.rotation.z = (side ? 1 : -1) * (0.42 + 0.76 * Math.sin(t * 14));
    }
  }
  return { places, update, tick };
}
