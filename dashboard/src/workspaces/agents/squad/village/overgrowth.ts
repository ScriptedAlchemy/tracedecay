import type { Group, Mesh } from 'three';
import { Color } from 'three';
import { ball, box, group } from './models.ts';
import type { Wear } from './wear.ts';

export function weather(structure: Group, level: Wear, kind: 'boat' | 'home' | 'landmark') {
  if (!level) return;
  // Tint the individual parts before batching. Never mutate shared materials
  // or cover the proof lamp and CI pennant.
  const moss = new Color('#59604b');
  const tint = new Color();
  structure.traverse((part) => {
    if (!(part as Mesh).isMesh || part.name === 'proof-light') return;
    part.userData.tint =
      '#' +
      tint
        .set(part.userData.tint ?? '#ffffff')
        .lerp(moss, level * 0.19)
        .getHexString();
  });
  if (kind === 'boat') {
    for (let side = -1; side <= 1; side += 2) {
      for (let i = 0; i < level * 4; i++)
        ball(
          structure,
          i % 2 ? '#538031' : '#91ad3c',
          side * (0.73 - 0.09 * Math.cos(i)),
          0.19 + 0.07 * Math.cos(i),
          -0.64 + i * 0.122,
          0.13,
          0.17,
          0.18,
        );
    }
    for (let i = 1; i < level; i++)
      box(structure, '#76523c', 0.02, 0.7 + i * 0.22, 1.35, 0.78, 0.14, 0.09).rotation.z =
        i === 1 ? 0.32 : -0.28;
    return;
  }
  const ivy = group(structure, 0, 0, kind === 'landmark' ? 2.02 : 1.63);
  for (let j = 0; j <= level; j++) {
    const side = j % 2 ? 1 : -1;
    const x = side * (1.28 - j * 0.13);
    for (let i = 0; i < level * 4 + 3 - j; i++) {
      const y = 0.14 + i * 0.18;
      ball(
        ivy,
        ['#355938', '#698841', '#a4b83e'][(i + j) % 3]!,
        x + Math.sin(i * 0.87 + j) * 0.16,
        y,
        0.04 * i,
        0.24,
        0.19,
        0.21,
      ).rotation.z = side * 0.57;
    }
  }
  if (level >= 2) {
    for (const side of [-1, 1]) {
      box(ivy, '#7c5037', side * 1.76, 0.48, 0.51, 0.16, 1.1, 0.17).rotation.z = side * 0.25;
      box(ivy, '#ac8050', side * 1.51, 0.69, 0.54, 1, 0.16, 0.13).rotation.z = side * 0.37;
    }
  }
  if (level === 3) {
    for (const side of [-1, 1]) box(ivy, '#876444', 0, 0.81, 0.65, 1.82, 0.21, 0.11).rotation.z = side * 0.54;
    for (let j = 0; j < 7; j++)
      ball(ivy, '#62584c', -1.72 + j * 0.49, 0.08, 0.99 + Math.cos(j) * 0.13, 0.21, 0.16, 0.19);
  }
}
