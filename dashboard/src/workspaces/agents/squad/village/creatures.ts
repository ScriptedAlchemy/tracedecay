import * as T from 'three';
import { batch, beam, box, disc, group, lathe, point, shape, tau, v } from './models.ts';
import { characterBall as ball, eyelid, finishCharacter, pointedEar } from './characterParts.ts';

const ink = '!#382232',
  highlight = '!#fffde1',
  fur = '#ffefc3',
  blush = '!#f28370';
const styles = [
  ['#df6925', '#218584', '#994523'],
  ['#8ab94e', '#d35332', '#245e46'],
  ['#ffdbd3', '#a34078', '#f18c8d'],
  ['#654877', '#eda036', '#373254'],
] as const;

function hat(p: T.Object3D) {
  const cap = group(p, 0, 0.446, 0);
  cap.name = 'hat';
  cap.rotation.z = -0.14;
  ball(cap, '#3c3a59', 0, 0, 0, 1.04, 0.091, 0.831);
  const crown = lathe(cap, '#534c89', [
    [0.87, 0],
    [0.666, 0.21],
    [0.587, 0.38],
    [0.371, 0.671],
    [0.227, 0.951],
    [0.13, 1.02],
    [0, 1.17],
  ]);
  const points = crown.geometry.getAttribute('position');
  for (let i = 0; i < points.count; i++) {
    const y = points.getY(i);
    points.setX(i, points.getX(i) + 0.27 * y * y);
    points.setY(i, y - 0.1 * y * y);
  }
  crown.geometry.computeVertexNormals();
  disc(cap, '#bf5b2d', 0, 0.196, 0, 0.688, 0.178);
  box(cap, '#ffce5b', 0.15, 0.213, 0.678, 0.21, 0.21, 0.049).rotation.z = 0.785;
  ball(cap, '#ffc146', 0.347, 1.005, 0, 0.065);
  for (let i = 0; i < 5; i++) {
    const x = Math.sin(i * 3) * 0.3;
    const y = 0.43 + i * 0.093;
    ball(cap, '!#ffe598', x, y, 0.55 - i * 0.074, 0.039);
  }
}

export function creature(index: number, variant: number) {
  const [primary, kerchief, trim] = styles[index % 4]!;
  const coat = variant % 3 === 0 ? ['#ac5035', '#56a182', '#f0ba75', '#497699'][index]! : primary;
  const scarf = variant % 5 === 0 ? '#e3a331' : variant % 7 === 0 ? '#228899' : kerchief;
  const root = new T.Group();
  const body = group(root),
    head = group(root, 0, 1.448, 0);
  const paws = group(root, 0, 0.692, 0.284),
    eyes = group(head, 0, 0.013, 0);
  const ears = group(head, 0, 0.391, 0);
  const tail = group(root, 0, 0.515, -0.306);
  head.scale.setScalar(0.88);
  body.name = 'body';
  head.name = 'head';
  paws.name = 'paws';
  eyes.name = 'eyes';
  ears.name = 'ears';
  tail.name = 'tail';
  // A small personal detail follows the resident through a move to another checkout.
  if (index !== 3 && variant % 3 === 1) {
    const flower = group(head, -0.52, 0.51, 0.44);
    flower.name = 'flower';
    for (let i = 0; i < 5; i++)
      ball(flower, scarf, 0.123 * Math.cos((i * tau) / 5), 0.123 * Math.sin((i * tau) / 5), 0, 0.092);
    ball(flower, '#ffda68', 0, 0, 0.044, 0.091);
  }
  for (const side of [-1, 1]) {
    const foot = group(root, side * 0.254, 0.167, 0.103);
    foot.name = side < 0 ? 'left-foot' : 'right-foot';
    ball(foot, trim, 0, 0, 0, 0.228, 0.168, 0.288);
    disc(foot, '#694333', 0, 0.098, -0.03, 0.172, 0.125);
    box(foot, '#d9ac62', 0, 0.116, 0.138, 0.071, 0.043, 0.025);
    batch(foot);
    ball(paws, '#eadfbd', side * 0.435, -0.052, 0.054, 0.157, 0.223, 0.158).rotation.z = side * 0.37;
    ball(paws, '#c9ad82', side * 0.476, -0.152, 0.102, 0.147, 0.052, 0.15).rotation.z = side * 0.37;
    ball(paws, index === 0 ? coat : fur, side * 0.478, -0.2, 0.137, 0.121, 0.119, 0.132);
  }
  ball(body, coat, 0, 0.65, 0, 0.51, 0.569, 0.43);
  ball(body, '#eadfbd', 0, 0.606, 0.193, 0.414, 0.439, 0.291);
  const apron = group(body);
  apron.name = 'apron';
  const cloth = ['#365f55', '#8d723e', '#788d55', '#484469'][index]!;
  const skirt = lathe(apron, cloth, [[0, 0.275], [0.435, 0.275], [0.46, 0.32],
    [0.412, 0.57], [0.36, 0.68], [0, 0.68]]);
  skirt.scale.z = 0.91;
  box(apron, cloth, 0, 0.72, 0.405, 0.53, 0.36, 0.075);
  box(apron, '#a5b28a', 0, 0.394, 0.404, 0.31, 0.18, 0.035);
  box(apron, '#d4c394', 0, 0.474, 0.429, 0.31, 0.015, 0.011);
  for (const side of [-1, 1]) {
    beam(apron, cloth, v(side * 0.215, 0.7, 0.432), v(side * 0.244, 0.95, 0.21), 0.033);
    ball(apron, '#d9ac62', side * 0.207, 0.834, 0.455, 0.027);
    ball(body, '#f5ead1', side * 0.147, 0.976, 0.336, 0.165, 0.071, 0.098).rotation.z = side * 0.31;
    beam(apron, '#596c4e', v(side * 0.28, 0.29, 0.302), v(side * 0.23, 0.61, 0.326), 0.013);
  }
  ball(body, scarf, 0, 0.945, 0, 0.586, 0.161, 0.519);
  ball(body, scarf, 0.32, 0.795, 0.361, 0.123, 0.274, 0.088).rotation.z = 0.48;
  ball(body, '#ffb833', 0, 0.861, 0.504, 0.091);
  ball(head, coat, 0, 0.006, 0, 0.825, 0.697, 0.71);
  for (const side of [-1, 1]) {
    if (index === 0) {
      const ear = group(ears, side * 0.531, 0.218, 0);
      ear.name = 'ear';
      ear.rotation.z = -side * 0.365;
      pointedEar(ear, trim, 0, 0.089, 0, 0.61, 0.84, 0.23);
      pointedEar(ear, coat, 0, 0.002, 0.05, 0.58, 0.714, 0.21);
      pointedEar(ear, '#e8a28b', 0, 0.038, 0.148, 0.37, 0.49, 0.058);
      ball(head, fur, side * 0.334, -0.226, 0.388, 0.473, 0.294, 0.264).rotation.z = side * 0.21;
      pointedEar(head, fur, side * 0.65, -0.188, 0.36, 0.25, 0.34, 0.15).rotation.z = -side * 1.19;
    } else if (index === 1) {
      ball(ears, trim, 0.237 * side, 0.448, 0, 0.171, 0.414, 0.128).rotation.z = -side * 0.96;
      ball(ears, side > 0 ? '#ffe769' : '#d1eb54', 0.25 * side, 0.483, 0.018, 0.152, 0.402, 0.142).rotation.z =
        -side * 0.96;
      if (side === 1) ball(head, fur, 0, -0.034, 0.303, 0.751, 0.599, 0.494);
      ball(head, coat, side * 0.715, -0.081, 0.037, 0.161, 0.234, 0.227);
    } else if (index === 2) {
      const ear = group(ears, side * 0.392, 0.371, 0);
      ear.name = 'ear';
      ear.rotation.z = side === 1 ? -0.194 : 0.462;
      ball(ear, coat, 0, 0.089, 0, 0.212, 0.618, 0.177);
      ball(ear, trim, 0, 0.104, 0.087, 0.132, 0.464, 0.107);
      ball(head, fur, side * 0.131, -0.164, 0.61, 0.175, 0.142, 0.134);
    } else {
      ball(head, '#fae9c4', side * 0.284, -0.053, 0.413, 0.427, 0.463, 0.304);
      ball(head, '#c48154', side * 0.69, 0.048, 0.035, 0.15, 0.19, 0.151);
    }
  }
  if (index === 0) {
    ball(head, fur, 0, -0.189, 0.593, 0.284, 0.165, 0.211);
    ball(tail, coat, -0.73, 0.095, -0.042, 0.314, 0.621, 0.302).rotation.z = 1.02;
    ball(tail, fur, -1.078, 0.335, -0.032, 0.256, 0.342, 0.274).rotation.z = 0.876;
  } else if (index === 3) {
    hat(head);
    point(head, '#ffaa32', 0, -0.144, 0.775, 0.134, 0.181).rotation.x = 2.47;
  } else ball(tail, fur, -0.463, 0, -0.041, 0.24);
  const faceDepth = [0.666, 0.753, 0.68, 0.712][index]!;
  for (const side of [-1, 1]) {
    const x = 0.31 * side;
    eyelid(head, index === 3 ? '#a77a50' : coat, x, 0.029, faceDepth + 0.011, 0.26, 0.27);
    ball(eyes, ink, x, 0, faceDepth, 0.111, 0.151, 0.072);
    ball(eyes, highlight, x - 0.024, 0.058, faceDepth + 0.064, 0.042);
    ball(eyes, '!#ad7055', x + 0.016, -0.068, faceDepth + 0.061, 0.043, 0.021, 0.014);
    ball(head, blush, side * 0.49, -0.146, faceDepth - 0.022, 0.103, 0.043, 0.035).rotation.y = side * 0.312;
    if (index === 3) {
      const rim = shape(head, new T.TorusGeometry(0.225, 0.017, 6, 32), '#df9d32', side * 0.297, 0.005, 0.774);
      rim.rotation.y = side * 0.043;
    }
  }
  if (index === 3) box(head, '#df9d32', 0, 0.012, 0.774, 0.15, 0.032, 0.03);
  else {
    ball(head, ink, 0, -0.087, index === 1 ? 0.808 : 0.748, 0.064, 0.043, 0.041);
    for (const side of [-1, 1]) {
      const mouth = shape(
        head,
        new T.TorusGeometry(0.064, 0.013, 5, 16, Math.PI),
        ink,
        side * 0.06,
        -0.142,
        index === 1 ? 0.802 : 0.747,
      );
      mouth.rotation.z = Math.PI;
    }
  }
  const task = group(root, 0.621, 0.65, 0.6);
  task.rotation.z = -0.21;
  task.rotation.x = 0.33;
  box(task, '#673d30', 0, 0, 0, 0.656, 0.48, 0.084);
  box(task, '#fff1b4', 0, 0.017, 0.052, 0.553, 0.412, 0.04);
  for (let i = 0; i < 3; i++)
    box(task, scarf, -0.037, 0.139 - i * 0.113, 0.078, 0.337 - i * 0.037, 0.033, 0.017);
  box(task, '#bd8b4d', 0, 0.233, 0.051, 0.214, 0.067, 0.066);
  ball(task, '#9c473e', 0.205, -0.126, 0.085, 0.05, 0.05, 0.021);
  const signal = group(root, 1.014, 2.293, 0.37);
  ball(signal, '!#b33620', 0, 0, 0, 0.359, 0.36, 0.181);
  point(signal, '!#b33620', -0.139, -0.283, 0, 0.138, 0.286).rotation.z = 2.67;
  box(signal, highlight, 0, 0.068, 0.184, 0.091, 0.231, 0.057);
  ball(signal, highlight, 0, -0.137, 0.179, 0.056);
  const selection = shape(root, new T.TorusGeometry(0.931, 0.032, 7, 48), '!#fffaad', 0, 0.057, 0);
  selection.rotation.x = Math.PI * 0.5;
  const glow = group(root);
  glow.add(selection);
  task.name = 'task';
  signal.name = 'signal';
  glow.name = 'selection';
  for (const part of [body, ears, eyes, paws, tail, task, signal, glow, head]) {
    finishCharacter(part, [scarf, cloth, '#eadfbd', '#c9ad82', '#f5ead1', '#a5b28a',
      '#596c4e', '#3c3a59', '#534c89'], ['#df9d32', '#ffce5b', '#d9ac62', '#bd8b4d']);
    batch(part);
  }
  const phase = ((variant % 47) / 47) * tau;
  const shade = new T.Mesh(
    new T.CircleGeometry(1, 36),
    new T.MeshBasicMaterial({ color: 0x471836, transparent: true, opacity: 0.28, depthWrite: false }),
  );
  shade.scale.set(0.786, 0.493, 1);
  shade.rotation.x = -Math.PI / 2;
  shade.position.set(0.065, 0.022, 0.012);
  root.add(shade);
  function pose(t: number, active: boolean, focus: boolean, waiting: boolean, asleep = false, carry = active) {
    if (asleep) t = 0;
    task.visible = carry;
    signal.visible = waiting;
    glow.visible = focus;
    const beat = t * 2.67 + phase;
    const blink = (t + phase + 1.42) % 4.43;
    eyes.scale.y = asleep
      ? 0.08
      : active && !focus && blink < 0.155
        ? Math.max(0.09, Math.abs(blink - 0.077) / 0.077)
        : 1;
    head.position.y = 1.448 + 0.031 * Math.sin(beat);
    head.rotation.y = 0.095 * Math.sin(beat * 0.452);
    head.rotation.z = waiting ? 0.116 : Math.sin(beat * 0.69) * 0.058;
    head.rotation.x = asleep ? 0.15 : active && !focus ? -0.15 : -0.229;
    paws.rotation.x = active ? -0.32 + Math.cos(beat * 2.65) * 0.23 : Math.sin(beat) * 0.063;
    ears.rotation.z = Math.sin(beat) * 0.059;
    tail.rotation.y = Math.sin(beat) * 0.24;
    signal.position.y = 2.293 + 0.059 * Math.sin(beat);
    if (focus) head.rotation.z += 0.046;
  }
  return { root, pose };
}
