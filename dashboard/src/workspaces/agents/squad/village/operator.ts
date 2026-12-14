import type { Group, Object3D, Vector3 } from 'three';
import { batch, beam, box, disc, group, lathe, tau, v } from './models.ts';
import { characterBall as ball, eyelid, finishCharacter } from './characterParts.ts';
import { operatorProps } from './operatorProps.ts';

export type OperatorAction = 'focused' | 'composing' | 'sent' | 'subagent' | 'pr' | 'issue' | 'file' | 'diff'
  | 'terminal' | 'preview' | 'history' | 'request' | 'approved' | 'repository' | 'plan' | 'device';

const blue = '#2756ab', midnight = '#202e62', navy = '#2f3a86', sky = '#407ccc', teal = '#178a9b';
const gold = '#f8bd55', brass = '#ae602d', ivory = '#fff0c4', leather = '#9e4d29';
const skin = '#eaa16e', hair = '#502831', ink = '#321d31';
const sides = [-1, 1];
const leftWritingGrip = v(-0.357, 0.749, 0.558);
const rightWritingGrip = v(0.313, 1.057, 0.473);

function tailored(part: Object3D) {
  finishCharacter(part, [blue, midnight, navy, sky, teal, ivory, '#4ac6c0'], [gold, brass]);
  batch(part);
}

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
  lathe(hat, midnight, [[0, 0], [0.33, 0], [0.405, 0.022], [0.437, 0.058], [0.441, 0.088], [0.418, 0.078], [0, 0.04]]);
  lathe(hat, gold, [[0.432, 0.06], [0.447, 0.072], [0.446, 0.091], [0.432, 0.096], [0.418, 0.084]]);
  lathe(hat, navy, [[0.3, 0.029], [0.345, 0.06], [0.36, 0.13], [0.412, 0.19],
    [0.408, 0.25], [0.352, 0.305], [0.245, 0.347], [0.1, 0.367], [0, 0.37]]);
  lathe(hat, midnight, [[0.357, 0.06], [0.366, 0.142]]);
  for (const y of [0.064, 0.137]) lathe(hat, gold, [[0.369, y], [0.369, y + 0.012]]);
  ball(hat, gold, 0, 0.37, 0, 0.045, 0.026, 0.045);
  for (let i = 0; i < 10; i++) {
    const panel = group(hat);
    panel.rotation.y = i * tau / 10;
    beam(panel, midnight, v(0, 0.369, 0.02), v(0, 0.347, 0.245), 0.006);
    beam(panel, midnight, v(0, 0.347, 0.245), v(0, 0.305, 0.352), 0.006);
    const seed = group(hat);
    seed.rotation.y = (i + 0.5) * tau / 10;
    spark(seed, 0, 0.212, 0.414, 0.03);
    ball(seed, gold, 0.03 * (i % 3 - 1), 0.275, 0.388, 0.013);
    ball(seed, gold, -0.02 * (i % 2), 0.33, 0.292, 0.012);
    ball(panel, gold, 0, 0.1, 0.368, 0.013);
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
    eyelid(eye, '#bd7453', 0, 0.01, -0.006, 0.084, 0.099);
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
  tailored(head);
  return head;
}

const legLength = 0.25;
const hipHeight = 0.6;
const ankleHeight = 0.1;

function legs(root: Group) {
  return sides.map(side => {
    const hip = group(root, side * 0.137, hipHeight, -side * 0.035);
    hip.rotation.y = side * 0.16;
    const thigh = group(hip);
    thigh.name = side < 0 ? 'left-leg' : 'right-leg';
    ball(thigh, midnight, 0, 0.416 - hipHeight, 0, 0.125, 0.251, 0.137);
    tailored(thigh);
    const shin = group(thigh, 0, -legLength);
    const kneeHeight = hipHeight - legLength;
    disc(shin, '#73322a', 0, 0.21 - kneeHeight, 0, 0.115, 0.229);
    for (const y of [0.192, 0.318]) disc(shin, leather, 0, y - kneeHeight, 0, 0.128, 0.053);
    box(shin, gold, 0, 0.193 - kneeHeight, 0.126, 0.067, 0.05, 0.013);
    box(shin, leather, 0, 0.193 - kneeHeight, 0.134, 0.043, 0.032, 0.009);
    for (const s of sides)
      beam(shin, '#c48c54', v(s * 0.074, 0.18 - kneeHeight, 0.098),
        v(s * 0.074, 0.29 - kneeHeight, 0.098), 0.003);
    tailored(shin);
    const foot = group(shin, 0, -legLength);
    foot.name = side < 0 ? 'left-boot' : 'right-boot';
    disc(foot, '#532735', 0, 0.034 - ankleHeight, 0.042, 0.119, 0.068).scale.z = 0.191;
    ball(foot, '#73322a', 0, 0.098 - ankleHeight, 0.077, 0.118, 0.092, 0.161);
    tailored(foot);
    return { side, hip, thigh, shin, foot };
  });
}

function outfit(body: Group) {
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
    if (i % 2 === 0)
      beam(stitch, sky, v(0, 0.495, 0.375), v(0, 0.705, 0.327), 0.006);
  }
  for (const s of sides) {
    beam(coat, gold, v(s * 0.031, 0.47, 0.379), v(0, 0.814, 0.298), 0.01);
    for (let i = 0; i < 3; i++) ball(coat, gold, s * 0.066, 0.864 + i * 0.077, 0.298 + i * 0.006, 0.02);
  }
  lathe(coat, leather, [[0.325, 0.738], [0.305, 0.826]]);
  box(coat, gold, 0, 0.782, 0.32, 0.115, 0.087, 0.031);
  box(coat, '#5d2d30', 0, 0.782, 0.339, 0.08, 0.054, 0.017);
  const sprig = group(coat);
  sprig.rotation.y = Math.PI + 0.42;
  beam(sprig, gold, v(-0.04, 0.55, 0.352), v(0.05, 0.69, 0.328), 0.008);
  for (const [x, y, z, size] of [[0.05, 0.69, 0.33, 0.042], [-0.02, 0.6, 0.348, 0.03], [0.04, 0.6, 0.344, 0.026], [0.005, 0.66, 0.338, 0.022]] as const)
    spark(sprig, x, y, z, size);
  const mantle = group(coat, 0, 1.165, -0.03);
  mantle.name = 'mantle';
  mantle.rotation.x = -0.22;
  mantle.scale.z = 0.92;
  lathe(mantle, navy, [[0.215, 0.035], [0.315, 0.004], [0.39, -0.05], [0.435, -0.125], [0.455, -0.205],
    [0.466, -0.29], [0.44, -0.294], [0.41, -0.2]]);
  lathe(mantle, gold, [[0.464, -0.272], [0.474, -0.288], [0.468, -0.303], [0.44, -0.299]]);
  for (let i = 0; i < 14; i++) {
    const dot = group(mantle);
    dot.rotation.y = (i + 0.5) * tau / 14;
    spark(dot, 0, -0.235, 0.464, 0.028);
    ball(dot, gold, 0.075, -0.15 - 0.035 * (i % 2), 0.448, 0.011);
    if (i % 2) beam(dot, midnight, v(-0.09, -0.07, 0.418), v(-0.1, -0.268, 0.464), 0.009);
  }
  const bag = group(body, 0.215, 0.665, -0.246);
  bag.name = 'dispatch-bag';
  bag.rotation.set(0.1, -0.5, 0.1);
  box(bag, '#6a3028', 0, 0, 0, 0.372, 0.29, 0.14);
  box(bag, '#7c3a26', 0, -0.01, -0.04, 0.36, 0.268, 0.1);
  box(bag, leather, 0, 0.048, -0.082, 0.392, 0.21, 0.028);
  for (const s of sides) ball(bag, leather, s * 0.15, -0.054, -0.082, 0.046, 0.046, 0.014);
  box(bag, leather, 0, -0.054, -0.082, 0.3, 0.092, 0.014);
  box(bag, '#d58a45', 0, 0.148, -0.087, 0.394, 0.014, 0.02);
  box(bag, '#5b2a22', 0, -0.065, -0.098, 0.05, 0.12, 0.012);
  box(bag, gold, 0, -0.07, -0.108, 0.07, 0.058, 0.014);
  box(bag, '#5b2a22', 0, -0.07, -0.116, 0.03, 0.024, 0.006);
  disc(bag, ivory, 0, 0.192, -0.012, 0.052, 0.4).rotation.z = Math.PI / 2;
  for (const s of sides) disc(bag, leather, s * 0.12, 0.192, -0.012, 0.056, 0.04).rotation.z = Math.PI / 2;
  const strap = [v(0.36, 0.76, -0.11), v(0.2, 0.83, -0.355), v(-0.02, 0.97, -0.345),
    v(-0.19, 1.08, -0.27), v(-0.255, 1.19, -0.08), v(-0.25, 1.19, 0.12), v(-0.15, 1.08, 0.345),
    v(0, 0.985, 0.375), v(0.16, 0.88, 0.25), v(0.33, 0.76, 0.14), v(0.36, 0.76, -0.11)];
  for (let i = 1; i < strap.length; i++) {
    beam(body, '#6e3324', strap[i - 1]!, strap[i]!, 0.019);
    ball(body, '#6e3324', strap[i]!.x, strap[i]!.y, strap[i]!.z, 0.019);
  }
  box(body, gold, -0.1, 1.02, -0.31, 0.06, 0.05, 0.02).rotation.z = -0.6;
  const collar = group(body, 0, 1.103);
  collar.name = 'scarf';
  ball(collar, teal, 0, -0.018, 0, 0.372, 0.085, 0.301);
  ball(collar, '#4ac6c0', 0, 0.055, 0, 0.348, 0.076, 0.295);
  ball(collar, teal, -0.183, -0.169, 0.203, 0.069, 0.188, 0.042).rotation.z = -0.362;
  ball(collar, gold, -0.092, -0.032, 0.292, 0.074, 0.075, 0.034);
  ball(collar, midnight, -0.092, -0.032, 0.314, 0.053, 0.052, 0.023);
  spark(collar, -0.092, -0.032, 0.339, 0.039);
  for (let i = -2; i <= 2; i++)
    beam(collar, '#4ac6c0', v(-0.244 + i * 0.015, -0.309, 0.204),
      v(-0.251 + i * 0.015, -0.359, 0.207), 0.006);
}

const up = v(0, 1);

function joint(parent: Group, from: Vector3, to: Vector3, center: number, direction: Vector3) {
  parent.position.lerpVectors(from, to, center);
  parent.quaternion.setFromUnitVectors(up, direction.subVectors(to, from).normalize());
}

function grippingArm(parent: Group, side: number) {
  const root = group(parent);
  const shoulder = v(side * 0.274, 1.031, 0.012);
  const elbow = v();
  const direction = v();
  const sleeve = group(root);
  ball(sleeve, sky, 0, 0, 0, 0.118, 0.232, 0.121);
  tailored(sleeve);
  const arm = group(root);
  ball(arm, ivory, 0, 0, 0, 0.097, 0.192, 0.097);
  disc(arm, midnight, 0, 0.12, 0, 0.088, 0.079);
  disc(arm, gold, 0, 0.143, 0, 0.09, 0.017);
  tailored(arm);
  const hand = group(root);
  hand.name = side < 0 ? 'left-grip' : 'right-grip';
  ball(hand, leather, 0, 0, 0, 0.081, 0.087, 0.095);
  ball(hand, '#c4703b', -side * 0.054, 0.028, 0.049, 0.039, 0.051, 0.052);
  tailored(hand);
  function grip(target: Vector3) {
    elbow.set(side * 0.432, target.y - 0.22, target.z * 0.46);
    elbow.y = Math.min(elbow.y, 0.88);
    joint(sleeve, shoulder, elbow, 0.5, direction);
    joint(arm, elbow, target, 0.57, direction);
    arm.scale.y = elbow.distanceTo(target) / 0.34;
    hand.position.copy(target);
  }
  grip(side < 0 ? leftWritingGrip : rightWritingGrip);
  return { root, grip };
}

function writingSleeve(parent: Group, side: number) {
  const shoulder = v(side * 0.274, 1.031, 0.012);
  const elbow = v(side * 0.435, 0.814, 0.204);
  const hand = side < 0 ? leftWritingGrip : rightWritingGrip;
  const sleeve = group(parent);
  const direction = v();
  joint(sleeve, shoulder, elbow, 0.5, direction);
  ball(sleeve, sky, 0, 0, 0, 0.118, 0.232, 0.121);
  const arm = group(parent);
  joint(arm, elbow, hand, 0.4, direction);
  ball(arm, ivory, 0, 0, 0, 0.097, 0.192, 0.097);
  disc(arm, midnight, 0, 0.12, 0, 0.088, 0.079);
  disc(arm, gold, 0, 0.143, 0, 0.09, 0.017);
  ball(parent, leather, hand.x, hand.y, hand.z, 0.081, 0.087, 0.095);
  ball(parent, '#c4703b', hand.x - side * 0.054, hand.y + 0.028, hand.z + 0.049, 0.039, 0.051, 0.052);
}

function restingSleeve(parent: Group, side: number) {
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
  tailored(arm);
  return arm;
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
  tailored(parent);
  const page = pages[1]!;
  const pen = group(page);
  pen.name = 'quill';
  const shaft = v(0.249, 0.113, 0.24);
  beam(pen, ink, v(), shaft, 0.019);
  beam(pen, gold, v(0.073, 0.033, 0.07), v(0.118, 0.053, 0.113), 0.022);
  const plumeTip = group(pen, 0.227, 0.103, 0.219);
  plumeTip.rotation.set(0.24, 0, -0.625);
  plume(plumeTip, ['#f08027', '#ffcf53'], 0.478);
  tailored(pen);
  book.updateMatrix();
  page.updateMatrix();
  const hand = rightWritingGrip.clone().applyMatrix4(book.matrix.clone().multiply(page.matrix).invert());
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
  const limbs = legs(root);
  const torso = group(root);
  const body = group(torso);
  outfit(body);
  tailored(body);
  const head = portrait(torso);
  const writing = group(torso);
  for (const side of sides) writingSleeve(writing, side);
  const write = journal(writing);
  const arms = sides.map(side => ({ side, rest: restingSleeve(torso, side), carry: grippingArm(torso, side) }));
  const props = operatorProps(torso);
  let active: OperatorAction | undefined;
  let held: Group | undefined;

  function action(kind: OperatorAction, time = 0) {
    if (kind !== active) {
      active = kind;
      if (held) held.visible = false;
      writing.visible = kind === 'composing';
      const next = kind === 'focused' || kind === 'composing' ? undefined : props[kind];
      held = next?.prop;
      if (next) next.prop.visible = true;
      const [pitch, yaw] = next?.gaze ?? [-0.17, 0];
      head.rotation.set(pitch, yaw, 0);
      for (const { side, rest, carry } of arms) {
        const target = side < 0 ? next?.left : next?.right;
        rest.visible = !writing.visible && !target;
        carry.root.visible = !!target;
        if (target) carry.grip(target);
      }
    }
    if (kind === 'composing') {
      head.rotation.x = 0.023 + 0.035 * Math.sin(time * 5);
      write(time);
    }
  }

  function pose(composing: boolean, time = 0) {
    action(composing ? 'composing' : 'focused', time);
  }

  function step(phase: number) {
    const stride = Math.sin(phase);
    const swing = phase === 0 ? 0 : Math.cos(phase);
    torso.position.y = -0.046 * stride * stride;
    torso.rotation.y = -0.095 * stride;
    torso.rotation.z = 0.025 * swing;
    for (const { side, hip, thigh, shin, foot } of limbs) {
      const lift = Math.max(0, side * swing) ** 2;
      const reach = side * stride * 0.206;
      hip.position.y = hipHeight + torso.position.y;
      const drop = hip.position.y - ankleHeight - 0.108 * lift;
      const bend = Math.acos(Math.min(1, Math.hypot(drop, reach) / (2 * legLength)));
      thigh.rotation.x = -Math.atan2(reach, drop) - bend;
      shin.rotation.x = 2 * bend;
      foot.rotation.x = 0.25 * lift * (1 - side * stride) - thigh.rotation.x - shin.rotation.x;
    }
    for (const { side, rest } of arms) rest.rotation.x = -0.08 + side * stride * 0.48;
  }

  pose(false);
  return { root, writing, pose, action, step };
}
