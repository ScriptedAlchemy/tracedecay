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
  pose?: ReturnType<typeof creature>['pose'];
};

export function walkCharacters(
  scene: T.Scene,
  player: ReturnType<typeof springTraveller>,
  gateScale: number,
  shop?: T.Group,
) {
  const figures = new Map<Role, Figure>();
  function place(guest: Figure, role: Role) {
    const { actor } = guest;
    if (role === 'gate') {
      scene.add(actor);
      actor.scale.setScalar(gateScale);
    } else if (shop) {
      // The two positions are fixed to the porch. The costume and expression
      // belong to the thread, regardless of which seat it takes.
      shop.add(actor);
      if (role === 'fox') {
        actor.position.set(-.36, .024, -.155);
        actor.rotation.y = 0;
        actor.scale.setScalar(.43 * 1.15);
      } else {
        actor.position.set(1.19, .145, .42);
        actor.rotation.y = -.3;
        actor.scale.setScalar(.365 * .93);
      }
    }
  }
  function update(people: readonly WalkCharacter[]) {
    let changed = false;
    const guests = new Map<string, Figure>();
    for (const [role, figure] of figures) {
      if (role !== 'traveller') guests.set(figure.actor.userData.actorId, figure);
    }
    if (figures.has('traveller') && !people.some(p => p.role === 'traveller')) {
      player.actor.userData = {};
      player.action('focused');
      changed = true;
    }
    figures.clear();
    for (const person of people) {
      const { role, actorId, threadId, active, status } = person;
      if (figures.has(role)) continue;
      let figure: Figure;
      if (role === 'traveller') {
        figure = player;
        if (player.actor.userData.action !== person.action) player.action(person.action ?? 'focused');
      } else {
        if (role !== 'gate' && !shop) continue;
        const previous = guests.get(actorId);
        if (previous?.actor.userData.threadId === threadId) {
          figure = previous;
          guests.delete(actorId);
        } else {
          const seed = squadHash(actorId);
          const rig = creature(seed % 4, seed);
          rig.root.traverse(part => (part.castShadow = false));
          figure = { actor: rig.root, pose: rig.pose, height: 2.45 };
        }
        if (figure.actor.userData.role !== role) place(figure, role);
      }
      const before = figure.actor.userData;
      if (before.role !== role || before.actorId !== actorId || before.threadId !== threadId ||
          before.active !== active || before.status !== status || before.action !== person.action ||
          before.name !== person.name || before.requests !== person.requests) {
        figure.pose?.(0, active, false, status === 'failed' ? 'failed' : status === 'request');
        figure.actor.userData = { ...person };
        changed = true;
      }
      figures.set(role, figure);
    }
    for (const guest of guests.values()) dispose(guest.actor);
    return changed || guests.size > 0;
  }
  function labels(canvas: HTMLCanvasElement, camera: T.Camera, inspecting = false) {
    const point = v();
    for (const [role, { actor, height }] of figures) {
      const button = (canvas.closest('.td-town-viewport') ?? canvas.parentElement)?.querySelector<HTMLElement>('[data-character="' + role + '"]');
      if (!button) continue;
      actor.localToWorld(point.set(0, height, 0)).project(camera);
      const visible = !inspecting && actor.visible && Math.abs(point.x) < 1 && Math.abs(point.y) < .94 && Math.abs(point.z) < 1;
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
    moveKeepers(next: T.Group) {
      shop = next;
      for (const role of ['fox', 'rabbit'] as const) {
        const keeper = figures.get(role);
        if (keeper) shop.add(keeper.actor);
      }
    },
    showLive(live: boolean) {
      player.actor.visible = live;
      for (const { actor } of figures.values()) actor.visible = live;
    },
    get gate() { return figures.get('gate')?.actor; },
  };
}
