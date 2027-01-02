import * as T from 'three';
import { squadHash } from '../layout.ts';
import { creature } from './creatures.ts';
import { placeLabels } from './labelStack.ts';
import { dispose, v } from './models.ts';
import { residentTravel, stepResident } from './residentTravel.ts';
import type { springTraveller } from './springCast.ts';
import type { WalkCharacter } from './walkPeople.ts';
import { lively, signHeight, workScene } from './workScene.ts';

type Role = WalkCharacter['role'];
type Figure = {
  actor: T.Group;
  height: number;
  travel?: ReturnType<typeof residentTravel>;
  walking?: boolean;
  /** Its last frame asked for another at once. */
  moving?: boolean;
  /** The door where it was last drawn standing. */
  door?: string | undefined;
  pose?: ReturnType<typeof creature>['pose'];
  scene?: ReturnType<typeof workScene>;
};
/** Work farther from the camera than this keeps its pose and prop without moving. */
const livelyRange = 22;
/** A sphere of this size around the middle of a body holds its props too. */
const workReach = 1.4;
/** Panels over the street that a name must not cover. */
// The sign is a card. The menu is a card on a narrow panel and a column of controls on a wide one, so measure its targets.
const panels = '.td-coast-card, .td-walk-action, .td-walk-work, .td-walk-sign, .td-walk-sign :is(button, select), ' +
  '.td-walk-menu :is(button, select, input, summary), ' +
  '.td-walk-actions button, .td-symbol-open, .td-walk-enter, .td-walk-dock, .td-walk-views';

export function walkCharacters(
  scene: T.Scene,
  player: ReturnType<typeof springTraveller>,
  gateScale: number,
  shop?: T.Group,
) {
  const figures = new Map<Role, Figure>(), here = v(), reach = new T.Sphere();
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
  let busy: Figure[] = [];
  /** Draws one frame of a figure's work. Returns true while it needs another at once. Work at one spot only makes the figure `busy`. */
  function perform(figure: Figure, now: number, still: boolean, walking: boolean, near: boolean) {
    const { active, status, work } = figure.actor.userData as WalkCharacter;
    const { scene, pose } = figure;
    if (!scene || !pose) return false;
    const pending = scene.follow(work, now, { still, away: walking });
    const working = !still && near && !walking && lively(scene.kind);
    if (working) busy.push(figure);
    const seconds = working || (walking && !still) ? now / 1000 : 0;
    pose(seconds, active, false, status === 'failed' ? 'failed' : status === 'request', false,
      walking ? active : scene.kind === 'working');
    scene.pose(seconds, { away: walking });
    return walking || pending;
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
          figure = { actor: rig.root, pose: rig.pose, scene: workScene(rig.root), height: 2.45 };
        }
        if (figure.actor.userData.role !== role) place(figure, role);
      }
      const before = figure.actor.userData;
      if (before.role !== role || before.actorId !== actorId || before.threadId !== threadId ||
          before.active !== active || before.status !== status || before.action !== person.action ||
          before.name !== person.name || before.requests !== person.requests ||
          before.visit?.key !== person.visit?.key || before.visit?.scope !== person.visit?.scope ||
          before.visit?.at !== person.visit?.at || before.visit?.reason !== person.visit?.reason ||
          before.visit?.path !== person.visit?.path || before.visit?.rank !== person.visit?.rank || before.work !== person.work) {
        if (figure.travel && !person.visit) {
          delete figure.travel;
          delete figure.walking;
          delete figure.moving;
          delete figure.door;
          stepResident(figure.actor, 0);
        }
        const first = !before.actorId;
        figure.actor.userData = { ...person };
        // The next frame holds a quick change. A body that has just appeared, or has no visit to draw, starts at once.
        if (first || !person.visit) perform(figure, 0, true, false, false);
        changed = true;
      }
      figures.set(role, figure);
    }
    for (const guest of guests.values()) dispose(guest.actor);
    return changed || guests.size > 0;
  }
  /**
   * `yard` reports where a thread was last drawn at home. `inside` is the door of an open room. The line at that door
   * is out of sight, so a thread that has arrived takes a new place in it without a walk.
   */
  function advance(streets: Parameters<ReturnType<typeof residentTravel>>[1], now: number, still: boolean,
    yard?: (actorId: string) => T.Vector3 | undefined, eye?: T.Vector3, inside?: string) {
    let moving = false;
    busy = [];
    for (const figure of figures.values()) {
      const { actor } = figure;
      const { visit, actorId } = actor.userData as WalkCharacter;
      const near = () => !eye || actor.getWorldPosition(here).distanceToSquared(eye) <= livelyRange ** 2;
      if (!visit) {
        if (actor.visible && perform(figure, now, still, false, near())) moving = true;
        continue;
      }
      const home = figure.travel ? undefined : yard?.(actorId);
      const point = (figure.travel ??= residentTravel())(visit, streets, now,
        still || (inside !== undefined && visit.key === inside && figure.door === inside), home);
      actor.visible = !!point;
      figure.moving = false;
      if (!point) continue;
      actor.scale.setScalar(gateScale);
      actor.position.copy(point.at);
      actor.rotation.y = point.angle;
      actor.position.y += .105 * gateScale * Math.abs(point.stride);
      stepResident(actor, point.stride);
      figure.walking = point.walking;
      figure.door = point.walking ? undefined : visit.key;
      figure.moving = perform(figure, now, still, point.walking, point.walking || near());
      if (figure.moving) moving = true;
    }
    return moving;
  }
  // A room admits the guest at its gate, or the threads that `actorIds` names.
  function admits(role: Role, { actor }: Figure, key?: string, actorIds?: readonly string[]) {
    const { actorId, visit } = actor.userData as WalkCharacter;
    return !!key && visit?.key === key && (actorIds ? actorIds.includes(actorId) : role === 'gate');
  }
  // Only an arrived resident at this exact file can appear in the entrance.
  // No file-level observation establishes attendance at a function bench. `actorIds` names the threads with that
  // proof, and the guests come back in that order.
  function enter(key?: string, actorIds?: readonly string[]) {
    const guests: T.Group[] = [];
    for (const [role, figure] of figures) {
      if (role !== 'gate' && !role.startsWith('file-')) continue;
      const { actor, walking } = figure;
      actor.visible = !walking && admits(role, figure, key, actorIds);
      if (!actor.visible) continue;
      actor.scale.setScalar(gateScale);
      guests.push(actor);
    }
    const order = (actor: T.Group) => actorIds?.indexOf(actor.userData.actorId) ?? 0;
    return guests.sort((a, b) => order(a) - order(b));
  }
  /** Whether a guest that `enter` would admit is still on its way, or is changing its work. */
  const expects = (key?: string, actorIds?: readonly string[]) =>
    [...figures].some(([role, figure]) => !!figure.moving && admits(role, figure, key, actorIds));
  function labels(canvas: HTMLCanvasElement, camera: T.Camera, inspecting = false) {
    const viewport = canvas.closest('.td-town-viewport') ?? canvas.parentElement;
    const point = v(), shown: { button: HTMLElement; x: number; y: number }[] = [];
    for (const [role, { actor, height, walking, scene }] of figures) {
      const button = viewport?.querySelector<HTMLElement>('[data-character="' + role + '"]');
      if (!button) continue;
      actor.localToWorld(point.set(0, height + (walking ? 0 : signHeight(scene?.kind)), 0)).project(camera);
      const visible = !inspecting && actor.visible && (!role.startsWith('file-') ||
        actor.position.distanceToSquared(camera.position) <= 100) && Math.abs(point.x) < 1 && Math.abs(point.y) < .94 && Math.abs(point.z) < 1;
      button.hidden = !visible;
      if (!visible) continue;
      const inferred = button.querySelector<HTMLElement>('[data-inferred]');
      if (inferred) inferred.style.display = walking ? 'block' : 'none';
      shown.push({ button, x: (point.x + 1) / 2, y: (1 - point.y) / 2 });
    }
    // Threads at one door stand close together. Read every size before moving any label.
    if (!shown.length) return;
    const frame = shown[0]!.button.offsetParent ?? canvas, origin = frame.getBoundingClientRect();
    const boxes = shown.map(({ button, x, y }) => {
      const { offsetWidth: width, offsetHeight: height } = button;
      return { left: Math.min(Math.max(0, x * frame.clientWidth - width / 2), frame.clientWidth - width), bottom: y * frame.clientHeight, width, height };
    });
    const targets = Array.from(viewport!.querySelectorAll(panels));
    const observations = viewport!.closest('.td-squad')?.querySelector('.td-squad-status .td-squad-coverage');
    if (observations) targets.push(observations);
    const obstacles = targets.map(panel => {
      const { left, bottom, width, height } = panel.getBoundingClientRect();
      return { left: left - origin.left, bottom: bottom - origin.top, width, height };
    }).filter(panel => panel.width && panel.height);
    const positions = placeLabels(boxes, obstacles, frame.clientWidth, frame.clientHeight,
      shown.findIndex(({ button }) => button.dataset.character === 'traveller'));
    shown.forEach(({ button, x, y }, i) => {
      const position = positions[i], box = boxes[i]!;
      button.hidden = !position;
      if (!position) return;
      const center = position.left === box.left ? x : (position.left + box.width / 2) / frame.clientWidth;
      const rise = box.bottom - position.bottom;
      button.style.setProperty('--character-x', center * 100 + 'cqi');
      button.style.top = rise ? `calc(${y * 100}% - ${rise}px)` : y * 100 + '%';
    });
  }
  return {
    update, labels, advance, enter, expects,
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
    /** Someone near the camera and inside its view is at work. Its motion can keep the slow pace of the water. */
    busy: (view: T.Frustum) => busy.some(({ actor, height }) =>
      view.intersectsSphere(reach.set(actor.localToWorld(here.set(0, height / 2, 0)), workReach))),
    get gate() { return figures.get('gate')?.actor; },
  };
}
