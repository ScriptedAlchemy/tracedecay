import * as T from 'three';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { ball, beam, bevelBox, box, disc, group, panel, point, shape, tau, v } from './models.ts';
import { brush, leaves } from './paint.ts';
import { foliage, roofs } from './town.ts';
import { clay, clayTile, tiledGable } from './roofTiles.ts';
import { archedWindow, stoneCourses } from './estateFacade.ts';
import { finishSurface } from './surfaces.ts';
import { archedPanel, archStones, curvedBracket, piercedWall } from './architecturalProfiles.ts';
import { bargeboard, corbel, pegs } from './springJoinery.ts';

export type HomeStyle = 'glasshouse' | 'mill' | 'observatory' | 'library' | 'forge' | 'cottage';

type Stage = 0 | 1 | 2 | 3;

const wood = '#62432f',
  cedar = '#a56c42',
  ivory = '#f3e4c7',
  gold = '#d5a752',
  night = '#293b54',
  teal = '#237578',
  light = '!#fff3ad';
const accents = ['#ff7768', '#ffd94e', '#ca8cc1', '#78d3b6'] as const;
const glass = ['#82b3ad', '#b3d8d4', '#9bc6c5', '#a8ceca'] as const;
const pane = new T.SphereGeometry(1, 4, 9, tau / 4 - tau / 24, tau / 12, 0, tau / 4);
const ring = new T.TorusGeometry(1, 0.055, 6, 28);
const windowRim = new T.TorusGeometry(0.89, 0.11, 6, 28);
const gableWall = mergeVertices(new T.ExtrudeGeometry(
  new T.Shape([new T.Vector2(-0.5, 0), new T.Vector2(0.5, 0), new T.Vector2(0, 1)]),
  { depth: 1, bevelEnabled: false },
), 1e-8).translate(0, 0, -0.5);

let pearLeaves: T.MeshBasicMaterial | undefined;
function roof(index: 0 | 1 | 2) {
  return index === 0 ? clay : roofs[index]!;
}

const archProfile = new T.Shape();
archProfile.absarc(0, 0, 1, 0, Math.PI, false);
archProfile.absarc(0, 0, 0.78, Math.PI, 0, true);
const arch = mergeVertices(new T.ExtrudeGeometry(archProfile, {
  depth: 1, bevelEnabled: false, curveSegments: 6,
}), 1e-8);
for (const geometry of [pane, ring, windowRim, gableWall, arch]) geometry.userData.shared = true;

const cottageFront = new T.Shape([
  new T.Vector2(-1.34, 0), new T.Vector2(1.34, 0), new T.Vector2(1.34, 2.2), new T.Vector2(-1.34, 2.2),
]);
for (const [x, bottom, width, height] of [[-0.88, 0.94, 0.58, 0.75], [0.88, 0.94, 0.58, 0.75], [0, 0.12, 0.86, 1.45]] as const) {
  const hole = new T.Path(), radius = width / 2, spring = bottom + height - radius;
  hole.moveTo(x - radius, bottom);
  hole.lineTo(x + radius, bottom);
  hole.lineTo(x + radius, spring);
  hole.absarc(x, spring, radius, 0, Math.PI, false);
  hole.closePath();
  cottageFront.holes.push(hole);
}
const cottageFacade = mergeVertices(new T.ExtrudeGeometry(cottageFront, {
  depth: 0.28, bevelEnabled: false, curveSegments: 6,
}), 1e-8);
cottageFacade.userData.shared = true;

function roundWindow(p: T.Object3D, x: number, y: number, z: number, r: number, detail = true) {
  const frame = group(p, x, y, z);
  frame.scale.set(r, r, Math.min(1, r * 3));
  disc(frame, light, 0, 0, 0.035, 0.84, 0.068).rotation.x = Math.PI / 2;
  if (detail) {
    shape(frame, windowRim, wood, 0, 0, 0.035, 1, 1, 0.9);
    shape(frame, windowRim, cedar, 0, 0, 0.079, 0.92, 0.92, 0.26);
  } else {
    for (const angle of [0, Math.PI])
      shape(frame, arch, wood, 0, 0, -0.14, 1, 1, 0.3).rotation.z = angle;
  }
  box(frame, wood, 0, 0, 0.093, 0.12, 1.65, 0.05);
  box(frame, wood, 0, 0.11, 0.1, 1.65, 0.12, 0.055);
  for (const side of [-1, 1]) {
    bevelBox(frame, cedar, side * 0.66, -0.3, 0.084, 0.13, 0.57, 0.08);
    ball(frame, '#d5ae73', side * 0.77, 0.1, 0.115, 0.038);
  }
}

function door(p: T.Group, x: number, z: number, color: string, accent: string, detail = true) {
  const entry = group(p, x, 0, z);
  entry.name = 'threshold';
  archedPanel(entry, color, 0, 0.2, -0.035, 0.96, 1.39, 0.16);
  for (let i = 0; i < 5; i++) {
    const x = (i - 2) * 0.177;
    const top = 1.11 + Math.sqrt(0.48 ** 2 - x ** 2);
    bevelBox(entry, color, x, (top + 0.2) / 2, 0.128, 0.167, top - 0.2, 0.025);
    if (i < 4) box(entry, '#493524', x + 0.086, 0.69, 0.145, 0.009, 0.95, 0.006);
  }
  if (detail) archStones(entry, 0, 1.11, -0.14, 0.545, 0.12, 0.29,
    [wood, '#926345', wood, cedar], 11);
  else shape(entry, arch, wood, 0, 1.11, -0.16, 0.59, 0.59, 0.39);
  for (const side of [-1, 1]) {
    box(entry, wood, side * 0.525, 0.65, 0.03, 0.135, 0.93, 0.4);
    box(entry, cedar, side * 0.525, 1.09, 0.05, 0.19, 0.11, 0.43);
    box(entry, '#976749', side * 0.525, 0.32, 0.054, 0.18, 0.27, 0.42);
    box(entry, wood, side * 0.16, 0.56, 0.123, 0.016, 0.68, 0.009);
  }
  for (const y of [0.42, 0.79]) box(entry, night, -0.32, y, 0.145, 0.36, 0.064, 0.043);
  for (const y of [0.42, 0.79])
    for (const x of [-0.44, -0.28]) disc(entry, gold, x, y, 0.177, 0.022, 0.016).rotation.x = Math.PI / 2;
  for (let i = 0; i < 9; i++) {
    const angle = (i + 0.5) * Math.PI / 9;
    disc(entry, '#d5ae73', Math.cos(angle) * 0.546,
      1.11 + Math.sin(angle) * 0.546, 0.16, 0.018, 0.012).rotation.x = Math.PI / 2;
  }
  roundWindow(entry, 0, 1.19, 0.122, 0.245, detail);
  disc(entry, wood, 0.3, 0.65, 0.132, 0.1, 0.037).rotation.x = Math.PI / 2;
  ball(entry, gold, 0.3, 0.65, 0.185, 0.072);
  box(entry, accent, 0, 1.63, 0.17, 0.18, 0.18, 0.19).rotation.z = Math.PI / 4;
  box(entry, '#bf906b', 0, 0.18, 0.19, 1.24, 0.13, 0.56);
  box(entry, '#966449', 0, 0.067, 0.29, 1.43, 0.134, 0.77);
}

function casement(p: T.Group, x: number, y: number, z: number, turn: number, trim: string, detail = true) {
  const frame = group(p, x, y, z);
  frame.name = 'recessed-casement';
  frame.rotation.y = turn;
  box(frame, night, 0, 0, -0.01, 0.84, 0.96, 0.07);
  box(frame, light, 0, 0, 0.074, 0.65, 0.77, 0.012);
  box(frame, '!#ffd18b', 0, -0.19, 0.086, 0.58, 0.28, 0.008);
  box(frame, '#563b2e', 0, -0.25, 0.106, 0.57, 0.037, 0.034);
  for (const side of [-1, 1]) {
    bevelBox(frame, cedar, side * 0.463, -0.01, 0.091, 0.09, 0.7, 0.14);
    for (let i = 0; i < 4; i++)
      box(frame, trim, side * 0.463, -0.24 + i * 0.16, 0.167, 0.082, 0.028, 0.012);
    bevelBox(frame, side < 0 ? '#a7674b' : '#668378', side * 0.19, -0.14, 0.113, 0.094, 0.19, 0.03);
    disc(frame, gold, side * 0.38, -0.34, 0.178, 0.025, 0.014).rotation.x = Math.PI / 2;
  }
  for (const side of [-1, 1]) box(frame, trim, side * 0.38, 0, 0.09, 0.12, 1, 0.17);
  box(frame, trim, 0, 0, 0.105, 0.053, 0.82, 0.056);
  box(frame, trim, 0, 0.12, 0.12, 0.7, 0.052, 0.048);
  box(frame, trim, 0, 0.48, 0.08, 1, 0.12, 0.25);
  box(frame, cedar, 0, -0.47, 0.085, 1.04, 0.12, 0.35);
  if (detail) {
    pegs(frame, [[-0.38, 0.43], [0.38, 0.43], [-0.38, -0.42], [0.38, -0.42]], 0.185, 0.018);
    for (const side of [-1, 1]) corbel(frame, cedar, side * 0.3, -0.5, 0, 0.17);
  }
  return frame;
}

function stone(p: T.Group, radius: number, height: number, color: string, detail = true) {
  const body = disc(p, color, 0, height / 2, 0, radius, height);
  if (detail) finishSurface(body, 'stone');
  disc(p, wood, 0, 0.14, 0, radius + 0.06, 0.14);
  disc(p, cedar, 0, height - 0.25, 0, radius + 0.06, 0.13);
  disc(p, wood, 0, height - 0.065, 0, radius + 0.06, 0.13);
  const courses = group(p);
  courses.name = 'drum-masonry';
  const count = Math.max(10, Math.min(30, Math.round(tau * radius / 0.34)));
  const rows = detail ? Math.max(2, Math.min(9, Math.ceil((height - 0.3) / 0.24))) : 2;
  const course = (height - 0.3) / rows;
  for (let row = 0; row < rows; row++) for (let i = 0; i < count; i++) {
    const angle = (i + row * 0.5) * tau / count;
    const width = 2 * radius * Math.sin(Math.PI / count) - 0.012;
    const part = bevelBox(courses, ['#b9aa93', '#cdbfa7', '#ac9c86'][(i + row) % 3]!,
      Math.sin(angle) * (radius - 0.009), 0.17 + (row + 0.5) * course,
      Math.cos(angle) * (radius - 0.009), width, course - 0.012, 0.042);
    part.rotation.y = angle;
  }
  finishSurface(courses, 'stone');
}

function pot(p: T.Group, x: number, z: number, accent: string) {
  disc(p, '#b84926', x, 0.17, z, 0.24, 0.34);
  disc(p, '#ed934c', x, 0.34, z, 0.27, 0.1);
  for (let i = 0; i < 6; i++) {
    const a = (i * tau) / 6;
    ball(
      p,
      i % 2 ? '#75ae33' : '#398041',
      x + 0.16 * Math.cos(a),
      0.5,
      z + 0.16 * Math.sin(a),
      0.085,
      0.23,
      0.028,
    ).rotation.set(0.65 * Math.sin(a), a, 0.8 * Math.cos(a));
  }
  for (const side of [-1, 1]) {
    const flower = group(p, x + side * 0.07, 0.72 + side * 0.025, z);
    flower.rotation.set(-0.18, side * 0.2, side * 0.25);
    beam(flower, '#537544', v(0, -0.28, 0), v(0, 0, 0), 0.012);
    for (let i = 0; i < 5; i++) {
      const angle = i * tau / 5;
      ball(flower, accent, Math.cos(angle) * 0.062, Math.sin(angle) * 0.062, 0.012,
        0.057, 0.041, 0.024).rotation.z = angle;
    }
    ball(flower, gold, 0, 0, 0.037, 0.031, 0.031, 0.021);
  }
}

function gable(
  p: T.Group,
  width: number,
  depth: number,
  eave: number,
  rise: number,
  wall: string,
  tile: readonly string[],
  detail = true,
) {
  shape(p, gableWall, wall, 0, eave, 0, width, rise, depth);
  const reach = width / 2 + Math.min(0.15, width * 0.075);
  const slope = Math.atan2(rise, width / 2);
  const drop = reach * Math.tan(slope);
  const center = eave + rise - drop / 2;
  const plank = Math.hypot(reach, drop);
  for (const side of [-1, 1]) {
    box(p, wood, (side * reach) / 2, center, 0, 0.16, plank, depth + 0.3).rotation.z =
      side * (Math.PI / 2 - slope);
    box(p, wood, side * reach, eave + rise - drop, 0, 0.112, 0.19, depth + 0.29);
    const rafters = Math.max(3, Math.ceil(depth / 0.37));
    for (let i = 0; i < rafters; i++) {
      const z = -depth / 2 + (i + 0.5) * depth / rafters;
      bevelBox(p, cedar, side * (reach - 0.065), eave + rise - drop - 0.04, z,
        0.17, 0.11, 0.095).rotation.z = -side * slope;
    }
    for (const end of [-1, 1]) {
      const rake = group(p, (side * reach) / 2, center, end * (depth / 2 + 0.15));
      rake.rotation.z = -side * slope;
      box(rake, wood, 0, -0.058, 0, plank + 0.09, 0.185, 0.14);
      box(rake, cedar, 0, 0.037, 0.044 * end, plank + 0.1, 0.089, 0.11);
      if (detail) bargeboard(rake, cedar, v(-plank / 2, -0.11, end * 0.055),
        v(plank / 2, -0.11, end * 0.055), 0.042, 0.2);
    }
    if (detail) for (const z of [-depth * 0.31, depth * 0.31]) {
      const bracket = group(p, side * (reach - 0.19), eave + rise - drop - 0.06, z);
      bracket.rotation.y = side * Math.PI / 2;
      curvedBracket(bracket, cedar, 0, 0, 0, 0.095, 0.24, 0.18);
    }
  }
  box(p, wood, 0, eave + rise + 0.05, 0, 0.18, 0.16, depth + 0.46);
  tiledGable(p, width, depth, eave, rise, tile, 0.15, detail);
}

function annex(p: T.Group, x: number, z: number, height: number, wall: string, tile: readonly string[], detail = true) {
  const room = group(p, x, 0, z);
  room.name = 'annex';
  box(room, wall, 0, height / 2, 0, 1.23, height, 1.21);
  box(room, cedar, 0, 0.13, 0, 1.21, 0.26, 1.18);
  stoneCourses(room, 1.29, 1.26, 0.24, 0.01);
  for (const side of [-1, 1]) box(room, wood, side * 0.58, height / 2, 0.59, 0.12, height, 0.12);
  gable(room, 1.23, 1.21, height, 0.46, wall, tile, detail);
  roundWindow(room, 0, height * 0.6, 0.63, 0.32, detail);
  const outer = group(room, Math.sign(x) * 0.615, height * 0.55, 0);
  outer.rotation.y = (Math.sign(x) * Math.PI) / 2;
  roundWindow(outer, 0, 0, 0, 0.285, detail);
  box(outer, wood, 0, -0.298, 0.042, 0.744, 0.083, 0.219);
}

function domeBay(p: T.Group, i: number, radius: number, height: number, color: string, trim: string) {
  const bay = group(p);
  bay.rotation.y = (i * tau) / 12;
  shape(bay, pane, color, 0, 0, 0, radius, height, radius);
  const rib = group(bay);
  rib.rotation.y = tau / 24;
  shape(rib, pane, trim, 0, 0, 0, 0.16, height + 0.03, radius + 0.03);
  return bay;
}

function glasshouse(p: T.Group, accent: string, stage: Stage, _tiles: 0 | 1 | 2 = 0, detail = true) {
  stone(p, 1.84, 1.62, '#e2d6b8', detail);
  const tree = group(p, -1.12, 0, -0.62);
  disc(tree, teal, 0, 2.816, 0, 0.383, 0.708);
  disc(tree, '#eac777', 0, 3.159, 0, 0.427, 0.091);
  if (!pearLeaves) {
    pearLeaves = new T.MeshBasicMaterial({ map: leaves(foliage[0]!), alphaTest: 0.44, side: T.DoubleSide });
    pearLeaves.userData.shared = true;
  }
  for (let i = 0; i < 4; i++) {
    const a = (i * tau) / 4;
    const x = 0.402 * Math.cos(a);
    const z = 0.402 * Math.sin(a);
    beam(tree, wood, v(0, 3.09, 0), v(x, 3.82, z), 0.117);
    ball(tree, foliage[0]![i + 1]!, x, 3.845, z, 0.603, 0.553, 0.603);
    const tuft = panel(tree, pearLeaves, x, 3.756 + 0.1 * i, z, 1.926, 1.754);
    tuft.rotation.set(-0.29, Math.PI / 2 - a, -0.08 + 0.06 * i);
  }
  for (let i = 0; i < 14; i++) {
    const a = i * 2.4;
    const pear = ball(
      tree,
      i % 2 ? gold : accent,
      0.918 * Math.cos(a),
      3.83 + 0.225 * Math.sin(i * 1.16),
      0.918 * Math.sin(a),
      0.116,
      0.145,
      0.11,
    );
    pear.rotation.z = 0.4 * Math.cos(a);
  }
  const dome = group(p, 0, 1.58, 0);
  for (let i = 0; i < 12; i++) {
    const bay = domeBay(dome, i, 1.95, 1.72, glass[i % 4]!, '#17595c');
    box(bay, teal, 0.489, -0.77, 1.79, 0.085, 1.35, 0.13);
    if (i > 0 && i % 2 === 0) roundWindow(bay, 0, -0.725, 1.81, 0.412, detail);
    if (i % 2) casement(bay, 0, -0.729, 1.802, 0, teal, detail).scale.set(0.73, 0.97, 0.72);
  }
  disc(p, teal, 0, 1.63, 0, 2.02, 0.13);
  for (const angle of [0.4, 0.79, 1.15]) {
    const r = 1.945 * Math.cos(angle);
    shape(dome, ring, '#eac777', 0, 1.72 * Math.sin(angle), 0, r, r, 0.48).rotation.x = Math.PI / 2;
  }
  for (const side of [-1, 1]) {
    const vent = group(p, side * 0.94, 2.99, 0.65);
    vent.name = 'roof-vent';
    vent.rotation.x = -0.36;
    box(vent, '#b3d8d4', 0, 0, 0, 0.49, 0.024, 0.34);
    for (const edge of [-1, 1]) {
      bevelBox(vent, gold, edge * 0.27, 0, 0, 0.04, 0.06, 0.4);
      bevelBox(vent, teal, 0, 0, edge * 0.19, 0.57, 0.055, 0.04);
      beam(vent, gold, v(edge * 0.23, -0.14, -0.15), v(edge * 0.23, 0, 0.1), 0.014);
    }
    box(vent, gold, 0, 0.025, 0, 0.024, 0.025, 0.37);
  }
  disc(p, teal, 0, 3.22, 0, 0.69, 0.116);
  disc(p, '#a2e5ca', 0, 3.42, 0, 0.48, 0.32);
  for (let i = 0; i < 8; i++) {
    const a = (i * tau) / 8;
    box(p, teal, 0.48 * Math.sin(a), 3.42, 0.48 * Math.cos(a), 0.072, 0.34, 0.084).rotation.y = a;
  }
  disc(p, teal, 0, 3.575, 0, 0.58, 0.083);
  point(p, gold, 0, 3.75, 0, 0.58, 0.32);
  for (const side of [-1, 1]) {
    ball(p, '#6d973a', side * 0.18, 4, 0, 0.14, 0.38, 0.157).rotation.z = -side * 0.81;
    pot(p, side * 1.04, 1.92, accent);
    pot(p, side * 1.6, 1.68, gold);
  }
  door(p, 0, 1.86, teal, accent, detail);
  if (stage >= 1) {
    for (const x of [-2.48, -1.85]) box(p, cedar, x, 0.85, 0.53, 0.095, 1.7, 0.095);
    for (const y of [0.58, 0.96, 1.34, 1.68]) box(p, cedar, -2.17, y, 0.53, 0.76, 0.07, 0.08);
    for (let i = 0; i < 6; i++) {
      ball(p, '#508344', -2.33 + 0.081 * i, 0.48 + 0.21 * i, 0.63, 0.16, 0.24, 0.1).rotation.z = -0.61;
      ball(p, accent, -2.38 + 0.08 * i, 0.61 + 0.21 * i, 0.71, 0.068);
    }
  }
  if (stage >= 2) annex(p, 1.87, 0.7, 1.51, '#acddba', roof(1), detail);
  if (stage >= 3) {
    for (let i = 0; i < 6; i++) box(p, cedar, 1.42 + 0.194 * i, 2.02 + 0.016 * i, 0.96, 0.19, 0.13, 0.66);
    for (const z of [0.66, 1.27]) {
      for (const x of [1.5, 1.98, 2.42]) box(p, wood, x, 2.26, z, 0.065, 0.54, 0.065);
      box(p, gold, 1.98, 2.52, z, 1.04, 0.068, 0.068);
    }
  }
}

function mill(p: T.Group, accent: string, stage: Stage, tiles: 0 | 1 | 2 = 0, detail = true) {
  if (detail) {
    box(p, ivory, 0, 1.48, -0.14, 3, 2.96, 2.07);
    piercedWall(group(p, 0, 0, 0.895), ivory, 3, 2.96, 0.28,
      [{ x: 0, bottom: 0.2, width: 0.96, height: 1.39 },
        { x: -0.957, bottom: 1.405, width: 0.65, height: 0.65, round: true },
        { x: 0.957, bottom: 1.405, width: 0.65, height: 0.65, round: true }]);
  } else box(p, ivory, 0, 1.48, 0, 3, 2.96, 2.35);
  stoneCourses(p, 3.12, 2.43, 0.29, 0.01);
  for (let i = 0; i < 4; i++) box(p, wood, 0, 0.15 + 0.91 * i, 0, 3.2, 0.145, 2.49);
  gable(p, 3.2, 2.72, 2.96, 1.82, ivory, roof(tiles), detail);
  for (const side of [-1, 1]) {
    for (const z of [-1.11, 1.155]) box(p, wood, side * 1.49, 1.46, z, 0.215, 2.92, 0.221);
    const wall = group(p, side * 1.5);
    wall.rotation.y = (side * Math.PI) / 2;
    for (const y of [0.61, 1.52, 2.43]) {
      casement(wall, -0.618, y, 0.012, 0, wood, detail).scale.set(0.64, 0.76, 0.92);
      box(wall, wood, 0, y, 0.031, 0.113, 0.852, 0.108);
      box(wall, wood, 0.493, y, 0.03, 0.12, 1.23, 0.104).rotation.z = -0.846;
    }
    casement(p, side * 0.85, 1.5, -1.195, Math.PI, wood, detail).scale.y = 1.52;
    box(p, wood, side * 0.84, 2.42, -1.19, 0.13, 1.31, 0.13).rotation.z = -side * 0.88;
    box(p, wood, side * 0.84, 2.42, 1.19, 0.13, 1.31, 0.13).rotation.z = side * 0.88;
    roundWindow(p, side * 0.957, 1.73, 1.255, 0.386, detail);
    box(p, wood, side * 0.97, 1.28, 1.299, 0.92, 0.194, 0.33);
    for (let i = 0; i < 4; i++) box(p, wood, side * 0.97 + 0.21 * (i - 1.5), 1.27, 1.42, 0.152, 0.18, 0.25);
    for (let i = 0; i < 8; i++)
      ball(
        p,
        [accent, '#fff8a9', '#82983a'][i % 3]!,
        side * 0.94 + 0.117 * (i - 3.5),
        1.416 + 0.03 * (i % 2),
        1.448,
        0.107,
      );
  }
  for (let i = 0; i < 12; i++)
    box(p, i % 3 ? '#efa457' : '#da884b', 0, 3.026 + i * 0.134, 1.365, 2.94 - i * 0.236, 0.087, 0.043);
  roundWindow(p, 0, 3.53, 1.41, 0.59, detail);
  const hatch = group(p, 0, 3.41, -1.36);
  hatch.rotation.y = Math.PI;
  box(hatch, wood, 0, 0, 0.03, 1.13, 1.03, 0.12);
  for (const side of [-1, 1]) {
    box(hatch, cedar, 0.25 * side, 0, 0.11, 0.47, 0.89, 0.092);
    box(hatch, wood, 0.25 * side, 0, 0.17, 0.071, 0.88, 0.061).rotation.z = side * 0.458;
  }
  box(hatch, wood, 0, -0.47, 0.1, 1.29, 0.13, 0.33);
  box(hatch, wood, 0, 0.739, 0.36, 0.14, 0.154, 1.04);
  disc(hatch, night, 0, 0.627, 0.75, 0.14, 0.19).rotation.z = Math.PI / 2;
  disc(hatch, '#d19959', 0, 0.155, 0.841, 0.027, 0.961);
  shape(hatch, ring, night, 0, -0.408, 0.84, 0.113);
  door(p, 0, 1.24, '#b93629', accent, detail);
  box(p, '#a24940', -0.91, 4.47, -0.52, 0.58, 1.78, 0.57);
  if (detail) finishSurface(stoneCourses(group(p, -0.91, 0, -0.52), 0.65, 0.64, 1.66, 3.57,
    ['#9f5544', '#b36b51', '#b97b5c', '#8e5143']), 'terracotta');
  for (const y of [5.08, 5.36]) box(p, wood, -0.91, y, -0.52, 0.77, 0.17, 0.76);
  const wheel = group(p, -1.48, 1.11, 1.58);
  wheel.name = 'wheel';
  wheel.scale.setScalar(0.88);
  for (let i = 0; i < 14; i++) {
    const paddle = group(wheel);
    paddle.name = 'paddle';
    paddle.rotation.z = (i * tau) / 14;
    box(paddle, cedar, 0, 0.64, 0, 0.094, 1.2, 0.18);
    box(paddle, wood, 0, 1.13, 0, 0.535, 0.13, 0.64);
    box(paddle, '#da8b41', 0, 1.1, 0.3, 0.52, 0.17, 0.078);
    ball(paddle, '#733e29', 0, 1.106, 0.38, 0.048);
  }
  for (const z of [-0.205, 0.26]) shape(wheel, ring, wood, 0, 0, z, 1.07);
  if (detail) for (const z of [-0.24, 0.295]) {
    shape(wheel, ring, '#554c45', 0, 0, z, 1.025, 1.025, 0.32);
    for (let i = 0; i < 14; i++) {
      const angle = i * tau / 14;
      disc(wheel, '#b7955a', Math.sin(angle) * 1.025, Math.cos(angle) * 1.025,
        z + 0.018, 0.025, 0.018).rotation.x = Math.PI / 2;
    }
  }
  if (detail) {
    const bearing = group(p, -1.48, 1.11, 1.18);
    bevelBox(bearing, '#77624b', 0, 0, 0, 0.53, 0.57, 0.2);
    shape(bearing, windowRim, '#554c45', 0, 0, 0.12, 0.21, 0.21, 0.5);
    for (const side of [-1, 1]) {
      corbel(bearing, wood, side * 0.2, -0.19, -0.04, 0.25);
      disc(bearing, gold, side * 0.19, 0.2, 0.135, 0.027, 0.016).rotation.x = Math.PI / 2;
    }
  }
  disc(wheel, night, 0, 0, 0.468, 0.411, 0.109).rotation.x = Math.PI / 2;
  disc(wheel, wood, 0, 0, 0, 0.36, 1.1).rotation.x = Math.PI / 2;
  ball(wheel, gold, 0, 0, 0.58, 0.16);
  if (stage >= 1) {
    box(p, cedar, 1.85, 0.71, 1.64, 1.24, 0.13, 0.68);
    for (const x of [1.39, 2.3]) box(p, wood, x, 0.34, 1.64, 0.11, 0.68, 0.51);
    for (let i = 0; i < 3; i++) {
      const x = 1.46 + 0.37 * i;
      ball(p, '#e9be84', x, 0.92, 1.67, 0.173, 0.2, 0.19);
      ball(p, '#f0ce9b', x, 1.1, 1.67, 0.089, 0.057, 0.071);
      box(p, accent, x, 1.03, 1.812, 0.118, 0.044, 0.031);
    }
  }
  if (stage >= 2) annex(p, 1.87, -0.38, 1.93, '#ffcf8e', roof(tiles), detail);
  if (stage >= 3) {
    const loft = group(p, 1.09, 3.22, 1.38);
    loft.name = 'loft';
    box(loft, ivory, 0, 0.39, 0, 0.83, 0.78, 0.62);
    gable(loft, 0.83, 0.62, 0.78, 0.41, '#ef9a52', roof(1), detail);
    roundWindow(loft, 0, 0.49, 0.32, 0.26, detail);
    box(loft, cedar, 0, 0.21, 0.36, 0.66, 0.078, 0.24);
  }
}

function observatory(p: T.Group, accent: string, stage: Stage, _tiles: 0 | 1 | 2 = 0, detail = true) {
  stone(p, 1.51, 2.53, '#d9cbb5', detail);
  const dome = group(p, 0, 2.76, 0);
  for (let i = 0; i < 12; i++) {
    const bay = group(p);
    bay.rotation.y = (i * tau) / 12;
    box(bay, night, 0, 2.34, 1.56, 0.125, 0.41, 0.25).rotation.x = 0.45;
    if (i % 2 === 0 && i >= 4) {
      casement(bay, 0, 1.27, 1.467, 0, night, detail).scale.set(0.75, 1.28, 0.89);
      shape(bay, arch, night, 0, 1.86, 1.37, 0.369, 0.251, 0.27);
    } else if (i % 2) {
      box(bay, '#af7258', 0, 1.22, 1.494, 0.18, 2.1, 0.192);
      box(bay, night, 0, 0.38, 1.505, 0.27, 0.32, 0.29);
    }
    if (i !== 0) domeBay(dome, i, 1.665, 1.38, i % 6 ? '#2c4871' : '#203352', '#c6a264');
    for (const elevation of [0.2, 0.52, 0.88]) {
      const angle = i * tau / 12 + tau / 24;
      ball(dome, gold, 1.68 * Math.cos(elevation) * Math.sin(angle), 1.4 * Math.sin(elevation),
        1.68 * Math.cos(elevation) * Math.cos(angle), 0.028);
    }
    box(bay, gold, 0, 2.643, 1.77, 0.135, 0.135, 0.088).rotation.z = Math.PI / 4;
    if (i % 6) {
      const star = group(bay, 0, 3.34, 1.512);
      star.rotation.x = -0.5;
      box(star, i % 2 ? accent : gold, 0, 0, 0, 0.154, 0.154, 0.058).rotation.z = Math.PI / 4;
      box(star, light, 0, 0, 0.034, 0.04, 0.29, 0.034);
    }
  }
  for (const elevation of [0.3, 0.7]) {
    const radius = 1.68 * Math.cos(elevation);
    shape(dome, ring, gold, 0, 1.4 * Math.sin(elevation), 0, radius, radius, 0.2).rotation.x = Math.PI / 2;
  }
  finishSurface(dome, 'metal');
  const slit = group(dome);
  slit.name = 'dome-shutter';
  for (const side of [-1, 1]) {
    const edge = group(slit);
    edge.rotation.y = side * tau / 24;
    const angles = [0, 0.24, 0.48, 0.72, 0.96, 1.2, 1.47];
    for (let i = 0; i < angles.length - 1; i++) {
      const a = angles[i]!, b = angles[i + 1]!;
      beam(edge, gold, v(0, 1.4 * Math.sin(a), 1.69 * Math.cos(a)),
        v(0, 1.4 * Math.sin(b), 1.69 * Math.cos(b)), 0.027);
    }
  }
  const constellation = group(dome);
  constellation.name = 'constellation';
  const stars = [[-0.54, 0.25], [-0.27, 0.5], [0.06, 0.68], [0.39, 0.51]] as const;
  let prior: T.Vector3 | undefined;
  for (const [azimuth, elevation] of stars) {
    const at = v(1.73 * Math.sin(azimuth) * Math.cos(elevation), 1.44 * Math.sin(elevation),
      1.73 * Math.cos(azimuth) * Math.cos(elevation));
    ball(constellation, gold, at.x, at.y, at.z, 0.048);
    if (prior) beam(constellation, gold, prior, at, 0.012);
    prior = at;
  }
  door(p, 0, 1.52, night, accent, detail);
  disc(p, night, 0, 2.62, 0, 1.79, 0.233);
  disc(p, gold, 0, 2.75, 0, 1.72, 0.086);
  const deck = group(p, 0, 4.14, 0);
  disc(deck, night, 0, 0, 0, 0.62, 0.202);
  disc(deck, gold, 0, 0.157, 0, 0.49, 0.169);
  for (const z of [-0.13, 0.43]) {
    box(deck, '#95583b', 0, 0.29, z, 0.34, 0.39, 0.118);
    disc(deck, gold, 0, 0.37, z, 0.142, 0.16).rotation.x = Math.PI / 2;
  }
  const scope = group(deck, -0.11, 0.4, 0.15);
  scope.name = 'telescope';
  scope.rotation.set(-0.23, 0, 1.09);
  disc(scope, night, 0, 0.16, 0, 0.27, 1.82);
  for (let i = 0; i < 4; i++)
    disc(scope, i % 2 ? gold : '#c18740', 0, -0.68 + i * 0.58, 0, 0.281 + i * 0.025, 0.16);
  disc(scope, night, 0, 1.176, 0, 0.326, 0.086);
  disc(scope, '!#84ded7', 0, 1.22, 0, 0.266, 0.023);
  disc(scope, night, 0, -0.888, 0, 0.137, 0.32);
  disc(scope, gold, 0, -1.042, 0, 0.173, 0.072);
  const wing = group(p, 1.49, 0, 0.18);
  stone(wing, 0.74, 1.53, ivory, detail);
  point(wing, '#2c4871', 0, 2.04, 0, 0.908, 1.2);
  ball(wing, gold, 0, 2.66, 0, 0.137);
  disc(wing, night, 0, 1.441, 0, 0.96, 0.127);
  disc(wing, gold, 0, 1.5, 0, 0.955, 0.058);
  for (const angle of [0, Math.PI / 2, Math.PI]) {
    const bay = group(wing);
    bay.rotation.y = angle;
    roundWindow(bay, 0, 0.88, 0.737, 0.29, detail);
  }
  if (stage >= 1) {
    const chart = group(p, 1.65, 0, 1.43);
    chart.name = 'chart';
    disc(chart, night, 0, 0.43, 0, 0.105, 0.86);
    disc(chart, cedar, 0, 0.07, 0, 0.33, 0.14);
    const tablet = group(chart, 0, 0.92, 0);
    tablet.rotation.x = 0.63;
    box(tablet, night, 0, 0, 0, 0.8, 0.55, 0.15);
    box(tablet, '#778baf', 0, 0, 0.083, 0.68, 0.44, 0.044);
    beam(tablet, gold, v(-0.21, -0.13, 0.12), v(0.15, 0.14, 0.12), 0.024);
    for (const side of [-1, 1]) ball(tablet, light, side * 0.19, side * 0.13, 0.12, 0.053);
  }
  if (stage >= 2) {
    const study = group(p, -1.77, 0, 0.04);
    study.name = 'study';
    stone(study, 0.63, 2.15, '#dfd0b7', detail);
    point(study, '#2c4871', 0, 2.51, 0, 0.82, 0.92);
    roundWindow(study, 0, 1.45, 0.63, 0.28, detail);
  }
  if (stage >= 3) {
    const armillary = group(p, -1.77, 3.36, 0.04);
    armillary.name = 'armillary';
    disc(armillary, gold, 0, -0.33, 0, 0.071, 0.66);
    shape(armillary, ring, gold, 0, 0, 0, 0.51).rotation.set(-0.22, 0.28, 0.38);
    shape(armillary, ring, cedar, 0, 0, 0, 0.46).rotation.set(0.65, -0.93, 0.38);
    ball(armillary, accent, 0, 0, 0, 0.14);
  }
}

function book(p: T.Group, x: number, y: number, z: number, accent: string) {
  const crest = group(p, x, y, z);
  crest.name = 'book';
  for (const side of [-1, 1]) {
    const cover = group(crest, 0.27 * side);
    cover.rotation.z = 0.18 * side;
    box(cover, '#62506c', 0, 0, 0, 0.59, 0.72, 0.17);
    box(cover, '#fff1c1', 0, 0.032, 0.098, 0.5, 0.6, 0.065);
    for (let i = 0; i < 3; i++)
      box(cover, i === 0 ? accent : '#bf8a63', 0, 0.17 - 0.12 * i, 0.135, 0.35, 0.037, 0.024);
  }
  box(crest, gold, 0, -0.06, 0.15, 0.058, 0.57, 0.055);
}

function library(p: T.Group, accent: string, stage: Stage, _tiles: 0 | 1 | 2 = 0, detail = true) {
  if (detail) {
    box(p, '#e4d5bc', 0, 1.19, -0.14, 2.76, 2.38, 1.87);
    piercedWall(group(p, 0, 0, 0.795), '#e4d5bc', 2.76, 2.38, 0.28,
      [{ x: 0, bottom: 0.2, width: 0.96, height: 1.39 }]);
  } else box(p, '#e4d5bc', 0, 1.19, 0, 2.76, 2.38, 2.15);
  box(p, night, 0, 0.18, 0, 2.81, 0.36, 2.19);
  stoneCourses(p, 2.91, 2.29, 0.31, 0.02);
  gable(p, 2.76, 2.15, 2.38, 1.27, ivory, roof(0), detail);
  for (const side of [-1, 1]) {
    const wing = group(p, side * 1.49, 0, 0.15);
    if (detail) {
      box(wing, '#e7d6b7', 0, 0.886, -0.12, 1.18, 1.772, 1.76);
      piercedWall(group(wing, 0, 0, 0.76), '#e7d6b7', 1.18, 1.772, 0.24,
        [{ x: 0, bottom: 0.62, width: 0.65, height: 0.89, flat: true }]);
    } else box(wing, '#e7d6b7', 0, 0.886, 0, 1.18, 1.772, 2);
    box(wing, night, 0, 0.17, 0, 1.26, 0.34, 2.1);
    box(wing, clay[1], 0, 1.87, 0, 1.42, 0.16, 2.25).rotation.z = -side * 0.18;
    const cover = group(wing, 0, 1.94, 0);
    cover.rotation.z = -side * 0.18;
    for (let row = 0; row < 5; row++) for (let column = 0; column < 8; column++) {
      const tile = clayTile(cover, clay[(row * 3 + column) % clay.length]!,
        (row - 2) * 0.27, 0, (column - 3.5) * 0.27, 0.26, 0.3, 0.42);
      tile.rotation.y = Math.PI / 2;
    }
    finishSurface(cover, 'terracotta');
    box(wing, night, side * 0.65, 1.719, 0, 0.129, 0.172, 2.29);
    for (const end of [-1, 1]) {
      box(wing, cedar, 0, 1.864, end * 1.12, 1.45, 0.184, 0.1).rotation.z = -side * 0.18;
      box(wing, night, side * 0.57, 0.976, end, 0.13, 1.57, 0.14);
    }
    casement(wing, 0, 1.064, 1.025, 0, night, detail).scale.y = 1.15;
    const stacks = casement(wing, side * 0.605, 1.043, 0.249, (side * Math.PI) / 2, night, detail);
    stacks.scale.set(1.23, 1.1, 1);
    const bindings = [teal, accent, cedar, ivory];
    for (const shelf of [-0.341, 0.004]) {
      box(stacks, wood, 0, shelf, 0.176, 0.81, 0.066, 0.239);
      for (let i = 0; i < 6; i++) {
        const h = 0.201 + ((i * 7) % 5) * 0.024;
        box(stacks, bindings[i % 4]!, (i - 2.5) * 0.114, shelf + 0.03 + h / 2, 0.2, 0.1, h, 0.141);
        for (const inset of [0.06, h - 0.02])
          box(stacks, gold, (i - 2.5) * 0.114, shelf + inset, 0.274, 0.077, 0.014, 0.008);
      }
    }
    box(p, night, side * 0.797, 1.24, 1.106, 0.15, 2.19, 0.22);
    box(p, cedar, side * 0.797, 2.236, 1.142, 0.267, 0.157, 0.35);
    casement(p, side * 0.674, 1.287, -1.088, Math.PI, night, detail).scale.set(1.16, 1.54, 1);
  }
  for (const z of [-1.09, 1.09]) box(p, night, 0, 2.337, z, 2.81, 0.122, 0.169);
  const reading = group(p, 0, 2.887, -1.09);
  reading.rotation.y = Math.PI;
  roundWindow(reading, 0, 0, 0, 0.43, detail);
  door(p, 0, 1.09, '#546a83', accent, detail);
  disc(p, night, 0, 2.66, 1.133, 0.69, 0.24).rotation.x = Math.PI / 2;
  shape(p, ring, gold, 0, 2.66, 1.249, 0.643);
  book(p, 0, 2.65, 1.28, accent);
  if (stage >= 1) {
    box(p, night, 1.54, 0.36, 1.62, 0.57, 0.72, 0.49);
    box(p, '#668278', 1.54, 0.77, 1.66, 0.67, 0.13, 0.53).rotation.x = 0.15;
    box(p, '#2e293e', 1.54, 0.58, 1.87, 0.39, 0.082, 0.021);
    box(p, gold, 1.54, 0.47, 1.874, 0.23, 0.048, 0.031);
    pot(p, -1.65, 1.54, accent);
  }
  if (stage >= 2) annex(p, -1.86, -0.82, 2.28, '#e6d7bd', roof(0), detail);
  if (stage >= 3) {
    const readingRoom = group(p, 0, 3.62, -0.15);
    readingRoom.name = 'reading-room';
    box(readingRoom, ivory, 0, 0.43, 0, 0.91, 0.86, 0.8);
    roundWindow(readingRoom, 0, 0.49, 0.43, 0.31, detail);
    gable(readingRoom, 0.91, 0.8, 0.86, 0.47, ivory, roof(0), detail);
    ball(readingRoom, gold, 0, 1.48, 0, 0.1);
  }
}

function forge(p: T.Group, accent: string, stage: Stage, tiles: 0 | 1 | 2 = 0, detail = true) {
  if (detail) {
    box(p, '#d6bea0', 0, 0.98, -0.14, 3.15, 1.96, 2.03);
    piercedWall(group(p, 0, 0, 0.875), '#d6bea0', 3.15, 1.96, 0.28,
      [{ x: -0.56, bottom: 0.2, width: 0.96, height: 1.39 },
        { x: 0.8, bottom: 0.74, width: 1.07, height: 0.895 }]);
  } else box(p, '#d6bea0', 0, 0.98, 0, 3.15, 1.96, 2.31);
  box(p, '#6e4c50', 0, 0.15, 0, 3.18, 0.3, 2.32);
  stoneCourses(p, 3.28, 2.42, 0.29, 0.005, ['#8b7468', '#a58b79', '#baa28b', '#967c6c']);
  gable(p, 3.15, 2.31, 1.96, 0.72, '#ead6b8', roof(tiles), detail);
  box(p, wood, 0, 1.89, 0, 3.28, 0.15, 2.5);
  for (const side of [-1, 1]) {
    casement(p, 1.57 * side, 1.03, side > 0 ? 0.57 : 0, (side * Math.PI) / 2, night, detail).scale.x =
      side > 0 ? 0.61 : 1;
    casement(p, side * 0.61, 1.04, -1.16, Math.PI, night, detail);
    for (let i = 0; i < 5; i++) {
      const w = i % 2 ? 0.24 : 0.33;
      const brick = i % 2 ? '#965346' : '#a9634c';
      for (const end of [-1, 1])
        box(p, brick, side * (1.626 - w / 2), 0.455 + 0.3 * i, end * 1.06, w, 0.28, 0.31);
    }
    for (let i = 0; i < 3; i++) {
      const vent = box(p, '#643b37', 0, 2.09 + i * 0.135, side * 1.174, 1.13 - i * 0.29, 0.077, 0.127);
      vent.rotation.x = side * 0.37;
    }
  }
  const stack = group(p, -1.1, 0, -0.39);
  box(stack, '#ad5a44', 0, 2.75, 0, 0.66, 1.6, 0.59);
  if (detail) finishSurface(stoneCourses(stack, 0.74, 0.67, 1.52, 1.99,
    ['#9c503f', '#b16b50', '#bf7854', '#8e4b3e']), 'terracotta');
  for (const y of [2.52, 3.22, 3.48]) box(stack, '#754748', 0, y, 0, 0.84, 0.155, 0.77);
  for (const x of [-0.196, 0.196]) {
    disc(stack, '#bd694e', x, 3.71, 0, 0.15, 0.39);
    disc(stack, '#754748', x, 3.897, 0, 0.184, 0.12);
    disc(stack, '#372436', x, 3.958, 0, 0.117, 0.01);
  }
  door(p, -0.56, 1.21, '#8f493a', accent, detail);
  const hearth = group(p, 0.8, 1.079, 1.155);
  box(hearth, '#673d40', 0, -0.65, 0.125, 1.21, 0.69, 0.37);
  disc(hearth, '#372436', 0, 0, 0.048, 0.555, 0.156).rotation.x = Math.PI / 2;
  box(hearth, '#372436', 0, -0.15, 0.055, 1.07, 0.32, 0.15);
  shape(hearth, arch, '#72383b', 0, 0, -0.03, 0.66, 0.66, 0.34);
  if (detail) archStones(hearth, 0, 0, 0.2, 0.59, 0.18, 0.17, ['#ab5b46', '#da8151', '#8e5348'], 11);
  else for (let i = -4; i <= 4; i++) {
    const angle = i * Math.PI / 9;
    bevelBox(hearth, i % 2 ? '#ab5b46' : '#da8151', 0.59 * Math.sin(angle), 0.59 * Math.cos(angle),
      0.287, 0.192, 0.18, 0.16).rotation.z = -angle;
  }
  for (const x of [-0.58, 0.58]) box(hearth, '#8e5348', x, -0.16, 0.15, 0.16, 0.39, 0.39);
  box(hearth, '#714449', 0, -0.367, 0.19, 1.34, 0.14, 0.58);
  for (let i = -2; i <= 2; i++) {
    const h = i % 2 ? 0.56 : 0.37;
    const flame = point(hearth, i % 2 ? '!#ff9434' : '!#ffda61', 0.166 * i, -0.29 + h / 2, 0.234, 0.119, h);
    flame.rotation.z = i * 0.12;
    box(hearth, night, i * 0.196, -0.116, 0.384, 0.044, 0.41, 0.05);
  }
  box(hearth, night, 0, -0.029, 0.38, 1.15, 0.051, 0.065);
  disc(p, wood, 1.2, 0.31, 1.84, 0.31, 0.62);
  box(p, '#665a67', 1.2, 0.69, 1.84, 0.45, 0.14, 0.33);
  box(p, '#8c8993', 1.18, 0.83, 1.84, 0.76, 0.16, 0.31);
  point(p, '#8c8993', 1.61, 0.83, 1.84, 0.153, 0.33).rotation.z = -Math.PI / 2;
  if (stage >= 1) {
    box(p, wood, 2.05, 0.24, 1.48, 0.35, 0.48, 0.57);
    disc(p, '#827d86', 2.05, 0.71, 1.48, 0.41, 0.18).rotation.x = Math.PI / 2;
    ball(p, cedar, 2.05, 0.71, 1.59, 0.097);
    beam(p, wood, v(2.05, 0.71, 1.6), v(2.36, 0.86, 1.65), 0.043);
  }
  if (stage >= 2) annex(p, 1.88, -0.38, 1.57, '#c69970', roof(2), detail);
  if (stage >= 3) {
    const flue = group(p, 1.31, 0, -0.34);
    flue.name = 'flue';
    disc(flue, '#866462', 0, 2.72, 0, 0.24, 1.47);
    for (const y of [2.42, 2.82, 3.22]) disc(flue, '#61424b', 0, y, 0, 0.26, 0.081);
    point(flue, '#b76b49', 0, 3.58, 0, 0.39, 0.23);
    ball(flue, gold, 0, 3.73, 0, 0.073);
  }
}

function cottage(p: T.Group, accent: string, stage: Stage, _tiles: 0 | 1 | 2 = 0, detail = true) {
  const house = group(p);
  house.name = 'timber-cottage';
  // The front has actual openings: the interior and timber reveals sit behind
  // the plaster surface, inside the existing body and doorway envelope.
  box(house, ivory, 0, 1.1, -0.14, 2.68, 2.2, 2.08);
  shape(house, cottageFacade, ivory, 0, 0, 0.9).name = 'recessed-facade';
  box(house, '#9f9078', 0, 0.14, 0, 2.67, 0.28, 2.34);
  stoneCourses(house, 2.77, 2.44, 0.265, 0.005);
  for (const side of [-1, 1]) {
    for (const end of [-1, 1]) {
      box(house, wood, side * 1.3, 1.16, end * 1.18, 0.14, 2.08, 0.15);
      for (const y of [0.46, 1.89]) {
        bevelBox(house, cedar, side * 1.3, y, end * 1.18, 0.18, 0.12, 0.18);
        ball(house, '#c79a63', side * 1.3, y, end * 1.281, 0.024);
      }
      box(house, cedar, side * 0.87, 1.77, end * 1.19, 0.09, 0.88, 0.09).rotation.z = side * end * 0.62;
    }
    const wall = group(house, side * 1.35, 0, 0);
    wall.rotation.y = side * Math.PI / 2;
    casement(wall, 0, 1.2, 0, 0, wood, detail).scale.set(0.9, 0.86, 1);
    const window = archedWindow(house, side * 0.88, 0.84, 1.03, 0.68, 0.94, wood, '!#d9a462');
    window.scale.z = 4;
    finishSurface(window, 'timber', mesh => mesh.userData.tint === wood);
    const shelf = group(house, side * 0.88, 1.16, 1.1);
    shelf.name = 'window-interior';
    bevelBox(shelf, cedar, 0, -0.02, 0, 0.49, 0.035, 0.14);
    for (let i = 0; i < 4; i++) {
      const h = 0.13 + (i % 3) * 0.035;
      bevelBox(shelf, ['#526e68', '#aa5b46', '#bc9957', '#4d5e7b'][i]!, -0.19 + i * 0.065,
        h / 2, -0.015, 0.05, h, 0.065).rotation.z = i === 3 ? -0.13 : 0;
      box(shelf, '#d4bc83', -0.19 + i * 0.065, h * 0.7, 0.02, 0.042, 0.012, 0.006);
    }
    for (const edge of [-1, 1]) {
      const shutter = group(house, side * 0.88 + edge * 0.33, 1.23, 1.21);
      shutter.rotation.y = edge * 0.62;
      bevelBox(shutter, '#927454', 0, 0, 0, 0.13, 0.57, 0.06);
      for (let row = 0; row < 4; row++)
        bevelBox(shutter, cedar, 0, -0.21 + row * 0.14, 0.034, 0.12, 0.045, 0.015);
    }
    bevelBox(house, wood, side * 0.88, 0.84, 1.26, 0.75, 0.16, 0.26);
    box(house, '#433a26', side * 0.88, 0.925, 1.29, 0.65, 0.025, 0.19);
    for (let i = 0; i < 7; i++) {
      const x = side * 0.88 + (i - 3) * 0.092;
      ball(house, i % 2 ? '#497447' : '#75904f', x, 0.96, 1.28, 0.075, 0.035, 0.11).rotation.y = i * 0.7;
      if (i % 2) ball(house, '#497447', x, 0.85, 1.4, 0.04, 0.12, 0.025).rotation.z = 0.35;
      const bloom = group(house, x, 1.025 + (i % 2) * 0.035, 1.35);
      for (let petal = 0; petal < 5; petal++) {
        const a = petal * tau / 5;
        ball(bloom, i % 2 ? '#f4d4bd' : accent, Math.cos(a) * 0.032, Math.sin(a) * 0.032, 0,
          0.031, 0.023, 0.018).rotation.z = a;
      }
      ball(bloom, '#cba34d', 0, 0, 0.02, 0.018, 0.018, 0.014);
    }
  }
  for (const y of [0.32, 2.13]) box(house, wood, 0, y, 0, 2.83, 0.12, 2.48);
  gable(house, 2.84, 2.54, 2.2, 1.36, ivory, roof(0), detail);
  const back = group(house, 0, 0, -1.2);
  back.rotation.y = Math.PI;
  for (const x of [-0.71, 0.71]) roundWindow(back, x, 1.24, 0, 0.34, detail);
  for (const end of [-1, 1]) {
    const loft = group(house, 0, 0, end * 1.29);
    loft.name = 'gable-loft';
    if (end < 0) loft.rotation.y = Math.PI;
    roundWindow(loft, 0, 2.68, 0, 0.35, detail);
    box(loft, wood, 0, 2.18, 0, 2.72, 0.11, 0.13);
    for (const side of [-1, 1])
      beam(loft, wood, v(side * 1.22, 2.23, 0.015), v(side * 0.28, 3.18, 0.015), 0.055);
  }
  const entry = group(house, 0, 0, 1.2);
  entry.scale.set(0.77, 0.95, 0.83);
  door(entry, 0, 0, '#276963', accent, detail);
  for (const side of [-1, 1]) {
    const sconce = group(house, side * 0.62, 1.68, 1.23);
    box(sconce, wood, 0, 0, 0, 0.158, 0.317, 0.251);
    box(sconce, light, 0, 0, 0.119, 0.11, 0.234, 0.062);
    point(sconce, wood, 0, 0.211, 0.026, 0.196, 0.135);
    const climbing = group(house, side * 1.23, 0.48, 1.28);
    climbing.name = 'climbing-flowers';
    for (let i = 0; i < 5; i++) {
      const x = side * (0.04 + 0.045 * Math.sin(i * 1.6));
      beam(climbing, '#627441', v(x, i * 0.25, 0), v(x + side * 0.045, i * 0.25 + 0.3, 0.02), 0.018);
      for (const leaf of [-1, 1])
        ball(climbing, i % 2 ? '#537544' : '#79904a', x + leaf * 0.035, i * 0.25 + 0.14, 0.035,
          0.08, 0.04, 0.016).rotation.set(0, leaf * 0.3, leaf * 0.62);
      for (let petal = 0; petal < 5; petal++) {
        const a = petal * tau / 5;
        ball(climbing, i % 2 ? '#edb4ac' : '#f5dfbe', x + side * 0.05 + Math.cos(a) * 0.021,
          i * 0.25 + 0.2 + Math.sin(a) * 0.021, 0.075, 0.022, 0.018, 0.012).rotation.z = a;
      }
    }
  }
  const chimney = group(house, -0.84, 0, -0.29);
  chimney.name = 'chimney';
  box(chimney, '#b7a38a', 0, 3.13, 0, 0.35, 1.26, 0.36);
  stoneCourses(chimney, 0.43, 0.44, 1.26, 2.5, ['#b7a38a', '#c4b295', '#a49379']);
  for (let i = 0; i < 5; i++) box(chimney, '#94816c', 0, 2.6 + i * 0.24, 0, 0.45, 0.025, 0.46);
  box(chimney, '#78654f', 0, 3.76, 0, 0.57, 0.15, 0.57);
  box(chimney, '#423c36', 0, 3.84, 0, 0.32, 0.018, 0.32);
  pot(p, 1.04, 1.29, accent);
  pot(p, -1.14, 1.36, gold);
  if (stage >= 1) {
    box(p, cedar, -1.72, 0.52, 1.0, 1.03, 0.14, 0.52);
    for (const x of [-2.14, -1.33]) box(p, wood, x, 0.27, 1.0, 0.12, 0.54, 0.4);
    for (let i = 0; i < 5; i++) box(p, i % 2 ? accent : ivory, -2.12 + 0.2 * i, 0.76, 0.77, 0.19, 0.59, 0.091);
  }
  if (stage >= 2) annex(p, 1.77, 0.06, 1.42, ivory, roof(0), detail);
  if (stage >= 3) {
    for (const x of [-2.1, -1.16]) box(p, cedar, x, 0.98, 1.31, 0.11, 1.96, 0.11);
    for (let i = 0; i < 5; i++)
      box(p, i % 2 ? accent : ivory, -2.1 + 0.235 * i, 2.01, 0.78, 0.23, 0.13, 1.26).rotation.x = 0.26;
    box(p, wood, -1.63, 1.84, 1.39, 1.18, 0.12, 0.11);
  }
}

const homes = {
  glasshouse: { build: glasshouse, lamp: v(0.63, 1.97, 1.94) },
  mill: { build: mill, lamp: v(0.59, 2.13, 1.3) },
  observatory: { build: observatory, lamp: v(0.63, 1.98, 1.46) },
  library: { build: library, lamp: v(0.69, 1.94, 1.16) },
  forge: { build: forge, lamp: v(-0.6, 1.94, 1.38) },
  cottage: { build: cottage, lamp: v(0.57, 1.91, 1.24) },
};

export function buildHome(
  parent: T.Object3D,
  style: HomeStyle,
  seed: number,
  stage: Stage,
  verified: boolean,
  tiles: 0 | 1 | 2 = 0,
  construction: 'street' | 'district' = 'street',
): T.Group {
  const home = group(parent);
  home.name = style;
  const { build, lamp } = homes[style];
  const random = brush(Math.imul(seed, 0x9e3779b1));
  const detail = construction === 'street';
  build(home, accents[Math.floor(random() * accents.length)]!, stage, tiles, detail);
  finishSurface(home, 'timber', mesh =>
    (detail || ['BufferGeometry', 'BoxGeometry'].includes(mesh.geometry.type)) &&
    [wood, cedar, '#976749', '#926345', '#bf906b', '#966449', '#493524', '#563b2e', '#c79a63'].includes(mesh.userData.tint));

  const proof = group(home, lamp.x, lamp.y, lamp.z);
  proof.name = 'proof-lamp';
  box(proof, wood, 0, 0.17, -0.094, 0.11, 0.1, 0.56);
  point(proof, gold, 0, 0.18, 0.18, 0.195, 0.13);
  point(proof, wood, 0, -0.16, 0.18, 0.166, 0.13).rotation.z = Math.PI;
  ball(proof, '#327d6f', 0, 0, 0.17, 0.163, 0.157, 0.132);
  const lens = box(proof, verified ? '!#c1fff0' : '#577c72', 0, 0, 0.287, 0.162, 0.162, 0.072);
  lens.rotation.z = Math.PI / 4;
  lens.name = 'proof-light';
  return home;
}
