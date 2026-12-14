import type { Group, Object3D } from 'three';
import { ball, batch, beam, box, disc, group, lathe, tau, v } from './models.ts';

const blue = '#2756ab', midnight = '#202e62', sky = '#407ccc', teal = '#178a9b';
const gold = '#f8bd55', brass = '#ae602d', ivory = '#fff0c4', leather = '#9e4d29';
const skin = '#eaa16e', hair = '#502831', ink = '#321d31';
const sides = [-1, 1];
const grip = v(0.313, 1.057, 0.473);

function spark(parent: Group, x: number, y: number, z: number, size: number) {
  ball(parent, gold, x, y, z, size * 0.29, size, 0.006);
  ball(parent, gold, x, y, z, size * 0.8, size * 0.28, 0.006);
}

function plume(parent: Group, colours: readonly [string, string], length: number) {
  beam(parent, brass, v(), v(0, length, 0), 0.009);
  for (let i = 0; i < 6; i++) {
    const spread = length * (0.09 + 0.09 * Math.sin((i + 1) * Math.PI / 7));
    for (const s of sides) {
      const barb = ball(parent, colours[s === 1 ? 1 : 0], s * spread * 0.39,
        length * (0.32 + i * 0.11), 0, spread * 0.45, spread, 0.021);
      barb.rotation.z = -s * (0.76 - i * 0.085);
    }
  }
  ball(parent, colours[1], 0, length * 0.94, 0, length * 0.044, length * 0.106, 0.018);
  beam(parent, ivory, v(0, length * 0.18, 0.019), v(0, length * 0.94, 0.019), 0.006);
}

function cap(head: Group) {
  const hat = group(head, 0, 0.15, -0.04);
  hat.name = 'cap';
  hat.rotation.set(-0.23, 0, -0.13);
  lathe(hat, midnight, [[0, 0], [0.33, 0], [0.46, 0.021], [0.47, 0.04], [0.455, 0.052], [0, 0.04]]);
  lathe(hat, gold, [[0.459, 0.021], [0.471, 0.029], [0.471, 0.04], [0.46, 0.045]]);
  lathe(hat, blue, [[0.29, 0.029], [0.33, 0.05], [0.345, 0.13], [0.4, 0.18],
    [0.39, 0.23], [0.34, 0.28], [0.23, 0.321], [0.09, 0.341], [0, 0.345]]);
  lathe(hat, leather, [[0.352, 0.047], [0.357, 0.135]]);
  for (const y of [0.052, 0.129]) lathe(hat, gold, [[0.36, y], [0.36, y + 0.014]]);
  ball(hat, gold, 0, 0.346, 0, 0.043, 0.025, 0.043);
  for (let i = 0; i < 10; i++) {
    const panel = group(hat);
    panel.rotation.y = i * tau / 10;
    if (i % 2) {
      beam(panel, sky, v(0, 0.345, 0.02), v(0, 0.323, 0.23), 0.007);
      beam(panel, sky, v(0, 0.323, 0.23), v(0, 0.281, 0.34), 0.007);
    }
    spark(panel, 0, 0.206, 0.397, 0.032);
    ball(panel, gold, 0, 0.097, 0.356, 0.014);
  }
  const pin = group(hat, -0.308, 0.096, 0.214);
  pin.rotation.y = -0.6;
  const feather = group(pin, 0, 0.006, -0.01);
  feather.name = 'feather';
  feather.rotation.set(0.12, 0.62, 0.57);
  plume(feather, ['#1eafc4', '#7cf6e2'], 0.68);
  ball(pin, gold, 0, 0, 0, 0.073, 0.08, 0.032);
  ball(pin, teal, 0, 0, 0.023, 0.052, 0.058, 0.025);
  spark(pin, 0, 0, 0.049, 0.038);
}

function portrait(root: Group) {
  const head = group(root, 0, 1.438, 0.018);
  head.name = 'head';
  ball(head, hair, 0, 0.008, -0.039, 0.334, 0.324, 0.321);
  ball(head, skin, 0, -0.014, 0.067, 0.292, 0.268, 0.27);
  for (let i = -5; i <= 5; i++) {
    const a = i * 0.33;
    ball(head, i % 2 ? '#72362a' : hair, 0.284 * Math.sin(a), -0.102 - 0.019 * (i % 2),
      -0.035 - 0.259 * Math.cos(a), 0.086, 0.144, 0.087).rotation.z = -a * 0.33;
  }
  for (let i = -2; i <= 2; i++) {
    ball(head, i % 2 ? '#713326' : hair, 0.093 * i, 0.156 + 0.025 * Math.sin(i * 1.45),
      0.244 - 0.018 * i * i, 0.092, 0.093, 0.06).rotation.z = -0.65;
  }
  for (const s of sides) {
    ball(head, skin, s * 0.277, -0.068, 0.061, 0.069, 0.08, 0.052);
    ball(head, gold, s * 0.312, -0.129, 0.081, 0.026);
    ball(head, hair, s * 0.266, 0.022, 0.132, 0.045, 0.118, 0.051).rotation.z = -s * 0.22;
    const eye = group(head, s * 0.116, -0.016, 0.316);
    eye.rotation.y = s * 0.39;
    ball(eye, ink, 0, 0, 0, 0.034, 0.048, 0.022);
    ball(eye, '!#fffee7', -0.008, 0.017, 0.018, 0.01);
    ball(eye, '#af5f2a', 0, -0.027, 0.016, 0.018, 0.009, 0.004);
    ball(eye, '#e27859', s * 0.062, -0.067, -0.024, 0.046, 0.02, 0.009);
    ball(eye, hair, 0, 0.079, -0.016, 0.043, 0.01, 0.01).rotation.z = -s * 0.12;
    const rim = group(eye, 0, -0.015, 0.039);
    rim.rotation.x = Math.PI / 2;
    lathe(rim, gold, [[0.087, -0.009], [0.099, -0.009], [0.099, 0.009], [0.087, 0.009], [0.087, -0.009]]);
    beam(head, brass, v(s * 0.222, -0.027, 0.31), v(s * 0.301, -0.027, 0.101), 0.01);
    beam(head, hair, v(0, -0.144, 0.301), v(s * 0.036, -0.134, 0.298), 0.006);
  }
  ball(head, '#d87551', 0, -0.077, 0.326, 0.023, 0.017, 0.019);
  beam(head, brass, v(-0.05, -0.026, 0.39), v(0.05, -0.026, 0.39), 0.009);
  cap(head);
  batch(head);
  return head;
}

function outfit(body: Group) {
  for (const s of sides) {
    const leg = group(body, s * 0.137, 0, -s * 0.035);
    leg.rotation.y = s * 0.16;
    ball(leg, midnight, 0, 0.416, 0, 0.125, 0.251, 0.137);
    disc(leg, '#532735', 0, 0.034, 0.042, 0.119, 0.068).scale.z = 0.191;
    ball(leg, '#73322a', 0, 0.098, 0.077, 0.118, 0.092, 0.161);
    disc(leg, '#73322a', 0, 0.21, 0, 0.115, 0.229);
    for (const y of [0.192, 0.318]) disc(leg, leather, 0, y, 0, 0.128, 0.053);
    box(leg, gold, 0, 0.193, 0.126, 0.067, 0.05, 0.013);
    box(leg, leather, 0, 0.193, 0.134, 0.043, 0.032, 0.009);
  }
  const coat = group(body);
  coat.name = 'coat';
  coat.scale.z = 0.81;
  lathe(coat, blue, [[0, 0.444], [0.377, 0.444], [0.38, 0.474], [0.294, 0.816],
    [0.316, 1.066], [0.24, 1.167], [0, 1.189]]);
  lathe(coat, midnight, [[0.382, 0.448], [0.382, 0.481], [0.363, 0.552]]);
  lathe(coat, gold, [[0.385, 0.465], [0.385, 0.481]]);
  for (let i = 0; i < 16; i++) {
    const stitch = group(coat);
    stitch.rotation.y = i * tau / 16;
    spark(stitch, 0, 0.525, 0.373, 0.029);
  }
  for (const s of sides) {
    beam(coat, gold, v(s * 0.031, 0.47, 0.379), v(0, 0.814, 0.298), 0.01);
    for (let i = 0; i < 3; i++) ball(coat, gold, s * 0.066, 0.864 + i * 0.077, 0.298 + i * 0.006, 0.02);
  }
  lathe(coat, leather, [[0.325, 0.738], [0.305, 0.826]]);
  box(coat, gold, 0, 0.782, 0.32, 0.115, 0.087, 0.031);
  box(coat, '#5d2d30', 0, 0.782, 0.339, 0.08, 0.054, 0.017);
  const bag = group(body, -0.185, 0.679, -0.258);
  bag.name = 'dispatch-bag';
  bag.rotation.set(0.12, 0.46, -0.13);
  box(bag, '#6a3028', 0, 0, 0, 0.401, 0.296, 0.14);
  box(bag, leather, 0, 0, -0.032, 0.388, 0.274, 0.114);
  box(bag, '#cc7037', 0, 0.062, -0.094, 0.402, 0.161, 0.025);
  for (const s of sides) {
    box(bag, '#71342b', s * 0.134, 0, -0.109, 0.039, 0.268, 0.02);
    ball(bag, gold, s * 0.134, 0.009, -0.124, 0.021);
  }
  disc(bag, ivory, 0, 0.202, -0.032, 0.057, 0.449).rotation.z = Math.PI / 2;
  for (const s of sides) disc(bag, leather, s * 0.136, 0.202, -0.032, 0.061, 0.042).rotation.z = Math.PI / 2;
  const collar = group(body, 0, 1.103);
  collar.name = 'scarf';
  ball(collar, teal, 0, -0.018, 0, 0.372, 0.085, 0.301);
  ball(collar, '#4ac6c0', 0, 0.055, 0, 0.348, 0.076, 0.295);
  ball(collar, teal, -0.183, -0.169, 0.203, 0.069, 0.188, 0.042).rotation.z = -0.362;
  ball(collar, gold, -0.092, -0.032, 0.292, 0.074, 0.075, 0.034);
  ball(collar, midnight, -0.092, -0.032, 0.314, 0.053, 0.052, 0.023);
  spark(collar, -0.092, -0.032, 0.339, 0.039);
}

function sleeve(parent: Group, side: number, writing: boolean) {
  if (writing) {
    const shoulder = v(side * 0.274, 1.031, 0.012);
    const elbow = v(side * 0.435, 0.814, 0.204);
    const hand = side < 0 ? v(-0.357, 0.749, 0.558) : grip;
    const sleeve = group(parent);
    sleeve.position.lerpVectors(shoulder, elbow, 0.5);
    sleeve.quaternion.setFromUnitVectors(v(0, 1), elbow.clone().sub(shoulder).normalize());
    ball(sleeve, sky, 0, 0, 0, 0.118, 0.232, 0.121);
    const arm = group(parent);
    arm.position.lerpVectors(elbow, hand, 0.4);
    arm.quaternion.setFromUnitVectors(v(0, 1), hand.clone().sub(elbow).normalize());
    ball(arm, ivory, 0, 0, 0, 0.097, 0.192, 0.097);
    disc(arm, midnight, 0, 0.12, 0, 0.088, 0.079);
    disc(arm, gold, 0, 0.143, 0, 0.09, 0.017);
    ball(parent, leather, hand.x, hand.y, hand.z, 0.081, 0.087, 0.095);
    ball(parent, '#c4703b', hand.x - side * 0.054, hand.y + 0.028, hand.z + 0.049, 0.039, 0.051, 0.052);
    return;
  }
  const arm = group(parent, side * 0.287, 1.028, 0.005);
  arm.rotation.set(-0.08, 0, side * 0.29);
  ball(arm, sky, 0, -0.136, 0, 0.117, 0.218, 0.122);
  const cuff = group(arm, 0, -0.264);
  cuff.rotation.set(-0.17, 0, -side * 0.35);
  ball(cuff, ivory, 0, -0.086, 0, 0.101, 0.149, 0.107);
  disc(cuff, midnight, 0, -0.186, 0, 0.091, 0.082);
  disc(cuff, gold, 0, -0.207, 0, 0.093, 0.019);
  ball(cuff, leather, 0, -0.261, 0, 0.08, 0.096, 0.086);
  ball(cuff, '#c4703b', -side * 0.059, -0.248, 0.049, 0.042, 0.064, 0.04);
}

function journal(parent: Group) {
  const book = group(parent, 0, 0.819, 0.466);
  book.name = 'slate';
  book.rotation.x = -1.2;
  box(book, '#62302a', 0, 0, 0, 0.722, 0.509, 0.058);
  const pages = sides.map(s => {
    const page = group(book, s * 0.159, 0, 0.044);
    page.rotation.y = -s * 0.096;
    box(page, '#e2a857', 0, 0, 0, 0.316, 0.445, 0.043);
    box(page, ivory, 0, 0, 0.022, 0.316, 0.445, 0.016);
    for (let line = 0; line < (s < 0 ? 5 : 2); line++)
      box(page, '#905340', 0, 0.133 - line * 0.06, 0.031, line % 3 ? 0.212 : 0.158, 0.014, 0.004);
    for (const edge of sides) box(book, gold, s * 0.328, edge * 0.219, 0.026, 0.074, 0.081, 0.022);
    return page;
  });
  box(book, '#cc4941', -0.04, -0.229, 0.074, 0.034, 0.154, 0.012);
  batch(parent);
  const page = pages[1]!;
  const pen = group(page);
  pen.name = 'quill';
  const shaft = v(0.249, 0.113, 0.24);
  beam(pen, ink, v(), shaft, 0.019);
  beam(pen, gold, v(0.073, 0.033, 0.07), v(0.118, 0.053, 0.113), 0.022);
  const plumeTip = group(pen, 0.227, 0.103, 0.219);
  plumeTip.rotation.set(0.24, 0, -0.625);
  plume(plumeTip, ['#f08027', '#ffcf53'], 0.478);
  batch(pen);
  book.updateMatrix();
  page.updateMatrix();
  const hand = grip.clone().applyMatrix4(book.matrix.clone().multiply(page.matrix).invert());
  const direction = v();
  shaft.normalize();
  return (time: number) => {
    pen.position.set(0.058 * Math.sin(time * 7), 0.007 + 0.021 * Math.sin(time * 17), 0.03);
    pen.quaternion.setFromUnitVectors(shaft, direction.subVectors(hand, pen.position).normalize());
  };
}

export function traveller(parent: Object3D) {
  const root = group(parent);
  root.name = 'operator';
  const body = group(root);
  outfit(body);
  batch(body);
  const head = portrait(root);
  const resting = group(root);
  const writing = group(root);
  for (const side of sides) {
    sleeve(resting, side, false);
    sleeve(writing, side, true);
  }
  batch(resting);
  const write = journal(writing);
  function pose(composing: boolean, time = 0) {
    resting.visible = !composing;
    writing.visible = composing;
    head.rotation.x = composing ? 0.023 + 0.035 * Math.sin(time * 5) : -0.17;
    if (composing) write(time);
  }
  pose(false);
  return { root, writing, pose };
}
