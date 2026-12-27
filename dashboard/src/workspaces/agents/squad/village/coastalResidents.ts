import * as T from 'three';
import { occupations, outcomesAt, setback, stations, stationApproach, walkCycle, type RecordedActivity } from './activity.ts';
import { creature } from './creatures.ts';
import { squadHash } from '../layout.ts';
import { gardenSpirit } from './crafts.ts';
import type { Destination } from './work.ts';
import { homeFor } from './history.ts';
import { ball, batch, dispose, group, v } from './models.ts';
import { parcels } from './parcels.ts';
import type { Moment } from './playback.ts';
import { replayMotion, turnToward } from './replayMotion.ts';
import { working, type Resident } from './residents.ts';
import { distress } from './signals.ts';
import { yard } from './workshops.ts';
import { stepResident } from './residentTravel.ts';
import { river } from './springRoutes.ts';
import { residentStatus, residentThread } from './walkPeople.ts';
import { lively, workScene } from './workScene.ts';
import { workOf } from './workState.ts';

type Stance = { x: number; z: number; turn: number; step: number };
export type Gate = { at: T.Vector3; facing: number };
type Occupant = {
  root: T.Group;
  work: T.Group;
  key: string;
  rig?: ReturnType<typeof creature> & { scene: ReturnType<typeof workScene> };
  task?: string | undefined;
  motion?: { goal: string; from: Stance; drawn: Stance; start: number; duration: number };
};

// Workbench coordinates are local to each doorstep. The street determines its
// orientation and height, including for recorded work at a terraced address.
const house = { x: 0, z: 0 };
const at = { x: -.94, z: 3.7 };

function placeYard(root: T.Group, gate: Gate) {
  root.scale.setScalar(.32);
  root.rotation.y = gate.facing + Math.PI;
  root.position.copy(gate.at).add(v(1.08, 0, -1.03).applyQuaternion(root.quaternion));
}

export function stationAt(gate: Gate, activity: RecordedActivity) {
  const root = new T.Group();
  placeYard(root, gate);
  const { x, z } = stations[activity];
  return root.localToWorld(v(x, 0, z));
}

/** Holds a resident with its props at every bench of the yard and all along its round trip there. */
export const beat = { center: v(0, 1.5, 5), radius: 5 };

export function coastalResidents(parent: T.Group) {
  const mounted = new Map<string, Occupant>();
  const threads = new Map<string, string>();
  const replays = new Map<string, ReturnType<typeof replayMotion>>();
  const post = parcels(parent);
  let links = group(parent);
  let moment: Moment | undefined;
  let time = 0, flyingUntil = 0;
  const flowers = new Map<string, T.Group>();
  // Keep a single planter beside each participating door. Choosing another
  // issue at the same address replaces the flower, never the resident.
  function plant(places: ReadonlyMap<string, Destination>, doors: ReadonlyMap<string, Gate>,
    cottage: Gate | undefined, selected: string | null) {
    const used = new Set<Gate>();
    const entries = [...places.values()].filter(d => d.item.kind === 'issue');
    entries.sort((a, b) => Number(b.item.id === selected) - Number(a.item.id === selected));
    const planted = new Map<string, T.Vector3>();
    for (const { item, residents } of entries) {
      const gate = residents.length ? residents.map(r => doors.get(r.id)).find(Boolean) : cottage;
      if (!gate || used.has(gate)) continue;
      used.add(gate);
      let flower = flowers.get(item.id);
      if (!flower) {
        flower = gardenSpirit(parent, squadHash(item.id), false);
        flower.userData.workId = item.id;
        flower.scale.setScalar(.26);
        batch(flower);
        flowers.set(item.id, flower);
      }
      flower.rotation.y = gate.facing + Math.PI;
      flower.position.copy(gate.at).add(v(-1.05, 0, .1).applyQuaternion(flower.quaternion));
      planted.set(item.id, flower.position);
      if (planted.size >= 16) break;
    }
    for (const [id, flower] of flowers) {
      if (planted.has(id)) continue;
      dispose(flower);
      flowers.delete(id);
    }
    return planted;
  }
  function update(rows: readonly Resident[], positions: ReadonlyMap<string, T.Vector3>, chosen: string | null,
    showLinks: boolean, frozen: boolean, recording?: Moment, still = false) {
    threads.clear();
    for (const row of rows) {
      const thread = residentThread(row);
      if (thread) threads.set(row.actor.id, thread);
    }
    if (post.update(rows, positions, time, frozen)) flyingUntil = time + 2.5;
    if (moment !== recording) {
      // Each doorstep has its own local coordinates and furniture obstacles.
      if (!recording) replays.clear();
      else for (const row of rows) {
        const id = row.actor.id;
        const replay = replays.get(id) ?? replayMotion();
        replay.frame([{ id, at, house, direction: 1, tasks: row.recorded ?? [] }], still);
        replays.set(id, replay);
      }
      moment = recording;
      for (const resident of mounted.values()) {
        delete resident.motion;
        delete resident.task;
      }
    }
    dispose(links);
    links = group(parent);
    if (!showLinks) return;
    for (const { actor } of rows) {
      if (!actor.parentId || actor.link !== 'linked' || (chosen && actor.id !== chosen && actor.parentId !== chosen)) continue;
      const from = positions.get(actor.id), to = positions.get(actor.parentId);
      if (!from || !to) continue;
      const center = from.clone().lerp(to, .5);
      center.y += 6;
      const path = new T.QuadraticBezierCurve3(from, center, to);
      for (const p of path.getPoints(21)) ball(links, '!#fff6ad', p.x, p.y + 1, p.z, .075);
    }
    batch(links);
  }

  const reach = new T.Sphere();
  /**
   * Whether the lens can show someone in this yard, or the canal can mirror them. It never asks where the body
   * stands now: a round trip that is paused out of view would otherwise never come back into it.
   */
  function inView(yard: T.Object3D, lens: T.Frustum) {
    yard.localToWorld(reach.center.copy(beat.center));
    reach.radius = beat.radius * yard.scale.x;
    if (lens.intersectsSphere(reach)) return true;
    reach.center.y = 2 * river.water - reach.center.y;
    return lens.intersectsSphere(reach);
  }
  /** Returns true while it needs another frame at once. Without a `lens`, every body counts as seen. */
  function draw(rows: readonly Resident[], gates: ReadonlyMap<string, Gate>, cast: ReadonlyMap<string, T.Vector3>,
    chosen: string | null, affected: ReadonlySet<string>, dt: number, frozen: boolean, lens?: T.Frustum) {
    if (!frozen) time += dt;
    post.tick(time);
    let animate = time < flyingUntil;
    // Someone at work keeps everyone awake in motion, so a quiet neighbor in view needs the frames too.
    let stirring = false, seen = false;
    // Suppress duplicate bodies only. Keep independent work, links and
    // request controls on their own actor IDs, even for an aliased thread.
    const occupied = new Set([...cast.keys()].map(id => threads.get(id)));
    const owners = new Map<string, Resident>();
    for (const row of rows) {
      const thread = threads.get(row.actor.id);
      if (!thread || occupied.has(thread)) continue;
      const owner = owners.get(thread);
      if (!owner || row.actor.id === chosen || (owner.actor.id !== chosen && row.requests > owner.requests))
        owners.set(thread, row);
    }
    const ids = new Set(rows.map(row => row.actor.id));
    for (const [id, occupant] of mounted) {
      if (ids.has(id)) continue;
      dispose(occupant.root);
      mounted.delete(id);
    }
    for (const row of rows) {
      const { actor } = row;
      const id = actor.id;
      const home = row.home ?? homeFor(actor);
      const gate = gates.get(id)!;
      let resident = mounted.get(id);
      if (!resident) {
        const root = group(parent);
        resident = { root, work: group(root), key: '' };
        mounted.set(id, resident);
      }
      const { root } = resident;
      placeYard(root, gate);
      const tasks = occupations(row);
      const benches = row.recorded ?? tasks.filter((task): task is RecordedActivity => Object.hasOwn(stations, task));
      const task = !row.recorded && benches.find(t => t === resident.task) || benches[0];
      resident.task = task;
      const outcomes = moment ? outcomesAt(id, moment.records) : {};
      const key = JSON.stringify([actor.threadId, home.seed, [...home.paths].slice(0, 4), benches, tasks[0], outcomes, affected.has(id)]);
      if (key !== resident.key) {
        resident.key = key;
        dispose(resident.work);
        resident.work = group(root);
        if (benches.length || tasks[0] === 'settled') {
          yard(resident.work, home.seed, tasks[0]!, [...home.paths], 1, benches, outcomes);
        }
        if (affected.has(id)) distress(resident.work, 1.86, 2.67, 1.71, 1.19);
        batch(resident.work);
      }
      // An actor already walking, at a gate or minding the shop has a live
      // transform in this scene. Do not draw a second resident at home.
      const thread = threads.get(id);
      if (!thread || owners.get(thread) !== row) {
        if (resident.rig) dispose(resident.rig.root);
        delete resident.rig;
        continue;
      }
      if (!resident.rig) {
        const body = creature(home.seed % 4, home.seed);
        resident.rig = { ...body, scene: workScene(body.root) };
        root.add(body.root);
      }
      const rig = resident.rig;
      rig.root.userData = { actorId: id, threadId: actor.threadId };
      let stance: Stance, awake = false;
      if (moment) {
        const replay = replays.get(id)!;
        const state = replay.pose(id, time);
        stance = state;
        animate ||= replay.walking(id);
        rig.scene.follow(undefined, time * 1000, { still: true });
        rig.pose(time, state.busy && !(task && setback(outcomes[task])), id === chosen, false, false, false);
      } else {
        const current = tasks.find(t => t === resident.motion?.goal) ?? tasks[0]!;
        const visiting = current === 'subagent' && chosen === id;
        const cycle = walkCycle(visiting ? 'quiet' : current, time, home.seed);
        const goal = task ? { ...stationApproach(task, 1, house), step: 0 }
          : { ...cycle, x: at.x + cycle.x, z: at.z + cycle.z };
        const next = task ?? (visiting ? 'quiet' : current);
        const before = resident.motion;
        if (next !== before?.goal) {
          const from = !before || frozen ? goal : before.drawn;
          const distance = Math.hypot(goal.x - from.x, goal.z - from.z);
          resident.motion = { goal: next, from, drawn: from, start: time, duration: Math.min(2.5, distance / 1.6) };
        }
        const motion = resident.motion!;
        const u = motion.duration ? T.MathUtils.clamp((time - motion.start) / motion.duration, 0, 1) : 1;
        const eased = T.MathUtils.smoothstep(u, 0, 1);
        const { from } = motion;
        const heading = Math.atan2(goal.x - from.x, goal.z - from.z);
        stance = motion.drawn = {
          x: T.MathUtils.lerp(from.x, goal.x, eased), z: T.MathUtils.lerp(from.z, goal.z, eased),
          step: u < 1 ? Math.sin(u * Math.PI) * Math.sin(time * 10) : goal.step,
          turn: turnToward(turnToward(from.turn, heading, T.MathUtils.smoothstep(u, 0, .2)),
            goal.turn, T.MathUtils.smoothstep(u, .75, 1)),
        };
        const status = residentStatus(row), asleep = current === 'settled';
        const view = { still: frozen, yard: !!task, away: u < 1 || Math.abs(goal.step) > .01 };
        const pending = rig.scene.follow(asleep ? undefined : workOf(row), time * 1000, view);
        animate ||= u < 1 || pending;
        stirring ||= working(row) || lively(rig.scene.kind);
        awake = !asleep;
        rig.pose(time, working(row), id === chosen, status === 'request' ? true : status === 'failed' ? 'failed' : false,
          asleep, view.away ? working(row) : rig.scene.kind === 'working');
        rig.scene.pose(time, view);
      }
      rig.root.position.set(stance.x, .105 * Math.abs(stance.step), stance.z);
      rig.root.rotation.y = stance.turn;
      rig.root.scale.setScalar(tasks[0] === 'settled' ? .74 : 1);
      stepResident(rig.root, stance.step);
      seen ||= awake && (!lens || inView(root, lens));
    }
    return !frozen && (animate || stirring && seen);
  }
  /** Where a thread's own body stood in the last live frame. A recorded pose is not a starting point. */
  function standing(id: string) {
    const rig = moment ? undefined : mounted.get(id)?.rig;
    return rig?.root.getWorldPosition(v());
  }
  return { update, draw, plant, standing };
}
