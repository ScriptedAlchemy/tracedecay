import * as T from 'three';
import { batch, box, group, point, shape, tau } from './models.ts';
import { characterBall as ball, finishCharacter } from './characterParts.ts';
import { residentStyles, residentFeet, residentCostume, residentArms, residentHead } from './residentParts.ts';

const highlight = '!#fffde1';

export function creature(index: number, variant: number) {
  index = ((index % 4) + 4) % 4;
  const [primary, kerchief, trim, cloth] = residentStyles[index]!;
  const coat = index === 0 && variant % 3 === 0 ? '#b55a30' : primary;
  const scarf = variant % 5 === 0 ? '#c49f51' : kerchief;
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
  residentFeet(root, index);
  residentCostume(body, index, cloth, scarf);
  residentArms(paws, index, coat);
  residentHead(head, ears, tail, eyes, index, coat, trim);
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
    finishCharacter(part, [scarf, cloth], ['#d7ac59', '#d9ac62', '#bd8b4d']);
    batch(part);
  }
  // The existing exclamation marks a request. A crossed seal is a failed
  // thread. Keep both out of the live pose when replaying historical events.
  const failure = group(root, 1.014, 2.293, .37);
  failure.name = 'failed';
  ball(failure, '!#8d263c', 0, 0, 0, .36, .36, .181);
  for (const sign of [-1, 1])
    box(failure, highlight, 0, 0, .183, .092, .426, .05).rotation.z = sign * Math.PI / 4;
  batch(failure);
  const phase = ((variant % 47) / 47) * tau;
  const shade = new T.Mesh(
    new T.CircleGeometry(1, 36),
    new T.MeshBasicMaterial({ color: 0x471836, transparent: true, opacity: 0.28, depthWrite: false }),
  );
  shade.scale.set(0.786, 0.493, 1);
  shade.rotation.x = -Math.PI / 2;
  shade.position.set(0.065, 0.022, 0.012);
  root.add(shade);
  function pose(t: number, active: boolean, focus: boolean, waiting: boolean | 'failed', asleep = false, carry = active) {
    if (asleep) t = 0;
    task.visible = carry;
    signal.visible = waiting === true;
    failure.visible = waiting === 'failed';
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
  pose(0, false, false, false);
  return { root, pose };
}
