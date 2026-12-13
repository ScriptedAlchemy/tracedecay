import * as T from 'three';
import { squadHash } from '../layout.ts';
import type { RepositoryEntry } from '../model.ts';
import { buildHome, type HomeStyle } from './architecture.ts';
import { estateSlots, folderLandmark } from './estateLayout.ts';
import { fileWorkshop } from './history.ts';
import { ball, box, disc, group, panel, point } from './models.ts';
import { brush, paper } from './paint.ts';
import { region } from './region.ts';
import { foliage } from './town.ts';

type Land = ReturnType<typeof region>;

export function treeAt(parent: T.Group, land: Land, x: number, z: number, seed: number, size: number) {
  const tree = group(parent, x, 0, z);
  tree.scale.setScalar(size);
  disc(tree, '#664130', 0, 0.72, 0, 0.14, 1.42);
  const leaves = foliage[land.crowns[(seed >>> 8) % 4]!]!;
  if (land.tree === 1) {
    for (let j = 0; j < 3; j++) point(tree, leaves[j + 1]!, 0, 1.4 + j * 0.53, 0, 1 - j * 0.18, 1.68);
  } else {
    for (let j = 0; j < 8; j++) {
      const dx = Math.cos(j * 2.4) * 0.57,
        dz = Math.sin(j * 2.4) * 0.57;
      ball(
        tree,
        leaves[1 + Math.floor(j / 2)]!,
        dx,
        1.31 + j * 0.19,
        dz,
        0.72,
        land.tree === 2 ? 1.08 : 0.81,
        0.74,
      );
    }
  }
}

export function flag(parent: T.Group, changed = 1) {
  const width = 0.97 + Math.min(0.45, 0.13 * Math.log2(Math.max(1, changed)));
  box(parent, '#714331', 2.61, 1.74, 1.26, 0.09, 3.48, 0.09);
  ball(parent, '#fbab35', 2.61, 3.57, 1.26, 0.13);
  box(parent, '!#ffcd47', 2.605 + width / 2, 3.06, 1.26, width, 0.65, 0.08);
}

const enamel: Record<HomeStyle, string> = {
  mill: '#195b83',
  observatory: '#583970',
  forge: '#9e3823',
  cottage: '#734327',
  glasshouse: '#12655f',
  library: '#942e4c',
};

// A small painted tile faces the camera at the gate. It belongs to the
// model, so it stays with the right building throughout a zoom.
function plaque(lot: T.Group, style: HomeStyle, label: string, stamp: number) {
  const side = style === 'mill' ? 1 : -1;
  const sign = group(lot, side * 1.97, 1.07, 2.66);
  for (const x of [-0.54, 0.54]) box(sign, '#653524', x, -0.6, 0, 0.12, 1.2, 0.12);
  const tile = group(sign);
  tile.rotation.x = -0.61;
  box(tile, '#723723', 0, 0, 0, 1.81, 1.09, 0.14);
  const { c, finish } = paper(192, 112, stamp);
  c.fillStyle = '#ffebb8';
  c.fillRect(0, 0, 192, 112);
  c.fillStyle = enamel[style];
  c.fillRect(5, 5, 182, 102);
  c.fillStyle = '#fff4cd';
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.font = 'bold 65px monospace';
  c.fillText(label, 96, 61, 158);
  panel(tile, new T.MeshBasicMaterial({ map: finish() }), 0, 0, 0.081, 1.71, 0.99);
}

export function folderBuilding(lot: T.Group, landmark: ReturnType<typeof folderLandmark>, stamp: number) {
  const { style, label, stage, height } = landmark;
  disc(lot, '#916b46', 0, 0.02, 0, 2.91, 0.1).scale.z *= 0.88;
  disc(lot, '#f7db9a', 0, 0.075, 0, 2.8, 0.05).scale.z *= 0.88;
  const home = buildHome(lot, style, stamp, stage, false);
  home.position.y = 0.1;
  home.scale.y = height;
  home.rotation.y = (((stamp >>> 10) % 9) - 4) * 0.04;
  plaque(lot, style, label, stamp);
}

export function fileBuilding(lot: T.Group, entry: RepositoryEntry, stamp: number) {
  const style = fileWorkshop(entry.path);
  // Vary the silhouette without implying extra edits, ownership or test results.
  const house = buildHome(
    lot,
    style,
    stamp,
    ((stamp >>> 7) % 4) as 0 | 1 | 2 | 3,
    false,
    ((stamp >>> 0) % 3) as 0 | 1 | 2,
  );
  house.rotation.y = (((stamp >>> 10) % 9) - 4) * 0.057;
  house.scale.y = 0.9 + ((stamp >>> 16) % 6) * 0.032;
  const extension = entry.extension.slice(1).toUpperCase();
  plaque(lot, style, extension.length > 0 && extension.length <= 5 ? extension : 'FILE', stamp);
  if (style === 'mill') {
    ball(house, '#3f918b', -1.6, 0.028, 1.68, 1.27, 0.06, 0.95);
    for (let i = 0; i < 5; i++)
      ball(house, '!#a7f5d7', -2.4 + i * 0.35, 0.09, 2.15 + (i % 2) * 0.16, 0.16, 0.02, 0.032);
  }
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
  const size = Math.min(width / columns / 9.4, depth / rows / 14.6);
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
    const lot = group(town, x, 0, z);
    lot.name = entry.path;
    lot.scale.setScalar(size);
    if (landmark) {
      const building = group(lot);
      building.scale.setScalar(landmark.scale);
      folderBuilding(building, landmark, stamp);
    } else fileBuilding(lot, entry, stamp);
    if (entry.changed) flag(lot, entry.changed);
    for (const side of [-1, 1]) {
      for (let i = 0; i < 3; i++) {
        const tx = side * (2.85 + r() * 0.85),
          tz = -4.85 + i * 1.77 + r() * 0.67;
        ball(lot, '#4a6537', tx, 0.02, tz, 0.94, 0.04, 0.71);
        treeAt(lot, land, tx, tz, Math.floor(r() * 65536), 0.52 + r() * 0.48);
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
