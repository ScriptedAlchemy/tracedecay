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
const kerbTop = .024, glazeTop = .034, markTop = .042;
const kerbs = ['#d8b48a', '#c19a74', '#a98f78', '#e6c9a0'];
const glazes = ['#1f646e', '#33868a', '#28747b', '#3d9391', '#236c76'];
const grout = '#4a3f39';
const lit = ['#2fd6cf', '#45e6dc', '#38ddd5'];
const mark = '#c9fff1';

/** A channel widens in three steps, so a crowded street reads at a glance without a count. */
export const runnelWidth = (links: number) => links >= 4 ? .11 : links >= 2 ? .078 : .05;

const glazed = new T.MeshStandardMaterial({ vertexColors: true, roughness: .32, metalness: .08 });
const bright = new T.MeshBasicMaterial({ vertexColors: true });
glazed.userData.shared = bright.userData.shared = true;

type Station = { at: T.Vector3; links: string };
const flat = (a: T.Vector3, b: T.Vector3) => v(b.x - a.x, 0, b.z - a.z).normalize();
const right = (way: T.Vector3) => v(-way.z, 0, way.x);
const key = (p: T.Vector3) => Math.round(p.x * 500) + ',' + Math.round(p.z * 500);

/** Drop samples that crowd a sharp corner. The offset line would fold back on itself there. */
function sparse(points: readonly T.Vector3[]) {
  const line = points.filter((p, i) => !i || p.distanceTo(points[i - 1]!) > .01);
  const sharp = line.filter((p, i) => i > 0 && i < line.length - 1 && flat(line[i - 1]!, p).dot(flat(p, line[i + 1]!)) < .8);
  return line.filter((p, i) => !i || i === line.length - 1 || sharp.includes(p) || sharp.every(corner => corner.distanceTo(p) > .75));
}

/** Height of the paving, or nothing where the centre line already carries it. */
export type Ground = (x: number, z: number) => number | undefined;

/** Move one loaded stretch to its own side, round its corners and lay it on the paving. */
export function besideStreet(points: readonly T.Vector3[], ground: Ground = () => undefined): T.Vector3[] {
  const line = sparse(points);
  if (line.length < 2) return [];
  const moved = line.map((p, i) => {
    const before = i ? flat(line[i - 1]!, p) : flat(p, line[1]!);
    const after = i < line.length - 1 ? flat(p, line[i + 1]!) : before;
    const mitre = right(before).add(right(after));
    if (mitre.lengthSq() < .05) return p.clone().addScaledVector(right(before), verge);
    mitre.normalize();
    return p.clone().addScaledVector(mitre, verge / Math.max(.5, mitre.dot(right(before))));
  });
  const rounded = moved.flatMap((p, i) => {
    if (!i || i === moved.length - 1) return [p];
    const a = moved[i - 1]!, b = moved[i + 1]!;
    if (flat(a, p).dot(flat(p, b)) > .9) return [p];
    const reach = Math.min(.36, a.distanceTo(p) * .45, b.distanceTo(p) * .45);
    return new T.QuadraticBezierCurve3(p.clone().lerp(a, reach / a.distanceTo(p)), p,
      p.clone().lerp(b, reach / b.distanceTo(p))).getPoints(5);
  });
  // A bend crosses the crest of a ramp at an angle, so its two sides meet the slope at different places.
  const settled = rounded.map(p => p.setY(ground(p.x, p.z) ?? p.y));
  function between(a: T.Vector3, b: T.Vector3): T.Vector3[] {
    const middle = a.clone().lerp(b, .5), floor = ground(middle.x, middle.z);
    if (floor === undefined || a.distanceTo(b) < .12 || Math.abs(floor - middle.y) < .004) return [b];
    middle.y = floor;
    return [...between(a, middle), ...between(middle, b)];
  }
  return [settled[0]!, ...settled.slice(1).flatMap((p, i) => between(settled[i]!, p))];
}

class Ribbon {
  private readonly positions: number[] = [];
  private readonly colors: number[] = [];
  private readonly uv: number[] = [];
  private readonly tint = new T.Color();
  face(color: string, ...corners: T.Vector3[]) {
    this.tint.set(color);
    for (let i = 1; i < corners.length - 1; i++) for (const p of [corners[0]!, corners[i]!, corners[i + 1]!]) {
      this.positions.push(p.x, p.y, p.z);
      this.colors.push(this.tint.r, this.tint.g, this.tint.b);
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

/** Lay every course once. Links that share a stretch share its channel. */
export function runnels(parent: T.Group, courses: readonly Course[],
  ends: Iterable<Drain>) {
  const kerb = new Ribbon(), channel = new Ribbon(), glow = new Ribbon(), marks = new Ribbon();
  type Stretch = { a: T.Vector3; b: T.Vector3; acrossA: T.Vector3; acrossB: T.Vector3; links: number; selected: boolean };
  const stretches = new Map<string, Stretch>();
  const lines: T.Vector3[][] = [];
  for (const { points, gap, selected, ground } of courses) {
    for (const part of gap === undefined ? [points] : [points.slice(0, gap), points.slice(gap)]) {
      const line = besideStreet(part, ground);
      if (line.length < 2) continue;
      lines.push(line);
      const ways = line.slice(1).map((p, i) => flat(line[i]!, p));
      const across = line.map((_, i) => right((ways[i - 1] ?? ways[0]!).clone().add(ways[i] ?? ways.at(-1)!).normalize()));
      for (let i = 1; i < line.length; i++) {
        const a = line[i - 1]!, b = line[i]!;
        const id = key(a) + '>' + key(b), prior = stretches.get(id);
        if (prior) {
          prior.links++;
          prior.selected ||= selected;
        } else stretches.set(id, { a, b, acrossA: across[i - 1]!, acrossB: across[i]!, links: 1, selected });
      }
    }
  }
  function band({ a, b, acrossA, acrossB, links, selected }: Stretch, seed: number) {
    const size = a.distanceTo(b), width = runnelWidth(links);
    if (size < .001) return;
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
          Math.min(inner, outer), Math.max(inner, outer), kerbTop);
      }
      if (selected) {
        quad(glow, lit[(seed + i) % lit.length]!, s, t, -width - .006, width + .006, glazeTop);
        continue;
      }
      quad(channel, grout, s, t, -width - .012, width + .012, glazeTop - .004);
      // Hand-cut tiles, one or two abreast, so a channel reads as laid work.
      const abreast = width > .06 ? 2 : 1, tile = 2 * width / abreast;
      for (let k = 0; k < abreast; k++) quad(channel, glazes[(seed * 2 + i * 3 + k * 2) % glazes.length]!, s + joint, t - joint,
        -width + k * tile + .004, -width + (k + 1) * tile - .004, glazeTop);
    }
  }
  let seed = 0;
  const marked: { at: T.Vector3; way: T.Vector3 }[] = [];
  for (const stretch of stretches.values()) {
    const { a, b, links } = stretch;
    band(stretch, seed++);
    const size = a.distanceTo(b);
    // Rounded corners are cut too short to carry a mark.
    if (size < .5) continue;
    const way = b.clone().sub(a).normalize(), side = right(flat(a, b));
    // Two bends can join one channel at slightly different points. Mark that stretch once.
    if (marked.some(prior => prior.at.distanceTo(a) < .5 && prior.way.dot(way) > .9)) continue;
    marked.push({ at: a, way });
    const wide = runnelWidth(links) + .012, middle = a.clone().lerp(b, .5).add(v(0, markTop, 0));
    const corner = (along: number, out: number) => middle.clone().addScaledVector(way, along).addScaledVector(side, out);
    for (const arm of [-1, 1]) {
      const chevron = [corner(.1, 0), corner(-.07, arm * wide), corner(-.17, arm * wide), corner(0, 0)];
      marks.face(mark, ...(arm > 0 ? chevron.reverse() : chevron));
    }
  }
  // The drain across a threshold joins both sides of a doorstep. It has no direction of its own.
  for (const { from, to, links, selected } of ends) {
    if (from.distanceTo(to) < .001) continue;
    const across = right(flat(from, to));
    band({ a: from, b: to, acrossA: across, acrossB: across, links, selected }, seed++);
  }
  kerb.lay(parent, surface('stone', true), 'runnel-kerb');
  channel.lay(parent, glazed, 'runnel-glaze');
  glow.lay(parent, bright, 'runnel-trace');
  marks.lay(parent, bright, 'runnel-marks');
  return lines;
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
