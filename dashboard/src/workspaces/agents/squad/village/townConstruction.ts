import * as T from 'three';
import { archedFrame, archedPanel, curvedBracket } from './architecturalProfiles.ts';
import { bevelBox, group, tau, v } from './models.ts';
import { clayTile, tiledGable } from './roofTiles.ts';
import { finishSurface } from './surfaces.ts';
import { tone } from './springJoinery.ts';

export const roundRoofProfile = [
  [1.74, 2.18], [1.55, 2.33], [1.284, 2.62], [0.938, 3.02], [0.624, 3.52],
  [0.405, 3.92], [0.21, 4.37], [0.041, 4.93], [0, 4.95],
];

/** Follow the existing bell-shaped roof without widening its eave. */
export function roundHouseDetails(home: T.Group, roof: T.Material) {
  const covering = group(home);
  covering.name = 'curved-roof-courses';
  for (let row = 0; row < roundRoofProfile.length - 2; row++) {
    const [lower, bottom] = roundRoofProfile[row]!;
    const [upper, top] = roundRoofProfile[row + 1]!;
    const radius = (lower! + upper!) / 2, run = lower! - upper!, rise = top! - bottom!;
    const length = Math.hypot(run, rise);
    const columns = Math.max(6, Math.min(36, Math.ceil(tau * radius / 0.28)));
    for (let column = 0; column < columns; column++) {
      const angle = (column + (row % 2) * 0.5) * tau / columns;
      const across = v(Math.cos(angle), 0, -Math.sin(angle));
      const down = v(run * Math.sin(angle), -rise, run * Math.cos(angle)).normalize();
      const normal = down.clone().cross(across).normalize();
      const width = tau * radius / columns * 0.96;
      const at = v((radius - (row ? 0 : 0.03)) * Math.sin(angle), (bottom! + top!) / 2,
        (radius - (row ? 0 : 0.03)) * Math.cos(angle));
      if (row) at.addScaledVector(normal, 0.008);
      const tile = clayTile(covering, '#ffffff', at.x, at.y, at.z, width,
        length * (row ? 1.04 : 0.9), Math.min(0.36, width * 1.2));
      tile.quaternion.setFromRotationMatrix(new T.Matrix4().makeBasis(across, normal, down));
      // The caller owns the roof palette and authored texture.
      tile.material = roof;
      tile.castShadow = tile.receiveShadow = !(roof instanceof T.MeshBasicMaterial) && !roof.transparent;
    }
  }

  const stone = group(home);
  stone.name = 'round-foundation';
  for (let row = 0; row < 2; row++) for (let column = 0; column < 24; column++) {
    const angle = (column + row * 0.5) * tau / 24;
    const block = bevelBox(stone, ['#9b816a', '#b39c7c', '#8c7767'][(row + column) % 3]!,
      Math.sin(angle) * 1.326, 0.07 + row * 0.16, Math.cos(angle) * 1.326,
      0.33, 0.145, 0.06);
    block.rotation.y = angle;
  }
  finishSurface(stone, 'stone');

  const joinery = group(home);
  joinery.name = 'carved-eave-supports';
  for (let i = 0; i < 12; i++) {
    const angle = (i + 0.5) * tau / 12;
    const support = group(joinery, Math.sin(angle) * 1.29, 2.12, Math.cos(angle) * 1.29);
    support.rotation.y = angle;
    curvedBracket(support, '#9f5136', 0, 0, 0, 0.075, 0.28, 0.24);
  }
  finishSurface(joinery, 'timber');

  const dormer = home.getObjectByName('dormer');
  if (dormer) {
    const tiles = tiledGable(dormer, 0.66, 0.395, 0.29, 0.26, ['#ffffff'], 0.1);
    tiles.traverse(part => {
      if (!(part instanceof T.Mesh)) return;
      part.material = roof;
      part.castShadow = part.receiveShadow = !(roof instanceof T.MeshBasicMaterial) && !roof.transparent;
    });
  }
}

function districtWindow(parent: T.Object3D, x: number, z: number, turn = 0) {
  const window = group(parent, x, 0.45, z);
  window.name = 'district-window';
  window.rotation.y = turn;
  archedFrame(window, '#71463c', 0, -0.25, 0, 0.34, 0.5, 0.065);
  archedPanel(window, '!#ffdfa0', 0, -0.19, 0.04, 0.26, 0.38, 0.014);
  bevelBox(window, '#764c46', 0, -0.015, 0.075, 0.025, 0.37, 0.025);
  bevelBox(window, '#764c46', 0, -0.23, 0.047, 0.38, 0.045, 0.11);
}

/** One occupied level. Detail stays inside the original body and roof envelope. */
export function districtStorey(parent: T.Group, ground: boolean) {
  for (const side of [-1, 1]) {
    districtWindow(parent, side * 0.6, 0, side * Math.PI / 2);
    for (const end of [-1, 1])
      bevelBox(parent, '#71463c', side * 0.56, 0.43, end * 0.56, 0.08, 0.75, 0.08);
  }
  if (ground) {
    const entry = group(parent, 0, 0, 0.6);
    entry.name = 'district-entry';
    archedFrame(entry, '#71463c', 0, 0.08, 0, 0.48, 0.65, 0.075);
    archedPanel(entry, '#596e61', 0, 0.1, 0.025, 0.36, 0.54, 0.025);
    for (const x of [-0.11, 0, 0.11])
      bevelBox(entry, '#764c46', x, 0.31, 0.058, 0.008, 0.35, 0.01);
    archedPanel(entry, '!#ffdfa0', 0, 0.49, 0.06, 0.19, 0.12, 0.008);
    bevelBox(entry, '#d6ad64', 0.12, 0.34, 0.075, 0.035, 0.035, 0.035);
  } else for (const side of [-1, 1]) districtWindow(parent, side * 0.27, 0.6);
  finishSurface(parent, 'timber');
}

/** Curved tile courses sit above the old roof deck; its outer edge stays fixed. */
export function districtRoof(parent: T.Group, height: number, color: string) {
  tiledGable(parent, 1.18, 1.16, height - 0.02, 0.53,
    [color, tone(color, 0.035), tone(color, -0.025)], 0.12, false);
  const stack = group(parent, 0.34, height, -0.31);
  stack.name = 'chimney-courses';
  for (let row = 0; row < 5; row++) for (const side of [-1, 1]) {
    const tint = row % 2 ? '#9b6150' : '#804739';
    bevelBox(stack, tint, side * 0.112, 0.18 + row * 0.165, 0, 0.018, 0.145, 0.25);
    for (const half of [-1, 1])
      bevelBox(stack, tint, half * 0.056, 0.18 + row * 0.165, side * 0.126, 0.104, 0.145, 0.018);
  }
  bevelBox(stack, '#804739', 0, 0.96, 0, 0.29, 0.055, 0.31);
  finishSurface(stack, 'terracotta');
}
