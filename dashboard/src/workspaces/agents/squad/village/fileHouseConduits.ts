import * as T from 'three';
import type { HouseEvidence } from './fileHouseEvidence.ts';
import { brass, brassLight, iron, oak, oakDark, plate, walnut } from './fileHouseRooms.ts';
import { ball, batch, beam, bevelBox, box, disc, group, point, v } from './models.ts';
import { finishSurface } from './surfaces.ts';

// Conduits run along the outside of each storey's floor beam and climb the
// columns between bays. They are drawn only for analyzer bindings between
// rooms on the page, or from a room to a wing entry it reads, writes or calls.
// A conduit that finds no free lane is omitted; its wing entry still lists it.

/** Bay origins by slot: three columns over two storeys. */
export const bayAt = (slot: number) => ({ x: (slot % 3 - 1) * 2.16, y: slot < 3 ? 1.865 : 0.249, row: slot < 3 ? 0 : 1 });

const front = 1.36;
const steel = '#9aa3a6';
// Lanes sit on the storey's floor beam, then just below and above it.
const lanes = [0, -0.05, 0.05];
const gaps = [-3.3, -1.08, 1.08, 3.3];
const stubOffsets = [-0.5, 0.5, -0.3, 0.3, -0.1, 0.1];
const wingInner = 3.36, wingOuter = 4.14;
const entryTop = 2.5, entryStep = 0.38, entryLimit = 5;

type Span = { a: number; b: number };
const span = (a: number, b: number): Span => ({ a: Math.min(a, b), b: Math.max(a, b) });
const overlaps = (spans: readonly Span[], { a, b }: Span, pad: number) =>
  spans.some(other => a < other.b + pad && other.a < b + pad);

/** Where a conduit ends: a room stub (with its storey) or a wing entry. */
type Target = { slot: number } | { side: number; y: number };

function planner() {
  const bands = [lanes.map((): Span[] => []), lanes.map((): Span[] => [])];
  const risers = new Map<number, Span[]>();
  const stubs = new Map<number, number>();
  const bandY = (row: number, lane: number) => bayAt(row ? 3 : 0).y + 0.03 + lanes[lane]!;
  const freeLane = (row: number, run: Span) => bands[row]!.findIndex(spans => !overlaps(spans, run, 0.07));
  function freeRiser(x: number, run: Span, side: number) {
    for (const offset of [0, 0.075, -0.075]) {
      const at = x + offset * side;
      if (!overlaps(risers.get(Math.round(at * 1000)) ?? [], run, 0.06)) return at;
    }
    return undefined;
  }
  const nextStub = (slot: number, extra = 0) => {
    const used = (stubs.get(slot) ?? 0) + extra;
    return used < stubOffsets.length ? bayAt(slot).x + stubOffsets[used]! : undefined;
  };
  /**
   * Plan a path from a room stub to a target, in storey bands joined by a
   * column riser. Nothing is claimed unless the whole path fits.
   */
  function route(from: number, to: Target) {
    const start = bayAt(from);
    const x0 = nextStub(from);
    const end = 'slot' in to ? bayAt(to.slot) : undefined;
    const x9 = 'slot' in to ? nextStub(to.slot, to.slot === from ? 1 : 0) : to.side * (wingInner + 0.02);
    if (x0 === undefined || x9 === undefined) return undefined;
    const claim = (claims: (() => void)[], path: T.Vector3[]) => {
      for (const take of claims) take();
      stubs.set(from, (stubs.get(from) ?? 0) + 1);
      if ('slot' in to) stubs.set(to.slot, (stubs.get(to.slot) ?? 0) + 1);
      return path;
    };
    if (end && end.row === start.row) {
      const run = span(x0, x9), l = freeLane(start.row, run);
      if (l < 0) return undefined;
      const y = bandY(start.row, l);
      return claim([() => bands[start.row]![l]!.push(run)],
        [v(x0, start.y + 0.14, front), v(x0, y, front), v(x9, y, front), v(x9, end.y + 0.14, front)]);
    }
    // Wing risers climb the house corner so they never cross an entry's label.
    const columns = 'side' in to ? [to.side * (wingInner - 0.03)] :
      [...gaps].sort((g, h) => Math.abs(x0 - g) + Math.abs(x9 - g) - Math.abs(x0 - h) - Math.abs(x9 - h));
    for (const g of columns) {
      const l0 = freeLane(start.row, span(x0, g));
      if (l0 < 0) continue;
      const y0 = bandY(start.row, l0);
      const l1 = end ? freeLane(end.row, span(g, x9)) : -1;
      if (end && l1 < 0) continue;
      const y1 = end ? bandY(end.row, l1) : 'y' in to ? to.y : y0;
      const x1 = freeRiser(g, span(y0, y1), 'side' in to ? -to.side : Math.sign(g) || 1);
      if (x1 === undefined) continue;
      const path = [v(x0, start.y + 0.14, front), v(x0, y0, front), v(x1, y0, front), v(x1, y1, front), v(x9, y1, front)];
      if (end) path.push(v(x9, end.y + 0.14, front));
      const key = Math.round(x1 * 1000);
      return claim([
        () => bands[start.row]![l0]!.push(span(x0, x1)),
        () => end && bands[end.row]![l1]!.push(span(x1, x9)),
        () => risers.set(key, [...risers.get(key) ?? [], span(y0, y1)]),
      ], path);
    }
    return undefined;
  }
  return route;
}

function pipe(p: T.Object3D, tint: string, points: readonly T.Vector3[], radius: number) {
  for (let i = 1; i < points.length; i++) beam(p, tint, points[i - 1]!, points[i]!, radius);
  for (const at of points.slice(1, -1)) ball(p, tint, at.x, at.y, at.z, radius * 1.25);
  const start = points[0]!;
  disc(p, brassLight, start.x, start.y, start.z, radius * 1.9, 0.02);
}

/** An arrowhead at the end of a path, pointing along its last segment. */
function arrow(p: T.Object3D, tint: string, points: readonly T.Vector3[], radius: number) {
  const end = points.at(-1)!, before = points.at(-2)!;
  const direction = end.clone().sub(before).normalize();
  const tip = point(p, tint, end.x, end.y, end.z, radius * 2.6, radius * 4.2);
  tip.quaternion.setFromUnitVectors(v(0, 1, 0), direction);
  tip.position.addScaledVector(direction, radius * 2);
}

function wing(parent: T.Object3D, side: number, title: string) {
  const g = group(parent, side * (wingInner + wingOuter) / 2, 0, 0);
  g.name = side < 0 ? 'state-wing' : 'call-wing';
  const w = wingOuter - wingInner;
  box(g, '#a98a64', 0, 1.6, 0.45, w, 2.7, 0.06);
  for (let row = 0; row < 9; row++) box(g, '#8f7352', 0, 0.42 + row * 0.3, 0.485, w, 0.012, 0.004);
  box(g, '#8c8170', 0, 0.16, 0.6, w + 0.1, 0.32, 0.4);
  for (const x of [-1, 1]) box(g, oak, x * (w / 2 - 0.03), 1.62, 0.62, 0.07, 2.66, 0.1);
  // Lower planking and a cross brace carry the wing down to its plinth.
  for (let i = 0; i < 7; i++) box(g, i % 2 ? oak : oakDark, -w / 2 + 0.07 + i * (w - 0.14) / 6, 0.62, 0.5, 0.11, 0.6, 0.03);
  box(g, oakDark, 0, 0.94, 0.56, w, 0.06, 0.06);
  beam(g, oakDark, v(-w / 2 + 0.06, 0.34, 0.56), v(w / 2 - 0.06, 0.9, 0.56), 0.025);
  box(g, oakDark, 0, 2.93, 0.62, w + 0.06, 0.07, 0.12);
  // A shed roof falls away from the house wall.
  const roof = group(g, 0, 3.05, 0.6);
  roof.rotation.z = side * -0.32;
  // The eave stays inside the narrowest framed view (x = ±4.28).
  box(roof, '#9c4a32', 0, 0, 0, w + 0.06, 0.07, 0.62);
  for (let i = 0; i < 6; i++) box(roof, '#b6573a', -w / 2 + 0.03 + i * w / 5, 0.045, 0.06, 0.12, 0.03, 0.6);
  plate(g, title, 0, 2.76, 0.66, w - 0.12, 0.17);
  return g;
}

export function conduits(parent: T.Group, evidence: HouseEvidence, slots: readonly number[]) {
  const lines = group(parent);
  lines.name = 'file-conduits';
  const route = planner();
  for (const link of evidence.links) {
    const path = route(slots[link.from]!, { slot: slots[link.to]! });
    if (!path) continue;
    const tint = link.binding === 'resolved' ? brass : steel;
    pipe(lines, tint, path, link.binding === 'resolved' ? 0.036 : 0.026);
    arrow(lines, tint, path, 0.034);
  }
  const entries = (side: number, items: readonly { rooms: number[] }[]) => items.slice(0, entryLimit).map((item, i) => {
    const y = entryTop - i * entryStep;
    for (const room of item.rooms) {
      const path = route(slots[room]!, { side, y });
      if (path) pipe(lines, side < 0 ? brassLight : brass, path, 0.03);
    }
    return y;
  });
  if (evidence.state.length) {
    const cabinet = wing(parent, -1, 'Instance state');
    const owners = new Set(evidence.state.map(drawer => drawer.owner)).size;
    entries(-1, evidence.state).forEach((y, i) => {
      const drawer = evidence.state[i]!;
      bevelBox(cabinet, walnut, 0, y, 0.66, 0.78, 0.32, 0.08);
      ball(cabinet, brassLight, 0.33, y - 0.09, 0.71, 0.018);
      plate(cabinet, owners > 1 ? drawer.owner + '.' + drawer.name : drawer.name, 0, y, 0.71, 0.66, 0.24,
        drawer.written ? '#4a1f1a' : '#2c3a34', '#ffe8b8',
        [drawer.written && 'written', drawer.read && 'read'].filter(Boolean).join(' · '));
    });
    if (evidence.state.length > entryLimit) {
      plate(cabinet, '+' + (evidence.state.length - entryLimit) + ' more', 0, entryTop - entryLimit * entryStep + 0.05,
        0.71, 0.5, 0.12);
    }
  }
  if (evidence.ports.length) {
    const wall = wing(parent, 1, 'Calls out');
    entries(1, evidence.ports).forEach((y, i) => {
      const port = evidence.ports[i]!;
      const flange = disc(wall, brass, -0.37, y, 0.7, 0.07, 0.04);
      flange.rotation.z = Math.PI / 2;
      disc(wall, iron, -0.33, y, 0.7, 0.045, 0.03).rotation.z = Math.PI / 2;
      // Keep a long specifier's final segment, which names the module.
      const label = port.label.length > 18 ? '…/' + port.label.split('/').at(-1)!.slice(-16) : port.label;
      plate(wall, label, 0.06, y, 0.66, 0.68, 0.24, '#283c4d', '#ffe8b8',
        port.label === 'other files' ? 'resolved calls' : 'module');
    });
    if (evidence.ports.length > entryLimit) {
      plate(wall, '+' + (evidence.ports.length - entryLimit) + ' more', 0, entryTop - entryLimit * entryStep + 0.05,
        0.71, 0.5, 0.12);
    }
  }
  finishSurface(lines, 'metal');
  batch(lines);
  for (const part of parent.children) {
    if (part.name !== 'state-wing' && part.name !== 'call-wing') continue;
    finishSurface(part, 'timber', mesh => [oak, oakDark, walnut].includes(mesh.userData.tint));
    finishSurface(part, 'metal', mesh => [brass, brassLight, iron].includes(mesh.userData.tint));
    finishSurface(part, 'stone', mesh => mesh.userData.tint === '#8c8170');
    finishSurface(part, 'terracotta', mesh => ['#9c4a32', '#b6573a'].includes(mesh.userData.tint));
    finishSurface(part, 'plaster', mesh => mesh.userData.tint === '#a98a64');
    batch(part);
  }
}
