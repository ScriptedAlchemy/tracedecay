import type { Group, Object3D, Vector3 } from 'three';
import { batch, beam, box, disc, group, lathe, tau, v } from './models.ts';
import { characterBall as ball, buckle, clothPanel, expressiveEye, eyelid, feather, finishCharacter, satchel, sprig, stitches, strap } from './characterParts.ts';
import { finishSurface } from './surfaces.ts';
import { operatorProps } from './operatorProps.ts';

export type OperatorAction = 'focused' | 'composing' | 'sent' | 'subagent' | 'pr' | 'issue' | 'file' | 'diff'
  | 'terminal' | 'preview' | 'history' | 'request' | 'approved' | 'repository' | 'plan' | 'device';

const blue = '#414969', midnight = '#282e49', navy = '#363e66', sky = '#e1d0b1', teal = '#476d69';
const gold = '#d8b266', brass = '#a98349', ivory = '#f4e7ce', leather = '#945d3b';
const skin = '#ebba91', hair = '#653f2b', ink = '#321d31';
const sides = [-1, 1];
const leftWritingGrip = v(-0.357, 0.749, 0.558);
const rightWritingGrip = v(0.313, 1.057, 0.473);

function tailored(part: Object3D) {
  finishCharacter(part, [blue, midnight, navy, sky, teal, ivory, '#4ac6c0'], [gold, brass]);
  finishSurface(part, 'leather', mesh => [leather, '#73322a', '#532735', '#6e3324'].includes(mesh.userData.tint));
  batch(part);
}

function spark(parent: Group, x: number, y: number, z: number, size: number) {
  ball(parent, gold, x, y, z, size * 0.29, size, 0.006);
  ball(parent, gold, x, y, z, size * 0.8, size * 0.28, 0.006);
}

function plume(parent: Group, colours: readonly [string, string], length: number) {
  const vane = feather(parent, colours[0], 0, length * 0.52, 0, length * 0.24, length, length * 0.12);
  vane.rotation.z = -0.06;
  beam(parent, ivory, v(0, length * 0.04, 0.018), v(length * 0.035, length * 0.94, length * 0.033), length * 0.013);
  for (let i = 0; i < 7; i++) for (const side of sides) {
    const y = length * (0.2 + i * 0.09), spread = length * 0.105 * Math.sin((i + 1) * Math.PI / 9);
    beam(parent, colours[1], v(0, y, length * 0.032), v(side * spread, y + length * 0.09, length * 0.03), length * 0.006);
  }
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
  feather.scale.y = 0.82;
  plume(feather, ['#1eafc4', '#7cf6e2'], 0.68);
  ball(pin, gold, 0, 0, 0, 0.073, 0.08, 0.032);
  ball(pin, teal, 0, 0, 0.023, 0.052, 0.058, 0.025);
  spark(pin, 0, 0, 0.049, 0.038);
}

function portrait(root: Group) {
  const head = group(root, 0, 1.438, 0.018);
  head.name = 'head';
  const locks = group(head); locks.name = 'hair';
  ball(locks, hair, 0, 0.008, -0.039, 0.334, 0.324, 0.321);
  ball(head, skin, 0, -0.025, 0.071, 0.282, 0.278, 0.264);
  ball(head, skin, 0, -0.173, 0.13, 0.187, 0.125, 0.174);
  for (let i = -5; i <= 5; i++) {
    const a = i * 0.33, lock = feather(locks, i % 2 ? '#855333' : hair,
      0.283 * Math.sin(a), -0.103 - 0.019 * (i % 2), -0.035 - 0.259 * Math.cos(a), 0.155, 0.29, 0.16);
    lock.rotation.set(-0.18, -a, Math.PI - a * 0.23);
  }
  for (let i = -3; i <= 3; i++) {
    const lock = feather(locks, i % 2 ? '#81502f' : hair, 0.078 * i, 0.13 + 0.012 * Math.sin(i),
      0.267 - 0.017 * i * i, 0.115, 0.224, 0.085);
    lock.rotation.set(-0.28, -i * 0.15, 2.64 - i * 0.08);
    feather(locks, '#986341', 0.078 * i + 0.018, 0.154, 0.289 - 0.017 * i * i, 0.018, 0.13, 0.011).rotation.z = 2.64;
  }
  finishSurface(locks, 'fur');
  for (const side of sides) {
    ball(head, skin, side * 0.277, -0.068, 0.061, 0.064, 0.084, 0.051);
    ball(head, '#c78d6b', side * 0.304, -0.067, 0.09, 0.026, 0.047, 0.015);
    feather(head, hair, side * 0.264, -0.005, 0.141, 0.065, 0.22, 0.066).rotation.z = Math.PI - side * 0.22;
    const eye = group(head, side * 0.11, -0.019, 0.315); eye.rotation.y = side * 0.25;
    expressiveEye(eye, 0, 0, 0, 0.041, '#886641');
    eyelid(eye, '#b9805d', 0, 0.015, 0.003, 0.105, 0.11);
    feather(eye, hair, 0, 0.083, -0.008, 0.023, 0.101, 0.017).rotation.z = side * 1.43;
    ball(eye, '#db9e7d', side * 0.061, -0.067, -0.024, 0.047, 0.023, 0.009);
    beam(head, '#975c48', v(0, -0.15, 0.305), v(side * 0.037, -0.139, 0.301), 0.005);
    for (let i = 0; i < 3; i++) ball(head, '#b98b66', side * (0.145 + i * 0.018), -0.089 + (i % 2) * 0.013,
      0.274 - i * 0.007, 0.0035);
  }
  ball(head, '#dfa984', 0, -0.068, 0.328, 0.031, 0.04, 0.037);
  ball(head, '#f4cba1', -0.007, -0.058, 0.355, 0.013, 0.014, 0.007);
  cap(head); tailored(head); return head;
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
    buckle(shin, gold, 0, 0.193 - kneeHeight, 0.126, 0.073, 0.053);
    for (let i = 0; i < 3; i++) for (const edge of sides) {
      const y = 0.23 + i * 0.03 - kneeHeight;
      ball(shin, brass, edge * 0.045, y, 0.108, 0.007);
      beam(shin, '#c5a174', v(edge * 0.046, y, 0.116), v(-edge * 0.046, y + 0.021, 0.117), 0.004);
    }
    for (const s of sides)
      beam(shin, '#c48c54', v(s * 0.074, 0.18 - kneeHeight, 0.098),
        v(s * 0.074, 0.29 - kneeHeight, 0.098), 0.003);
    tailored(shin);
    const foot = group(shin, 0, -legLength);
    foot.name = side < 0 ? 'left-boot' : 'right-boot';
    disc(foot, '#532735', 0, 0.034 - ankleHeight, 0.042, 0.119, 0.068).scale.z = 0.191;
    ball(foot, '#73322a', 0, 0.098 - ankleHeight, 0.077, 0.118, 0.092, 0.161);
    for (const edge of sides) stitches(foot, '#c5a174', v(edge * 0.08, 0.055 - ankleHeight, 0.205),
      v(edge * 0.1, 0.07 - ankleHeight, 0.055), 7, 0.003);
    tailored(foot);
    return { side, hip, thigh, shin, foot, support: 0 };
  });
}

function outfit(body: Group) {
  const shirt = group(body); shirt.name = 'shirt';
  const torso = lathe(shirt, ivory, [[0.29, 0.57], [0.29, 0.83], [0.306, 1.04], [0.23, 1.153], [0.15, 1.19]]);
  torso.scale.z = 0.77;
  for (const side of sides) {
    const collar = feather(shirt, ivory, side * 0.092, 1.13, 0.212, 0.15, 0.22, 0.06);
    collar.rotation.z = side * 0.51;
    for (let i = 0; i < 3; i++) beam(shirt, '#d3c2a0', v(side * (0.05 + i * 0.055), 0.85, 0.237),
      v(side * (0.06 + i * 0.055), 1.05, 0.232), 0.004);
  }
  const coat = group(body); coat.name = 'coat';
  for (const side of sides) {
    const panel = clothPanel(coat, blue, side * 0.16, 0.836, 0.217, 0.23, 0.49, 0.48);
    panel.rotation.y = side * 0.37;
    feather(coat, midnight, side * 0.105, 1.048, 0.229, 0.12, 0.25, 0.04).rotation.z = -side * 0.24;
    stitches(coat, '#9099ad', v(side * 0.064, 0.624, 0.279), v(side * 0.064, 0.98, 0.279), 10, 0.003);
    for (let i = 0; i < 3; i++) ball(coat, gold, side * 0.055, 0.86 + i * 0.07, 0.274, 0.015);
  }
  const cape = group(body); cape.name = 'cape';
  for (const side of sides) {
    const panel = clothPanel(cape, navy, side * 0.207, 0.775, -0.276, 0.51, 0.89, 0.37);
    panel.rotation.set(0.04, Math.PI + side * 0.23, -side * 0.095);
    const shoulder = clothPanel(cape, navy, side * 0.258, 1.059, -0.02, 0.38, 0.34, 0.26);
    shoulder.rotation.set(-0.18, side * 0.84, -side * 0.19);
    const edge = group(cape, side * 0.266, 0.465, -0.395);
    edge.rotation.y = Math.PI + side * 0.23;
    sprig(edge, gold, 0, 0, 0, 0.17).rotation.z = side * 0.27;
    stitches(edge, '#c6a869', v(-0.15, -0.07), v(0.15, -0.07), 12, 0.0038);
    strap(cape, gold, v(side * 0.429, 0.35, -0.258), v(side * 0.328, 1.1, -0.195), 0.014);
    sprig(cape, gold, side * 0.295, 0.965, 0.148, 0.135).rotation.z = -side * 0.21;
  }
  const emblem = group(cape, 0, 0.755, -0.407); emblem.rotation.y = Math.PI;
  const stars = [v(-0.13, -0.08), v(-0.07, 0.09), v(0.035, 0.04), v(0.14, 0.2)];
  for (let i = 0; i < stars.length; i++) {
    const p = stars[i]!; spark(emblem, p.x, p.y, p.z, i === 1 ? 0.037 : 0.018);
    if (i) beam(emblem, brass, stars[i - 1]!, p, 0.0035);
  }
  // A rolled collar overlaps the cape's shoulders and closes with a brooch.
  const collar = group(body, 0, 1.151, -0.012); collar.name = 'scarf';
  ball(collar, midnight, 0, 0.008, -0.022, 0.283, 0.081, 0.225);
  ball(collar, navy, 0, 0.035, -0.03, 0.273, 0.065, 0.213);
  ball(collar, gold, -0.092, -0.032, 0.216, 0.049, 0.048, 0.025);
  ball(collar, teal, -0.092, -0.032, 0.235, 0.034, 0.034, 0.018);
  sprig(collar, gold, -0.092, -0.03, 0.254, 0.052);
  const belt = group(body);
  lathe(belt, leather, [[0.302, 0.724], [0.308, 0.756], [0.306, 0.8], [0.298, 0.806]]).scale.z = 0.84;
  buckle(belt, gold, 0, 0.766, 0.268, 0.108, 0.077);
  for (const side of sides) box(belt, '#6e432e', side * 0.21, 0.766, 0.195, 0.034, 0.1, 0.031).rotation.y = side * 0.37;
  finishSurface(belt, 'leather');
  const bag = satchel(body, 0.35, 0.28, 0.135, leather, gold);
  bag.name = 'dispatch-bag'; bag.position.set(0.295, 0.61, -0.105); bag.rotation.set(0.06, 0.8, 0.1);
  disc(bag, ivory, 0, 0.181, -0.01, 0.041, 0.4).rotation.z = Math.PI / 2;
  for (const side of sides) disc(bag, '#6e432e', side * 0.12, 0.181, -0.01, 0.045, 0.035).rotation.z = Math.PI / 2;
  const straps = group(body);
  strap(straps, '#6e3324', v(-0.22, 1.12, 0.143), v(0.29, 0.66, 0.254), 0.056, '#ba9363');
  strap(straps, '#6e3324', v(-0.22, 1.12, -0.208), v(0.29, 0.66, -0.312), 0.056, '#ba9363');
  buckle(straps, gold, -0.075, 0.98, 0.213, 0.065, 0.05).rotation.z = -0.7;
  finishSurface(straps, 'leather');
  finishCharacter(body, [blue, navy, midnight, ivory], [gold, brass]);
  batch(cape);
}

const up = v(0, 1);

function joint(parent: Group, from: Vector3, to: Vector3, center: number, direction: Vector3) {
  parent.position.lerpVectors(from, to, center);
  parent.quaternion.setFromUnitVectors(up, direction.subVectors(to, from).normalize());
}

function glove(parent: Group, side: number) {
  ball(parent, leather, 0, 0, 0, 0.077, 0.084, 0.084);
  for (let i = 0; i < 4; i++) {
    const x = (i - 1.5) * 0.031;
    ball(parent, '#ac7650', x, -0.035, 0.055, 0.018, 0.055 - Math.abs(i - 1.5) * 0.006, 0.038);
    beam(parent, '#d1a876', v(x, -0.012, 0.086), v(x, 0.023, 0.072), 0.0025);
  }
  ball(parent, '#ac7650', -side * 0.062, 0.024, 0.038, 0.032, 0.048, 0.035);
  stitches(parent, '#c6a173', v(-0.061, 0.052, 0.051), v(0.061, 0.052, 0.051), 7, 0.0027);
  finishSurface(parent, 'leather');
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
  glove(hand, side);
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
  glove(group(parent, hand.x, hand.y, hand.z), side);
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
  glove(group(cuff, 0, -0.261, 0), side);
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
  const cape = body.getObjectByName('cape')!;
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

  // Sample the sole perimeter in world space so either boot can be on a
  // higher tread, even at rest or walking backwards. Keep feet level on steps.
  const sole = v();
  function step(phase: number, floor?: (x: number, z: number) => number) {
    const stride = Math.sin(phase);
    const swing = phase === 0 ? 0 : Math.cos(phase);
    let base = 0;
    if (floor) {
      root.updateWorldMatrix(true, false);
      base = Infinity;
      for (const limb of limbs) {
        const { hip, side } = limb;
        const reach = side * stride * 0.206;
        const cos = Math.cos(hip.rotation.y), sin = Math.sin(hip.rotation.y);
        let top = -Infinity;
        for (let i = 0; i < 16; i++) {
          const angle = i * tau / 16;
          const x = Math.sin(angle) * 0.125;
          const z = reach + 0.043 + Math.cos(angle) * 0.2;
          sole.set(hip.position.x + x * cos + z * sin, 0, hip.position.z - x * sin + z * cos)
            .applyMatrix4(root.matrixWorld);
          top = Math.max(top, (floor(sole.x, sole.z) - sole.y) / root.scale.y);
        }
        limb.support = top;
        base = Math.min(base, top);
      }
    }
    torso.position.y = base - 0.046 * stride * stride;
    torso.rotation.y = -0.095 * stride;
    torso.rotation.z = 0.025 * swing;
    cape.rotation.x = -0.055 * Math.abs(stride);
    cape.rotation.y = 0.035 * stride;
    for (const { side, hip, thigh, shin, foot, support } of limbs) {
      const lift = Math.max(0, side * swing) ** 2;
      const reach = side * stride * 0.206;
      hip.position.y = hipHeight + torso.position.y;
      const drop = hip.position.y - ankleHeight - (floor ? support : 0) - 0.108 * lift;
      const bend = Math.acos(Math.min(1, Math.hypot(drop, reach) / (2 * legLength)));
      thigh.rotation.x = -Math.atan2(reach, drop) - bend;
      shin.rotation.x = 2 * bend;
      foot.rotation.x = (floor ? 0 : 0.25 * lift * (1 - side * stride)) - thigh.rotation.x - shin.rotation.x;
    }
    for (const { side, rest } of arms) rest.rotation.x = -0.08 + side * stride * 0.48;
  }

  pose(false);
  return { root, writing, pose, action, step };
}
