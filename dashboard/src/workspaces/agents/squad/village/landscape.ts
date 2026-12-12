import * as T from 'three';
import { ball, batch, box, disc, group, panel, v } from './models.ts';
import { brush, leaves, paper, shingles } from './paint.ts';
import { awning, foliage, fountain, house, post, roofs } from './town.ts';

export const homes = [v(-2.85, 0, -0.4), v(2.82, 0, -0.3), v(-1.38, 0, 2.33), v(1.38, 0, 2.28)];

// Grow outwards from the mill. Adding a street never changes an earlier address.
export function lots(count: number) {
  const centers: T.Vector3[] = [];
  const r = brush(90);
  function add(x: number, z: number) {
    if (centers.length < count) centers.push(v(x * 11.9 + r() * 1.4 - 0.7, 0, z * 10.5 + r() * 1.1 - 0.55));
  }
  for (let n = 1; centers.length < count; n++) {
    for (let x = -n; x < n; x++) add(x, -n);
    for (let z = -n; z < n; z++) add(n, z);
    for (let x = n; x > -n; x--) add(x, n);
    for (let z = n; z > -n; z--) add(-n, z);
  }
  return centers;
}

export const stream = (z: number) => 5.95 + 0.84 * Math.sin(z * 0.32) + 0.48 * Math.cos(z * 0.21);
function ground(centers: T.Vector3[], size: number) {
  const { c, dab, random, wash, finish } = paper(2048, 2048, 249);
  c.fillStyle = wash(['#416353', '#80aa53', '#a9b955', '#799a50', '#326654']);
  c.fillRect(0, 0, 2048, 2048);
  c.translate(1024, 1024);
  c.scale(2048 / size, 2048 / size);
  for (let i = 0; i < 32000; i++)
    dab(
      i % 2 ? '#f9ea7224' : '#14493927',
      (random() - 0.5) * size,
      (random() - 0.5) * size,
      0.06 + random() * 0.63,
      0.02 + random() * 0.21,
      random() - 0.5,
    );
  const lanes = new Path2D();
  const squares = [v(), ...centers];
  for (const a of squares) {
    for (const b of squares) {
      if (
        (a.x < b.x && b.x - a.x < 14 && Math.abs(b.z - a.z) < 2) ||
        (a.z < b.z && b.z - a.z < 12 && Math.abs(b.x - a.x) < 2)
      ) {
        lanes.moveTo(a.x, a.z);
        lanes.bezierCurveTo(
          a.x * 0.58 + b.x * 0.42 + 1.5,
          a.z * 0.58 + b.z * 0.42 - 2,
          a.x * 0.42 + b.x * 0.58 - 1.4,
          a.z * 0.42 + b.z * 0.58 + 1.5,
          b.x,
          b.z,
        );
      }
    }
    for (const side of [-1, 1]) {
      lanes.moveTo(a.x + side * 1.45, a.z + 2.5);
      lanes.quadraticCurveTo(a.x + side * 4.15, a.z - 0.4, a.x + side * 2.1, a.z - 2.1);
    }
  }
  c.lineCap = 'round';
  function stroke(path: Path2D, width: number, tint: string) {
    c.strokeStyle = tint;
    c.lineWidth = width;
    c.stroke(path);
  }
  for (const [width, tint] of [
    [1.72, '#738e45'],
    [1.54, '#c9995b'],
    [1.32, '#f2c989'],
  ] as const)
    stroke(lanes, width, tint);
  for (const { x, z } of squares) {
    dab('#eed495', x, z, 2.25, 1.74);
    for (let i = 0; i < 60; i++)
      dab(
        i % 2 ? '#91523236' : '#fff1b779',
        x + random() * 3.8 - 1.9,
        z + random() * 2.6 - 1.3,
        0.03 + random() * 0.14,
        0.065,
      );
    for (const side of [-1, 1]) dab('#564b3b65', x + side * 2.55 + 0.4, z - 2.86, 1.98, 1.24);
  }
  const river = new Path2D();
  for (let z = -size / 2; z <= size / 2; z += 0.1) river.lineTo(stream(z), z);
  for (const [width, tint] of [
    [3.62, '#6f9855'],
    [3.08, '#e7cd91'],
    [2.75, '#9c7755'],
    [2.57, '#9ce3cc'],
    [2.18, '#46bdba'],
    [1.65, '#2c9ca9'],
  ] as const)
    stroke(river, width, tint);
  for (let i = 0; i < 700; i++) {
    const z = (random() - 0.5) * size;
    dab(i % 2 ? '#ceffec88' : '#60cfce88', stream(z) + random() * 1.9 - 0.95, z, 0.05 + random() * 0.24, 0.036);
  }
  return finish(21);
}

export function landscape(centers: T.Vector3[]) {
  const scenery = new T.Group();
  const r = brush(814);
  const extent = Math.max(...centers.map((p) => Math.max(Math.abs(p.x), Math.abs(p.z))));
  const size = extent * 2 + 52;
  const earth = panel(scenery, new T.MeshLambertMaterial({ map: ground(centers, size) }), 0, 0, 0, size, size);
  earth.rotation.x = -Math.PI / 2;
  const tiles = roofs.map((colors) => new T.MeshLambertMaterial({ map: shingles(colors), side: T.DoubleSide }));
  const bushes = foliage.map(
    (colors) => new T.MeshBasicMaterial({ map: leaves(colors), side: T.DoubleSide, alphaTest: 0.48 }),
  );
  function tree(x: number, z: number, scale: number, id: number) {
    if (Math.abs(stream(z) - x) < 1.5) return;
    disc(scenery, '#734437', x, 0.65 * scale, z, 0.146 * scale, 1.32 * scale);
    for (let j = 0; j < 4; j++) {
      const off = j === 3 ? 0 : Math.cos(j * 2.09) * 0.64;
      const tuft = panel(
        scenery,
        bushes[id]!,
        x + off * scale,
        (j === 3 ? 2.16 : 1.41 + r() * 0.3) * scale,
        z + (j === 3 ? 0 : Math.sin(j * 2.09) * 0.63 * scale),
        2.56 * scale,
        2.07 * scale,
      );
      tuft.rotation.x = -0.63;
      tuft.rotation.z = r() * 0.42 - 0.21;
    }
  }
  const sparse = centers.length > 48;
  for (const [i, center] of centers.entries()) {
    const { x, z } = center;
    const lane = group(scenery, x, 0, z);
    const side = i % 2 ? 1 : -1;
    house(lane, tiles[i % 3]!, side * 2.41, -3.53, 0.83 + r() * 0.24, -side * 0.37, '#ffe5ac');
    if (i % 3 === 1) awning(lane, -side * 2.44, -3.15, '#cc5032', side * 0.22);
    else if (!sparse)
      house(lane, tiles[(i + 1) % 3]!, -side * 2.16, -3.41, 0.61 + r() * 0.23, side * 0.31, '#ffdfa1');
    post(lane, side * 3.84, 1.4, 1.11);
    for (const s of [-1, 1]) {
      tree(x + s * 4.46, z - 3.67, 0.93 + r() * 0.44, (i + (s > 0 ? 2 : 0)) % 4);
      tree(x + s * 3.92, z + 3.04, 0.51 + r() * 0.33, i % 4);
      for (let j = 0; j < 3; j++) {
        const a = x + s * (2.62 + j * 0.53);
        box(scenery, '#884936', a, 0.31, z + 3.43, 0.102, 0.63, 0.098);
        if (j !== 2) box(scenery, '#b77445', a + s * 0.28, 0.41, z + 3.43, 0.58, 0.09, 0.12);
      }
      if (!sparse)
        for (let j = 0; j < 20; j++) {
          const f = x + s * (2.29 + r() * 1.6),
            depth = z + 3.49 + r() * 0.64;
          ball(scenery, ['#fff1ba', '#ff8150', '#ffb823'][j % 3]!, f, r() * 0.17 + 0.1, depth, 0.089);
        }
    }
  }
  for (let z = -Math.ceil(extent / 10); z <= Math.ceil(extent / 10); z++) {
    const bridge = group(scenery, stream(z * 10.5), 0, z * 10.5);
    bridge.rotation.y = 0.08;
    for (let j = -6; j <= 6; j++)
      box(bridge, j % 2 ? '#b46c3f' : '#d1874b', j * 0.31, 0.18 - j * j * 0.004, 0, 0.296, 0.11, 1.75);
    for (const s of [-1, 1]) {
      for (const x of [-1.64, 0, 1.64]) disc(bridge, '#865433', x, 0.36, s * 0.86, 0.09, 0.78);
      box(bridge, '#97512f', 0, 0.67, s * 0.86, 3.48, 0.1, 0.095);
    }
  }
  const mill = house(scenery, tiles[2]!, 0, -2.44, 1.14, 0, '#fff0cc');
  mill.scale.y = 1.32;
  const wheel = group(scenery, 0, 3.43, -0.52);
  for (let i = 0; i < 4; i++) {
    const blade = group(wheel);
    blade.rotation.z = 0.56 + (i * Math.PI) / 2;
    box(blade, '#613828', 0, 1.32, 0, 0.106, 2.62, 0.099);
    for (let j = 0; j < 9; j++)
      box(blade, '#fff3bd', 0.19, 0.85 + j * 0.204, 0, 0.37 + j * 0.015, 0.163, 0.064);
  }
  ball(wheel, '#a25735', 0, 0, 0.003, 0.26);
  const square = group(scenery, 0, 0, 1.72);
  fountain(square);
  for (const s of [-1, 1]) {
    tree(s * 3.42, -2.39, 1.46, s < 0 ? 3 : 2);
    awning(scenery, s * 3.56, 2.31, s < 0 ? '#267a7e' : '#c24129', -s * 0.42);
  }
  for (let n = 0; n < Math.max(220, extent * 14); n++) {
    const a = r() * Math.PI * 2;
    const distance = (extent + 8 + r() * 10) / Math.max(Math.abs(Math.cos(a)), Math.abs(Math.sin(a)));
    tree(Math.cos(a) * distance, Math.sin(a) * distance * 0.91, 1 + r() * 1.61, n % 11 === 0 ? 2 : n % 2);
  }
  batch(scenery);
  return scenery;
}
