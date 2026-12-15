import * as T from 'three';
import { archedFrame, archedPanel, curvedBracket } from '../../src/workspaces/agents/squad/village/architecturalProfiles.ts';
import { ball, bevelBox, box, disc, group, lathe, point, tau, v } from '../../src/workspaces/agents/squad/village/models.ts';
import { paper } from '../../src/workspaces/agents/squad/village/paint.ts';
import { clayTile, tiledGable } from '../../src/workspaces/agents/squad/village/roofTiles.ts';
import { finishSurface } from '../../src/workspaces/agents/squad/village/surfaces.ts';

export function shingles(colors: readonly string[]) {
  const { c, dab, random: r, finish } = paper(768, 512, 21);
  c.fillStyle = colors[0]!;
  c.fillRect(0, 0, 768, 512);
  for (let row = 11; row >= -2; row--) {
    const w = 768 / (row < 4 ? 14 : 24);
    for (let x = -w + ((row % 2) * w) / 2; x < 768 + w; x += w) {
      const y = 44 * row + r() * 9;
      c.fillStyle = colors[Math.floor(r() * colors.length)]!;
      c.strokeStyle = '#43223965';
      c.lineWidth = 2;
      c.beginPath();
      c.moveTo(x, y);
      c.lineTo(x + w, y);
      c.lineTo(x + w, y + 51);
      c.quadraticCurveTo(x + w * 0.6, y + 76, x, y + 55);
      c.closePath();
      c.fill();
      c.stroke();
      for (let i = 0; i < 9; i++)
        dab(
          i % 3 ? '#ffffff16' : '#47152722',
          x + w * r(),
          y + 17 + r() * 35,
          0.3 + r() * 1.8,
          4 + r() * 10,
          0.11,
        );
      dab('#ffecbe5c', x + w * 0.4, y + 58, w * 0.24, 1.6, 0.13);
    }
  }
  return finish(26);
}

const roundRoofProfile = [
  [1.74, 2.18], [1.55, 2.33], [1.284, 2.62], [0.938, 3.02], [0.624, 3.52],
  [0.405, 3.92], [0.21, 4.37], [0.041, 4.93], [0, 4.95],
];

/** Follow the existing bell-shaped roof without widening its eave. */
function roundHouseDetails(home: T.Group, roof: T.Material) {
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

const oak = '#6b3934',
  cedar = '#9f5136',
  cream = '#ffe1a6',
  chocolate = '#4b2b34',
  gold = '#e9a044',
  light = '!#fff1a1';

function windowPane(p: T.Object3D, x: number, y: number, z: number, s: number) {
  const frame = group(p, x, y, z);
  frame.name = 'window';
  frame.scale.setScalar(s);
  archedFrame(frame, chocolate, 0, -0.43, 0, 0.7, 0.86, 0.12);
  archedPanel(frame, light, 0, -0.35, 0.071, 0.54, 0.7, 0.014);
  box(frame, oak, 0, 0, 0.138, 0.048, 0.73, 0.045);
  box(frame, oak, 0, 0.058, 0.138, 0.56, 0.06, 0.051);
  box(frame, cedar, 0, -0.386, 0.08, 0.792, 0.094, 0.244);
}

export function house(
  p: T.Object3D,
  roof: T.Material,
  x: number,
  z: number,
  size: number,
  turn: number,
  wall: string,
) {
  const h = group(p, x, 0, z);
  h.rotation.y = turn;
  h.scale.setScalar(size);
  disc(h, '#816055', 0, 0.16, 0, 1.37, 0.38);
  disc(h, wall, 0, 1.23, 0, 1.32, 1.93);
  for (const y of [0.39, 1.89, 2.11]) disc(h, oak, 0, y, 0, 1.36, 0.097);
  for (let i = 0; i < 12; i++) {
    const side = group(h);
    side.rotation.y = (i * tau) / 12;
    box(side, cedar, 0.349, 1.23, 1.28, 0.093, 1.79, 0.085);
    if (i % 2 === 0 && i !== 0) windowPane(side, 0, 1.27, 1.301, 0.93);
    if (i % 2 === 1) {
      const bar = box(side, cedar, 0, 1.598, 1.306, 0.092, 0.864, 0.092);
      bar.rotation.z = i % 4 === 1 ? 0.64 : -0.64;
    }
  }
  const door = group(h, 0, 0, 1.32);
  door.name = 'door';
  archedFrame(door, oak, 0, -0.025, -0.045, 0.822, 1.56, 0.16);
  archedPanel(door, '#276963', 0, 0.005, 0.05, 0.665, 1.44, 0.035);
  for (const x of [-0.22, -0.11, 0, 0.11, 0.22])
    box(door, cedar, x, 0.56, 0.088, 0.008, 1.03, 0.012);
  for (const y of [0.38, 0.78]) box(door, oak, -0.23, y, 0.102, 0.18, 0.043, 0.024);
  ball(door, light, 0, 1.116, 0.14, 0.162, 0.168, 0.036);
  ball(door, gold, 0.221, 0.606, 0.146, 0.061);
  for (let j = 0; j < 3; j++)
    box(door, '#b99575', 0, 0.18 - j * 0.065, 0.18 + j * 0.16, 1.08 + j * 0.1, 0.131, 0.29);
  for (const s of [-1, 1]) {
    box(door, oak, s * 0.606, 1.51, -0.09, 0.16, 0.319, 0.2);
    box(door, light, s * 0.606, 1.511, 0.02, 0.113, 0.234, 0.054);
    point(door, oak, s * 0.606, 1.738, -0.09, 0.19, 0.14);
  }
  disc(h, chocolate, 0, 2.18, 0, 1.64, 0.108);
  lathe(h, roof, roundRoofProfile);
  ball(h, gold, 0, 4.92, 0, 0.115);
  disc(h, oak, 0, 5.19, 0, 0.024, 0.56);
  box(h, '#dd4630', 0.28, 5.32, 0, 0.553, 0.219, 0.04).rotation.z = 0.091;
  box(h, '#edc286', -0.998, 3.167, -0.152, 0.341, 1.345, 0.348);
  for (const y of [3.57, 3.761]) box(h, cedar, -0.998, y, -0.152, 0.421, 0.106, 0.415);
  const dormer = group(h, 0, 2.73, 1.178);
  dormer.name = 'dormer';
  box(dormer, cream, 0, 0, 0, 0.66, 0.585, 0.395);
  windowPane(dormer, 0, 0, 0.21, 0.663);
  for (const s of [-1, 1]) box(dormer, oak, s * 0.234, 0.331, 0, 0.68, 0.116, 0.72).rotation.z = -s * 0.72;
  roundHouseDetails(h, roof);
  finishSurface(h, 'timber', mesh => [oak, cedar, chocolate, '#276963'].includes(mesh.userData.tint));
  finishSurface(h, 'stone', mesh => mesh.userData.tint === '#816055');
  finishSurface(h, 'metal', mesh => mesh.userData.tint === gold);
  return h;
}
