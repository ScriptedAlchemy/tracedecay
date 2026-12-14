import type { Group } from 'three';
import { ball, batch, beam, box, disc, group, lathe, tau, v } from './models.ts';
import { finishSurface } from './surfaces.ts';
import { boundBook, cagedLantern, clearGlass, clothFlag, curledSheet, ironRing, leafBlade, petalBlade, turned } from './craftedProps.ts';

const brass = '#bb733b', gold = '#f1b854', cream = '#fff0c4', paper = '#ffe2a3';
const leather = '#844333', ink = '#2c3250', red = '#c74453', teal = '#188c8b', mint = '#77ebbb';

type Point = readonly [number, number, number];

function held(
  parent: Group,
  name: string,
  position: Point,
  rotation: Point,
  hands: readonly [Point | null, Point | null],
  gaze: readonly [pitch: number, yaw: number],
  build: (prop: Group) => void,
) {
  const prop = group(parent, ...position);
  prop.name = name;
  prop.rotation.set(...rotation);
  build(prop);
  finishSurface(prop, 'metal', part => [brass, gold].includes(part.userData.tint));
  finishSurface(prop, 'fabric', part => [teal, red].includes(part.userData.tint));
  finishSurface(prop, 'paper', part => [cream, paper].includes(part.userData.tint));
  finishSurface(prop, 'leather', part => part.userData.tint === leather);
  batch(prop);
  prop.updateMatrix();
  prop.visible = false;
  const [left, right] = hands;
  return {
    prop, gaze,
    left: left && v(...left).applyMatrix4(prop.matrix),
    right: right && v(...right).applyMatrix4(prop.matrix),
  };
}

function stroke(parent: Group, colour: string, x: number, y: number, z: number, w: number, angle: number, h = 0.02) {
  box(parent, colour, x, y, z, w, h, 0.012).rotation.z = angle;
}

function faceDisc(parent: Group, colour: string, x: number, y: number, z: number, radius: number, depth: number) {
  disc(parent, colour, x, y, z, radius, depth).rotation.x = Math.PI / 2;
}

function fold(parent: Group, colour: string, x: number, y: number, w: number, h: number) {
  box(parent, colour, x, y, 0, w, h, 0.033);
  curledSheet(parent, cream, x, y, 0.022, w - 0.035, h - 0.035);
  for (const side of [-1, 1]) {
    box(parent, gold, x + side * (w / 2 - 0.024), y - h / 2 + 0.024, 0.026, 0.04, 0.012, 0.015);
    box(parent, gold, x + side * (w / 2 - 0.012), y - h / 2 + 0.033, 0.026, 0.012, 0.036, 0.015);
  }
  box(parent, brass, x, y + h / 2 - 0.024, 0.033, w * 0.28, 0.04, 0.017);
}

function lines(parent: Group, colour: string, x: number, y: number, w: number) {
  for (const [i, width] of [1, 0.68, 0.83].entries()) {
    box(parent, colour, x - w * (1 - width) / 2, y - i * 0.058, 0.034, w * width, 0.019, 0.009);
  }
}

function letter(prop: Group) {
  box(prop, brass, 0, 0, 0, 0.69, 0.45, 0.058);
  box(prop, paper, 0, 0, 0.031, 0.662, 0.423, 0.015);
  for (const side of [-1, 1]) {
    stroke(prop, '#b77646', side * 0.166, 0.105, 0.045, 0.373, side * 0.51);
    stroke(prop, '#e1aa65', side * 0.221, -0.128, 0.045, 0.246, -side * 0.5, 0.012);
  }
  faceDisc(prop, '#9d313e', 0, 0.006, 0.056, 0.087, 0.043);
  faceDisc(prop, red, 0, 0.006, 0.079, 0.064, 0.015);
  stroke(prop, gold, 0, 0.006, 0.09, 0.083, Math.PI / 2, 0.018);
  stroke(prop, gold, 0, 0.006, 0.09, 0.065, 0, 0.016);
}

function pennants(prop: Group) {
  beam(prop, brass, v(0, -0.17), v(0, 0.31), 0.026);
  beam(prop, gold, v(-0.316, 0.26), v(0.213, 0.26), 0.018);
  for (const [x, colour] of [[-0.18, teal], [0.078, '#8b59ad']] as const) {
    clothFlag(prop, colour, x, 0.11, 0, 0.222, 0.29);
    for (const side of [-1, 1]) ironRing(prop, gold, x + side * 0.075, 0.258, 0, 0.017, 0.025);
    faceDisc(prop, gold, x, 0.141, 0.026, 0.043, 0.016);
  }
  ball(prop, gold, 0, 0.31, 0, 0.044);
}

function branches(prop: Group) {
  box(prop, leather, 0, 0, 0, 0.659, 0.454, 0.061);
  box(prop, ink, 0, 0, 0.037, 0.608, 0.405, 0.032);
  const start = v(-0.217, -0.119, 0.064), join = v(-0.066, -0.119, 0.064);
  const main = v(0.218, -0.119, 0.064), branch = v(0.218, 0.12, 0.064);
  beam(prop, gold, start, main, 0.019);
  beam(prop, mint, join, v(0.069, 0.12, 0.064), 0.018);
  beam(prop, mint, v(0.069, 0.12, 0.064), branch, 0.018);
  for (const node of [start, join, main, branch]) {
    faceDisc(prop, node === branch ? mint : gold, node.x, node.y, node.z, 0.046, 0.021);
    faceDisc(prop, ink, node.x, node.y, node.z + 0.016, 0.022, 0.01);
  }
}

function flower(prop: Group) {
  beam(prop, '#448958', v(0.094, -0.286), v(-0.022, 0.199), 0.026);
  leafBlade(prop, '#78bb57', 0.134, -0.08, 0.023, 0.045, 0.116, 0.07).rotation.z = -0.9;
  leafBlade(prop, '#60a15a', -0.04, 0, 0.018, 0.039, 0.105, 0.07).rotation.z = 0.9;
  for (let i = 0; i < 5; i++) {
    const a = i * tau / 5;
    petalBlade(prop, i % 2 ? '#ff807a' : '#ec5778', -0.022 + 0.103 * Math.sin(a),
      0.199 + 0.103 * Math.cos(a), 0.022, 0.086, 0.118, 0.13).rotation.z = -a;
  }
  faceDisc(prop, gold, -0.022, 0.199, 0.074, 0.071, 0.054);
  faceDisc(prop, '#ffdf72', -0.022, 0.199, 0.105, 0.041, 0.015);
}

function file(prop: Group) {
  box(prop, brass, 0, -0.017, 0, 0.621, 0.433, 0.042);
  box(prop, gold, -0.196, 0.203, 0, 0.228, 0.096, 0.042);
  fold(prop, paper, 0.04, 0.02, 0.45, 0.408);
  lines(prop, leather, 0.049, 0.141, 0.297);
  box(prop, '#e4a04a', 0, -0.112, 0.051, 0.621, 0.249, 0.036);
  box(prop, '#9a563b', 0, -0.128, 0.074, 0.183, 0.074, 0.013);
  box(prop, paper, 0, -0.128, 0.084, 0.147, 0.046, 0.009);
  const lens = group(prop, 0.298, 0.106, 0.091);
  lens.rotation.x = Math.PI / 2;
  lathe(lens, gold, [[0.123, -0.022], [0.151, -0.022], [0.151, 0.022], [0.123, 0.022], [0.123, -0.022]]);
  beam(prop, leather, v(0.375, -0.018, 0.091), v(0.464, -0.165, 0.091), 0.034);
  beam(prop, brass, v(0.371, -0.013, 0.091), v(0.4, -0.061, 0.091), 0.039);
}

function comparison(prop: Group) {
  for (const [s, marker] of [[-1, red], [1, teal]] as const) {
    const page = group(prop, s * 0.215);
    page.rotation.set(0, -s * 0.19, s * 0.13);
    fold(page, '#b97d52', 0, 0, 0.349, 0.49);
    lines(page, '#93755d', 0.003, 0.149, 0.203);
    stroke(page, marker, -0.089, -0.055, 0.036, 0.116, 0, 0.027);
    if (s > 0) stroke(page, marker, -0.089, -0.055, 0.036, 0.116, Math.PI / 2, 0.027);
    box(page, marker, 0.058, -0.055, 0.036, 0.114, 0.024, 0.008);
  }
}

function terminal(prop: Group) {
  box(prop, leather, 0, 0, 0, 0.717, 0.091, 0.422);
  box(prop, brass, 0, 0.047, 0.013, 0.691, 0.035, 0.382);
  for (let row = 0; row < 3; row++) {
    for (let key = -3; key <= 3; key++) {
      box(prop, cream, key * 0.075, 0.071, -0.035 + row * 0.068, 0.058, 0.029, 0.045);
    }
  }
  const screen = group(prop, 0, 0.239, -0.152);
  screen.rotation.x = -0.43;
  box(screen, brass, 0, 0, 0, 0.711, 0.394, 0.058);
  box(screen, '#173947', 0, 0, 0.034, 0.639, 0.325, 0.025);
  stroke(screen, mint, -0.221, 0.083, 0.053, 0.087, -0.59);
  stroke(screen, mint, -0.221, 0.035, 0.053, 0.087, 0.59);
  box(screen, mint, -0.101, 0.021, 0.054, 0.113, 0.026, 0.009);
  box(screen, '#419e89', -0.084, -0.081, 0.054, 0.328, 0.016, 0.009);
  for (const side of [-1, 1]) {
    beam(prop, brass, v(side * 0.29, 0.07, -0.17), v(side * 0.29, 0.12, -0.2), 0.034);
    faceDisc(screen, gold, side * 0.315, -0.156, 0.045, 0.015, 0.012);
    faceDisc(screen, gold, side * 0.315, 0.156, 0.045, 0.015, 0.012);
    for (let row = 0; row < 3; row++) box(prop, ink, side * 0.323, 0.066, 0.01 + row * 0.06, 0.016, 0.01, 0.03);
  }
  box(prop, leather, 0, 0.08, 0.187, 0.49, 0.025, 0.027);
}

function telescope(prop: Group) {
  const back = v(0, 0, -0.27), front = v(0, 0, 0.39);
  beam(prop, brass, back, front, 0.076);
  beam(prop, leather, v(0, 0, -0.132), v(0, 0, 0.161), 0.101);
  beam(prop, gold, v(0, 0, 0.142), front, 0.123);
  faceDisc(prop, ink, 0, 0, 0.391, 0.098, 0.012);
  faceDisc(prop, '#53bcc5', 0, 0, 0.4, 0.081, 0.012);
  stroke(prop, '#bbf4df', -0.023, 0.027, 0.409, 0.06, 0.86, 0.012);
  faceDisc(prop, gold, 0, 0, -0.241, 0.091, 0.058);
  for (const z of [-0.14, -0.07, 0.01, 0.09, 0.164, 0.36]) {
    const band = ironRing(prop, z > 0.14 ? gold : '#a47653', 0, 0, z, z > 0.14 ? 0.124 : 0.103);
    band.scale.z *= 0.6;
  }
  const hood = group(prop, 0, 0, 0.401);
  hood.rotation.x = Math.PI / 2;
  turned(hood, gold, [[0.096, -0.018], [0.128, -0.018], [0.131, 0.014], [0.113, 0.038], [0.096, 0.038]], 24);
}

function archive(prop: Group) {
  const chronicle = boundBook(prop, leather, 0.406, 0.421, 0.1);
  chronicle.position.set(-0.16, -0.008, 0);
  faceDisc(chronicle, gold, 0.03, 0, 0.061, 0.069, 0.012);
  faceDisc(chronicle, ink, 0.03, 0, 0.07, 0.046, 0.008);
  const glass = group(prop, 0.235, 0.015, 0.043);
  glass.rotation.z = -0.18;
  for (const s of [-1, 1]) {
    disc(glass, brass, 0, s * 0.172, 0, 0.119, 0.039);
    disc(glass, gold, 0, s * 0.146, 0, 0.104, 0.019);
  }
  turned(glass, clearGlass, [[0.062, -0.135], [0.083, -0.113], [0.078, -0.07], [0.044, -0.03], [0.015, 0], [0.044, 0.03], [0.078, 0.07], [0.083, 0.113], [0.062, 0.135]], 20);
  beam(glass, gold, v(0, -0.11, 0.068), v(0, 0.063, 0.035), 0.005);
  ball(glass, gold, 0, -0.102, 0.047, 0.062, 0.031, 0.026);
  ball(glass, gold, 0, 0.054, 0.037, 0.046, 0.036, 0.025);
  for (const s of [-1, 1]) beam(glass, brass, v(s * 0.095, -0.152, 0.02), v(s * 0.095, 0.152, 0.02), 0.012);
}

function lantern(prop: Group) {
  cagedLantern(prop, 0.43, true, brass).position.y = -0.28;
}

function approval(prop: Group) {
  fold(prop, leather, -0.15, -0.09, 0.478, 0.338);
  faceDisc(prop, teal, -0.15, -0.078, 0.037, 0.099, 0.018);
  stroke(prop, cream, -0.181, -0.086, 0.051, 0.068, -0.74);
  stroke(prop, cream, -0.123, -0.071, 0.051, 0.103, 0.87);
  const stamp = group(prop, 0.219, 0.024, 0.063);
  stamp.rotation.z = -0.23;
  disc(stamp, red, 0, -0.1, 0, 0.117, 0.035);
  disc(stamp, brass, 0, -0.064, 0, 0.119, 0.056);
  disc(stamp, leather, 0, 0.026, 0, 0.045, 0.141);
  ball(stamp, leather, 0, 0.117, 0, 0.087, 0.066, 0.079);
  disc(stamp, gold, 0, 0.071, 0, 0.051, 0.024);
}

function map(prop: Group) {
  for (let i = -1; i <= 1; i++) {
    const panel = group(prop, i * 0.249, 0, i === 0 ? 0.018 : 0);
    panel.rotation.y = -i * 0.17;
    fold(panel, '#b97d52', 0, 0, 0.25, 0.47);
    box(panel, '#a1b978', 0, 0, 0.031, 0.222, 0.377, 0.012);
    stroke(panel, '#41a5aa', 0, -0.12 + (i + 1) * 0.118, 0.046, 0.275, 0.45);
    box(panel, '#e7aa65', 0.01, 0.128 - i * 0.033, 0.051, 0.088, 0.084, 0.013).rotation.z = i * 0.18;
    ball(panel, '#4d8657', -0.052, -0.11 - i * 0.031, 0.051, 0.054, 0.073, 0.017);
  }
  faceDisc(prop, brass, 0.21, -0.152, 0.068, 0.09, 0.039);
  faceDisc(prop, ink, 0.21, -0.152, 0.092, 0.068, 0.01);
  stroke(prop, gold, 0.21, -0.152, 0.103, 0.109, 1.04);
}

function blueprint(prop: Group) {
  box(prop, '#2a5990', 0, 0, 0, 0.718, 0.431, 0.053);
  for (const s of [-1, 1]) {
    disc(prop, '#4379a4', s * 0.348, 0, 0.017, 0.047, 0.47);
    for (const y of [-0.227, 0.227]) disc(prop, gold, s * 0.348, y, 0.017, 0.051, 0.032);
  }
  for (const y of [-0.17, 0.17]) box(prop, '#88c7c6', 0, y, 0.032, 0.58, 0.012, 0.009);
  for (const x of [-0.286, 0.286]) box(prop, '#88c7c6', x, 0, 0.032, 0.012, 0.34, 0.009);
  const checkpoints = [v(-0.205, -0.08, 0.046), v(-0.063, 0.078, 0.046), v(0.113, -0.033, 0.046), v(0.231, 0.086, 0.046)];
  for (const [i, checkpoint] of checkpoints.entries()) {
    const next = checkpoints[i + 1];
    if (next) beam(prop, cream, checkpoint, next, 0.012);
    faceDisc(prop, i === 3 ? red : gold, checkpoint.x, checkpoint.y, checkpoint.z, 0.032, 0.015);
  }
}

function device(prop: Group) {
  box(prop, brass, 0, 0, 0, 0.373, 0.589, 0.094);
  box(prop, ink, 0, 0, 0.048, 0.331, 0.547, 0.026);
  box(prop, '#377e93', 0, 0.027, 0.066, 0.274, 0.39, 0.014);
  box(prop, '#80d4c0', 0, 0.13, 0.077, 0.218, 0.141, 0.012);
  for (const x of [-0.075, 0, 0.075]) box(prop, cream, x, -0.031, 0.077, 0.055, 0.062, 0.012);
  box(prop, mint, 0, -0.115, 0.077, 0.216, 0.038, 0.012);
  faceDisc(prop, gold, 0, -0.219, 0.062, 0.032, 0.019);
  box(prop, brass, 0, 0.245, 0.064, 0.066, 0.011, 0.009);
}

export function operatorProps(parent: Group) {
  return {
    sent: held(parent, 'sealed-letter', [0.02, 1.02, 0.66], [-0.31, -0.15, -0.12],
      [[-0.307, -0.12, -0.01], [0.31, -0.124, -0.01]], [-0.09, 0], letter),
    subagent: held(parent, 'dispatch-pennants', [0.19, 1.18, 0.61], [-0.1, -0.2, -0.23],
      [null, [0, -0.11, 0]], [-0.12, 0.16], pennants),
    pr: held(parent, 'branch-diagram', [0, 0.96, 0.6], [-0.44, 0.04, 0.11],
      [[-0.3, -0.145, 0], [0.299, -0.125, 0]], [0.11, 0], branches),
    issue: held(parent, 'issue-flower', [0.29, 1.115, 0.602], [-0.08, -0.18, -0.15],
      [null, [0.072, -0.179, 0.001]], [-0.11, 0.16], flower),
    file: held(parent, 'file-folder-and-magnifier', [-0.105, 0.96, 0.57], [-0.47, 0.15, -0.15],
      [[-0.26, -0.152, 0], [0.442, -0.129, 0.099]], [0.12, -0.1], file),
    diff: held(parent, 'comparison-pages', [0, 0.976, 0.61], [-0.38, 0, 0],
      [[-0.339, -0.192, 0.014], [0.339, -0.192, 0.014]], [0.11, -0.12], comparison),
    terminal: held(parent, 'brass-terminal', [0.003, 0.84, 0.61], [0.03, 0.04, 0],
      [[-0.276, 0.042, 0.149], [0.276, 0.042, 0.149]], [0.17, 0], terminal),
    preview: held(parent, 'spyglass', [0.103, 1.379, 0.625], [0.13, -0.41, 0],
      [[-0.055, -0.086, 0.194], [0.079, -0.029, -0.185]], [-0.1, -0.14], telescope),
    history: held(parent, 'chronicle-and-hourglass', [0.007, 0.992, 0.603], [-0.3, -0.06, 0.02],
      [[-0.343, -0.14, 0], [0.326, -0.095, 0.051]], [0.11, 0.15], archive),
    request: held(parent, 'request-lantern', [-0.342, 1.191, 0.588], [-0.05, 0.04, 0],
      [[0.006, 0.158, -0.023], null], [-0.03, -0.2], lantern),
    approved: held(parent, 'approval-stamp', [0.007, 0.999, 0.619], [-0.23, -0.02, 0.09],
      [[-0.35, -0.19, 0], [0.259, 0.045, 0.052]], [0.076, 0.15], approval),
    repository: held(parent, 'foldout-map', [0, 0.96, 0.619], [-0.5, 0.11, -0.105],
      [[-0.343, -0.158, 0.017], [0.34, -0.164, 0.017]], [0.12, 0.1], map),
    plan: held(parent, 'rolled-blueprint', [0, 0.966, 0.62], [-0.41, -0.07, 0.095],
      [[-0.347, -0.143, 0.024], [0.347, -0.143, 0.024]], [0.13, -0.06], blueprint),
    device: held(parent, 'field-device', [0.03, 1.02, 0.57], [-0.28, 0.22, 0.05],
      [[-0.181, -0.158, 0.014], [0.159, -0.039, 0.085]], [0.15, 0], device),
  };
}
