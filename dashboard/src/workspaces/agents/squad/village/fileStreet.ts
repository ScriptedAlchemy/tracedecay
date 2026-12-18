import * as T from 'three';
import type { RepositoryEntry } from '../model.ts';
import { buildHome, type HomeStyle } from './architecture.ts';
import type { folderLandmark } from './estateLayout.ts';
import { enamel, folderComplex } from './folderComplex.ts';
import { fileWorkshop } from './history.ts';
import { ball, bevelBox, box, disc, group, panel } from './models.ts';
import { paper } from './paint.ts';
import { finishSurface } from './surfaces.ts';
import { clothFlag, ironRing, turned } from './craftedProps.ts';

export function flag(lot: T.Group, changed = 1, at = { x: 2.61, z: 2, scale: 1 }) {
  const parent = group(lot, at.x, 0, at.z);
  parent.scale.setScalar(at.scale);
  const width = 0.97 + Math.min(0.45, 0.13 * Math.log2(Math.max(1, changed)));
  const pole = turned(parent, '#714331', [[0, 0], [0.045, 0], [0.045, 0.05],
    [0.032, 0.07], [0.032, 0.91], [0.045, 0.94], [0.045, 1], [0, 1]], 12);
  pole.scale.y = 3.48;
  finishSurface(pole, 'timber');
  ball(parent, '#fbab35', 0, 3.57, 0, 0.13);
  const banner = group(parent, 0, 3.06, 0);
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
  return parent;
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
