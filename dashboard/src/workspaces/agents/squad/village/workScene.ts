import * as T from 'three';
import { ball, batch, beam, box, disc, dispose, group, point, v } from './models.ts';
import { characterBall } from './characterParts.ts';
import { boundBook, cagedLantern, clothFlag, clearGlass, curledSheet, turned } from './craftedProps.ts';
import { brush } from './paint.ts';
import { finishSurface } from './surfaces.ts';
import { finishWorkbench, workbench, workshopProp } from './workshops.ts';
import type { WorkKind } from './workState.ts';

const ink = '#4d3240', brass = '#d7ac59', timber = '#83432f';
// A held prop follows the paws. A bench stands on the resident's left, so the body never hides it.
type Motion = ((seconds: number) => void) | undefined;
const benches = { editing: 'file_change', testing: 'test', command: 'command', web: 'web_search' } as const;
/** A yard already has these benches. A resident who stands at one brings only the gesture. */
const hasBench = (kind: WorkKind) => kind in benches || kind === 'searching' || kind === 'messaging';

function bench(root: T.Group, kind: keyof typeof benches): Motion {
  // Close enough to stay beside the body and clear of the file's card at a door.
  const station = group(root, .98, 0, .34);
  station.scale.setScalar(.82);
  station.rotation.y = -.42;
  workbench(station, .98, .66, .69);
  workshopProp(group(station, kind === 'testing' ? .54 : .49, 0, 0), brush(7), benches[kind], 1);
  finishWorkbench(station);
  const tool = station.getObjectByName(kind === 'editing' ? 'pen' : 'barrel');
  if (tool) batch(tool);
  if (kind === 'testing') {
    const bubbles = [0, 1, 2, 3, 4].map(i => {
      const bubble = group(station, -.23 + (i % 3) * .22, 1.3, .03);
      ball(bubble, '!#fff0b3', 0, 0, 0, .05 + (i % 2) * .018);
      batch(bubble);
      return bubble;
    });
    return t => bubbles.forEach((bubble, i) => {
      const rise = (t * .55 + i * .23) % 1;
      bubble.position.y = 1.3 + rise * .62;
      bubble.scale.setScalar(1 - rise * .6);
    });
  }
  if (kind === 'command') {
    const cursor = group(station, .1, 1.09, .21);
    box(cursor, '!#fff0b3', 0, 0, 0, .06, .075, .02);
    batch(cursor);
    return t => { cursor.visible = t % 1.1 < .7; };
  }
  if (!tool) return;
  const { x, y } = tool.position, { z } = tool.rotation;
  return kind === 'editing' ? t => {
    // Write along a line, lift, and start the next one.
    const line = (t * .5) % 1, row = Math.floor(t * .5) % 3;
    tool.position.set(x - .3 + line * .34, y + .16 - row * .13, .13 + (line > .92 ? .06 : 0));
    tool.rotation.z = z + Math.sin(t * 13) * .07;
  } : t => { tool.rotation.z = z + Math.sin(t * .6) * .2; };
}

function openBook(root: T.Group) {
  const book = group(root, 0, .99, .73);
  book.rotation.x = -.62;
  for (const side of [-1, 1]) {
    const cover = box(book, '#278181', side * .23, 0, -.035, .46, .56, .035);
    cover.rotation.y = side * -.16;
    curledSheet(book, '#fff1c2', side * .22, 0, .012, .4, .5).rotation.y = side * -.16;
    for (let i = 0; i < 4; i++)
      box(book, ink, side * .22, .15 - i * .095, .045, .27 - (i % 2) * .07, .022, .012).rotation.y = side * -.16;
  }
  const leaf = group(book, 0, 0, .04);
  curledSheet(leaf, '#fff8dd', .2, 0, 0, .38, .48);
  batch(leaf);
  return (t: number) => {
    // Turn a page now and then.
    const turn = T.MathUtils.smoothstep(t % 5, 4.1, 4.9);
    leaf.visible = turn > 0 && turn < 1;
    leaf.rotation.y = -Math.PI * turn;
  };
}

function lens(root: T.Group) {
  const held = group(root, .5, 1.0, .78);
  workshopProp(group(held, .4, -1.04, -.18), brush(3), 'file_search', 1);
  const stack = group(root, 1.08, 0, .2);
  for (let i = 0; i < 3; i++) {
    const book = boundBook(stack, ['#ca4554', '#64425d', '#ef9d21'][i]!, .5, .62, .17);
    book.position.y = .1 + i * .18;
    book.rotation.set(Math.PI / 2, 0, (i - 1) * .24);
  }
  batch(held);
  return (t: number) => {
    held.position.x = .3 + Math.sin(t * 1.15) * .34;
    held.position.y = 1 + Math.sin(t * 2.3) * .06;
  };
}

function letter(root: T.Group) {
  const held = group(root, 0, 1.04, .78);
  box(held, '#fff1c2', 0, 0, 0, .62, .4, .035);
  for (const side of [-1, 1]) beam(held, '#b98c5a', v(side * .29, .18, .024), v(0, -.03, .024), .012);
  characterBall(held, '#b33620', 0, -.03, .035, .062, .062, .025);
  batch(held);
  return (t: number) => {
    held.position.y = 1.04 + Math.abs(Math.sin(t * 1.7)) * .13;
    held.rotation.z = Math.sin(t * 1.7) * .1;
  };
}

function thoughts(root: T.Group) {
  const puffs = [.075, .115, .17].map((size, i) => {
    const puff = group(root, -.5 - i * .2, 2.38 + i * .25, .24);
    ball(puff, '!#fff6dc', 0, 0, 0, size);
    if (i === 2) for (const [x, y] of [[-.19, .02], [.18, .03], [0, .12]] as const) ball(puff, '!#fff6dc', x, y, 0, .15);
    if (i === 2) for (const x of [-.15, 0, .15]) ball(puff, '!#4d3240', x, .04, .16, .032);
    batch(puff);
    return puff;
  });
  return (t: number) => puffs.forEach((puff, i) => {
    puff.position.y = 2.38 + i * .25 + Math.sin(t * 1.5 - i * .7) * .035;
    puff.scale.setScalar(1 + Math.sin(t * 1.5 - i * .7) * .07);
  });
}

function signalFlag(root: T.Group) {
  const staff = group(root, .52, .85, .42);
  beam(staff, timber, v(0, -.5, 0), v(0, 1.35, 0), .034);
  characterBall(staff, brass, 0, 1.38, 0, .06);
  finishSurface(staff, 'timber', part => part.userData.tint === timber);
  const cloth = group(staff, .36, 1.08, 0);
  clothFlag(cloth, '#4a8a5c', 0, 0, 0, .7, .46);
  clothFlag(cloth, '#f5e8ce', 0, 0, .02, .28, .18);
  batch(cloth);
  return (t: number) => {
    staff.rotation.z = -.12 + Math.sin(t * 1.4) * .16;
    cloth.rotation.y = Math.sin(t * 2.6) * .22;
  };
}

function raisedLantern(root: T.Group) {
  const staff = group(root, -.62, .8, .4);
  beam(staff, timber, v(0, -.45, 0), v(0, 1.62, 0), .036);
  beam(staff, timber, v(0, 1.6, 0), v(-.34, 1.6, 0), .03);
  finishSurface(staff, 'timber');
  const lamp = group(staff, -.32, 1.1, 0);
  cagedLantern(lamp, .46);
  batch(lamp);
  return (t: number) => { lamp.rotation.z = Math.sin(t * 2.2) * .13; };
}

function hourglass(root: T.Group) {
  const glass = group(root, 1.02, .08, .34);
  for (const y of [.03, 1.05]) disc(glass, timber, 0, y, 0, .32, .07);
  for (let i = 0; i < 3; i++) {
    const a = i * Math.PI * 2 / 3 + .3;
    beam(glass, brass, v(.27 * Math.sin(a), .05, .27 * Math.cos(a)), v(.27 * Math.sin(a), 1.03, .27 * Math.cos(a)), .025);
  }
  turned(glass, clearGlass, [[0, .07], [.21, .08], [.225, .24], [.13, .43], [.035, .54], [.13, .65], [.225, .84], [.21, 1], [0, 1.01]], 20);
  turned(glass, '#e2b75f', [[0, .08], [.19, .09], [.17, .2], [.06, .33], [0, .36]], 18);
  finishSurface(glass, 'timber', part => part.userData.tint === timber);
  finishSurface(glass, 'metal', part => part.userData.tint === brass);
  const sand = group(glass, 0, .56, 0);
  turned(sand, '#e2b75f', [[0, 0], [.03, .01], [.12, .1], [.17, .2], [0, .21]], 18);
  const grains = group(glass, 0, .45, 0);
  beam(grains, '!#ffe39a', v(0, -.1, 0), v(0, .1, 0), .012);
  batch(sand);
  batch(grains);
  return (t: number) => {
    sand.scale.y = 1 - ((t * .05) % 1) * .7;
    grains.visible = t % .5 < .4;
  };
}

function seal(root: T.Group, color: string, draw: (mark: T.Group) => void) {
  const mark = group(root, 1.014, 2.293, .37);
  characterBall(mark, '!' + color, 0, 0, 0, .36, .36, .181);
  draw(mark);
}

function build(root: T.Group, kind: WorkKind): Motion {
  switch (kind) {
    case 'editing': case 'testing': case 'command': case 'web': return bench(root, kind);
    case 'reading': return openBook(root);
    case 'searching': return lens(root);
    case 'messaging': return letter(root);
    case 'thinking': return thoughts(root);
    case 'delegating': return signalFlag(root);
    case 'blocked': return hourglass(root);
    case 'interrupted': return void seal(root, '#a8641c', mark => {
      for (const x of [-.09, .09]) box(mark, '!#fffde1', x, 0, .184, .085, .33, .05);
    });
    case 'finished': return void seal(root, '#3f7d4d', mark => {
      beam(mark, '!#fffde1', v(-.16, .0, .19), v(-.045, -.125, .19), .043);
      beam(mark, '!#fffde1', v(-.045, -.125, .19), v(.17, .14, .19), .043);
    });
    case 'failed': {
      // Dropped pages lie by the feet. The rig already carries the crossed seal.
      for (const [i, x, z] of [[0, .72, .5], [1, .98, .16], [2, .56, .84]] as const) {
        const page = curledSheet(root, '#fff1c2', x, .035 + i * .008, z, .34, .4);
        page.rotation.set(-Math.PI / 2, 0, i * 1.1);
      }
      point(root, ink, .82, .06, .72, .03, .3).rotation.z = 1.5;
      return;
    }
    case 'asking': return raisedLantern(root);
    // The rig's own clipboard.
    case 'working': return;
  }
}

/** Calls can start and end several times a second. Each one that is shown stays this long, and the newest follows it. */
export const workHold = 900;

/** The work of one resident, with its props and gestures. They share the character's own scale. */
export function workScene(figure: T.Object3D) {
  const joints = limbs(figure);
  let shown: { kind: WorkKind; root: T.Group; move: Motion } | undefined;
  let kind: WorkKind | undefined, since = -Infinity;
  function prop(next: WorkKind | undefined) {
    if (shown?.kind === next) return;
    if (shown) dispose(shown.root);
    shown = undefined;
    if (!next) return;
    const root = group(figure as T.Group);
    root.name = 'work-' + next;
    const move = build(root, next);
    batch(root);
    root.traverse(part => { part.castShadow = false; });
    move?.(0);
    shown = { kind: next, root, move };
  }
  return {
    get kind() { return kind; },
    /**
     * Takes the thread's present work. Returns true while a newer kind waits for its turn. `yard` leaves out
     * a bench that is already there. `away` shows nothing but the walk.
     */
    follow(next: WorkKind | undefined, now: number, { still = false, yard = false, away = false } = {}) {
      const due = still || kind === undefined || now - since >= workHold;
      if (next !== kind && due) {
        kind = next;
        since = now;
      }
      prop(away || !kind || (yard && hasBench(kind)) ? undefined : kind);
      return next !== kind;
    },
    /** Adds the gesture and the prop's motion to the pose that `creature.pose` has just set. */
    pose(seconds: number, { yard = false, away = false } = {}) {
      gesture(joints, away ? undefined : kind, seconds, yard);
      if (!away) shown?.move?.(seconds);
    },
  };
}

type Limbs = Record<'head' | 'paws' | 'body', T.Object3D | undefined>;
function limbs(figure: T.Object3D): Limbs {
  const part = (name: string) => figure.children.find(child => child.name === name);
  return { head: part('head'), paws: part('paws'), body: part('body') };
}

/** Adds one activity's gesture to the resting pose that `creature.pose` has just set. */
function gesture({ head, paws, body }: Limbs, kind: WorkKind | undefined, t: number, atBench = false) {
  if (!head || !paws || !body) return;
  paws.rotation.y = paws.rotation.z = 0;
  body.rotation.x = body.rotation.z = 0;
  if (!kind || kind === 'working') return;
  // A bench in the yard stands ahead of the resident. One it carries stands at its side.
  const toward = atBench ? 0 : .62;
  switch (kind) {
    case 'editing':
      head.rotation.set(.12, toward + Math.sin(t * .9) * .08, 0);
      paws.rotation.set(-.62 + Math.sin(t * 9) * .07, toward * .8, 0);
      break;
    case 'testing':
      head.rotation.set(.02 - Math.max(0, Math.sin(t * .8)) * .2, toward, 0);
      paws.rotation.set(-.55, toward * .8, Math.sin(t * 5) * .13);
      break;
    case 'command':
      head.rotation.set(.06, toward, 0);
      paws.rotation.set(-.5 + Math.abs(Math.sin(t * 11)) * .16, toward * .8, 0);
      break;
    case 'web':
      head.rotation.set(-.3, toward + .1, .1);
      paws.rotation.set(-.85, toward * .8, 0);
      body.rotation.x = .05;
      break;
    case 'reading':
      head.rotation.set(.2, Math.sin(t * 1.3) * .16, 0);
      paws.rotation.set(-.7, 0, 0);
      break;
    case 'searching':
      head.rotation.set(.1, Math.sin(t * 1.15) * .42, 0);
      paws.rotation.set(-.75, Math.sin(t * 1.15) * .26, 0);
      body.rotation.x = .08;
      break;
    case 'messaging':
      paws.rotation.set(-.8 - Math.abs(Math.sin(t * 1.7)) * .2, 0, 0);
      break;
    case 'thinking':
      head.rotation.set(-.26, -.24 + Math.sin(t * .5) * .1, .15);
      paws.rotation.set(-1.02, 0, -.12);
      break;
    case 'delegating':
      head.rotation.set(-.1, Math.sin(t * .7) * .5, 0);
      paws.rotation.set(-.7, .2, Math.sin(t * 1.4) * .1);
      break;
    case 'asking':
      head.rotation.set(-.22, 0, .1);
      paws.rotation.set(-1.75 + Math.sin(t * 5) * .16, 0, Math.sin(t * 5) * .2);
      break;
    case 'blocked':
      head.rotation.set(.1, .5, .12);
      paws.rotation.set(-.2, 0, 0);
      break;
    case 'failed':
      head.rotation.set(.34, 0, .1);
      paws.rotation.set(.18, 0, 0);
      body.rotation.x = .12;
      break;
    case 'interrupted':
      head.rotation.set(0, -.3, .06);
      paws.rotation.set(-.42, 0, 0);
      break;
    case 'finished':
      head.rotation.set(-.2, 0, .05);
      paws.rotation.set(.06, 0, 0);
  }
}

/** How far above the resident's usual height the work's sign reaches. A label stands clear of it. */
export const signHeight = (kind: WorkKind | undefined) =>
  kind === 'thinking' ? .85 : kind === 'asking' || kind === 'failed' || kind === 'interrupted' || kind === 'finished' ? .3 : 0;

/** Whether the work moves. An outcome rests, and work without a known kind has no motion of its own to show. */
export const lively = (kind: WorkKind | undefined) =>
  kind !== undefined && kind !== 'working' && kind !== 'failed' && kind !== 'interrupted' && kind !== 'finished';
