import * as T from 'three';
import { archedFrame, archedPanel } from './architecturalProfiles.ts';
import { cagedLantern } from './craftedProps.ts';
import { ball, batch, beam, box, disc, group, panel, point, shape, v } from './models.ts';
import type { Block, Definition, Operation } from './program.ts';
import { shorten, subject, type BenchOperation } from './operationLabel.ts';
import { declarationSign } from './declarationSigns.ts';
import { pegs } from './springJoinery.ts';
import { archWindow } from './springShopDetails.ts';
import { finishSurface } from './surfaces.ts';

const oak = '#864d2b', oakDark = '#513323', oakLight = '#ae7345';
const iron = '#3f413d', brass = '#cf9845', brassLight = '#eed08a';
const gilt = '#ffc65a';
const oxblood = '#983f30', green = '#537c56', enamel = '#385e54', pearl = '#ebd6a6';
const timberTints = [oak, oakDark, oakLight];
const metalTints = [iron, brass, brassLight, gilt];

const ringProfile = new T.TorusGeometry(1, 0.14, 6, 20);
const tokenProfile = new T.OctahedronGeometry(1);
const glassProfile = new T.LatheGeometry([
  [0.17, -0.24], [0.18, -0.19], [0.16, -0.13], [0.1, -0.07], [0.036, -0.02],
  [0.036, 0.02], [0.1, 0.07], [0.16, 0.13], [0.18, 0.19], [0.17, 0.24],
].map(([x, y]) => new T.Vector2(x, y)), 24);
for (const profile of [ringProfile, tokenProfile, glassProfile]) profile.userData.shared = true;

export const operationNames: Record<Operation['kind'], string> = {
  input: 'Input hopper', operation: 'Gear train', branch: 'Switch gate', loop: 'Return wheel',
  call: 'Call pipe', read: 'Reading stand', write: 'Stamping press', await: 'Holding glass',
  return: 'Dispatch chute', throw: 'Release lever', closure: 'Binding frame', unknown: 'Sealed housing',
};

const outputs: Record<Block['exits'][number]['kind'], readonly [string, string]> = {
  next: ['Next', enamel], true: ['True', green], false: ['False', '#53678e'], repeat: ['Repeat', enamel],
  resolve: ['Resolve', green], reject: ['Reject', oxblood], throw: ['Throw', oxblood],
  return: ['Return', enamel], unknown: ['Unknown', iron],
};

function face(p: T.Group, tint: string, x: number, y: number, z: number, radius: number, depth: number) {
  const m = disc(p, tint, x, y, z, radius, depth);
  m.rotation.x = Math.PI / 2;
  return m;
}

function rim(p: T.Group, x: number, y: number, z: number, radius: number, tint = brass) {
  return shape(p, ringProfile, tint, x, y, z, radius);
}

function plaque(p: T.Group, label: string, y: number, z: number, width: number, height: number, tint = enamel,
  caption?: string) {
  box(p, oakDark, 0, y, z - 0.016, width + 0.084, height + 0.074, 0.062);
  box(p, brass, 0, y, z + 0.009, width + 0.035, height + 0.035, 0.027);
  box(p, tint, 0, y, z + 0.024, width, height, 0.018);
  pegs(p, [[-width / 2 + 0.022, y], [width / 2 - 0.022, y]], z + 0.036, 0.01);
  if (typeof document === 'undefined') return;
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = Math.ceil(512 * height / width);
  const ink = canvas.getContext('2d');
  if (!ink) return;
  ink.textAlign = 'center';
  ink.textBaseline = 'middle';
  if (caption) {
    ink.fillStyle = '#ffcf79';
    ink.font = 'bold ' + Math.round(canvas.height * 0.32) + 'px sans-serif';
    ink.fillText(caption, canvas.width / 2, canvas.height * 0.25, canvas.width - 60);
  }
  ink.fillStyle = '#fff4cd';
  ink.font = 'bold ' + Math.round(canvas.height * (caption ? 0.48 : 0.67)) + 'px Georgia, serif';
  ink.fillText(label, canvas.width / 2, canvas.height * (caption ? 0.68 : 0.52), canvas.width - 52);
  const texture = new T.CanvasTexture(canvas);
  texture.colorSpace = T.SRGBColorSpace;
  panel(p, new T.MeshBasicMaterial({ map: texture, alphaTest: 0.35, toneMapped: false }), 0, y, z + 0.035, width, height);
}

function joinery(p: T.Group) {
  finishSurface(p, 'timber', mesh => timberTints.includes(mesh.userData.tint));
  finishSurface(p, 'metal', mesh => metalTints.includes(mesh.userData.tint));
  batch(p);
}

function shell(p: T.Group, title: string, block: number, selected: number, count: number) {
  plaque(group(p, 0, 0, -3.18), shorten(title, 23), 2.661, 0, 2.65, 0.29);
  plaque(group(p, -1.91, 0, -3.18), 'Block ' + (block + 1), 2.661, 0, 0.95, 0.22, oakDark);
  plaque(group(p, 1.91, 0, -3.18), count ? (selected + 1) + ' / ' + count : '0 steps', 2.661, 0, 0.95, 0.22, oakDark);
  const frontLight = new T.PointLight('#ffe4b9', 14, 10, 2);
  frontLight.position.set(0, 2.5, 1.2);
  const rearLight = new T.PointLight('#ffe6bf', 8, 7, 2);
  rearLight.position.set(0, 2.42, -2.16);
  p.add(frontLight, rearLight);
  joinery(p);
}

function gear(p: T.Group, x: number, y: number, z: number, radius: number, teeth: number, tint = brass) {
  face(p, iron, x, y, z, radius * 0.9, 0.042);
  rim(p, x, y, z + 0.022, radius * 0.77, tint);
  for (let i = 0; i < teeth; i++) {
    const angle = i * Math.PI * 2 / teeth;
    const tooth = box(p, tint, x + Math.cos(angle) * radius, y + Math.sin(angle) * radius, z,
      radius * 0.3, radius * 0.26, 0.047);
    tooth.rotation.z = angle;
  }
  for (let i = 0; i < 6; i++) {
    const angle = i * Math.PI / 3;
    beam(p, tint, v(x, y, z + 0.031), v(x + Math.cos(angle) * radius * 0.76,
      y + Math.sin(angle) * radius * 0.76, z + 0.031), radius * 0.052);
  }
  face(p, brassLight, x, y, z + 0.055, radius * 0.24, 0.05);
}

function shaft(p: T.Group, tint: string, points: T.Vector3[], radius: number) {
  for (let i = 1; i < points.length; i++) beam(p, tint, points[i - 1]!, points[i]!, radius);
  for (const point of points.slice(1, -1)) ball(p, tint, point.x, point.y, point.z, radius);
}

function port(p: T.Group, x: number, y: number, z: number, radius: number, tint = brass) {
  face(p, iron, x, y, z, radius * 1.18, 0.052);
  rim(p, x, y, z + 0.033, radius, tint);
  face(p, '#292925', x, y, z + 0.029, radius * 0.8, 0.016);
}

function chute(p: T.Group, lowerAt: number, riseAt: number, tint: string) {
  const lower = v(lowerAt, 0.05, 0.32);
  const upper = v(riseAt, 0.48, -0.08);
  for (const x of [-0.13, 0.13]) {
    const a = lower.clone().add(v(x, 0, 0)), b = upper.clone().add(v(x, 0, 0));
    beam(p, tint, a, b, 0.027);
  }
  for (let i = 0; i <= 9; i++) {
    const at = lower.clone().lerp(upper, i / 9);
    box(p, i % 2 ? oak : oakLight, at.x, at.y - 0.027, at.z, 0.28, 0.047, 0.054);
  }
}

// Only the selected, full-size bench has articulated parts. Batch each moving
// assembly around its own pivot before the bench collects the stationary trim.
type Pose = (opened: number) => void;
function articulated(parts: T.Group[], pose: Pose, movable: boolean) {
  pose(1);
  if (!movable) return;
  for (const part of parts) joinery(part);
  return pose;
}

function switchGate(p: T.Group, movable: boolean) {
  box(p, oakDark, 0, .051, 0, .96, .102, .45);
  box(p, brass, 0, .112, 0, .92, .029, .4);
  const lift = group(p);
  lift.name = 'guard-crosshead';
  beam(lift, brass, v(-.39, .63, 0), v(.39, .63, 0), .026);
  for (const side of [-1, 1]) {
    const x = side * .39;
    // Both sight glasses reveal the very same crosshead. A snapshot cannot
    // say which way the guard went, or even whether it ran.
    disc(p, enamel, x, .22, 0, .094, .214);
    for (const y of [.131, .306, .584]) {
      disc(p, iron, x, y, 0, .102, .056);
      disc(p, brass, x, y, 0, .111, .032);
    }
    disc(p, new T.MeshStandardMaterial({ color: '#ffe4ae', roughness: .16,
      transparent: true, opacity: .24, depthWrite: false }), x, .445, 0, .084, .244);
    for (const edge of [-1, 1]) disc(p, brassLight, x + edge * .082, .445, .028, .011, .248);
    disc(lift, brassLight, x, .534, 0, .022, .202);
    disc(lift, brass, x, .433, 0, .074, .044);
    disc(lift, iron, x, .433, 0, .075, .014);
    ball(lift, brass, x, .632, 0, .046);
    face(p, brass, x, .22, .092, .082, .043);
    face(p, pearl, x, .22, .118, .066, .014);
    rim(p, x, .22, .124, .067, brassLight);
    beam(p, iron, v(x, .203, .137), v(x, .265, .137), .009);
  }
  face(p, iron, 0, .355, .045, .316, .21);
  face(p, enamel, 0, .355, .156, .261, .021);
  rim(p, 0, .355, .152, .276, gilt);
  for (let i = -4; i <= 4; i++) {
    const tick = group(p, 0, .355, .175);
    tick.rotation.z = i * .35;
    box(tick, pearl, 0, .195, 0, .015, i % 2 ? .036 : .064, .014);
  }
  face(p, brass, 0, .307, .197, .087, .067);
  const handle = group(p, 0, .307, .237);
  handle.name = 'guard-lever';
  beam(handle, brassLight, v(), v(0, .295, 0), .024);
  disc(handle, brass, 0, .207, 0, .042, .048);
  ball(handle, oxblood, 0, .295, 0, .063);
  face(handle, iron, 0, 0, 0, .047, .032);
  // Pitch towards the viewer, never left or right toward either output.
  return articulated([lift, handle], opened => {
    handle.rotation.x = .58 * (1 - opened);
    lift.position.y = .084 * (1 - opened);
  }, movable);
}

function callPipe(p: T.Group, binding: Operation['binding'], movable: boolean) {
  box(p, oakDark, 0, .055, -.035, .924, .11, .46);
  box(p, brass, 0, .119, -.035, .926, .026, .47);
  archedPanel(p, enamel, -.084, .09, -.23, .63, .534, .22);
  archedFrame(p, oakLight, -.084, .09, -.01, .63, .534, .043);
  shaft(p, brass, [v(-.397, .12, -.04), v(-.397, .52, -.04), v(-.27, .65, -.04),
    v(.23, .65, -.04), v(.36, .52, -.04), v(.36, .465, .28)], .067);
  for (const x of [-.187, .143]) {
    beam(p, iron, v(x - .041, .65, -.04), v(x + .041, .65, -.04), .087);
    beam(p, brassLight, v(x - .018, .65, -.04), v(x + .018, .65, -.04), .102);
  }
  disc(p, enamel, .36, .28, .196, .095, .326);
  disc(p, brass, .36, .15, .196, .114, .044);
  port(p, .36, .465, .303, .139, binding === 'candidate' ? '#db8a29' : brass);
  if (!binding || binding === 'unresolved') face(p, iron, .36, .465, .352, .122, .024);

  const axle = group(p, -.103, .333, .088);
  const wheel = group(axle);
  wheel.name = 'call-flywheel';
  gear(wheel, 0, 0, 0, .205, 12, gilt);
  const radius = .109, length = .279;
  face(wheel, brass, radius, 0, .084, .037, .115);
  const rod = group(axle);
  rod.name = 'call-rod';
  box(rod, brassLight, length / 2, 0, 0, length, .047, .034);
  for (const x of [0, length]) {
    face(rod, brass, x, 0, 0, .05, .045);
    face(rod, iron, x, 0, .024, .029, .021);
  }
  const piston = group(axle);
  piston.name = 'call-piston';
  beam(piston, brassLight, v(0, 0, .103), v(.225, 0, .103), .027);
  face(piston, iron, 0, 0, .105, .041, .048);
  beam(axle, brass, v(.375, 0, .103), v(.463, 0, .103), .064);
  return articulated([wheel, rod, piston], opened => {
    // The inspection stroke has one degree of freedom. Constrain the pin
    // to its cylinder and keep the connecting rod at a constant length.
    const angle = 2.91 - opened * 1.9;
    const y = radius * Math.sin(angle), x = radius * Math.cos(angle);
    wheel.rotation.z = angle;
    rod.position.set(x, y, .141);
    rod.rotation.z = -Math.asin(y / length);
    piston.position.x = x + Math.sqrt(length ** 2 - y ** 2);
  }, movable);
}

export function machinery(p: T.Group, kind: Operation['kind'], binding: Operation['binding'], movable = false) {
  switch (kind) {
    case 'input':
      chute(p, 0.06, -0.12, brass);
      box(p, oakDark, -0.12, 0.46, -0.14, 0.61, 0.11, 0.38);
      for (const x of [-0.385, 0.145]) box(p, oak, x, 0.56, -0.15, 0.085, 0.23, 0.39);
      box(p, oak, -0.12, 0.58, -0.32, 0.56, 0.27, 0.06);
      for (const x of [-0.385, 0.145]) {
        box(p, brass, x, 0.68, -0.15, 0.106, 0.042, 0.41);
        box(p, iron, x, 0.56, 0.05, 0.075, 0.22, 0.018);
        for (const y of [0.5, 0.63]) face(p, brassLight, x, y, 0.063, 0.018, 0.013);
        beam(p, oakDark, v(x, 0, -0.24), v(x, 0.46, -0.24), 0.042);
        disc(p, brass, x, 0.04, -0.24, 0.062, 0.08);
      }
      for (let i = 0; i < 3; i++) {
        const form = group(p, -0.12 + i * 0.03, 0.61 - i * 0.025, -0.21 + i * 0.076);
        form.rotation.set(-0.19, 0, 0.09 - i * 0.094);
        box(form, i === 1 ? '#ddac6b' : pearl, 0, 0, 0, 0.31, 0.24, 0.026);
        for (const y of [0.04, 0.073]) box(form, oak, 0, y, 0.014, 0.19, 0.012, 0.004);
      }
      beam(p, brass, v(-0.39, 0.53, 0.07), v(0.145, 0.53, 0.07), 0.031);
      break;
    case 'operation': {
      archedPanel(p, enamel, -0.12, 0, -0.17, 0.69, 0.65, 0.21);
      archedFrame(p, brass, -0.12, 0, 0.04, 0.69, 0.65, 0.026);
      box(p, iron, 0, 0.044, 0, 0.95, 0.088, 0.36);
      const drive = group(p, -.16, .32, .07), pinion = group(p, .28, .22, .07);
      gear(drive, 0, 0, 0, .26, 12);
      gear(pinion, 0, 0, 0, .16, 8, brassLight);
      return articulated([drive, pinion], opened => {
        drive.rotation.z = opened * Math.PI / 3;
        pinion.rotation.z = -drive.rotation.z * 12 / 8;
      }, movable);
    }
    case 'branch':
      return switchGate(p, movable);
    case 'loop':
      box(p, oakDark, 0, 0.16, -0.14, 0.66, 0.3, 0.16);
      gear(p, 0, 0.35, 0.075, 0.295, 14);
      rim(p, 0, 0.35, 0.065, 0.285, iron);
      rim(p, 0, 0.35, 0.128, 0.315, gilt);
      for (const side of [-1, 1])
        point(p, brassLight, side * 0.314, 0.35, 0.129, 0.083, 0.154).rotation.z = side < 0 ? 0 : Math.PI;
      beam(p, brass, v(0.18, 0.51, 0.103), v(0.18, 0.51, 0.29), 0.025);
      ball(p, oakLight, 0.185, 0.51, 0.297, 0.045);
      break;
    case 'call':
      return callPipe(p, binding, movable);
    case 'read': {
      const stand = group(p, 0, 0.29, 0);
      stand.rotation.x = -0.43;
      box(stand, oak, 0, 0, -0.07, 0.72, 0.5, 0.07);
      box(stand, oakLight, 0, -0.246, 0.02, 0.75, 0.065, 0.19);
      for (const side of [-1, 1]) {
        const leaf = group(stand, side * 0.15, 0, 0.075);
        leaf.rotation.y = -side * 0.17;
        box(leaf, enamel, 0, 0, -0.049, 0.327, 0.412, 0.053);
        box(leaf, pearl, 0, 0, 0, 0.298, 0.377, 0.074);
        for (let i = 0; i < 6; i++)
          box(leaf, oak, 0, 0.116 - i * 0.048, 0.039, i % 3 ? 0.21 : 0.155, 0.011, 0.004);
      }
      box(stand, oxblood, -0.067, -0.066, 0.116, 0.041, 0.34, 0.015);
      rim(stand, 0.163, 0.031, 0.195, 0.124, gilt);
      beam(stand, oakDark, v(0.249, -0.055, 0.195), v(0.392, -0.198, 0.195), 0.031);
      for (const side of [-1, 1]) beam(p, oakDark, v(side * 0.26, 0, -0.21), v(side * 0.26, 0.42, -0.04), 0.05);
      break;
    }
    case 'write':
      box(p, iron, 0, 0.065, 0, 0.72, 0.13, 0.56);
      box(p, pearl, -0.05, 0.149, 0.16, 0.48, 0.028, 0.25);
      box(p, enamel, 0, 0.31, -0.21, 0.51, 0.52, 0.115);
      box(p, enamel, 0, 0.54, -0.02, 0.5, 0.14, 0.5);
      disc(p, brass, 0, 0.44, 0.2, 0.067, 0.35);
      disc(p, iron, 0, 0.27, 0.2, 0.139, 0.08);
      beam(p, brassLight, v(-0.22, 0.65, 0.2), v(0.22, 0.65, 0.2), 0.026);
      for (const x of [-0.23, 0.23]) ball(p, oakLight, x, 0.65, 0.2, 0.053);
      break;
    case 'await':
      for (const y of [0.06, 0.57]) {
        disc(p, brass, 0, y, 0.035, 0.238, 0.09);
        disc(p, gilt, 0, y, 0.035, 0.253, 0.034);
      }
      rim(p, 0, 0.315, -0.058, 0.323, iron);
      for (const side of [-1, 1]) {
        disc(p, oakDark, side * 0.337, 0.156, 0, 0.045, 0.312);
        face(p, gilt, side * 0.337, 0.315, 0, 0.068, 0.18);
      }
      for (const x of [-0.16, 0.16]) for (const z of [-0.12, 0.2])
        beam(p, iron, v(x, 0.076, z), v(x, 0.55, z), 0.019);
      shape(p, glassProfile, new T.MeshStandardMaterial({ color: '#ffd483', roughness: 0.2,
        transparent: true, opacity: 0.29, depthWrite: false }), 0, 0.315, 0.035);
      ball(p, '#dfb670', 0, 0.13, 0.035, 0.146, 0.047);
      ball(p, '#d9a760', 0, 0.472, 0.035, 0.137, 0.058);
      beam(p, '#d9a760', v(0, 0.171, 0.035), v(0, 0.421, 0.035), 0.009);
      break;
    case 'return':
      archedPanel(p, oakDark, -0.17, 0, -0.27, 0.6, 0.691, 0.138);
      archedFrame(p, gilt, -0.17, 0, -0.132, 0.6, 0.691, 0.075);
      archedPanel(p, '#261810', -0.17, 0.064, -0.13, 0.46, 0.55, 0.026);
      chute(p, 0.1, -0.17, brassLight);
      for (const y of [0.13, 0.27, 0.41]) {
        const at = v(0.1, 0.05, 0.32).lerp(v(-0.17, 0.48, -0.08), (y - 0.05) / 0.43);
        beam(p, gilt, at.clone().add(v(-0.125)), at.clone().add(v(0.125)), 0.024);
      }
      box(p, enamel, 0.11, 0.04, 0.29, 0.69, 0.08, 0.24);
      for (const side of [-1, 1]) box(p, oak, side * 0.32 + 0.11, 0.1, 0.29, 0.07, 0.18, 0.23);
      break;
    case 'throw':
      box(p, iron, 0, 0.09, 0, 0.68, 0.18, 0.46);
      face(p, oxblood, -0.16, 0.23, 0.083, 0.16, 0.14);
      face(p, brass, -0.16, 0.23, 0.166, 0.063, 0.047);
      beam(p, iron, v(-0.16, 0.23, 0.169), v(0.29, 0.63, 0.169), 0.045);
      beam(p, oxblood, v(0.22, 0.56, 0.169), v(0.38, 0.71, 0.169), 0.071);
      break;
    case 'closure': {
      const frame = group(p, 0, 0.32, 0.045);
      box(frame, enamel, 0, 0, -0.12, 0.66, 0.52, 0.15);
      for (const x of [-0.29, 0.29]) box(frame, oakLight, x, 0, 0.025, 0.08, 0.58, 0.12);
      for (const y of [-0.27, 0.27]) box(frame, oak, 0, y, 0.025, 0.69, 0.068, 0.13);
      for (let strand = -2; strand <= 2; strand++)
        beam(frame, brassLight, v(strand * 0.07, -0.24, 0.105), v(strand * 0.07, 0.24, 0.105), 0.01);
      rim(frame, 0, 0, 0.14, 0.174);
      break;
    }
    case 'unknown':
      box(p, iron, 0, 0.3, 0.015, 0.66, 0.6, 0.37);
      box(p, oxblood, 0, 0.3, 0.21, 0.52, 0.45, 0.044);
      pegs(p, [[-0.23, 0.15], [0.23, 0.15], [-0.23, 0.44], [0.23, 0.44]], 0.24, 0.024);
      rim(p, 0, 0.35, 0.252, 0.1);
      face(p, iron, 0, 0.25, 0.258, 0.034, 0.025);
      break;
  }
}

export function operationBench(p: T.Group, operation: BenchOperation,
  index = 0, offset = 0, observed = false, probed = false): void {
  buildBench(p, operation, index, offset, observed, probed);
}

function buildBench(p: T.Group, operation: BenchOperation,
  index: number, offset: number, observed: boolean, probed: boolean) {
  const central = offset === 0;
  const bench = group(p, offset * 1.59, 0, central ? -1.14 : -1.77);
  bench.name = 'function-operation';
  bench.userData = { operationId: operation.id, operationIndex: index, kind: operation.kind,
    ...(operation.binding && { binding: operation.binding }), ...(probed && { probed }) };
  bench.rotation.y = -offset * 0.22;
  if (!central) bench.scale.setScalar(0.9);
  const accent = central ? gilt : brass;
  box(bench, oakDark, 0, 0.046, 0, 1.17, 0.092, 0.77);
  box(bench, accent, 0, 0.098, 0, 1.15, 0.025, 0.75);
  box(bench, oakDark, 0, 0.434, -0.03, 1.08, 0.78, 0.62);
  box(bench, enamel, 0, 0.385, 0.299, 0.83, 0.52, 0.045);
  for (const x of [-0.45, 0.45]) {
    box(bench, oak, x, 0.42, 0.26, 0.12, 0.78, 0.143);
    box(bench, oakLight, x, 0.058, 0.255, 0.145, 0.116, 0.18);
  }
  box(bench, oak, 0, 0.81, 0.005, 1.17, 0.105, 0.76);
  box(bench, oakLight, 0, 0.868, 0.004, 1.06, 0.032, 0.69);
  for (const x of [-0.5, 0.5]) pegs(bench, [[x, 0.47], [x, 0.69]], 0.342);
  const local = operation.reference === 'local' && (operation.kind === 'read' || operation.kind === 'write');
  const kind = (local ? 'Local ' : '') + operation.kind;
  const caption = kind.toUpperCase() + (operation.line ? ' · L' + operation.line : '');
  plaque(bench, subject(operation) ?? operationNames[operation.kind], 0.566, 0.383, 1.14, 0.385,
    central ? '#312016' : '#203834', caption);
  for (const x of [-0.22, 0.22]) port(bench, x, 0.204, 0.342, 0.057);
  const fixture = group(bench, 0, 0.884, 0);
  fixture.name = 'operation-mechanism';
  const inspect = machinery(fixture, operation.kind, operation.binding, central);
  const trim = group(bench);
  trim.name = 'bench-trim';
  box(trim, oak, 0, 0.204, 0.323, 0.76, 0.17, 0.03);
  if (central) {
    const marker = group(bench, 0, 0.216, 0.371);
    marker.name = 'function-selection';
    marker.userData.operationId = operation.id;
    box(marker, iron, 0, 0, 0, 0.155, 0.155, 0.043).rotation.z = Math.PI / 4;
    box(marker, '!#ffd576', 0, 0, 0.026, 0.113, 0.113, 0.023).rotation.z = Math.PI / 4;
    for (const side of [-1, 1]) {
      box(marker, gilt, side * 0.33, 0.002, 0.019, 0.38, 0.023, 0.03);
      box(marker, gilt, side * 0.57, 0.566, 0.024, 0.102, 0.054, 0.051);
    }
    batch(marker);
  }
  for (const side of [-1, 1]) {
    box(trim, oakDark, side * 0.45, 0.058, -0.26, 0.145, 0.116, 0.16);
    for (const y of [0.365, 0.767]) {
      face(trim, brassLight, side * 0.572, y, 0.416, 0.021, 0.016);
    }
    box(trim, brass, side * 0.52, 0.809, 0.385, 0.116, 0.091, 0.024);
    face(trim, iron, side * 0.52, 0.809, 0.402, 0.018, 0.015);
    face(trim, brassLight, side * 0.22, 0.204, 0.382, 0.035, 0.05);
  }
  if (probed) {
    const stand = group(bench, 0.49, 0.884, 0.288);
    disc(stand, brass, 0, 0.032, 0, 0.059, 0.064);
    disc(stand, iron, 0, 0.065, 0, 0.039, 0.01);
  }
  if (observed) {
    const token = group(bench, 0.49, 1.017, 0.288);
    token.name = 'function-observation';
    token.userData.operationId = operation.id;
    const jewel = shape(token, tokenProfile, '!#46f5fa', 0, 0, 0, 0.06);
    jewel.rotation.set(0.31, 0.43, Math.PI / 4);
    batch(token);
  }
  joinery(bench);
  return { bench, inspect };
}

// Both sockets are in bench coordinates. The side bays are turned and scaled,
// so join them in the room's local frame even when the whole room is displaced.
function sequence(p: T.Group, left: T.Group, right: T.Group) {
  const link = group(p);
  link.name = 'function-sequence';
  link.userData = { from: left.userData.operationId, to: right.userData.operationId };
  left.updateMatrix();
  right.updateMatrix();
  const start = v(0.51, 0.818, 0.08).applyMatrix4(left.matrix);
  const end = v(-0.51, 0.818, 0.08).applyMatrix4(right.matrix);
  const along = (t: number) => start.clone().lerp(end, t);
  beam(link, gilt, start, end, 0.072);
  for (const t of [0.14, 0.86]) {
    beam(link, iron, along(t - 0.07), along(t + 0.07), 0.107);
    beam(link, brassLight, along(t - 0.032), along(t + 0.032), 0.119);
  }
  const middle = along(0.5);
  const badge = group(link, middle.x, middle.y, middle.z + 0.111);
  face(badge, '#39271e', 0, 0, 0, 0.12, 0.062);
  rim(badge, 0, 0, 0.027, 0.113, brassLight);
  shaft(badge, '!#ffebaa', [v(-0.034, 0.058, 0.04), v(0.038, 0, 0.04), v(-0.034, -0.058, 0.04)], 0.018);
  joinery(link);
}

type Exit = Block['exits'][number];

function arrow(p: T.Group, start: T.Vector3, end: T.Vector3) {
  const direction = end.clone().sub(start).normalize();
  const at = start.clone().lerp(end, 0.54);
  const tip = point(p, '!#ffdf83', at.x, at.y, at.z, 0.106, 0.205);
  tip.quaternion.setFromUnitVectors(v(0, 1), direction);
  const back = at.clone().addScaledVector(direction, -0.105);
  beam(p, oakDark, back, back.clone().addScaledVector(direction, -0.03), 0.101);
}

function gates(p: T.Group, exits: Block['exits'], blocks: Block[]) {
  const sockets: { exit: Exit; at: T.Vector3 }[] = [];
  const shown = exits.length > 4 ? exits.slice(0, 3) : exits;
  const slots = Math.min(exits.length, 4);
  const spacing = slots === 2 ? 3.02 : slots === 3 ? 1.51 : 1.1;
  for (const [index, exit] of shown.entries()) {
    const [label, tint] = outputs[exit.kind];
    const back = exit.kind === 'repeat' || exit.kind === 'throw';
    const x = slots === 1 ? (back ? -1.51 : 1.51) : (index - (slots - 1) / 2) * spacing;
    const gate = group(p, x, 0, -3.11);
    gate.name = 'function-exit';
    gate.userData = { kind: exit.kind, to: exit.to };
    const width = slots < 4 ? 1.28 : 1;
    for (let step = 0; step < 3; step++) {
      box(gate, step === 1 ? oak : oakDark, 0, 0.048 + step * 0.096, 0.17 - step * 0.069,
        width + 0.05, 0.096, 0.69 - step * 0.138);
    }
    archedPanel(gate, '#352c2a', 0, 0.28, -0.09, width, 2.08, 0.04);
    archedPanel(gate, tint, 0, 0.32, -0.035, width * 0.8, 1.85, 0.045);
    archedFrame(gate, oakDark, 0, 0.28, 0, width, 2.08, 0.15);
    archedFrame(gate, oakLight, 0, 0.36, 0.15, width * 0.81, 1.84, 0.032);
    for (const post of [-0.22, 0, 0.22])
      box(gate, '#47352a', post, 1.01, 0.015, 0.022, 1.36, 0.028);
    for (const side of [-1, 1]) {
      box(gate, oak, side * width * 0.442, 0.98, 0.114, 0.102, 1.45, 0.183);
      for (const y of [0.39, 1.56, 1.66])
        box(gate, brass, side * width * 0.442, y, 0.114, 0.135, 0.055, 0.212);
    }
    box(gate, oak, 0, 0.51, 0.045, width * 0.76, 0.095, 0.055);
    port(gate, width * 0.25, 1.02, 0.062, 0.053);
    const destination = blocks.findIndex(block => block.id === exit.to);
    const first = blocks[destination]?.operations[0];
    const caption = first && first.kind.toUpperCase() + ' · L' + first.line;
    plaque(gate, destination < 0 ? label : label + ' → ' + (destination + 1),
      2.145, 0.318, width * 0.97, 0.34, '#302119', caption);
    // A flanged socket sits in front of the recessed door, below its lintel.
    face(gate, iron, 0, 1.776, 0.175, 0.156, 0.324);
    face(gate, tint, 0, 1.776, 0.36, 0.141, 0.058);
    rim(gate, 0, 1.776, 0.387, 0.151, gilt);
    face(gate, brassLight, 0, 1.776, 0.405, 0.068, 0.052);
    sockets.push({ exit, at: gate.position.clone().add(v(0, 1.776, 0.25)) });
    joinery(gate);
  }
  if (exits.length > shown.length) {
    const overflow = group(p, 1.5 * spacing, 0, -2.8);
    overflow.name = 'function-exit-overflow';
    const remaining = exits.length - shown.length;
    overflow.userData.count = remaining;
    plaque(overflow, '+' + remaining + ' exits', 2.145, 0, 0.92, 0.25);
    joinery(overflow);
  }
  if (exits.length === 0) {
    const end = group(p, 0, 0, -3.38);
    archWindow(end, 0, 1.22, 0, 0.91, 0.59, true);
    const sill = cagedLantern(end, 0.31);
    sill.position.set(0.32, 1.2, 0.19);
    joinery(end);
  }
  return sockets;
}

// The manifold belongs to the block. A moving window of three operations must
// never turn the selected operation into the source of a later branch.
function flow(p: T.Group, block: Block, benches: T.Group[], sockets: ReturnType<typeof gates>) {
  if (!sockets.length) return;
  const last = benches.at(-1);
  const hub = v(0, sockets.length > 2 ? 1.665 : 1.79, -2.22);
  const inlet = group(p);
  inlet.name = 'function-manifold';
  const terminal = block.operations.at(-1);
  const remaining = last ? block.operations.length - last.userData.operationIndex - 1 : 0;
  inlet.userData = { block: block.id, terminal: terminal?.id, remaining };
  if (last && terminal) {
    last.updateMatrix();
    const start = v(0.411, 0.83, -0.245).applyMatrix4(last.matrix);
    const elbow = v(start.x, 1.495, start.z);
    const bend = v(0, elbow.y, hub.z);
    shaft(inlet, gilt, [start, elbow, bend, hub], 0.054);
    for (const t of [0.16, 0.81]) {
      const at = start.clone().lerp(elbow, t);
      disc(inlet, iron, at.x, at.y, at.z, 0.074, 0.08);
      disc(inlet, brassLight, at.x, at.y, at.z, 0.082, 0.033);
    }
    if (remaining) {
      const plate = sockets.length > 2 ? group(inlet, 1.012, 1.51, -1.77) : group(inlet, 0, 2.116, hub.z);
      plaque(plate, subject(terminal) ?? operationNames[terminal.kind], 0, 0,
        sockets.length > 2 ? 1.1 : 1.42, 0.325, '#312016',
        '+' + remaining + ' · ' + terminal.kind.toUpperCase() + ' · L' + terminal.line);
    }
    if (last.position.x > 0) arrow(inlet, elbow, bend);
  } else {
    disc(inlet, brass, hub.x, hub.y / 2, hub.z, 0.052, hub.y);
    disc(inlet, oakDark, hub.x, 0.067, hub.z, 0.188, 0.134);
  }
  box(inlet, oakDark, 0, hub.y, hub.z, 0.323, 0.29, 0.161);
  box(inlet, brass, 0, hub.y, hub.z + 0.076, 0.298, 0.264, 0.052);
  box(inlet, enamel, 0, hub.y, hub.z + 0.1, 0.262, 0.227, 0.026);
  pegs(inlet, [[-0.122, hub.y], [0.122, hub.y]], hub.z + 0.118, 0.012);
  face(inlet, brassLight, 0, hub.y, hub.z + 0.115, 0.067, 0.032);
  joinery(inlet);

  for (const { exit, at } of sockets) {
    const route = group(p);
    route.name = 'function-route';
    route.userData = { from: block.id, ...exit };
    // Turn the brass run back into the gate instead of drawing across the door.
    const compact = sockets.length > 2;
    const corner = compact ? at : v(at.x * 0.88, at.y, hub.z - 0.12);
    const direction = corner.clone().sub(hub).normalize();
    shaft(route, gilt, compact ? [hub, at] : [hub, corner, v(at.x, at.y, hub.z - 0.28), at],
      compact ? 0.043 : 0.056);
    arrow(route, hub, corner);
    const collar = hub.clone().addScaledVector(direction, 0.269);
    beam(route, iron, collar, collar.clone().addScaledVector(direction, 0.089), 0.075);
    beam(route, brassLight, collar, collar.clone().addScaledVector(direction, 0.038), 0.081);
    // A repeat commonly targets a different loop header. Close the circuit
    // locally only when this block's actual entry socket is on display.
    const first = benches[0];
    if (exit.kind === 'repeat' && exit.to === block.id && first?.userData.operationIndex === 0) {
      first.updateMatrix();
      const socket = v(-0.51, 0.818, 0.08).applyMatrix4(first.matrix);
      const high = v(-2.213, at.y, -2.49);
      const low = v(high.x, socket.y, high.z);
      shaft(route, gilt, [at, high, low, v(low.x, low.y, socket.z), socket], 0.046);
      arrow(route, high, low);
    }
    joinery(route);
  }
}

export function pickWorkshop(root: T.Group, ray: T.Raycaster, ...occluders: T.Object3D[]):
  { operationId: string } | { to: string; kind: string } | undefined {
  root.updateWorldMatrix(true, true);
  // Three's raycaster also visits hidden objects. Find the first visible surface
  // before resolving ownership so a pipe or overflow sign can block a gate.
  const hit = ray.intersectObjects([root, ...occluders]).find(({ object, face }) => {
    if (!(object instanceof T.Mesh)) return false;
    for (let node: T.Object3D | null = object; node; node = node.parent) if (!node.visible) return false;
    const material = Array.isArray(object.material) ? object.material[face?.materialIndex ?? 0] : object.material;
    return material?.visible && !(material.transparent && material.opacity === 0);
  });
  if (!hit) return;
  let station = hit.object;
  while (station.parent && station.parent !== root) station = station.parent;
  if (station.parent !== root) return;
  const { operationId, to, kind } = station.userData;
  if (station.name === 'function-operation' && typeof operationId === 'string') return { operationId };
  if (station.name === 'function-exit' && typeof to === 'string' && typeof kind === 'string') return { to, kind };
}

export function functionRoom(parent: T.Group, definition: Definition, blockIndex: number,
  observed?: ReadonlySet<string>, selectedOperationIndex = 0, probes = observed) {
  const block = definition.blocks[blockIndex];
  if (!block) return;
  const architecture = group(parent);
  architecture.name = 'function-workshop';
  const requested = Number.isFinite(selectedOperationIndex) ? Math.trunc(selectedOperationIndex) : 0;
  const selected = Math.max(0, Math.min(requested, block.operations.length - 1));
  shell(architecture, declarationSign(definition), blockIndex, selected, block.operations.length);
  const sockets = gates(parent, block.exits, definition.blocks);
  const benches: T.Group[] = [];
  let pose: Pose | undefined;
  for (let index = Math.max(0, selected - 1); index <= selected + 1 && index < block.operations.length; index++) {
    const operation = block.operations[index]!;
    const { bench, inspect } = buildBench(parent, operation, index, index - selected,
      observed?.has(operation.id) ?? false, probes?.has(operation.id) ?? false);
    if (index === selected) pose = inspect;
    const previous = benches.at(-1);
    if (previous) sequence(parent, previous, bench);
    benches.push(bench);
  }
  flow(parent, block, benches, sockets);
  // One finite reveal on inspection. A probe refresh never starts a motor
  // and the static endpoint is identical for reduced-motion visitors.
  if (!pose) return;
  const adjust = pose;
  let start: number | undefined;
  return (now: number, reduced: boolean) => {
    start ??= now;
    const t = reduced ? 1 : T.MathUtils.clamp((now - start) / 560, 0, 1);
    adjust(t * t * (3 - 2 * t));
    return t < 1;
  };
}
