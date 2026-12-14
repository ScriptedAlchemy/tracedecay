import * as T from 'three';
import { ball, beam, box, disc, group, panel, point, shape, tau, v } from './models.ts';
import { brush, leaves, shingles } from './paint.ts';
import { foliage, house, roofs } from './town.ts';

export type HomeStyle = 'glasshouse' | 'mill' | 'observatory' | 'library' | 'forge' | 'cottage';

type Stage = 0 | 1 | 2 | 3;

const wood = '#713b33',
  cedar = '#ad5735',
  ivory = '#ffdea1',
  gold = '#ffaf36',
  night = '#393152',
  teal = '#237578',
  light = '!#fff3ad';
const accents = ['#ff7768', '#ffd94e', '#ca8cc1', '#78d3b6'] as const;
const glass = ['#44b5a1', '#87dec2', '#73c2c2', '#59a7a6'] as const;
const hemisphere = new T.SphereGeometry(1, 32, 12, 0, tau, 0, Math.PI / 2);
const ring = new T.TorusGeometry(1, 0.055, 6, 28);
const gableWall = new T.ExtrudeGeometry(
  new T.Shape([new T.Vector2(-0.5, 0), new T.Vector2(0.5, 0), new T.Vector2(0, 1)]),
  { depth: 1, bevelEnabled: false },
).translate(0, 0, -0.5);

const tiles: T.MeshLambertMaterial[] = [];
let pearLeaves: T.MeshBasicMaterial | undefined;
let cottageCore: T.Group | undefined;
function roof(index: 0 | 1 | 2) {
  return (tiles[index] ??= new T.MeshLambertMaterial({ map: shingles(roofs[index]!), side: T.DoubleSide }));
}

function roundWindow(p: T.Object3D, x: number, y: number, z: number, r: number) {
  ball(p, wood, x, y, z, r, r, 0.13);
  ball(p, light, x, y, z + 0.07, r * 0.8, r * 0.8, 0.09);
  box(p, wood, x, y, z + 0.154, 0.052, r * 1.65, 0.037);
  box(p, wood, x, y, z + 0.154, r * 1.65, 0.052, 0.037);
}

function door(p: T.Group, x: number, z: number, color: string, accent: string) {
  const entry = group(p, x, 0, z);
  ball(entry, wood, 0, 1.06, 0, 0.56, 0.64, 0.12);
  box(entry, wood, 0, 0.6, 0, 1.12, 1, 0.19);
  ball(entry, color, 0, 1.04, 0.085, 0.475, 0.55, 0.115);
  box(entry, color, 0, 0.59, 0.119, 0.95, 1, 0.124);
  roundWindow(entry, 0, 1.14, 0.174, 0.23);
  ball(entry, gold, 0.29, 0.58, 0.206, 0.074);
  box(entry, accent, 0, 1.73, 0.035, 0.17, 0.17, 0.097).rotation.z = Math.PI / 4;
  for (let i = 0; i < 2; i++)
    box(entry, '#b48460', 0, 0.16 - 0.075 * i, 0.33 + 0.19 * i, 1.18 + 0.25 * i, 0.17, 0.31);
}

function stone(p: T.Group, radius: number, height: number, color: string) {
  disc(p, color, 0, height / 2, 0, radius, height);
  disc(p, wood, 0, 0.14, 0, radius + 0.06, 0.14);
  disc(p, cedar, 0, height - 0.25, 0, radius + 0.06, 0.13);
  disc(p, wood, 0, height - 0.065, 0, radius + 0.06, 0.13);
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
      0.12,
      0.24,
      0.11,
    ).rotation.z = 0.91 * Math.cos(a);
  }
  ball(p, accent, x, 0.72, z, 0.18, 0.16, 0.16);
}

function gable(
  p: T.Group,
  width: number,
  depth: number,
  eave: number,
  rise: number,
  wall: string,
  tile: T.Material,
) {
  shape(p, gableWall, wall, 0, eave, 0, width, rise, depth);
  const reach = width / 2 + 0.15;
  const slope = Math.atan2(rise, width / 2);
  const drop = reach * Math.tan(slope);
  const center = eave + rise - drop / 2;
  const plank = Math.hypot(reach, drop);
  for (const side of [-1, 1]) {
    box(p, tile, (side * reach) / 2, center, 0, 0.16, plank, depth + 0.3).rotation.z =
      side * (Math.PI / 2 - slope);
    box(p, cedar, (side * reach) / 2, center, depth / 2 + 0.16, plank, 0.09, 0.1).rotation.z = -side * slope;
  }
  box(p, wood, 0, eave + rise + 0.05, 0, 0.18, 0.16, depth + 0.36);
}

function annex(p: T.Group, x: number, z: number, height: number, wall: string, tile: T.Material) {
  const room = group(p, x, 0, z);
  room.name = 'annex';
  box(room, wall, 0, height / 2, 0, 1.23, height, 1.21);
  box(room, cedar, 0, 0.13, 0, 1.29, 0.26, 1.26);
  for (const side of [-1, 1]) box(room, wood, side * 0.58, height / 2, 0.59, 0.12, height, 0.12);
  gable(room, 1.23, 1.21, height, 0.46, wall, tile);
  roundWindow(room, 0, height * 0.6, 0.63, 0.32);
}

function glasshouse(p: T.Group, accent: string, stage: Stage) {
  stone(p, 1.84, 1.62, '#ffe5a5');
  const tree = group(p, -1.12, 0, -0.62);
  pearLeaves ??= new T.MeshBasicMaterial({ map: leaves(foliage[0]!), alphaTest: 0.44, side: T.DoubleSide });
  for (let i = 0; i < 4; i++) {
    const a = (i * tau) / 4;
    beam(tree, wood, v(0, 0.035, 0), v(0.61 * Math.cos(a), 3.4, 0.61 * Math.sin(a)), 0.16);
    const tuft = panel(tree, pearLeaves, 0.48 * Math.cos(a), 3.48 + 0.21 * i, 0.54 * Math.sin(a), 2.12, 1.91);
    tuft.rotation.set(-0.55, i * 0.39, -0.08 + 0.06 * i);
  }
  for (let i = 0; i < 18; i++) {
    const a = i * 2.4;
    const pear = ball(
      tree,
      i % 2 ? gold : accent,
      1.12 * Math.cos(a),
      3.29 + 0.54 * Math.sin(i * 1.16),
      1.01 * Math.sin(a),
      0.12,
      0.15,
      0.11,
    );
    pear.rotation.z = 0.4 * Math.cos(a);
  }
  const dome = group(p, 0, 1.58, 0);
  shape(dome, hemisphere, teal, 0, 0, 0, 1.935, 1.725, 1.935);
  for (let i = 0; i < 14; i++) {
    const a = (i * tau) / 14;
    const bay = group(dome);
    bay.rotation.y = a;
    for (let j = 0; j < 7; j++) {
      const angle = 0.1 + (j * 1.52) / 7;
      const r = 1.94 * Math.cos(angle);
      box(
        bay,
        glass[(i + Math.floor(j / 4)) % 4]!,
        0,
        1.72 * Math.sin(angle),
        r,
        0.46 * r,
        0.446,
        0.1,
      ).rotation.x = -angle;
      beam(
        bay,
        '#17595c',
        v(-0.224 * r, 1.72 * Math.sin(angle - 0.109), 1.96 * Math.cos(angle - 0.109)),
        v(-0.224 * r, 1.72 * Math.sin(angle + 0.109), 1.96 * Math.cos(angle + 0.109)),
        0.036,
      );
    }
    if (i % 2 === 0) {
      const frame = group(p);
      frame.rotation.y = a;
      box(frame, teal, 0.01, 0.96, 1.83, 0.12, 1.52, 0.15);
      if (i > 0) roundWindow(frame, 0, 1.03, 1.83, 0.42);
    }
  }
  disc(p, teal, 0, 1.63, 0, 2.02, 0.13);
  for (let i = 0; i < 3; i++)
    disc(p, '#eac777', 0, 1.65 + 1.72 * Math.sin(i * 0.48), 0, 1.999 * Math.cos(i * 0.48), 0.058);
  disc(p, teal, 0, 3.39, 0, 0.4, 0.24);
  point(p, gold, 0, 3.66, 0, 0.42, 0.37);
  for (const side of [-1, 1]) {
    ball(p, '#6d973a', side * 0.18, 4, 0, 0.14, 0.38, 0.157).rotation.z = -side * 0.81;
    pot(p, side * 1.04, 1.92, accent);
    pot(p, side * 1.6, 1.68, gold);
  }
  door(p, 0, 1.86, teal, accent);
  if (stage >= 1) {
    for (const x of [-2.48, -1.85]) box(p, cedar, x, 0.85, 0.53, 0.095, 1.7, 0.095);
    for (const y of [0.58, 0.96, 1.34, 1.68]) box(p, cedar, -2.17, y, 0.53, 0.76, 0.07, 0.08);
    for (let i = 0; i < 6; i++) {
      ball(p, '#508344', -2.33 + 0.081 * i, 0.48 + 0.21 * i, 0.63, 0.16, 0.24, 0.1).rotation.z = -0.61;
      ball(p, accent, -2.38 + 0.08 * i, 0.61 + 0.21 * i, 0.71, 0.068);
    }
  }
  if (stage >= 2) annex(p, 1.87, 0.7, 1.51, '#acddba', roof(1));
  if (stage >= 3) {
    for (let i = 0; i < 6; i++) box(p, cedar, 1.42 + 0.194 * i, 2.02 + 0.016 * i, 0.96, 0.19, 0.13, 0.66);
    for (const z of [0.66, 1.27]) {
      for (const x of [1.5, 1.98, 2.42]) box(p, wood, x, 2.26, z, 0.065, 0.54, 0.065);
      box(p, gold, 1.98, 2.52, z, 1.04, 0.068, 0.068);
    }
  }
}

function mill(p: T.Group, accent: string, stage: Stage, tiles: 0 | 1 | 2 = 0) {
  box(p, ivory, 0, 1.5, 0, 3, 3, 2.35);
  for (let i = 0; i < 4; i++) box(p, wood, 0, 0.15 + 0.91 * i, 0, 3.2, 0.145, 2.49);
  gable(p, 3.2, 2.72, 2.96, 1.82, '#ef9a52', roof(tiles));
  for (const side of [-1, 1]) {
    for (const z of [-1.11, 1.155]) box(p, wood, side * 1.49, 1.59, z, 0.215, 3.18, 0.221);
    roundWindow(p, side * 0.957, 1.76, 1.255, 0.386);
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
  roundWindow(p, 0, 3.53, 1.41, 0.59);
  door(p, 0, 1.24, '#b93629', accent);
  box(p, '#a24940', -0.91, 4.47, -0.52, 0.58, 1.78, 0.57);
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
  shape(wheel, ring, wood, 0, 0, 0.26, 1.07, 1.07, 1.07);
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
  if (stage >= 2) annex(p, 1.87, -0.38, 1.93, '#ffcf8e', roof(tiles));
  if (stage >= 3) {
    const loft = group(p, 1.09, 3.22, 1.38);
    loft.name = 'loft';
    box(loft, ivory, 0, 0.39, 0, 0.83, 0.78, 0.62);
    gable(loft, 0.83, 0.62, 0.78, 0.41, '#ef9a52', roof(1));
    roundWindow(loft, 0, 0.49, 0.32, 0.26);
    box(loft, cedar, 0, 0.21, 0.36, 0.66, 0.078, 0.24);
  }
}

function observatory(p: T.Group, accent: string, stage: Stage) {
  stone(p, 1.51, 2.53, '#dda381');
  for (let i = 0; i < 13; i++) {
    const bay = group(p);
    bay.rotation.y = (i * tau) / 13;
    box(bay, night, 0, 2.21, 1.5, 0.092, 0.66, 0.116);
    if (i % 2 && i > 1) roundWindow(bay, 0, 1.296, 1.49, 0.308);
  }
  door(p, 0, 1.52, night, accent);
  disc(p, night, 0, 2.62, 0, 1.79, 0.233);
  disc(p, gold, 0, 2.75, 0, 1.72, 0.086);
  shape(p, hemisphere, '#50508c', 0, 2.76, 0, 1.665, 1.38, 1.665);
  for (let i = 0; i < 11; i++) {
    const bay = group(p);
    bay.rotation.y = (i * tau) / 11;
    const rib = (angle: number) => v(0, 2.76 + 1.39 * Math.sin(angle), 1.675 * Math.cos(angle));
    for (let j = 0; j < 8; j++)
      beam(bay, '#b18055', rib((j * Math.PI) / 16), rib(((j + 1) * Math.PI) / 16), 0.029);
    for (let j = 0; j < 2; j++) ball(bay, j ? accent : light, 0.31, 3.14 + 0.55 * j, 1.593 - 0.393 * j, 0.062);
  }
  const deck = group(p, 0, 4.14, 0);
  disc(deck, night, 0, 0, 0, 0.62, 0.202);
  disc(deck, gold, 0, 0.157, 0, 0.49, 0.169);
  const scope = group(deck, -0.11, 0.4, 0.15);
  scope.name = 'telescope';
  scope.rotation.set(-0.23, 0, 1.09);
  disc(scope, night, 0, 0.16, 0, 0.27, 1.82);
  for (let i = 0; i < 4; i++)
    disc(scope, i % 2 ? gold : '#c18740', 0, -0.68 + i * 0.58, 0, 0.281 + i * 0.025, 0.16);
  disc(scope, '!#84ded7', 0, 1.13, 0, 0.315, 0.089);
  const wing = group(p, 1.49, 0, 0.18);
  stone(wing, 0.74, 1.53, ivory);
  point(wing, '#774269', 0, 2.04, 0, 0.96, 1.2);
  ball(wing, gold, 0, 2.66, 0, 0.137);
  roundWindow(wing, 0.08, 0.88, 0.74, 0.29);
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
    stone(study, 0.63, 2.15, '#d5b1b1');
    point(study, '#635080', 0, 2.51, 0, 0.82, 0.92);
    roundWindow(study, 0, 1.45, 0.63, 0.28);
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

function library(p: T.Group, accent: string, stage: Stage) {
  box(p, '#e1b389', 0, 1.22, 0, 2.76, 2.44, 2.15);
  box(p, night, 0, 0.18, 0, 2.91, 0.36, 2.29);
  gable(p, 2.76, 2.15, 2.38, 1.27, '#d4a282', roof(1));
  for (const side of [-1, 1]) {
    const wing = group(p, side * 1.49, 0, 0.15);
    box(wing, '#d6a680', 0, 0.91, 0, 1.18, 1.82, 2.0);
    box(wing, night, 0, 0.17, 0, 1.26, 0.34, 2.1);
    box(wing, roof(2), 0, 1.87, 0, 1.42, 0.16, 2.25).rotation.z = -side * 0.18;
    roundWindow(wing, 0.17 * side, 1.16, 1.02, 0.38);
    box(wing, cedar, side * 0.57, 1.03, 1.0, 0.13, 1.81, 0.14);
  }
  door(p, 0, 1.09, '#546a83', accent);
  ball(p, night, 0, 2.66, 1.12, 0.73, 0.59, 0.17);
  book(p, 0, 2.65, 1.28, accent);
  if (stage >= 1) {
    box(p, night, 1.54, 0.36, 1.62, 0.57, 0.72, 0.49);
    box(p, '#668278', 1.54, 0.77, 1.66, 0.67, 0.13, 0.53).rotation.x = 0.15;
    box(p, '#2e293e', 1.54, 0.58, 1.87, 0.39, 0.082, 0.021);
    box(p, gold, 1.54, 0.47, 1.874, 0.23, 0.048, 0.031);
    pot(p, -1.65, 1.54, accent);
  }
  if (stage >= 2) annex(p, -1.86, -0.82, 2.28, '#dbb1a3', roof(2));
  if (stage >= 3) {
    const readingRoom = group(p, 0, 3.62, -0.15);
    readingRoom.name = 'reading-room';
    box(readingRoom, ivory, 0, 0.43, 0, 0.91, 0.86, 0.8);
    roundWindow(readingRoom, 0, 0.49, 0.43, 0.31);
    gable(readingRoom, 0.91, 0.8, 0.86, 0.47, '#c88c9a', roof(2));
    ball(readingRoom, gold, 0, 1.48, 0, 0.1);
  }
}

function forge(p: T.Group, accent: string, stage: Stage, tiles: 0 | 1 | 2 = 0) {
  box(p, '#c38970', 0, 0.98, 0, 3.15, 1.96, 2.31);
  box(p, '#6e4c50', 0, 0.15, 0, 3.28, 0.3, 2.42);
  gable(p, 3.15, 2.31, 1.96, 0.72, '#e9ad85', roof(tiles));
  for (const side of [-1, 1]) box(p, '#895846', side * 1.55, 0.98, 1.13, 0.18, 1.96, 0.17);
  for (let i = 0; i < 5; i++) {
    const y = 2.0 + 0.37 * i;
    box(p, i % 2 ? '#ae6254' : '#99594e', -1.1, y, -0.39, 0.77 - i * 0.036, 0.37, 0.66 - i * 0.024);
    box(p, '#663d42', -1.1, y + 0.17, -0.084 - i * 0.012, 0.77 - i * 0.036, 0.06, 0.065);
  }
  box(p, '#754748', -1.1, 3.81, -0.39, 0.84, 0.29, 0.78);
  box(p, '#472f37', -1.1, 3.96, -0.39, 0.59, 0.031, 0.52);
  door(p, -0.56, 1.21, '#8f493a', accent);
  ball(p, '#754748', 0.83, 1.14, 1.24, 0.63, 0.57, 0.19);
  ball(p, '#452d37', 0.83, 1.13, 1.38, 0.49, 0.43, 0.112);
  box(p, '#8e5348', 0.83, 0.73, 1.38, 1.27, 0.18, 0.42);
  for (let i = 0; i < 5; i++) {
    const x = 0.5 + i * 0.16;
    ball(p, i % 2 ? '!#ffac49' : '!#e86a37', x, 0.96 + 0.08 * (i % 2), 1.47, 0.119, 0.145, 0.065);
    if (i < 4) box(p, night, x + 0.08, 1.08, 1.53, 0.035, 0.46, 0.04);
  }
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
  if (stage >= 2) annex(p, 1.88, -0.38, 1.57, '#c69970', roof(2));
  if (stage >= 3) {
    const flue = group(p, 1.31, 0, -0.34);
    flue.name = 'flue';
    disc(flue, '#866462', 0, 2.72, 0, 0.24, 1.47);
    for (const y of [2.42, 2.82, 3.22]) disc(flue, '#61424b', 0, y, 0, 0.26, 0.081);
    point(flue, '#b76b49', 0, 3.58, 0, 0.39, 0.23);
    ball(flue, gold, 0, 3.73, 0, 0.073);
  }
}

function cottage(p: T.Group, accent: string, stage: Stage) {
  if (!cottageCore) {
    cottageCore = house(new T.Group(), roof(2), 0, 0, 0.92, 0, '#ffdfa1');
    cottageCore.position.y = 0.0276;
    cottageCore.removeFromParent();
  }
  p.add(cottageCore.clone());
  pot(p, 1.04, 1.29, accent);
  pot(p, -1.14, 1.36, gold);
  if (stage >= 1) {
    box(p, cedar, -1.72, 0.52, 1.0, 1.03, 0.14, 0.52);
    for (const x of [-2.14, -1.33]) box(p, wood, x, 0.27, 1.0, 0.12, 0.54, 0.4);
    for (let i = 0; i < 5; i++) box(p, i % 2 ? accent : ivory, -2.12 + 0.2 * i, 0.76, 0.77, 0.19, 0.59, 0.091);
  }
  if (stage >= 2) annex(p, 1.77, 0.06, 1.42, '#e8bc89', roof(2));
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
): T.Group {
  const home = group(parent);
  home.name = style;
  const { build, lamp } = homes[style];
  const random = brush(Math.imul(seed, 0x9e3779b1));
  build(home, accents[Math.floor(random() * accents.length)]!, stage, tiles);

  const proof = group(home, lamp.x, lamp.y, lamp.z);
  proof.name = 'proof-lamp';
  box(proof, wood, 0, 0.17, 0, 0.11, 0.1, 0.37);
  point(proof, gold, 0, 0.18, 0.18, 0.195, 0.13);
  point(proof, wood, 0, -0.16, 0.18, 0.166, 0.13).rotation.z = Math.PI;
  ball(proof, '#327d6f', 0, 0, 0.17, 0.163, 0.157, 0.132);
  const lens = box(proof, verified ? '!#c1fff0' : '#577c72', 0, 0, 0.287, 0.162, 0.162, 0.072);
  lens.rotation.z = Math.PI / 4;
  lens.name = 'proof-light';
  return home;
}
