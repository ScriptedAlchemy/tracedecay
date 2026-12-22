import * as T from 'three';
import { squadHash } from '../layout.ts';
import { creature } from './creatures.ts';
import { dispose, v } from './models.ts';
import { residentTravel, stepResident } from './residentTravel.ts';
import type { springTraveller } from './springCast.ts';
import type { WalkCharacter } from './walkPeople.ts';

type Role = WalkCharacter['role'];
type Figure = {
  actor: T.Group;
  height: number;
  travel?: ReturnType<typeof residentTravel>;
  walking?: boolean;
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
    if (role === 'gate' || role.startsWith('file-')) {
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
        if ((role === 'fox' || role === 'rabbit') && !shop) continue;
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
          before.name !== person.name || before.requests !== person.requests ||
          before.visit?.key !== person.visit?.key || before.visit?.scope !== person.visit?.scope ||
          before.visit?.at !== person.visit?.at || before.visit?.reason !== person.visit?.reason ||
          before.visit?.path !== person.visit?.path) {
        if (figure.travel && !person.visit) {
          delete figure.travel;
          delete figure.walking;
          stepResident(figure.actor, 0);
        }
        figure.pose?.(0, active, false, status === 'failed' ? 'failed' : status === 'request');
        figure.actor.userData = { ...person };
        changed = true;
      }
      figures.set(role, figure);
    }
    for (const guest of guests.values()) dispose(guest.actor);
    return changed || guests.size > 0;
  }
  /** `yard` reports where a thread was last drawn at home. */
  function advance(streets: Parameters<ReturnType<typeof residentTravel>>[1], now: number, still: boolean,
    yard?: (actorId: string) => T.Vector3 | undefined) {
    let moving = false;
    for (const figure of figures.values()) {
      const { actor } = figure;
      const { visit, active, status, actorId } = actor.userData as WalkCharacter;
      if (!visit) continue;
      const home = figure.travel ? undefined : yard?.(actorId);
      const point = (figure.travel ??= residentTravel())(visit, streets, now, still, home);
      actor.visible = !!point;
      if (!point) continue;
      actor.position.copy(point.at);
      actor.rotation.y = point.angle;
      actor.position.y += .105 * gateScale * Math.abs(point.stride);
      stepResident(actor, point.stride);
      figure.pose?.(point.walking ? now / 1000 : 0, active, false, status === 'failed' ? 'failed' : status === 'request');
      figure.walking = point.walking;
      moving ||= point.walking;
    }
    return moving;
  }
  // Only an arrived resident at this exact file can appear in the entrance.
  // No file-level observation establishes attendance at a function bench.
  function enter(key?: string) {
    const guest = figures.get('gate');
    for (const [role, figure] of figures) {
      if (role === 'gate' || role.startsWith('file-')) {
        figure.actor.visible = role === 'gate' && !!key && !figure.walking && figure.actor.userData.visit?.key === key;
      }
    }
    return guest?.actor.visible ? guest.actor : undefined;
  }
  function labels(canvas: HTMLCanvasElement, camera: T.Camera, inspecting = false) {
    const point = v();
    for (const [role, { actor, height, walking }] of figures) {
      const button = (canvas.closest('.td-town-viewport') ?? canvas.parentElement)?.querySelector<HTMLElement>('[data-character="' + role + '"]');
      if (!button) continue;
      actor.localToWorld(point.set(0, height, 0)).project(camera);
      const visible = !inspecting && actor.visible && (!role.startsWith('file-') ||
        actor.position.distanceToSquared(camera.position) <= 100) && Math.abs(point.x) < 1 && Math.abs(point.y) < .94 && Math.abs(point.z) < 1;
      button.hidden = !visible;
      if (!visible) continue;
      const inferred = button.querySelector<HTMLElement>('[data-inferred]');
      if (inferred) inferred.style.display = walking ? 'block' : 'none';
      button.style.setProperty('--character-x', (point.x + 1) * 50 + 'cqi');
      button.style.top = (1 - point.y) * 50 + '%';
    }
  }
  return {
    update, labels, advance, enter,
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
