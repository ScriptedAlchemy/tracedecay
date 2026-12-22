import * as T from 'three';
import { beam, box, disc, group, shape, v } from './models.ts';
import { finishSurface, surface } from './surfaces.ts';
import { markFloorDetail } from './walking.ts';

// Verified links run in glazed runnels set into the street's own stone. A link
// keeps to the right of its direction, as traffic does, so a street with both
// sides laid carries links both ways. The middle stays clear for the walker.
// A runnel means one static relationship or more. It never shows execution.

export type Course = {
  /** Centre-line points from the code that refers to the code it refers to. */
  readonly points: readonly T.Vector3[];
  /** The first point after unloaded ground, which is never bridged. */
  readonly gap?: number | undefined;
  readonly selected: boolean;
  readonly ground?: Ground;
};

export type Drain = { from: T.Vector3; to: T.Vector3; links: number; selected: boolean };

/** Distance from the middle of the street to the middle of a runnel. */
export const verge = .44;
// Recorded wear lies below .02. Everything here stays under the walker's .06 allowance.
const kerbTop = .022, glazeTop = .034, levelStep = .0045, markTop = .052;
const kerbs = ['#d8b48a', '#c19a74', '#a98f78', '#e6c9a0'];
const glazes = ['#1f646e', '#33868a', '#28747b', '#3d9391', '#236c76'];
const grout = '#4a3f39';
const lit = ['#2fd6cf', '#45e6dc', '#38ddd5'];
const mark = '#c9fff1', tracedRim = '#0c2f38';

/** A channel widens in three steps, so a crowded street reads at a glance without a count. */
export const runnelWidth = (links: number) => links >= 4 ? .11 : links >= 2 ? .078 : .05;
/** A traced link stands alone, so its width says nothing about a count. It has to be found from the map. */
const tracedWidth = runnelWidth(2);

const glazed = new T.MeshStandardMaterial({ vertexColors: true, roughness: .32, metalness: .08 });
const bright = new T.MeshBasicMaterial({ vertexColors: true });
glazed.userData.shared = bright.userData.shared = true;

/** Height of the paving, or nothing where the centre line already carries it. */
export type Ground = (x: number, z: number) => number | undefined;

const flat = (a: T.Vector3, b: T.Vector3) => v(b.x - a.x, 0, b.z - a.z).normalize();
const right = (way: T.Vector3) => v(-way.z, 0, way.x);

/** One channel, from its first point to its last. `links[i]` counts what runs between points `i` and `i + 1`. */
export type Channel = {
  points: T.Vector3[];
  links: number[];
  selected: boolean;
  /** A corner tucks under the channels it joins, so no two lie on top of each other at one height. */
  level: number;
  /** Flow at either end, where a corner meets a channel. */
  start?: T.Vector3;
  end?: T.Vector3;
};

type Way = { a: T.Vector3; b: T.Vector3; dir: T.Vector3; links: number; selected: boolean; ground?: Ground;
  run?: Run; index: number };
type Turn = { from: Way; to: Way; links: number };
type Run = { ways: Way[]; line: T.Vector3[]; reach: number[] };
/** Samples of one street closer than this are the same place. */
const near = .06;

/** Lay the courses on one shared centre line. Links along a stretch in one direction become one way. */
function network(courses: readonly Pick<Course, 'points' | 'gap' | 'selected' | 'ground'>[]) {
  // Places by the metre they stand in.
  const cells = new Map<number, Map<number, T.Vector3[]>>();
  function* around(a: T.Vector3, b = a) {
    const left = Math.floor(Math.min(a.x, b.x) - near), right = Math.floor(Math.max(a.x, b.x) + near);
    const last = Math.floor(Math.max(a.z, b.z) + near);
    for (let row = Math.floor(Math.min(a.z, b.z) - near); row <= last; row++) {
      const cell = cells.get(row);
      if (cell) for (let x = left; x <= right; x++) yield* cell.get(x) ?? [];
    }
  }
  function place(p: T.Vector3) {
    for (const known of around(p)) if (Math.hypot(known.x - p.x, known.z - p.z) < near) return known;
    const row = Math.floor(p.z), x = Math.floor(p.x);
    if (!cells.has(row)) cells.set(row, new Map());
    const kept = cells.get(row)!.get(x);
    if (kept) kept.push(p);
    else cells.get(row)!.set(x, [p]);
    return p;
  }
  const parts = courses.flatMap(({ points, gap, selected, ground }) =>
    (gap === undefined ? [points] : [points.slice(0, gap), points.slice(gap)]).map(part => ({
      selected, ground, line: part.map(place).filter((p, i, all) => !i || p !== all[i - 1]),
    })));
  // A link that turns off between two samples of another splits that stretch where it leaves.
  const between = new Map<T.Vector3, Map<T.Vector3, T.Vector3[]>>();
  function split(a: T.Vector3, b: T.Vector3) {
    const known = between.get(a)?.get(b) ?? between.get(b)?.get(a)?.slice().reverse();
    if (known) return known;
    const dir = flat(a, b), size = Math.hypot(b.x - a.x, b.z - a.z);
    const cuts: { at: T.Vector3; along: number }[] = [];
    for (const at of around(a, b)) {
      const dx = at.x - a.x, dz = at.z - a.z, along = dx * dir.x + dz * dir.z;
      if (at !== a && at !== b && along > 0 && along < size && Math.abs(dx * dir.z - dz * dir.x) < near) cuts.push({ at, along });
    }
    const found = cuts.sort((p, q) => p.along - q.along).map(({ at }) => at);
    if (!between.has(a)) between.set(a, new Map());
    between.get(a)!.set(b, found);
    return found;
  }
  const ways = new Map<T.Vector3, Map<T.Vector3, Way>>(), turns = new Map<Way, Map<Way, Turn>>();
  for (const { line, selected, ground } of parts) {
    let last: Way | undefined;
    const full = line.flatMap((p, i) => i ? [...split(line[i - 1]!, p), p] : [p]);
    for (let i = 1; i < full.length; i++) {
      const a = full[i - 1]!, b = full[i]!;
      if (!ways.has(a)) ways.set(a, new Map());
      let way = ways.get(a)!.get(b);
      if (!way) ways.get(a)!.set(b, way = { a, b, dir: flat(a, b), links: 0, selected: false, index: 0 });
      way.links++;
      way.selected ||= selected;
      // A lane has one floor, whichever link reports it. Most links know nothing of the streets between their doors.
      if (ground && !way.ground && (ground(a.x, a.z) ?? ground(b.x, b.z)) !== undefined) way.ground = ground;
      if (last) {
        if (!turns.has(last)) turns.set(last, new Map());
        const turn = turns.get(last)!.get(way);
        if (turn) turn.links++;
        else turns.get(last)!.set(way, { from: last, to: way, links: 1 });
      }
      last = way;
    }
  }
  return { ways: [...ways.values()].flatMap(to => [...to.values()]), turns: [...turns.values()].flatMap(to => [...to.values()]) };
}

/** A point on an offset line. Beyond either end it carries straight on. */
function pointAt({ line, reach }: Run, at: number) {
  let i = 1;
  while (i < line.length - 1 && reach[i]! < at) i++;
  return line[i - 1]!.clone().lerp(line[i]!, (at - reach[i - 1]!) / (reach[i]! - reach[i - 1]!));
}

/** Move every way to its own side once, then round a corner wherever links leave or join it. */
export function channels(courses: readonly Pick<Course, 'points' | 'gap' | 'selected' | 'ground'>[]): Channel[] {
  const { ways, turns } = network(courses);
  // A street runs on through a junction along its straightest pair. Everything else turns.
  const next = new Map<Way, Way>(), prior = new Map<Way, Way>();
  const straight = (turn: Turn) => turn.from.dir.dot(turn.to.dir);
  for (const turn of turns.filter(turn => straight(turn) > .9).sort((a, b) => straight(b) - straight(a))) {
    if (next.has(turn.from) || prior.has(turn.to)) continue;
    next.set(turn.from, turn.to);
    prior.set(turn.to, turn.from);
  }
  const runs: Run[] = [];
  // Every run starts where nothing leads into it. A closed loop starts anywhere.
  for (const first of [...ways.filter(way => !prior.has(way)), ...ways]) {
    if (first.run) continue;
    const run: Run = { ways: [], line: [], reach: [0] };
    for (let way: Way | undefined = first; way && !way.run; way = next.get(way)) {
      way.run = run;
      way.index = run.ways.push(way) - 1;
    }
    run.line = [first.a, ...run.ways.map(way => way.b)].map((p, i) => {
      const before = run.ways[i - 1] ?? run.ways[0]!, after = run.ways[i] ?? before;
      const mitre = right(before.dir).add(right(after.dir)).normalize();
      return p.clone().addScaledVector(mitre, verge / mitre.dot(right(before.dir)));
    });
    for (let i = 1; i < run.line.length; i++) run.reach.push(run.reach[i - 1]! + run.line[i - 1]!.distanceTo(run.line[i]!));
    runs.push(run);
  }
  const corners = turns.filter(({ from, to }) => next.get(from) !== to).map(turn => {
    const { from, to } = turn, cross = from.dir.x * to.dir.z - from.dir.z * to.dir.x;
    // Turning right cuts the corner. Turning left goes round it.
    const cut = Math.sign(cross) * verge * Math.tan(Math.acos(T.MathUtils.clamp(straight(turn), -.5, 1)) / 2);
    return { turn, leaves: from.run!.reach[from.index + 1]! - cut, joins: to.run!.reach[to.index]! + cut, bend: 0 };
  });
  // Where every link turns, a run stops at its furthest corner. Otherwise it reaches the door.
  const ends = (run: Run, bend = (_: typeof corners[number]) => 0) => {
    const arrivals = corners.filter(c => c.turn.to === run.ways[0]).map(c => c.joins + bend(c));
    const departures = corners.filter(c => c.turn.from === run.ways.at(-1)).map(c => c.leaves - bend(c));
    return { head: arrivals.length ? Math.min(...arrivals) : 0, tail: departures.length ? Math.max(...departures) : run.reach.at(-1)! };
  };
  const spans = new Map(runs.map(run => {
    const { head, tail } = ends(run);
    return [run, tail - head];
  }));
  for (const corner of corners) corner.bend = Math.min(.36,
    ...[corner.turn.from.run!, corner.turn.to.run!].map(run => Math.max(.01, spans.get(run)! * .45)));

  const laid: Channel[] = [];
  function lay(points: T.Vector3[], links: number[], grounds: (readonly (Ground | undefined)[])[], level: number, selected: boolean, flow: Pick<Channel, 'start' | 'end'>) {
    const floor = (p: T.Vector3, over: readonly (Ground | undefined)[]) => {
      for (const ground of over) {
        const y = ground?.(p.x, p.z);
        if (y !== undefined) return y;
      }
    };
    const settled = points.map((p, i) => p.setY(floor(p, grounds[Math.min(i, grounds.length - 1)]!) ?? p.y));
    const channel: Channel = { points: [settled[0]!], links: [], selected, level, ...flow };
    // A bend crosses the crest of a ramp at an angle, so its two sides meet the slope at different places.
    function reach(a: T.Vector3, b: T.Vector3, i: number) {
      const middle = a.clone().lerp(b, .5), y = floor(middle, grounds[i]!);
      if (y !== undefined && a.distanceTo(b) >= .12 && Math.abs(y - middle.y) >= .004) {
        middle.y = y;
        reach(a, middle, i);
        reach(middle, b, i);
      } else {
        channel.points.push(b);
        channel.links.push(links[i]!);
      }
    }
    for (let i = 1; i < settled.length; i++) reach(settled[i - 1]!, settled[i]!, i - 1);
    laid.push(channel);
  }
  const lower: Turn[] = [];
  const bends = corners.sort((a, b) => b.turn.links - a.turn.links).map(({ turn, leaves, joins, bend }) => {
    const { from, to, links } = turn;
    const start = pointAt(from.run!, leaves - bend), end = pointAt(to.run!, joins + bend), tip = pointAt(from.run!, leaves);
    const under = lower.some(other => other.from === from || other.to === to);
    if (!under) lower.push(turn);
    return () => lay(new T.QuadraticBezierCurve3(start, tip, end).getPoints(5), Array(5).fill(links),
      Array(5).fill([from.ground, to.ground]), under ? 0 : 1, from.selected && to.selected,
      { start: from.dir, end: to.dir });
  });
  for (const run of runs) {
    const { head, tail } = ends(run, c => c.bend);
    const inside = run.ways.map((_, i) => i).filter(i => (!i || run.reach[i]! < tail - .001) &&
      (i === run.ways.length - 1 || run.reach[i + 1]! > head + .001));
    if (tail - head < .001) continue;
    const points = [pointAt(run, head), ...inside.slice(1).map(i => run.line[i]!.clone()), pointAt(run, tail)];
    lay(points, inside.map(i => run.ways[i]!.links), inside.map(i => [run.ways[i]!.ground]), 2, run.ways[0]!.selected, {});
  }
  for (const bend of bends) bend();
  return laid;
}

/** The line one link follows, from its first door to its last. */
export function besideStreet(points: readonly T.Vector3[], ground?: Ground): T.Vector3[] {
  const parts = channels([{ points, selected: false, ...(ground && { ground }) }]);
  const runs = parts.filter(part => part.level === 2), corners = parts.filter(part => part.level < 2);
  const line = runs.shift()?.points.slice() ?? [];
  for (;;) {
    // One course never branches, so each part starts where the last one ended.
    const from = line.at(-1), pool = [...corners, ...runs];
    const part = from && pool.find(part => part.points[0]!.distanceTo(from) < .002);
    if (!part) return line;
    line.push(...part.points.slice(1));
    const list = corners.includes(part) ? corners : runs;
    list.splice(list.indexOf(part), 1);
  }
}

// A street draws thousands of faces in a dozen colours.
const tints = new Map<string, T.Color>();
function tintOf(color: string) {
  let tint = tints.get(color);
  if (!tint) tints.set(color, tint = new T.Color(color));
  return tint;
}

class Ribbon {
  private readonly positions: number[] = [];
  private readonly colors: number[] = [];
  private readonly uv: number[] = [];
  face(color: string, ...corners: T.Vector3[]) {
    const tint = tintOf(color);
    for (let i = 1; i < corners.length - 1; i++) for (const p of [corners[0]!, corners[i]!, corners[i + 1]!]) {
      this.positions.push(p.x, p.y, p.z);
      this.colors.push(tint.r, tint.g, tint.b);
      this.uv.push(p.x, p.z);
    }
  }
  lay(parent: T.Object3D, material: T.Material, name: string) {
    if (!this.positions.length) return;
    const geometry = new T.BufferGeometry();
    geometry.setAttribute('position', new T.Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute('color', new T.Float32BufferAttribute(this.colors, 3));
    geometry.setAttribute('uv', new T.Float32BufferAttribute(this.uv, 2));
    geometry.computeVertexNormals();
    const mesh = shape(parent, geometry, material, 0, 0, 0);
    mesh.castShadow = false;
    mesh.name = name;
    // One mesh runs the length of a street. Its bounds would wall off a slope.
    markFloorDetail(mesh);
  }
}

/** Lay every channel once. Links that share a stretch share its channel. */
export function runnels(parent: T.Group, courses: readonly Course[], ends: Iterable<Drain>) {
  const kerb = new Ribbon(), channel = new Ribbon(), glow = new Ribbon(), marks = new Ribbon();
  type Stretch = { a: T.Vector3; b: T.Vector3; acrossA: T.Vector3; acrossB: T.Vector3; links: number; selected: boolean; level: number };
  function band({ a, b, acrossA, acrossB, links, selected, level }: Stretch, seed: number) {
    const size = a.distanceTo(b), width = selected ? tracedWidth : runnelWidth(links), rim = selected ? .045 : .012;
    if (size < .001) return;
    const glaze = glazeTop + level * levelStep;
    const at = (t: number, side: number, top: number) => a.clone().lerp(b, t)
      .addScaledVector(acrossA.clone().lerp(acrossB, t), side).add(v(0, top, 0));
    const quad = (into: Ribbon, color: string, s: number, t: number, l: number, r: number, top: number) =>
      into.face(color, at(s, l, top), at(s, r, top), at(t, r, top), at(t, l, top));
    const count = Math.max(1, Math.round(size / .34)), joint = Math.min(.012 / size, .1);
    for (let i = 0; i < count; i++) {
      const s = i / count, t = (i + 1) / count;
      for (const side of [-1, 1]) {
        const inner = side * width, outer = side * (width + .085);
        quad(kerb, kerbs[(seed + i * 3 + (side > 0 ? 2 : 0)) % kerbs.length]!, s + joint, t - joint,
          Math.min(inner, outer), Math.max(inner, outer), kerbTop + level * .001);
      }
      quad(channel, selected ? tracedRim : grout, s, t, -width - rim, width + rim, glaze - .004);
      if (selected) {
        quad(glow, lit[(seed + i) % lit.length]!, s, t, -width, width, glaze);
        continue;
      }
      // Hand-cut tiles, one or two abreast, so a channel reads as laid work.
      const abreast = width > .06 ? 2 : 1, tile = 2 * width / abreast;
      for (let k = 0; k < abreast; k++) quad(channel, glazes[(seed * 2 + i * 3 + k * 2) % glazes.length]!, s + joint, t - joint,
        -width + k * tile + .004, -width + (k + 1) * tile - .004, glaze);
    }
  }
  let seed = 0;
  for (const { points, links: counts, selected, level, start, end } of channels(courses)) {
    const ways = points.slice(1).map((p, i) => flat(points[i]!, p));
    const across = points.map((_, i) => right(i ? i === points.length - 1 ? end ?? ways.at(-1)!
      : ways[i - 1]!.clone().add(ways[i]!).normalize() : start ?? ways[0]!));
    for (const [i, links] of counts.entries()) {
      const a = points[i]!, b = points[i + 1]!, size = a.distanceTo(b);
      band({ a, b, acrossA: across[i]!, acrossB: across[i + 1]!, links, selected, level }, seed++);
      // Corners are cut too short to carry a mark.
      if (level < 2 || size < .5) continue;
      const way = b.clone().sub(a).normalize(), side = right(ways[i]!);
      const wide = (selected ? tracedWidth : runnelWidth(links)) + .012, middle = a.clone().lerp(b, .5).add(v(0, markTop, 0));
      const corner = (along: number, out: number) => middle.clone().addScaledVector(way, along).addScaledVector(side, out);
      for (const arm of [-1, 1]) {
        const chevron = [corner(.1, 0), corner(-.07, arm * wide), corner(-.17, arm * wide), corner(0, 0)];
        marks.face(mark, ...(arm > 0 ? chevron.reverse() : chevron));
      }
    }
  }
  // The drain across a threshold joins both sides of a doorstep. It has no direction of its own.
  for (const { from, to, links, selected } of ends) {
    if (from.distanceTo(to) < .001) continue;
    const across = right(flat(from, to));
    band({ a: from, b: to, acrossA: across, acrossB: across, links, selected, level: 3 }, seed++);
  }
  kerb.lay(parent, surface('stone', true), 'runnel-kerb');
  channel.lay(parent, glazed, 'runnel-glaze');
  glow.lay(parent, bright, 'runnel-trace');
  marks.lay(parent, bright, 'runnel-marks');
}

const clay = '#b9643f', collar = '#7c3c28';
/** One clay pipe for each link drawn to this door, up to four, climbing from a stone basin to the lamps they light. */
export function risers(parent: T.Group, site: { key: string }, rail: T.Object3D, links: number) {
  const house = rail.parent!;
  const mount = group(parent);
  mount.name = 'code-standpipe';
  mount.userData.site = site.key;
  house.getWorldPosition(mount.position);
  house.getWorldQuaternion(mount.quaternion);
  const side = Math.sign(rail.position.x), { x, y, z } = rail.position;
  const foot = v(x + side * .2, 0, z + .2), count = Math.min(4, Math.max(1, links));
  const basin = group(mount, foot.x, 0, foot.z);
  box(basin, kerbs[0]!, 0, .09, 0, .6, .2, .3);
  box(basin, kerbs[3]!, 0, .2, 0, .66, .05, .36);
  box(basin, '#3fb3b0', 0, .22, 0, .5, .02, .2);
  finishSurface(basin, 'stone');
  const pipes = group(mount);
  for (let i = 0; i < count; i++) {
    const px = foot.x + (i - (count - 1) / 2) * .125, pz = z + .16;
    beam(pipes, clay, v(px, .2, pz), v(px, y - .13, pz), .046);
    beam(pipes, clay, v(px, y - .14, pz), v(px, y - .02, z + .08), .046);
    for (const h of [.28, .74, y - .24, y - .135]) disc(pipes, collar, px, h, pz, .057, .035);
  }
  finishSurface(pipes, 'terracotta');
  mount.updateMatrix();
  return foot.applyMatrix4(mount.matrix);
}
