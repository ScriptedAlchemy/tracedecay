import * as T from 'three';
import { squadHash } from '../layout.ts';
import type { RepositoryEntry } from '../model.ts';
import { buildHome, type HomeStyle } from './architecture.ts';
import { estateSlots, folderLandmark } from './estateLayout.ts';
import { enamel, folderComplex } from './folderComplex.ts';
import { fileWorkshop } from './history.ts';
import { streetTree } from './streetTrees.ts';
import { ball, bevelBox, box, disc, group, panel, point } from './models.ts';
import { brush, paper } from './paint.ts';
import { region } from './region.ts';
import { foliage } from './town.ts';
import { finishSurface } from './surfaces.ts';
import { clothFlag, ironRing, turned } from './craftedProps.ts';

type Land = ReturnType<typeof region>;

export function treeAt(parent: T.Group, land: Land, x: number, z: number, seed: number, size: number) {
  const leaves = foliage[land.crowns[(seed >>> 8) % 4]!]!;
  const tree = streetTree(parent, land.tree, seed, leaves);
  tree.position.set(x, 0, z);
  tree.scale.setScalar(size);
}

export function flag(parent: T.Group, changed = 1) {
  const poleX = 2.61, poleZ = 2;
  const width = 0.97 + Math.min(0.45, 0.13 * Math.log2(Math.max(1, changed)));
  const pole = turned(parent, '#714331', [[0, 0], [0.045, 0], [0.045, 0.05],
    [0.032, 0.07], [0.032, 0.91], [0.045, 0.94], [0.045, 1], [0, 1]], 12);
  pole.position.set(poleX, 0, poleZ);
  pole.scale.y = 3.48;
  finishSurface(pole, 'timber');
  ball(parent, '#fbab35', poleX, 3.57, poleZ, 0.13);
  const banner = group(parent, poleX, 3.06, poleZ);
  banner.rotation.y = Math.PI / 4;
  banner.name = 'changed-file-flag';
  const fittings = group(banner);
  for (const side of [-1, 1]) {
    ironRing(fittings, '#d49138', 0.018, side * 0.28, 0, 0.048, 0.06);
    disc(fittings, '#d49138', 0, side * 0.31, 0, 0.047, 0.037);
  }
  finishSurface(fittings, 'metal');
  // Turning the shared notched cloth onto its side gives one continuous,
  // bowed swallowtail while preserving the change-count-dependent width.
  const hem = clothFlag(banner, '#c87620', width / 2, 0, 0, 0.64, width);
  hem.rotation.z = Math.PI / 2;
  finishSurface(hem, 'fabric');
  for (const side of [-1, 1]) {
    const cloth = clothFlag(banner, '!#ffce4c', width / 2, 0, side * 0.02, 0.57, width - 0.04);
    cloth.rotation.z = Math.PI / 2;
  }
  for (const side of [-1, 1]) for (let i = 1; i < 12; i++) {
    const u = i / 12, across = side * 0.46;
    const fold = Math.sin((across + 0.5) * 5.4) * 0.09 * u + 0.92 ** 5 * 0.035;
    box(banner, '!#ffe396', width * u, across * 0.57, 0.027 + fold * 0.57, 0.025, 0.008, 0.006);
  }
  box(banner, '#a64830', width * 0.31, 0.036, 0.14, 0.245, 0.245, 0.04).rotation.z = Math.PI / 4;
  box(banner, '!#ffcd47', width * 0.31, 0.036, 0.165, 0.13, 0.13, 0.022).rotation.z = Math.PI / 4;
}

// A small wooden trade sign hangs beside the gate. The exact path remains on
// the accessible world label; this sign only repeats the building's role.
function plaque(
  lot: T.Group,
  style: HomeStyle,
  label: string,
  stamp: number,
  at = { x: (style === 'mill' ? 1 : -1) * 1.97, z: 2.66, scale: 1 },
) {
  const sign = group(lot, at.x, 1.16 * at.scale, at.z);
  sign.name = 'plaque';
  sign.scale.setScalar(at.scale);
  box(sign, '#674b34', -0.5, -0.5, 0, 0.095, 1.4, 0.1);
  box(sign, '#674b34', 0.01, 0.27, 0, 1.17, 0.09, 0.1);
  bevelBox(sign, '#9d7048', -0.5, 0.2, 0, 0.13, 0.13, 0.12);
  bevelBox(sign, '#674b34', -0.32, 0.08, 0, 0.05, 0.43, 0.075).rotation.z = -0.76;
  for (const x of [-0.3, 0.3]) box(sign, '#c4a569', x, 0.13, 0, 0.025, 0.22, 0.028);
  const tile = group(sign, 0, -0.15, 0);
  tile.name = 'hanging-role-sign';
  tile.rotation.z = 0.025;
  bevelBox(tile, '#62432f', 0, 0, 0, 1.02, 0.52, 0.1);
  for (const side of [-1, 1]) {
    bevelBox(tile, '#c4a478', side * 0.497, 0, 0.047, 0.022, 0.49, 0.016);
    bevelBox(tile, '#c4a478', 0, side * 0.247, 0.047, 0.99, 0.022, 0.016);
    for (const end of [-1, 1]) ball(tile, '#d9b976', side * 0.478, end * 0.222, 0.048, 0.008);
  }
  const { c, finish } = paper(192, 112, stamp);
  c.fillStyle = '#c4a478';
  c.fillRect(0, 0, 192, 112);
  c.fillStyle = '#674b34';
  c.fillRect(5, 5, 182, 102);
  c.fillStyle = '#77583a';
  for (const y of [24, 55, 86]) c.fillRect(6, y, 180, 2);
  c.fillStyle = '#f6e8c8';
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.font = 'bold 53px Georgia, serif';
  c.fillText(label, 96, 60, 156);
  panel(tile, new T.MeshBasicMaterial({ map: finish() }), 0, 0, 0.056, 0.96, 0.46);
  ball(sign, enamel[style], -0.5, 0.36, 0, 0.06);
  finishSurface(sign, 'timber', mesh => ['BufferGeometry', 'BoxGeometry'].includes(mesh.geometry.type));
}

// A folder's lot grows from a single workshop into a terraced complex and then a skyline,
// following only its tracked file count. Everything but a change flag stays within
// plan.footprint * landmark.scale of the lot centre.
export function folderBuilding(lot: T.Group, landmark: ReturnType<typeof folderLandmark>, stamp: number) {
  const sign = folderComplex(lot, landmark, stamp);
  plaque(lot, landmark.style, landmark.label, stamp, sign);
}

export function fileBuilding(lot: T.Group, entry: RepositoryEntry, stamp: number) {
  const style = fileWorkshop(entry.path);
  box(lot, '#997252', 0, 0.02, -0.08, 3.54, 0.16, 3);

  // Vary the silhouette without implying extra edits, ownership or test results.
  const house = buildHome(
    lot,
    style,
    stamp,
    ((stamp >>> 7) % 4) as 0 | 1 | 2 | 3,
    false,
    ((stamp >>> 0) % 3) as 0 | 1 | 2,
  );
  house.position.y = 0.1;
  house.rotation.y = (((stamp >>> 10) % 9) - 4) * 0.057;
  house.scale.y = 0.9 + ((stamp >>> 16) % 6) * 0.032;
  const doorstep = house.getObjectByName('threshold')!;
  const door = lot.worldToLocal(doorstep.getWorldPosition(new T.Vector3()));
  for (let i = 0; i < 5; i++) {
    const t = i / 4;
    box(lot, i % 2 ? '#dfb98b' : '#edcf9e', door.x * (1 - t), 0.02,
      door.z + (2.63 - door.z) * t, 1.12, 0.13, (2.63 - door.z) / 4 - 0.014);
  }
  const extension = entry.extension.slice(1).toUpperCase();
  plaque(lot, style, extension.length > 0 && extension.length <= 5 ? extension : 'FILE', stamp);
  if (style === 'mill') {
    ball(house, '#3f918b', -1.6, 0.028, 1.68, 1.27, 0.06, 0.95);
    for (let i = 0; i < 5; i++)
      ball(house, '!#a7f5d7', -2.4 + i * 0.35, 0.09, 2.15 + (i % 2) * 0.16, 0.16, 0.02, 0.032);
  }
}

// Only plant on verges wide enough to clear both the arterial road and the garden.
// Keep these outside the lot so camera framing follows the building itself.
function verge(town: T.Group, land: Land, x: number, z: number, size: number, stamp: number) {
  const width = Math.abs(x) / size;
  if (width < 7.5) return;
  const garden = group(town, x, 0, z);
  garden.scale.setScalar(size);
  const random = brush(stamp ^ 0x12c47);
  const inside = -Math.sign(x);
  for (const side of [-1, 1]) {
    const span = width - (side === inside ? 2.6 : 0.8);
    for (let i = 0; i < 3; i++) {
      const cx = side * (5 + (span - 5) * (i + 0.35 + random() * 0.3) / 3);
      const cz = -5 + random() * 5;
      ball(garden, '#69893b', cx, 0.02, cz, 1.5, 0.08, 1.31);
      treeAt(garden, land, cx, cz, Math.floor(random() * 65536), 0.65 + random() * 0.64);
      for (let k = 0; k < 3; k++)
        ball(garden, k ? '#92b14b' : '#66843a', cx + k * 0.54 - 0.53, 0.23, cz + 0.88 + random() * 0.4, 0.42);
    }
    const edge = group(garden, side * (span + 4.45) / 2, 0, 1.86);
    box(edge, '#5b803b', 0, 0.21, 0, span - 4.45, 0.42, 0.56);
    for (const end of [-1, 1]) {
      const post = group(edge, end * (span - 4.45) / 2, 0, 0);
      box(post, '#ae7854', 0, 0.34, 0, 0.48, 0.68, 0.48);
      box(post, '#f6d299', 0, 0.68, 0, 0.58, 0.12, 0.58);
    }
  }
  const lamp = group(garden, inside * (width - 1.72), 0, 1.77);
  disc(lamp, '#735043', 0, 0.15, 0, 0.27, 0.3);
  disc(lamp, '#433343', 0, 1.03, 0, 0.081, 1.92);
  disc(lamp, '#403444', 0, 1.96, 0, 0.32, 0.1);
  box(lamp, '!#ffdf93', 0, 2.25, 0, 0.44, 0.51, 0.44);
  point(lamp, '#27615c', 0, 2.73, 0, 0.47, 0.49);
  ball(lamp, '#ffc451', 0, 3, 0, 0.09);
}

export function fileStreet(
  town: T.Group,
  entries: readonly RepositoryEntry[],
  seed: number,
  width: number,
  depth: number,
  previous?: ReadonlyMap<string, number>,
) {
  const land = region(seed);
  const random = brush(seed);
  const columns = 2;
  const rows = Math.max(2, Math.ceil(entries.length / columns));
  // Keep room for the largest quarter and its street sign.
  // A new neighbor must not rescale the rest of the street.
  const size = Math.min(width / columns / 9.4, depth / rows / 21);
  const slots = estateSlots(entries.map((entry) => entry.path), rows * columns, previous);
  const sites = entries.map((entry) => {
    const slot = slots.get(entry.path)!;
    const landmark = entry.folder ? folderLandmark(entry) : undefined;
    const x = ((slot % columns ? 1 : -1) * width) / 4;
    const z = ((Math.floor(slot / columns) + 0.5) / rows - 0.5) * depth;
    return { entry, slot, x, z, landmark, size: size * (landmark?.scale ?? 1) };
  });

  // Let the camera look past the outer plots when framing a corner lot.
  const w = width * 1.6,
    d = depth * 1.6;
  const { c, dab, finish, wash } = paper(1024, 1024, seed);
  c.fillStyle = wash([land.grass[1]!, land.grass[2]!, land.grass[3]!]);
  c.fillRect(0, 0, 1024, 1024);
  c.translate(512, 512);
  c.scale(1024 / w, 1024 / d);
  for (let i = 0; i < 6400; i++)
    dab(
      i % 3 ? '#fbef7352' : '#25492955',
      (random() - 0.5) * w,
      (random() - 0.5) * d,
      (0.03 + random() * 0.24) * size,
      0.062 * size,
      random() - 0.5,
    );

  const paths = new Path2D();
  paths.moveTo(0, -d / 2);
  paths.bezierCurveTo(-size, -depth / 4, 1.5 * size, depth / 4, 0, d / 2);
  for (const { x, z } of sites) {
    paths.moveTo(x, z);
    paths.bezierCurveTo(x, z + size * 4.6, x * 0.75, z + size * 4, 0, z + size * 3.5);
    paths.moveTo(x, z + size * 3.28);
    paths.quadraticCurveTo(x * 1.5, z + size * 3.9, x * 3.2, z + size * 2.6);
    dab('#394a2c66', x + size * 0.31, z, size * 3.04, size * 2.33, -0.1);
  }
  c.lineCap = 'round';
  for (const [width, color] of [
    [1.69, land.grass[1]!],
    [1.52, '#bf874d'],
    [1.35, land.road],
  ] as const) {
    c.lineWidth = width * size;
    c.strokeStyle = color;
    c.stroke(paths);
  }
  for (const { entry, x, z } of sites) {
    const paving = brush(squadHash(entry.path) ^ seed);
    dab('#39351f59', x + size * 0.27, z, size * 2.6, size * 1.86, 0.11);
    for (let i = 0; i < 5; i++)
      dab(
        '#fff0ba99',
        x,
        z + size * (1.46 + i * 0.42),
        size * (0.29 + paving() * 0.19),
        0.16 * size,
        paving() * 0.35 - 0.15,
      );
  }
  panel(town, new T.MeshBasicMaterial({ map: finish(20) }), 0, -0.015, 0, w, d).rotation.x = -Math.PI / 2;

  for (const { entry, x, z, landmark } of sites) {
    const stamp = squadHash(entry.path) ^ seed;
    const r = brush(stamp);
    verge(town, land, x, z, size, stamp);
    const lot = group(town, x, 0, z);
    lot.name = entry.path;
    lot.scale.setScalar(size);
    if (landmark) {
      const building = group(lot);
      building.scale.setScalar(landmark.scale);
      folderBuilding(building, landmark, stamp);
    } else fileBuilding(lot, entry, stamp);
    if (entry.changed) flag(lot, entry.changed);
    // Large complexes take over their garden; trees only grow clear of the footprint.
    const clear = landmark ? landmark.plan.footprint * landmark.scale + 0.45 : 0;
    for (const side of [-1, 1]) {
      for (let i = 0; i < 3; i++) {
        const tx = side * (2.85 + r() * 0.85),
          tz = -4.85 + i * 1.77 + r() * 0.67;
        const seed = Math.floor(r() * 65536),
          size = 0.52 + r() * 0.48;
        if (Math.hypot(tx, tz) < clear) continue;
        ball(lot, '#4a6537', tx, 0.02, tz, 0.94, 0.04, 0.71);
        treeAt(lot, land, tx, tz, seed, size);
      }
      const fence = group(lot, side * 3.23, 0, 1.61);
      for (const y of [0.27, 0.61]) box(fence, '#b07042', 0, y, 0, 0.11, 0.12, 2.51);
      for (let i = 0; i < 4; i++) {
        const z = i * 0.82 - 1.23;
        box(fence, '#fff0ba', 0, 0.39, z, 0.18, 0.78, 0.18);
        point(fence, '#ab623c', 0, 0.85, z, 0.18, 0.21);
      }
      for (let i = 0; i < 9; i++) {
        const z = r() * 2.1 + 0.65,
          x = side * (3.43 + r() * 0.42);
        ball(lot, i % 3 ? '#4c893c' : '#78a947', x, 0.23, z, 0.29, 0.33, 0.29);
        ball(lot, i % 3 ? '#fff3ba' : '#ff7b56', x, 0.54, z, 0.097);
      }
    }
  }
  return sites;
}
