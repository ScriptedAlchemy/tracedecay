import type * as T from 'three';
import { batch, beam, box, disc, group, lathe, point, tau, v } from './models.ts';
import { characterBall as ball, eyelid, finishCharacter } from './characterParts.ts';

const navy = '#303567', shade = '#212144', blue = '#404885';
const gold = '#efb54d', brass = '#ba712b', cream = '#fff0cf';
const boot = '#6b3828', sole = '#44252a', leather = '#a9562d';
const skin = '#ffc198', hair = '#653320', ink = '#321e2b';
const sides = [-1, 1];

function tailored(part: T.Object3D) {
  finishCharacter(part, [navy, shade, blue, cream, '#406059', '#7d995b', '#abc197', '#dfaa68', '#f7ead2', '#5f8a4f'], [gold, brass]);
  batch(part);
}

function eyes(head: T.Group, x: number, y: number, z: number, size: number) {
  for (const side of sides) {
    const eye = group(head, side * x, y, z);
    eye.rotation.y = side * 0.32;
    eyelid(eye, '#a96643', 0, size * 0.25, -size * 0.14, size * 2.35, size * 2.65);
    ball(eye, ink, 0, 0, 0, size, size * 1.35, size * 0.65);
    ball(eye, '!#fff9df', -size * 0.24, size * 0.54, size * 0.58, size * 0.29);
    ball(eye, '#a35936', size * 0.13, -size * 0.76, size * 0.5, size * 0.44, size * 0.22, size * 0.15);
  }
}

function star(parent: T.Group, x: number, y: number, z: number, r: number) {
  ball(parent, gold, x, y, z, r * 0.33, r, 0.003);
  ball(parent, gold, x, y, z, r * 0.82, r * 0.29, 0.003);
}

function travellerHead(body: T.Group) {
  ball(body, hair, 0, 0.793, -0.019, 0.153, 0.134, 0.146);
  ball(body, skin, 0, 0.769, 0.033, 0.135, 0.109, 0.121);
  eyes(body, 0.054, 0.767, 0.143, 0.015);
  ball(body, '#ed9573', 0, 0.741, 0.151, 0.011, 0.008, 0.009);
  for (const s of sides) {
    ball(body, skin, s * 0.132, 0.737, 0.027, 0.027, 0.036, 0.023);
    ball(body, hair, s * 0.125, 0.776, 0.074, 0.021, 0.057, 0.031).rotation.z = -s * 0.18;
    ball(body, '#ee8b6f', s * 0.08, 0.741, 0.125, 0.02, 0.009, 0.008).rotation.y = s * 0.55;
    beam(body, hair, v(0, 0.714, 0.138), v(s * 0.016, 0.719, 0.136), 0.003);
  }
  for (let i = -4; i <= 4; i++) {
    const a = i * 0.34;
    ball(body, i % 2 ? '#803f24' : '#70351f', 0.119 * Math.sin(a), 0.74 + 0.008 * (i % 3),
      -0.022 - 0.112 * Math.cos(a), 0.038, 0.063, 0.033).rotation.z = -a * 0.34;
  }
  for (let i = -2; i <= 2; i++)
    ball(body, hair, i * 0.044, 0.823, 0.111 - 0.01 * i * i, 0.035, 0.03, 0.023).rotation.z = -0.54;

  const cap = group(body, 0, 0.78885, -0.006);
  cap.name = 'cap';
  cap.rotation.set(-0.14, 0, 0.16);
  lathe(cap, navy, [
    [0, 0], [0.15, 0], [0.172, 0.01], [0.175, 0.026], [0.158, 0.05],
    [0.17, 0.075], [0.159, 0.12], [0.13, 0.158], [0.09, 0.184], [0.042, 0.198], [0, 0.2],
  ]);
  lathe(cap, gold, [[0.16, 0.041], [0.165, 0.046], [0.165, 0.057], [0.16, 0.058]]);
  ball(cap, gold, 0, 0.202, 0, 0.018, 0.014, 0.018);
  for (let i = 0; i < 12; i++) {
    const panel = group(cap);
    panel.rotation.y = (i * tau) / 12;
    if (i % 2) {
      star(panel, 0, 0.096, 0.166, 0.012);
      ball(panel, gold, 0.028, 0.122, 0.155, 0.004);
    } else {
      beam(panel, blue, v(0, 0.2, 0.012), v(0, 0.184, 0.09), 0.002);
      beam(panel, blue, v(0, 0.184, 0.09), v(0, 0.158, 0.13), 0.002);
      beam(panel, blue, v(0, 0.158, 0.13), v(0, 0.12, 0.159), 0.002);
      box(panel, gold, 0, 0.118, 0.16, 0.009, 0.009, 0.004).rotation.z = Math.PI / 4;
    }
  }
}

function cloak(body: T.Group) {
  const cape = group(body, 0, 0, -0.017);
  cape.name = 'cape';
  cape.scale.z = 0.81;
  lathe(cape, navy, [
    [0, 0.287], [0.187, 0.287], [0.193, 0.292], [0.162, 0.395],
    [0.135, 0.53], [0.155, 0.604], [0.067, 0.672], [0, 0.672],
  ]);
  lathe(cape, gold, [[0.194, 0.293], [0.191, 0.304]]);
  for (let i = 0; i < 14; i++) {
    const hem = group(cape);
    hem.rotation.y = (i * tau) / 14;
    star(hem, 0, 0.329, 0.183, 0.011);
    ball(hem, brass, 0.024, 0.318, 0.185, 0.004);
    if (i % 2 === 0)
      beam(hem, blue, v(0, 0.311, 0.186), v(0, 0.562, 0.141), 0.0035);
  }
  for (const s of sides) {
    const strap = group(body, 0, 0.541, s * 0.116 - 0.017);
    strap.rotation.set(-s * 0.13, 0, 0.666);
    box(strap, boot, 0, 0, 0, 0.036, 0.269, 0.014);
    box(strap, leather, 0, 0, s * 0.008, 0.027, 0.267, 0.004);
    box(strap, gold, 0, 0.044, s * 0.011, 0.04, 0.015, 0.007);
  }
  for (const z of [-0.08, 0.052])
    box(body, leather, 0.117, 0.435, z, 0.034, 0.022, 0.153).rotation.y = -Math.sign(z) * 0.44;
  const stars = group(cape, -0.089, 0.443, -0.129);
  stars.name = 'stars';
  stars.rotation.set(0.19, 0.56, 0);
  star(stars, 0, 0, 0, 0.025);
  for (const s of sides) {
    const y = s * 0.02 + 0.018;
    beam(stars, brass, v(0, 0, 0), v(s * 0.04, y, 0.002), 0.003);
    star(stars, s * 0.04, y, 0.002, 0.012);
  }
  ball(body, shade, 0, 0.625, -0.013, 0.171, 0.034, 0.131);
  ball(body, blue, 0, 0.639, -0.013, 0.17, 0.038, 0.134);
  for (const s of sides) {
    ball(body, gold, 0, 0.626, s * 0.132 - 0.013, 0.028, 0.029, 0.012);
    ball(body, '#278585', 0, 0.626, s * 0.143 - 0.013, 0.018, 0.018, 0.009);
  }
  const bag = group(body, 0.105, 0.448, -0.159);
  bag.name = 'satchel';
  bag.rotation.set(0.18, -0.38, 0.1);
  box(bag, boot, 0, 0, 0, 0.19, 0.143, 0.075);
  box(bag, leather, 0, 0.004, -0.01, 0.204, 0.124, 0.069);
  box(bag, '#c27237', 0, 0.032, -0.046, 0.201, 0.079, 0.019);
  beam(bag, '#d68a45', v(-0.099, 0.069, -0.046), v(0.099, 0.069, -0.046), 0.012);
  for (const s of sides) {
    box(bag, boot, s * 0.083, 0, -0.057, 0.013, 0.13, 0.008);
    ball(bag, gold, s * 0.083, 0.043, -0.063, 0.006);
  }
  box(bag, boot, 0, 0, -0.057, 0.03, 0.088, 0.012);
  box(bag, gold, 0, 0.008, -0.067, 0.04, 0.033, 0.009);
  box(bag, boot, 0, 0.008, -0.073, 0.022, 0.017, 0.006);
  ball(bag, gold, 0, -0.024, -0.068, 0.006);
  for (let i = -3; i <= 3; i++)
    for (const y of [-0.048, 0.064]) ball(bag, '#dfb375', i * 0.025, y, -0.061, 0.0025);
}

function shoe(foot: T.Group) {
  disc(foot, sole, 0, 0.01, 0.024, 0.047, 0.02).scale.z = 0.081;
  ball(foot, boot, 0, 0.035, 0.031, 0.05, 0.034, 0.079);
  ball(foot, boot, 0, 0.043, 0, 0.046, 0.041, 0.047);
}

export function springTraveller(parent: T.Group) {
  const actor = group(parent);
  actor.name = 'actor';
  const body = group(actor);
  body.name = 'body';
  cloak(body);
  travellerHead(body);
  tailored(body);
  const legSegment = 0.133;
  const limbs = sides.map((side) => {
    const arm = group(body, side * 0.14, 0.585);
    arm.name = 'arm';
    ball(arm, cream, side * 0.03, -0.059, 0, 0.051, 0.108, 0.054).rotation.z = side * 0.4;
    ball(arm, '#eec787', side * 0.072, -0.145, 0, 0.044, 0.023, 0.048).rotation.z = side * 0.36;
    ball(arm, boot, side * 0.079, -0.16, 0, 0.038, 0.021, 0.04).rotation.z = side * 0.36;
    ball(arm, skin, side * 0.087, -0.193, 0, 0.032, 0.045, 0.034);
    ball(arm, skin, side * 0.072, -0.185, 0.027, 0.016, 0.022, 0.019);
    tailored(arm);

    const thigh = group(actor, side * 0.059);
    thigh.name = 'thigh';
    ball(thigh, '#804127', 0, -0.066, 0, 0.069, 0.099, 0.071);
    ball(thigh, boot, 0, -0.127, 0, 0.059, 0.029, 0.062);
    tailored(thigh);
    const shin = group(thigh, 0, -legSegment);
    shin.name = 'shin';
    disc(shin, cream, 0, -0.043, 0, 0.04, 0.086);
    disc(shin, '#dfaa68', 0, -0.04, 0, 0.041, 0.01);
    disc(shin, boot, 0, -0.112, 0, 0.045, 0.069);
    disc(shin, leather, 0, -0.079, 0, 0.051, 0.023);
    tailored(shin);
    const foot = group(actor, side * 0.059);
    foot.name = 'foot';
    shoe(foot);
    tailored(foot);
    return { side, arm, thigh, shin, foot };
  });
  function step(phase: number) {
    const stride = Math.sin(phase);
    const swing = phase === 0 ? 0 : Math.cos(phase);
    body.position.y = -0.017 * stride * stride;
    body.rotation.y = -0.095 * stride;
    body.rotation.z = 0.025 * swing;
    for (const { side, arm, thigh, shin, foot } of limbs) {
      const lift = Math.max(0, side * swing) ** 2;
      arm.rotation.x = side * stride * 0.48;
      foot.position.set(side * 0.059, 0.058 * lift, side * stride * 0.108);
      foot.rotation.x = 0.25 * lift * (1 - side * stride);
      thigh.position.y = 0.308 + body.position.y;
      const drop = thigh.position.y - foot.position.y - 0.05;
      const bend = Math.acos(Math.hypot(drop, foot.position.z) / (2 * legSegment));
      thigh.rotation.x = -Math.atan2(foot.position.z, drop) - bend;
      shin.rotation.x = 2 * bend;
    }
  }
  step(0);
  return { actor, step };
}

const rust = '#e26626', paw = '#873d25', white = '#fff7ed', rose = '#f99591';

function apron(root: T.Group, fox: boolean) {
  const cloth = fox ? '#406059' : '#7d995b';
  const top = fox ? 0.592 : 0.433;
  const waist = fox ? 0.405 : 0.282;
  for (const s of sides) {
    const foot = group(root, s * 0.071);
    foot.name = 'foot';
    shoe(foot);
    disc(foot, boot, 0, 0.075, 0, 0.046, 0.081);
    disc(foot, leather, 0, 0.105, 0, 0.05, 0.022);
    ball(foot, cream, 0, 0.17, 0, 0.056, 0.086, 0.057);
    const strap = group(root, s * 0.074, top - 0.055, 0);
    ball(strap, cloth, 0, -0.012, 0, 0.028, 0.062, 0.113);
    ball(strap, brass, 0, -0.028, 0.11, 0.012);
  }
  ball(root, cream, 0, waist, 0, 0.153, top - waist + 0.028, 0.115);
  const skirt = group(root);
  skirt.scale.z = 0.8;
  const hem = fox ? 0.225 : 0.156;
  lathe(skirt, cloth, [
    [0, hem], [0.18, hem], [0.155, waist], [0.125, waist + 0.048], [0, waist + 0.048],
  ]);
  box(root, cloth, 0, (waist + top) / 2 - 0.035, 0.104, 0.187, top - waist - 0.034, 0.031);
  disc(skirt, boot, 0, waist, 0, 0.162, 0.036);
  box(root, brass, 0, waist, 0.132, 0.049, 0.034, 0.012);
  box(root, cloth, 0, waist - 0.064, 0.132, 0.16, 0.081, 0.017);
  box(root, '#abc197', 0, waist - 0.032, 0.143, 0.161, 0.009, 0.006);
  for (const s of sides) {
    beam(root, '#abc197', v(s * 0.095, waist + 0.018, 0.121),
      v(s * 0.124, hem + 0.024, 0.121), 0.003);
    ball(root, cream, s * 0.049, top - 0.007, 0.092, 0.053, 0.024, 0.025).rotation.z = s * 0.34;
    box(root, boot, s * 0.143, waist - 0.02, -0.003, 0.048, 0.09, 0.075).rotation.z = -s * 0.12;
  }
}

function foxApprentice(root: T.Group) {
  const head = group(root, 0, 0.764, 0.063);
  head.name = 'head';
  head.rotation.x = 0.225;
  ball(head, rust, 0, 0.006, 0, 0.192, 0.153, 0.174);
  ball(head, cream, 0, -0.077, 0.126, 0.101, 0.049, 0.15).rotation.x = 0.09;
  ball(head, rust, 0, -0.048, 0.163, 0.075, 0.046, 0.107).rotation.x = 0.31;
  ball(head, ink, 0, -0.071, 0.264, 0.026, 0.018, 0.02);
  ball(head, '!#ffe2bf', -0.007, -0.062, 0.279, 0.008, 0.004, 0.004);
  ball(root, rust, 0, 0.602, 0.04, 0.071, 0.06, 0.073);
  for (const s of sides) {
    const ear = group(head, s * 0.112, 0.08903, -0.035);
    ear.name = 'ear';
    ear.rotation.set(0, s * 0.38, -s * 0.36, 'ZXY');
    point(ear, '#4f2620', 0, 0.032, 0, 0.107, 0.246).scale.z = 0.071;
    point(ear, '#cd4d1d', 0, 0.009, 0, 0.122, 0.209).scale.z = 0.085;
    const lining = group(ear, 0, 0.055, 0.032);
    lining.rotation.x = -0.29;
    point(lining, '#ffddbf', 0, 0, 0, 0.054, 0.14).scale.z = 0.018;
    point(lining, '#f29b86', 0, -0.018, 0.009, 0.037, 0.104).scale.z = 0.014;

    const cheek = group(head, s * 0.094, -0.065, 0.048);
    cheek.rotation.set(0, s * 0.66, s * 0.32, 'YXZ');
    ball(cheek, cream, 0, 0, 0, 0.15, 0.056, 0.09);
    for (let i = 0; i < 3; i++)
      point(cheek, i === 2 ? cream : rust, s * (0.116 - i * 0.004), 0.048 - i * 0.022, 0.017, 0.036, 0.123)
        .rotation.z = -s * 1.58;
    ball(cheek, '#ee9060', s * 0.014, 0.031, 0.075, 0.019, 0.006, 0.005);
    beam(head, paw, v(s * 0.069, -0.085, 0.232), v(s * 0.091, -0.071, 0.195), 0.003);
    const eye = group(head, s * 0.075, 0.001, 0.158);
    eye.rotation.y = s * 0.4;
    ball(eye, white, 0, 0, 0, 0.029, 0.035, 0.014);
    ball(eye, ink, -s * 0.004, -0.005, 0.009, 0.022, 0.027, 0.012);
    ball(eye, '#aa5736', -s * 0.004, -0.023, 0.016, 0.011, 0.005, 0.003);
    ball(eye, '!#fff9df', -0.007, 0.006, 0.018, 0.006);
    ball(eye, '#a34121', 0, 0.057, -0.008, 0.019, 0.005, 0.005).rotation.z = -s * 0.19;

    box(root, cream, s * 0.031, 0.574, 0.105, 0.052, 0.043, 0.015).rotation.z = s * 0.59;
    ball(root, '#406059', s * 0.091, 0.571, 0, 0.025, 0.052, 0.104).rotation.z = -s * 0.36;
    const arm = group(root, s * 0.135, 0.581, 0.051);
    arm.name = 'arm';
    ball(arm, cream, s * 0.012, 0, 0.011, 0.062, 0.064, 0.099).rotation.x = 0.25;
    beam(arm, '#d99f60', v(s * 0.018, -0.009, 0.062), v(s * 0.018, -0.014, 0.079), 0.057);
    beam(arm, cream, v(s * 0.018, -0.012, 0.073), v(s * 0.018, -0.017, 0.089), 0.056);
    const hand = v(-0.024 - s * 0.013, s < 0 ? -0.02 : -0.014, s < 0 ? 0.206 : 0.18);
    const elbow = v(s * 0.018, -0.015, 0.081);
    const wrist = elbow.clone().lerp(hand, 0.79);
    beam(arm, rust, elbow, wrist, 0.039);
    beam(arm, paw, wrist, hand, 0.038);
    const palm = group(arm, hand.x, hand.y, hand.z);
    palm.rotation.y = -s * 0.37;
    ball(palm, paw, 0, 0, 0, 0.043, 0.035, 0.052);
    ball(palm, '#a74b26', -s * 0.033, 0.004, 0.014, 0.017, 0.02, 0.027);
  }
  const tail = group(root, -0.12, 0.319, -0.161);
  tail.name = 'tail';
  tail.rotation.set(-0.52, 0, 0.94);
  ball(tail, rust, 0, 0, 0, 0.097, 0.193, 0.097);
  ball(tail, cream, 0, 0.142, 0, 0.073, 0.094, 0.071);
  point(tail, cream, 0, 0.209, 0, 0.062, 0.13);
  for (const s of sides)
    ball(tail, cream, s * 0.038, 0.127, 0.019, 0.039, 0.081, 0.05).rotation.z = -s * 0.25;
}

function rabbitClerk(root: T.Group) {
  const fur = '#f9c0ca', blush = '#f2808e', coat = '#f7ead2', trim = '#5f8a4f';
  const head = group(root, 0, 0.6, 0.012);
  head.name = 'head';
  head.rotation.set(0.07, 0.12, -0.06);
  ball(head, fur, 0, 0, 0, 0.207, 0.18, 0.183);
  ball(head, fur, 0, -0.085, 0.01, 0.15, 0.075, 0.14);
  for (const s of sides) {
    const ear = group(head, s * 0.078, 0.122, -0.03);
    ear.name = 'ear';
    ear.rotation.set(-0.1, s * 0.22, s < 0 ? 0.5 : -0.14);
    ball(ear, fur, 0, 0.02, 0, 0.04, 0.05, 0.036);
    ball(ear, fur, 0, 0.13, 0, 0.074, 0.15, 0.044);
    ball(ear, rose, 0, 0.136, 0.027, 0.05, 0.118, 0.024);
    ball(head, blush, s * 0.122, -0.06, 0.133, 0.038, 0.022, 0.014).rotation.y = s * 0.72;
    ball(head, white, s * 0.019, -0.062, 0.163, 0.031, 0.025, 0.022);
    ball(head, '#e0505e', s * 0.007, -0.036, 0.179, 0.009, 0.007, 0.007).rotation.z = s * 0.6;
    beam(head, paw, v(0, -0.052, 0.183), v(s * 0.013, -0.067, 0.184), 0.0025);
    beam(head, paw, v(s * 0.013, -0.067, 0.184), v(s * 0.025, -0.062, 0.182), 0.0025);
  }
  ball(head, '#e0505e', 0, -0.042, 0.18, 0.006, 0.006, 0.005);
  eyes(head, 0.087, -0.012, 0.162, 0.028);
  const tail = group(root, 0, 0.25, -0.16);
  ball(tail, white, 0, 0, 0, 0.068);
  ball(tail, white, 0.014, 0.02, -0.03, 0.046);

  const robe = group(root, 0, 0, -0.032);
  robe.scale.z = 0.72;
  lathe(robe, coat, [
    [0, 0.172], [0.194, 0.172], [0.199, 0.186], [0.176, 0.24], [0.157, 0.32],
    [0.156, 0.39], [0.132, 0.44], [0.07, 0.468], [0, 0.468],
  ]);
  for (let i = 0; i < 8; i++) {
    const a = (i * tau) / 8;
    ball(root, trim, 0.098 * Math.sin(a), 0.455, 0.078 * Math.cos(a), 0.045, 0.026, 0.04).rotation.y = a;
  }
  for (const s of sides) {
    ball(root, trim, s * 0.048, 0.395, 0.113, 0.034, 0.068, 0.014).rotation.set(-0.28, s * 0.2, -s * 0.45);
    beam(root, trim, v(s * 0.008, 0.36, 0.129), v(s * 0.012, 0.18, 0.157), 0.009);
    ball(root, gold, -0.016, 0.33 - s * 0.05, 0.135 + s * 0.005, 0.009);
  }

  const bag = group(root, -0.172, 0.25, 0.05);
  bag.name = 'satchel';
  bag.rotation.set(0.05, -1.05, 0.08);
  box(bag, boot, 0, 0, 0, 0.13, 0.095, 0.045);
  box(bag, leather, 0, 0.018, 0.025, 0.134, 0.064, 0.008).rotation.x = -0.12;
  box(bag, gold, 0, -0.008, 0.031, 0.018, 0.016, 0.006);
  beam(root, boot, v(0.118, 0.445, 0.04), v(-0.03, 0.34, 0.137), 0.009);
  beam(root, boot, v(-0.03, 0.34, 0.137), v(-0.155, 0.285, 0.085), 0.009);
  beam(root, boot, v(0.118, 0.445, 0.04), v(0.02, 0.43, -0.12), 0.009);

  const board = group(root, 0.075, 0.318, 0.215);
  board.name = 'clipboard';
  board.rotation.set(-0.62, -0.32, -0.38);
  box(board, '#9a5a2c', 0, 0, 0, 0.19, 0.25, 0.014);
  box(board, '#fbf2dc', 0, -0.012, 0.009, 0.162, 0.205, 0.004);
  for (let i = 0; i < 5; i++)
    box(board, '#b49a86', -0.012 + (i % 2) * 0.012, 0.045 - i * 0.034, 0.012, i % 2 ? 0.1 : 0.122, 0.006, 0.002);
  box(board, '#c9c2b4', 0, 0.112, 0.012, 0.074, 0.03, 0.02);
  box(board, brass, 0, 0.128, 0.014, 0.034, 0.018, 0.016);
  for (const s of sides) ball(board, '#e8e2d6', s * 0.024, 0.112, 0.024, 0.006);
  const pencil = group(board, 0.108, 0.03, 0.01);
  pencil.name = 'pencil';
  pencil.rotation.z = -0.2;
  disc(pencil, '#cc4842', 0, 0, 0, 0.009, 0.14);
  point(pencil, '#efbf79', 0, 0.082, 0, 0.009, 0.026);
  point(pencil, ink, 0, 0.094, 0, 0.004, 0.012);

  const grips = [v(-0.02, 0.255, 0.24), v(0.165, 0.33, 0.205)];
  for (const [i, s] of sides.entries()) {
    const shoulder = v(s * 0.138, 0.41, 0.02);
    const wrist = grips[i]!;
    const elbow = v(s * 0.17, 0.3, 0.09 + (s < 0 ? 0.03 : 0));
    ball(root, coat, shoulder.x, shoulder.y, shoulder.z, 0.06, 0.07, 0.066);
    beam(root, coat, shoulder, elbow, 0.044);
    ball(root, coat, elbow.x, elbow.y, elbow.z, 0.044);
    const cuff = elbow.clone().lerp(wrist, 0.72);
    beam(root, coat, elbow, cuff, 0.042);
    beam(root, trim, cuff, elbow.clone().lerp(wrist, 0.8), 0.046);
    ball(root, fur, wrist.x, wrist.y, wrist.z, 0.038, 0.034, 0.04);
  }
}

export function springKeeper(parent: T.Group, kind: 'fox' | 'rabbit') {
  const root = group(parent);
  root.name = kind;
  apron(root, kind === 'fox');
  if (kind === 'fox') foxApprentice(root);
  else rabbitClerk(root);
  tailored(root);
  return root;
}
