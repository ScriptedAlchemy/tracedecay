import * as T from 'three';
import { region } from './region.ts';
import { ball, batch, box, disc, group, panel, point, v } from './models.ts';
import { brush, leaves, paper } from './paint.ts';
import { foliage, post } from './town.ts';
import { orchardCenter, stream } from './geography.ts';
import type { HomeStyle } from './architecture.ts';

function ground(centers: T.Vector3[], size: number, seed: number) {
  const { c, dab, random, wash, finish } = paper(2048, 2048, seed);
  const land = region(seed);
  c.fillStyle = wash(land.grass);
  c.fillRect(0, 0, 2048, 2048);
  c.translate(1024, 1024);
  c.scale(2048 / size, 2048 / size);
  for (const { x, z } of centers) {
    for (let i = 0; i < 24; i++)
      dab(
        i % 2 ? '#ffe67224' : '#97ca5126',
        x + random() * 15 - 7,
        z + random() * 20 - 10,
        3 + random() * 4,
        3 + random() * 5,
        random(),
      );
  }
  for (let i = 0; i < 28000; i++) {
    const r = Math.min(2, size / 90);
    dab(
      i % 2 ? '#fff79432' : '#14475624',
      (random() - 0.5) * size,
      (random() - 0.5) * size,
      (0.08 + random() * 0.45) * r,
      (0.035 + random() * 0.14) * r,
      random() - 0.5,
    );
  }
  const lanes = new Path2D();
  // Keep the footpaths off the plots. Join neighboring clearings along their central greens.
  for (const { x, z } of centers) {
    for (const b of centers) {
      if (b.x > x && b.x - x < 30 && Math.abs(z - b.z) < 8) {
        lanes.moveTo(x, z);
        lanes.bezierCurveTo(x + 9, z + 2, b.x - 9, b.z - 2, b.x, b.z);
      }
      if (b.z > z && b.z - z < 34 && Math.abs(x - b.x) < 6) {
        lanes.moveTo(x, z);
        lanes.bezierCurveTo(x - 2, z + 13, b.x + 2, b.z - 13, b.x, b.z);
      }
    }
    for (const side of [-1, 1]) {
      lanes.moveTo(x, z);
      lanes.quadraticCurveTo(x + side * 1.8, z - 4, x + side * 4.25, z - 6.9);
      lanes.moveTo(x, z);
      lanes.bezierCurveTo(x - side * 0.3, z + 6, x + side * 2.4, z + 11, x + side * 4.25, z + 6.5);
    }
    for (const s of [-1, 1]) {
      for (const depth of [-8.4, 4.9]) {
        dab('#46393161', x + s * 4.3 + 0.5, z + depth, 2.85, 2.1, -0.06 * s);
        dab('#f5cc88', x + s * 3.3, z + depth + 3.65, 1.67, 1.24, 0.25 * s);
      }
    }
  }
  c.lineCap = 'round';
  function stroke(path: Path2D, width: number, color: string) {
    c.lineWidth = width;
    c.strokeStyle = color;
    c.stroke(path);
  }
  for (const [width, color] of [
    [1.86, '#829749'],
    [1.62, '#cb9a5a'],
    [1.45, '#f0c180'],
    [1.24, land.road],
  ] as const)
    stroke(lanes, width, color);
  for (const { x, z } of centers) {
    dab(land.road, x, z, 1.7, 1.5);
    for (let j = 0; j < 100; j++)
      dab(
        j % 2 ? '#fdf5b899' : '#a2674040',
        x + random() * 3 - 1.5,
        z + random() * 2 - 1,
        0.02 + random() * 0.14,
        0.076,
      );
  }
  const river = new Path2D();
  for (let z = -size / 2; z <= size / 2; z += 0.14) river.lineTo(stream(z), z);
  for (const [width, color] of [
    [6.2, '#549654'],
    [5.3, '#dcc681'],
    [4.93, '#936f4e'],
    [4.65, '#aff4c9'],
    [4.08, land.water[0]!],
    [3.5, land.water[1]!],
    [2.45, land.water[2]!],
  ] as const)
    stroke(river, width, color);
  for (let i = 0; i < 1000; i++) {
    const z = (random() - 0.5) * size;
    dab('#ceffec88', stream(z) + random() * 3.7 - 1.85, z, 0.04 + random() * 0.22, 0.034);
  }
  return finish(21);
}

export function landscape(centers: T.Vector3[], seed: number) {
  const scenery = new T.Group();
  const extent = Math.max(...centers.map((p) => Math.max(Math.abs(p.x), Math.abs(p.z))));
  const size = extent * 3 + 62;
  const earth = panel(
    scenery,
    new T.MeshLambertMaterial({ map: ground(centers, size, seed) }),
    0,
    0,
    0,
    size,
    size,
  );
  earth.rotation.x = -Math.PI / 2;
  const land = region(seed);
  const bushes = land.crowns
    .map((i) => foliage[i]!)
    .map((colors) => new T.MeshBasicMaterial({ map: leaves(colors), side: T.DoubleSide, alphaTest: 0.48 }));
  const r = brush(seed);
  const grove = orchardCenter(centers);
  function tree(x: number, z: number, scale: number, id: number) {
    if (Math.abs(stream(z) - x) < 2.7 || Math.hypot(x - grove.x, z - grove.z) < 8) return;
    disc(scenery, '#734437', x, 0.68 * scale, z, 0.156 * scale, 1.36 * scale);
    if (land.tree === 1) {
      const colors = foliage[land.crowns[id]!]!;
      for (let j = 0; j < 3; j++)
        point(
          scenery,
          colors[j + 1]!,
          x,
          (1.24 + j * 0.65) * scale,
          z,
          (1.32 - j * 0.25) * scale,
          1.94 * scale,
        );
      return;
    }
    for (let j = 0; j < 4; j++) {
      const tuft = panel(
        scenery,
        bushes[id]!,
        x + (j === 3 ? 0 : Math.cos(j * 2.09) * 0.64 * scale),
        (j === 3 ? 2.16 : 1.41 + r() * 0.3) * scale,
        z + (j === 3 ? 0 : Math.sin(j * 2.09) * 0.63 * scale),
        (land.tree === 2 ? 1.74 : 2.56) * scale,
        (land.tree === 2 ? 3.28 : 2.07) * scale,
      );
      tuft.rotation.x = -0.63;
      tuft.rotation.z = r() * 0.42 - 0.21;
    }
  }
  for (const { x, z } of centers) {
    const tone = r() < 0.4 ? 2 + Math.floor(r() * 2) : Math.floor(r() * 2);
    for (const s of [-1, 1]) {
      for (let i = 0; i < 5; i++)
        tree(
          x + s * (8.44 + r() * 1.32),
          z - 11.4 + i * 5.2 + r() * 2,
          0.76 + r() * 0.89,
          i === 1 || i === 3 ? tone : Math.floor(r() * 2),
        );
      for (let i = 0; i < 5; i++)
        tree(
          x + s * (1.8 + r() * 7.32),
          z - 12.8 + r() * 1.66,
          0.72 + r() * 1.34,
          i === 2 ? tone : Math.floor(r() * 2),
        );
    }
  }
  const min = Math.min(...centers.map((p) => p.z)),
    max = Math.max(...centers.map((p) => p.z));
  for (let k = Math.round(min / 29); k <= Math.round(max / 29); k++) {
    const bridge = group(scenery, stream(k * 29), 0, k * 29);
    bridge.rotation.y = 0.095;
    bridge.name = 'bridge';
    for (let j = -9; j <= 9; j++)
      box(bridge, j % 2 ? '#aa5538' : '#de9149', j * 0.335, 0.32 - j * j * 0.0034, 0, 0.326, 0.123, 1.96).name = 'plank';
    for (const s of [-1, 1]) {
      for (const x of [-2.8, 0, 2.8]) disc(bridge, '#854538', x, 0.46, s * 0.88, 0.1, 0.94);
      box(bridge, '#90472e', 0, 0.76, s * 0.88, 5.85, 0.114, 0.12).name = 'rail';
      post(bridge, 2.8 * s, s * 0.88, 1.24);
    }
  }
  for (let i = 0; i < Math.max(160, extent * 6); i++) {
    const a = r() * Math.PI * 2;
    const d = (extent + 14 + r() * 10) / Math.max(Math.abs(Math.sin(a)), Math.abs(Math.cos(a)));
    tree(Math.cos(a) * d, Math.sin(a) * d, 1 + r() * 1.83, i % 11 === 0 ? 2 : i % 2);
  }
  batch(scenery);
  return scenery;
}

// A distant street keeps the silhouette of its landmark. The number of floors is never a score.
export function landmark(group: T.Group, style: HomeStyle, seed: number) {
  const color = {
    mill: '#ca5331',
    glasshouse: '#43b5a8',
    library: '#a93e62',
    observatory: '#384477',
    forge: '#84443f',
    cottage: '#e08d37',
  }[style];
  const base = '#ffdd99';
  const wood = '#683b30';
  disc(group, '#729448', 0, 0.07, 0, 3.27, 0.12);
  disc(group, base, 0, 1.28, 0, 2, 2.56);
  if (style === 'glasshouse' || style === 'observatory') {
    ball(group, color, 0, 2.6, 0, 2.21, 2.11, 2.21);
    disc(group, wood, 0, 2.62, 0, 2.25, 0.14);
    if (style === 'observatory') {
      const lens = new T.Group();
      group.add(lens);
      lens.position.set(1.25, 4, 0.38);
      lens.rotation.z = -0.86;
      disc(lens, '#f2b044', 0, 0, 0, 0.52, 2.63);
      disc(lens, '#342953', 0, 1.33, 0, 0.62, 0.31);
    } else
      for (let i = 0; i < 8; i++) box(group, '#f3e6ad', 0, 3.35, 0, 0.08, 1.35, 3.88).rotation.y = i * 0.39;
  } else {
    point(group, color, 0, 3.81, 0, 2.65, 3.6);
    if (style === 'forge' || style === 'library') {
      box(group, wood, 1.5, 2.68, -0.59, 0.82, 5.36, 0.8);
      box(group, base, 1.5, 5.4, -0.59, 1.11, 0.41, 1.09);
    }
    if (style === 'mill')
      for (let i = 0; i < 4; i++)
        box(group, '#fff9bc', 0, 2.8, 1.97, 0.21, 5.24, 0.19).rotation.z = 0.3 + i * 0.79;
  }
  box(group, wood, 0, 0.8, 1.91, 1, 1.63, 0.15);
  for (const s of [-1, 1]) ball(group, '!#ffe6a1', s * 1.11, 1.52, 1.73, 0.3);
  if (seed % 2) point(group, '#43834e', -2.6, 1.64, -0.51, 1.07, 3.29);
}
