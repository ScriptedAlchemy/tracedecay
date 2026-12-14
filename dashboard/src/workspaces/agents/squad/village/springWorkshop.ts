import * as T from 'three';
import { beam, bevelBox, box, disc, group, shape, v } from './models.ts';
import { brush } from './paint.ts';
import { archSurround, ashlar, bargeboard, corbel, finial, grain, leafSpray, pegs, roundWindow, tone, trailing } from './springJoinery.ts';
import { archWindow, barrel, bloom, craftCounter, crate, hangingSign, petals, pot, stallShelves, vine, wallLantern } from './springShopDetails.ts';
import { finishSurface } from './surfaces.ts';
import { archedPanel, archStones, curvedBracket, piercedWall } from './architecturalProfiles.ts';
import { clayTile, ridgeCaps } from './roofTiles.ts';

const plaster = '#f2dfba',
  plasterShade = '#e4c99c',
  timber = '#5a3322',
  soffit = '#6e3f29',
  stone = ['#c2b6a3', '#ab9d89', '#d1c6b2', '#9c8f7e'],
  clay = ['#d4622f', '#c55229', '#de7340', '#b9472a', '#e5844f', '#cc5a33'];

const main = { eaveZ: 0.3, ridgeZ: -1.3, ridgeY: 3.8, eaveY: 2.3 };
const mainPitch = Math.atan2(main.ridgeY - main.eaveY, main.eaveZ - main.ridgeZ);
const mainRoofY = (z: number) => main.eaveY + (main.eaveZ - z) * Math.tan(mainPitch);
const gable = { x: 1.25, half: 0.83, front: 0.38, pitch: 0.91 };
const dormer = { x: -0.45, half: 0.4, wall: 3.2, front: -0.22, pitch: 0.91 };
const crossRoofY = (c: { x: number; half: number; pitch: number }, base: number, x: number) =>
  base + (c.half - Math.abs(x - c.x)) * Math.tan(c.pitch);

const prism = new T.CylinderGeometry(1, 1, 1, 3);
prism.userData.shared = true;

function gableEnd(p: T.Object3D, c: string, x: number, y: number, z: number, base: number, height: number, depth: number, yaw = 0) {
  const g = group(p, x, y, z);
  g.rotation.y = yaw;
  shape(g, prism, c, 0, height / 3, 0, base / Math.sqrt(3), depth, (height * 2) / 3).rotation.x = -Math.PI / 2;
  return g;
}

function strut(p: T.Object3D, x1: number, y1: number, x2: number, y2: number, z = 0.02, w = 0.07, c = timber) {
  const m = box(p, c, (x1 + x2) / 2, (y1 + y2) / 2, z, Math.hypot(x2 - x1, y2 - y1), w, 0.045);
  m.rotation.z = Math.atan2(y2 - y1, x2 - x1);
  return m;
}

type Keep = (at: T.Vector3) => boolean;
function roofSlope(
  p: T.Object3D,
  r: () => number,
  at: T.Vector3,
  yaw: number,
  pitch: number,
  width: number,
  length: number,
  keep: Keep = () => true,
) {
  const g = group(p, at.x, at.y, at.z);
  g.rotation.set(pitch - Math.PI / 2, yaw, 0, 'YXZ');
  g.updateMatrix();
  box(g, soffit, 0, length / 2, -0.04, width, length, 0.07);
  for (const s of [-1, 1]) box(g, timber, s * (width / 2 + 0.025), length / 2 - 0.02, -0.04, 0.05, length + 0.04, 0.14);
  box(g, timber, 0, 0.02, -0.07, width + 0.1, 0.05, 0.1);
  const covering = group(g);
  const step = 0.23,
    columns = Math.max(3, Math.round(width / 0.23)),
    span = width / columns,
    spot = v();
  for (let i = 0; i * step < length - 0.04; i++) {
    const y = 0.1 + i * step;
    for (let j = 0; j < columns; j++) {
      const x = -width / 2 + span * (j + 0.5);
      if (!keep(spot.set(x, y, 0).applyMatrix4(g.matrix))) continue;
      const c = tone(clay[(r() * clay.length) | 0]!, (r() - 0.5) * 0.05 - (i ? 0 : 0.03));
      const tile = clayTile(covering, c, x + (r() - 0.5) * 0.01, y, 0.014,
        span * 0.97, step + 0.055, span * 1.75);
      tile.rotation.set(Math.PI / 2 - 0.06, 0, (r() - 0.5) * 0.025);
    }
  }
  for (let i = 0; i < columns; i += 2)
    bevelBox(g, soffit, -width / 2 + span * (i + 0.5), 0.09, -0.075, 0.07, 0.17, 0.065);
  finishSurface(covering, 'terracotta');
  finishSurface(g, 'timber', mesh => [timber, soffit].includes(mesh.userData.tint));
  return g;
}

function ridge(p: T.Object3D, r: () => number, a: T.Vector3, b: T.Vector3) {
  const colors = Array.from({ length: 6 }, () => clay[(r() * clay.length) | 0]!);
  return ridgeCaps(p, a, b, colors, 0.17, 0.26);
}

function roofs(shop: T.Group, r: () => number) {
  const roof = group(shop);
  roof.name = 'roof';
  const joinery = group(roof);
  const slopeLength = Math.hypot(main.eaveZ - main.ridgeZ, main.ridgeY - main.eaveY) + 0.06;
  const underGable = (at: T.Vector3) =>
    Math.abs(at.x - gable.x) < gable.half + 0.06 && at.y < crossRoofY(gable, main.eaveY, at.x) + 0.08;
  const underDormer = (at: T.Vector3) =>
    Math.abs(at.x - dormer.x) < dormer.half + 0.05 &&
    at.y > mainRoofY(dormer.front) - 0.05 &&
    at.y < crossRoofY(dormer, dormer.wall, at.x) + 0.08;
  roofSlope(roof, r, v(0, main.eaveY, main.eaveZ), 0, mainPitch, 4.1, slopeLength, (at) => !underGable(at) && !underDormer(at));
  roofSlope(roof, r, v(0, main.eaveY, 2 * main.ridgeZ - main.eaveZ), Math.PI, mainPitch, 4.1, slopeLength);
  ridge(roof, r, v(-2.08, main.ridgeY + 0.03, main.ridgeZ), v(2.08, main.ridgeY + 0.03, main.ridgeZ));

  const exposed = (at: T.Vector3) => at.y > mainRoofY(at.z) - 0.04;
  for (const [c, base, back] of [
    [gable, main.eaveY, -0.95],
    [dormer, dormer.wall, -1.3],
  ] as const) {
    const front = c === gable ? gable.front : dormer.front + 0.09;
    const depth = front - back;
    const length = c.half / Math.cos(c.pitch) + 0.04;
    for (const s of [-1, 1])
      roofSlope(roof, r, v(c.x + s * c.half, base, front - depth / 2), (s * Math.PI) / 2, c.pitch, depth, length, exposed);
    const top = crossRoofY(c, base, c.x) + 0.02;
    const meet = (y: number) => main.eaveZ - (y - main.eaveY) / Math.tan(mainPitch);
    ridge(roof, r, v(c.x, top, front + 0.02), v(c.x, top, meet(top)));
    for (const s of [-1, 1]) beam(roof, clay[3]!, v(c.x + s * c.half, base + 0.03, meet(base)), v(c.x, top - 0.01, meet(top)), 0.065);
    const z = front + 0.035;
    for (const s of [-1, 1]) bargeboard(joinery, grain(r, timber), v(c.x + s * (c.half + 0.05), base - 0.01, z), v(c.x, top - 0.02, z), 0.045);
    finial(joinery, timber, c.x, top - 0.02, z, c === gable ? 0.34 : 0.26);
  }
  for (const s of [-1, 1]) {
    const x = s * 2.09;
    for (const end of [main.eaveZ, 2 * main.ridgeZ - main.eaveZ])
      bargeboard(joinery, grain(r, timber), v(x, main.eaveY - 0.01, end), v(x, main.ridgeY - 0.01, main.ridgeZ), 0.05, 0.12);
    finial(joinery, timber, x, main.ridgeY + 0.02, main.ridgeZ, 0.38);
  }
  finishSurface(joinery, 'timber');

  const chimney = group(roof, -1.15, 0, -1.95);
  for (let i = 0; i < 9; i++)
    box(chimney, stone[(i + (r() * 2) | 0) % stone.length]!, 0, 2.95 + i * 0.16, 0, 0.4 - (i % 2) * 0.02, 0.17, 0.4 - (i % 2) * 0.02);
  for (let row = 0; row < 9; row++) for (const side of [-1, 1]) {
    const at = row % 2 ? -0.08 : 0.07;
    box(chimney, '#897b68', at, 2.95 + row * 0.16, side * 0.201, 0.008, 0.14, 0.006);
    box(chimney, '#897b68', side * 0.201, 2.95 + row * 0.16, at, 0.006, 0.14, 0.008);
  }
  box(chimney, '#8f8273', 0, 4.38, 0, 0.5, 0.07, 0.5);
  disc(chimney, '#b25b3b', -0.07, 4.5, 0, 0.07, 0.18);
  disc(chimney, '#b25b3b', 0.1, 4.48, 0.04, 0.06, 0.14);
  finishSurface(roof, 'terracotta', mesh => clay.includes(mesh.userData.tint) || mesh.userData.tint === '#b25b3b');
  finishSurface(chimney, 'stone', mesh => mesh.userData.tint !== '#b25b3b');
}

function walls(shop: T.Group, r: () => number) {
  const wall = group(shop);
  wall.name = 'walls';
  const top = mainRoofY(0);
  piercedWall(group(wall, -1.5, 0, -0.12), plaster, 0.8, top, 0.12,
    [{ x: 0, bottom: 0.95, width: 0.5, height: 0.87 }]);
  box(wall, plaster, -0.36, (1.6 + top) / 2, -0.06, 1.48, top - 1.6, 0.12);
  piercedWall(group(wall, 1.14, 0, -0.12), plaster, 1.52, 2.3, 0.12,
    [{ x: 0.12, bottom: 0.14, width: 0.62, height: 1.31 },
      { x: -0.46, bottom: 0.96, width: 0.24, height: 0.44 }]);
  box(wall, plaster, 0.57, (2.3 + top) / 2 + 0.02, -0.06, 0.38, top - 2.3 + 0.04, 0.12);
  const backWall = group(wall, 0, 0, -2.48);
  backWall.rotation.y = Math.PI;
  piercedWall(backWall, plaster, 3.8, top, 0.12,
    [{ x: 0.62, bottom: 1.32, width: 0.4, height: 0.7 }]);
  const gableHeight = crossRoofY(gable, main.eaveY, gable.x) - main.eaveY - 0.09;
  gableEnd(wall, plaster, gable.x, 2.3, -0.06, 2 * (gable.half - 0.07), gableHeight, 0.1);
  for (const s of [-1, 1]) {
    const side = group(wall, s * 1.78, 0, -1.3);
    side.rotation.y = s * Math.PI / 2;
    piercedWall(side, plaster, 2.6, 2.3, 0.12,
      [{ x: s > 0 ? 0 : -0.62, bottom: 1, width: s > 0 ? 0.46 : 0.4, height: s > 0 ? 0.78 : 0.7 }]);
    gableEnd(wall, plaster, s * 1.85, 2.3, -1.3, 3.2, main.ridgeY - 2.36, 0.1, Math.PI / 2);
  }

  const d = group(wall, dormer.x, 0, dormer.front);
  const back = -1.08;
  box(d, plaster, 0, 2.95, back / 2, 0.66, 0.5, -back);
  gableEnd(d, plaster, 0, dormer.wall, -0.03, 0.66, crossRoofY(dormer, dormer.wall, dormer.x) - dormer.wall - 0.08, 0.06);
  for (const x of [-0.31, 0.31]) box(d, timber, x, 2.95, 0.02, 0.06, 0.52, 0.05);
  box(d, timber, 0, 3.2, 0.02, 0.68, 0.06, 0.06);
  archWindow(d, 0, 2.84, 0.02, 0.3, 0.27, false, false);
  bloomBox(d, r, 0, 2.8, 0.09, 0.42);
  return wall;
}

function timbers(shop: T.Group, r: () => number) {
  const f = group(shop, 0, 0, 0.01);
  f.name = 'timbers';
  const t = () => grain(r, timber);
  for (const x of [-1.85, 1.85]) box(f, t(), x, 1.18, 0.01, 0.11, 2.36, 0.06);
  box(f, t(), 0, 2.3, 0.01, 3.8, 0.09, 0.06);
  box(f, t(), -1.5, 0.24, 0.01, 0.76, 0.07, 0.05);
  box(f, t(), 0.67, 0.24, 0.01, 0.46, 0.07, 0.05);
  for (const x of [-1.12, 0.41]) box(f, t(), x, 0.86, 0.03, 0.13, 1.72, 0.09);
  box(f, t(), -0.36, 1.68, 0.04, 1.68, 0.13, 0.1);
  for (const x of [-0.98, 0.27]) box(f, t(), x, 1.98, 0.01, 0.07, 0.56, 0.045);
  strut(f, -0.98, 1.76, -0.72, 2.26, 0.02, 0.07, t());
  strut(f, 0.27, 1.76, 0.01, 2.26, 0.02, 0.07, t());
  box(f, t(), -1.49, 0.78, 0.01, 0.66, 0.07, 0.05);
  strut(f, -1.8, 0.28, -1.5, 0.75, 0.02, 0.07, t());
  strut(f, -1.17, 0.28, -1.48, 0.75, 0.02, 0.07, t());
  box(f, t(), -1.49, 2.04, 0.01, 0.66, 0.07, 0.05);
  strut(f, -1.8, 2.07, -1.6, 2.26, 0.02, 0.07, t());
  strut(f, -1.17, 2.07, -1.37, 2.26, 0.02, 0.07, t());
  box(f, t(), 0.67, 0.76, 0.01, 0.46, 0.06, 0.05);
  strut(f, 0.49, 0.28, 0.86, 0.73, 0.02, 0.07, t());
  for (const x of [0.9, 1.62]) box(f, t(), x, 0.82, 0.02, 0.08, 1.36, 0.06);
  box(f, t(), 1.17, 1.6, 0.02, 1.4, 0.08, 0.06);
  for (const x of [0.9, 1.62]) box(f, t(), x, 1.95, 0.01, 0.07, 0.62, 0.045);
  strut(f, 0.95, 1.66, 1.2, 2.26, 0.02, 0.07, t());
  strut(f, 1.57, 1.66, 1.3, 2.26, 0.02, 0.07, t());
  strut(f, 0.48, 1.66, 0.85, 2.26, 0.02, 0.07, t());
  strut(f, 1.82, 1.66, 1.67, 1.95, 0.02, 0.07, t());
  const collar = 2.92;
  const width = 2 * (gable.half - 0.07) * (1 - (collar - 2.3) / (crossRoofY(gable, 2.3, gable.x) - 2.39));
  box(f, t(), gable.x, collar, 0.01, width, 0.07, 0.05);
  box(f, t(), gable.x, 3.07, 0.01, 0.07, 0.3, 0.05);
  roundWindow(f, gable.x, 2.63, 0.02, 0.16);
  box(f, '#7a4529', gable.x, 2.42, 0.05, 0.42, 0.04, 0.08);

  // Pegged joints where posts meet rails, and carved brackets under the jetty.
  pegs(f, [[-1.85, 2.26], [1.85, 2.26], [-1.12, 1.66], [0.41, 1.66], [-1.12, 0.06], [0.41, 0.06], [0.9, 1.6], [1.62, 1.6], [-0.98, 1.72], [0.27, 1.72], [-1.85, 0.24], [1.85, 0.24]], 0.07);
  pegs(f, [[gable.x, collar], [gable.x - width / 2 + 0.06, collar], [gable.x + width / 2 - 0.06, collar]], 0.045, 0.016);
  for (const x of [-1.85, 1.85, 0.41, -1.12]) corbel(f, grain(r, timber), x, 2.25, 0.04, 0.24);
  finishSurface(f, 'timber');

  const side = group(shop, 1.9, 0, -1.3);
  side.rotation.y = Math.PI / 2;
  const sideFrame = group(side);
  for (const x of [-1.25, 1.25]) box(sideFrame, t(), x, 1.18, 0.01, 0.1, 2.36, 0.05);
  for (const x of [-0.55, 0.55]) box(sideFrame, t(), x, 1.18, 0.01, 0.08, 2.36, 0.045);
  for (const y of [0.24, 0.84, 2.3]) box(sideFrame, t(), 0, y, 0.015, 2.6, 0.07, 0.05);
  strut(sideFrame, -1.2, 0.86, -0.6, 2.26, 0.02, 0.07, t());
  strut(sideFrame, 1.2, 0.86, 0.6, 2.26, 0.02, 0.07, t());
  strut(sideFrame, -1.2, 0.28, -0.6, 0.8, 0.02, 0.07, t());
  strut(sideFrame, 1.2, 0.28, 0.6, 0.8, 0.02, 0.07, t());
  archWindow(side, 0, 1.0, 0.01, 0.46, 0.55, true);
  pegs(sideFrame, [-1.25, -0.55, 0.55, 1.25].flatMap((x) => [0.24, 0.84, 2.3].map((y) => [x, y] as const)), 0.045, 0.018);
  bloomBox(side, r, 0, 0.94, 0.12, 0.6);
  const peak = main.ridgeY - 2.36;
  box(sideFrame, t(), 0, 2.86, 0.01, 3.2 * (1 - 0.56 / peak), 0.07, 0.05);
  box(sideFrame, t(), 0, 3.55, 0.01, 0.07, 0.3, 0.05);
  finishSurface(sideFrame, 'timber');
  archWindow(side, 0, 2.97, 0.01, 0.26, 0.24, false, false);
  const far = group(shop, -1.9, 0, -1.3);
  far.rotation.y = -Math.PI / 2;
  for (const x of [-1.25, 0, 1.25]) box(far, t(), x, 1.18, 0.01, 0.1, 2.36, 0.05);
  for (const y of [0.24, 1.2, 2.3]) box(far, t(), 0, y, 0.015, 2.6, 0.07, 0.05);
  finishSurface(far, 'timber');
  archWindow(far, -0.62, 1.0, 0.01, 0.4, 0.5, true);
  const rear = group(shop, 0, 0, -2.6);
  rear.rotation.y = Math.PI;
  for (const x of [-1.25, 0, 1.25]) box(rear, t(), x, 1.18, 0.01, 0.1, 2.36, 0.05);
  for (const y of [0.24, 1.2, 2.3]) box(rear, t(), 0, y, 0.015, 3.8, 0.07, 0.05);
  finishSurface(rear, 'timber');
  archWindow(rear, 0.62, 1.32, 0.01, 0.4, 0.5, true);
}

function bloomBox(p: T.Object3D, r: () => number, x: number, y: number, z: number, w: number) {
  const b = group(p, x, y, z);
  box(b, '#7a4529', 0, -0.06, 0, w, 0.15, 0.17);
  box(b, '#5b331f', 0, -0.12, 0.09, w + 0.04, 0.03, 0.02);
  bloom(b, r, 0, 0.03, 0, w - 0.06, 0.12, Math.round(w * 22), ['#ff8fb0', '#fff8ec', '#ffd15c', '#f7a8c8']);
}

function stall(shop: T.Group, r: () => number, seed: number) {
  const s = group(shop, -0.36, 0, 0);
  s.name = 'stall';
  const depth = 0.8;
  box(s, plasterShade, 0, 0.8, -depth - 0.04, 1.6, 1.68, 0.08);
  for (const x of [-0.77, 0.77]) box(s, plasterShade, x, 0.8, -depth / 2, 0.06, 1.66, depth);
  box(s, soffit, 0, 1.63, -depth / 2, 1.6, 0.05, depth);
  for (const z of [-0.2, -0.55]) box(s, timber, 0, 1.58, z, 1.5, 0.06, 0.07);
  for (let i = 0; i < 7; i++) box(s, ['#9d6a43', '#8d5c39', '#a8744b'][i % 3]!, -0.66 + i * 0.22, 0.012, -depth / 2, 0.21, 0.024, depth);
  stallShelves(s, r, -0.2, -depth + 0.12, seed);
  archWindow(s, 0.52, 0.86, -depth + 0.01, 0.24, 0.32, false);
  wallLantern(s, -0.62, 1.28, -0.22, false);
}

function doorway(shop: T.Group, r: () => number) {
  const d = group(shop, 1.26, 0, 0);
  d.name = 'door';
  box(d, stone[1]!, 0, 0.065, 0.31, 0.8, 0.13, 0.62);
  for (let i = 0; i < 3; i++) box(d, stone[(i * 2 + 2) % 4]!, -0.27 + i * 0.27, 0.135, 0.33 + (i % 2) * 0.01, 0.255, 0.02, 0.6);
  box(d, stone[3]!, 0, 0.035, 0.74, 0.74, 0.07, 0.24);
  for (let i = 0; i < 2; i++) box(d, stone[i * 2]!, -0.18 + i * 0.37, 0.072, 0.75, 0.35, 0.012, 0.22);
  archedPanel(d, timber, 0, 0.14, -0.055, 0.76, 1.38, 0.085);
  archedPanel(d, '#8a5233', 0, 0.14, 0.028, 0.62, 1.31, 0.032);
  archStones(d, 0, 1.14, -0.01, 0.363, 0.09, 0.105,
    [stone[0]!, stone[2]!, stone[1]!], 9);
  for (const side of [-1, 1]) for (let row = 0; row < 5; row++)
    bevelBox(d, stone[(row + (side > 0 ? 1 : 0)) % stone.length]!, side * 0.363,
      0.24 + row * 0.2, 0.04, 0.11, 0.19, 0.12);
  for (let i = 0; i < 5; i++) {
    const x = -0.248 + i * 0.124;
    box(d, ['#8a5233', '#96603b', '#7e4a2e'][(i + (r() * 2) | 0) % 3]!, x, 0.64, 0.035, 0.12, 1.0, 0.03);
    if (i) {
      const edge = x - 0.062;
      const h = 1.0 + Math.sqrt(0.31 ** 2 - edge ** 2);
      box(d, '#4c2a1b', edge, 0.14 + h / 2, 0.052, 0.012, h, 0.006);
    }
  }
  for (const y of [0.36, 0.92]) {
    box(d, '#36302e', 0, y, 0.056, 0.6, 0.045, 0.012);
    for (const x of [-0.22, 0, 0.22]) disc(d, '#5a514c', x, y, 0.062, 0.012, 0.012).rotation.x = Math.PI / 2;
  }
  disc(d, '#3b2a22', 0, 1.18, 0.056, 0.11, 0.02).rotation.x = Math.PI / 2;
  disc(d, '!#ffbe55', 0, 1.18, 0.066, 0.085, 0.006).rotation.x = Math.PI / 2;
  disc(d, '!#ffe9a8', 0.015, 1.17, 0.07, 0.045, 0.004).rotation.x = Math.PI / 2;
  box(d, '#3b2a22', 0, 1.18, 0.074, 0.17, 0.016, 0.008);
  box(d, '#3b2a22', 0, 1.18, 0.074, 0.016, 0.17, 0.008);
  disc(d, '#e2a23c', 0.2, 0.66, 0.06, 0.028, 0.03).rotation.x = Math.PI / 2;
  disc(d, '#36302e', 0.2, 0.66, 0.08, 0.012, 0.03).rotation.x = Math.PI / 2;
  pot(d, r, 0.32, 0.14, 0.5);
  wallLantern(shop, 1.76, 1.42, 0, true);
}

function plinth(shop: T.Group, r: () => number) {
  for (const [a, b] of [
    [-1.82, -1.18],
    [0.47, 0.86],
    [1.67, 1.82],
  ] as const)
    finishSurface(ashlar(shop, r, a, b, 0, 0.21, 0.01, stone, 0.105), 'stone');
  for (const s of [-1, 1]) {
    const side = group(shop, s * 1.9, 0, -1.3);
    side.rotation.y = (s * Math.PI) / 2;
    finishSurface(ashlar(side, r, -1.25, 1.25, 0, 0.21, 0.0, stone, 0.105), 'stone');
  }
}

export function springWorkshop(parent: T.Group, label: string, seed: number): void {
  const r = brush(seed);
  const shop = group(parent);
  shop.name = 'spring-workshop';
  walls(shop, r);
  timbers(shop, r);
  roofs(shop, r);
  const porch = group(shop, 1.32, 0, 0);
  porch.name = 'porch';
  roofSlope(porch, r, v(0, 1.85, 0.7), 0, 0.56, 1.63, 0.92);
  const porchFrame = group(porch);
  for (const side of [-1, 1]) {
    const x = 0.77 * side;
    curvedBracket(porchFrame, timber, x, 1.8, 0.02, 0.09, 0.38, 0.54);
    box(porchFrame, timber, x, 1.8, 0.34, 0.1, 0.09, 0.65);
    pegs(porchFrame, [[x, 1.8]], 0.67, 0.02);
    corbel(porchFrame, grain(r, timber), x, 1.74, 0.62, 0.16);
  }
  finishSurface(porchFrame, 'timber');
  stall(shop, r, seed);
  doorway(shop, r);
  plinth(shop, r);

  archWindow(shop, -1.5, 0.95, 0.01, 0.5, 0.62, true);
  bloomBox(shop, r, -1.5, 0.86, 0.1, 0.72);
  box(shop, timber, -1.5, 0.89, 0.06, 0.66, 0.04, 0.12);
  archWindow(shop, 0.68, 0.96, 0.01, 0.24, 0.32, true);
  finishSurface(archSurround(shop, r, -1.5, 1.57, 0.035, 0.34, timber, 9), 'timber');
  finishSurface(archSurround(shop, r, 0.68, 1.28, 0.035, 0.19, timber, 5, 0.06), 'timber');
  hangingSign(shop, label, seed, -0.36, 1.9, 0.26);
  craftCounter(shop, r, -0.36, 0.37);
  barrel(shop, r, 0.68, 0.5, 0.2, 0.5, true);
  crate(shop, r, -1.55, 0.52, true);
  vine(shop, brush(seed + 7), [v(-1.2, 0.05, 0.08), v(-1.2, 0.9, 0.09), v(-1.17, 1.7, 0.1), v(-1.05, 2.14, 0.16), v(-0.6, 2.18, 0.26)]);
  vine(shop, brush(seed + 9), [v(-1.86, 2.22, 0.08), v(-1.5, 2.2, 0.1), v(-1.2, 2.22, 0.1)]);
  vine(shop, brush(seed + 11), [v(0.86, 0.05, 0.08), v(0.84, 0.8, 0.08), v(0.86, 1.55, 0.09), v(0.7, 2.0, 0.08)]);
  const leaves = brush(seed + 17);
  for (const [x, y, z, size] of [
    [-0.6, 2.18, 0.3, 0.32],
    [-1.05, 2.14, 0.2, 0.26],
    [0.7, 2.0, 0.12, 0.26],
    [-1.86, 2.22, 0.12, 0.22],
    [0.86, 0.12, 0.12, 0.24],
    [-1.2, 0.12, 0.12, 0.22],
  ] as const)
    leafSpray(shop, leaves, x, y, z, size, 10);
  trailing(shop, leaves, -1.5, 0.74, 0.16, 0.66, 0.36, 4);
  trailing(shop, leaves, -0.36, 2.2, 0.3, 1.3, 0.26, 5);
  petals(shop, brush(seed + 13));
  finishSurface(shop, 'timber', mesh => [timber, soffit, '#7a4529', '#5b331f', '#885a38', '#8a5233',
    '#96603b', '#7e4a2e', '#4c2a1b', '#9d6a43', '#8d5c39', '#a8744b'].includes(mesh.userData.tint));
  finishSurface(shop, 'stone', mesh => stone.includes(mesh.userData.tint));
  finishSurface(shop, 'metal', mesh => ['#36302e', '#5a514c', '#e2a23c'].includes(mesh.userData.tint));
}
