import * as T from 'three';
import { squadHash } from '../layout.ts';
import { creature } from './creatures.ts';
import { dispose, v } from './models.ts';
import type { springTraveller } from './springCast.ts';
import type { WalkCharacter } from './walkPeople.ts';

type Role = WalkCharacter['role'];
type Figure = {
  actor: T.Group;
  height: number;
};

export function walkCharacters(
  scene: T.Scene,
  player: ReturnType<typeof springTraveller>,
  gateScale: number,
  makeKeeper?: (role: 'fox' | 'rabbit') => Figure,
) {
  const figures = new Map<Role, Figure>();
  function make(person: WalkCharacter): Figure | undefined {
    if (person.role === 'traveller') {
      player.action(person.action ?? 'focused');
      return player;
    }
    if (person.role !== 'gate') return makeKeeper?.(person.role);
    const seed = squadHash(person.actorId);
    const guest = creature(seed % 4, seed);
    guest.pose(0, person.active, false, person.requests > 0);
    guest.root.scale.setScalar(gateScale);
    scene.add(guest.root);
    return { actor: guest.root, height: 2.3 };
  }
  function update(people: readonly WalkCharacter[]) {
    let changed = false;
    for (const [role, figure] of figures) {
      const owner = figure.actor.userData;
      const person = people.find(p => p.role === role);
      if (person && person.actorId === owner.actorId && person.threadId === owner.threadId &&
        (role !== 'gate' || (person.active === owner.active && person.requests === owner.requests))) {
        if (role === 'traveller' && person.action !== owner.action) {
          player.action(person.action ?? 'focused');
          changed = true;
        }
        figure.actor.userData = { ...person };
        continue;
      }
      if (role === 'traveller') {
        player.actor.userData = {};
        player.action('focused');
      } else dispose(figure.actor);
      figures.delete(role);
      changed = true;
    }
    for (const person of people) {
      if (figures.has(person.role)) continue;
      const figure = make(person);
      if (!figure) continue;
      figure.actor.userData = { ...person };
      figure.actor.traverse(o => (o.castShadow = false));
      figures.set(person.role, figure);
      changed = true;
    }
    return changed;
  }
  function labels(canvas: HTMLCanvasElement, camera: T.Camera) {
    const point = v();
    for (const [role, { actor, height }] of figures) {
      const button = canvas.parentElement?.querySelector<HTMLElement>('[data-character="' + role + '"]');
      if (!button) continue;
      actor.localToWorld(point.set(0, height, 0)).project(camera);
      const visible = actor.visible && Math.abs(point.x) < 1 && Math.abs(point.y) < 0.94 && Math.abs(point.z) < 1;
      button.hidden = !visible;
      if (!visible) continue;
      button.style.left = (point.x + 1) * 50 + '%';
      button.style.top = (1 - point.y) * 50 + '%';
    }
  }
  return {
    update, labels,
    get positions() {
      const points = new Map<string, T.Vector3>();
      for (const { actor } of figures.values()) {
        if (actor.visible) points.set(actor.userData.actorId, actor.getWorldPosition(v()));
      }
      return points;
    },
    moveKeepers(shop: T.Group) {
      for (const role of ['fox', 'rabbit'] as const) {
        const keeper = figures.get(role);
        if (keeper) shop.add(keeper.actor);
      }
    },
    showLive(live: boolean) {
      player.actor.visible = live;
      for (const [role, { actor }] of figures) {
        if (role !== 'gate') actor.visible = live;
      }
    },
    get gate() { return figures.get('gate')?.actor; },
  };
}
