import * as T from 'three';
import { archedFrame, archedPanel } from './architecturalProfiles.ts';
import { boundBook, cagedLantern } from './craftedProps.ts';
import { ball, batch, beam, box, disc, group, panel, shape, v } from './models.ts';
import type { Block, Definition, Operation } from './program.ts';
import { declarationSign } from './fileHouse.ts';
import { pegs } from './springJoinery.ts';
import { archWindow } from './springShopDetails.ts';
import { finishSurface } from './surfaces.ts';

const oak = '#864d2b', oakDark = '#513323', oakLight = '#ae7345';
const iron = '#3f413d', brass = '#cf9845', brassLight = '#eed08a';
const oxblood = '#983f30', green = '#537c56', enamel = '#385e54', pearl = '#ebd6a6';
const timberTints = [oak, oakDark, oakLight];
const metalTints = [iron, brass, brassLight];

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

type BenchOperation = Pick<Operation, 'id' | 'kind' | 'binding' | 'reference' | 'target' | 'externalModule'> &
  Partial<Pick<Operation, 'text' | 'line'>>;

function shorten(name: string, limit: number) {
  const letters = Array.from(name);
  if (letters.length <= limit) return name;
  return letters.slice(0, limit - 5).join('') + '…' + letters.slice(-4).join('');
}

// Source spans can include defaults, arguments, comments and entire function bodies.
// Only put simple identifier paths on a bench. Leave the full expression to the inspector.
const identifier = /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u;
function subject({ kind, text }: BenchOperation) {
  if (!text || text.length > 512 || kind === 'unknown') return;
  let name = text.trim().replace(/;$/, '').trimEnd();
  switch (kind) {
    case 'input':
      name = name.replace(/^\.\.\./, '').split(/[?:=]/, 1)[0]!.trimEnd();
      break;
    case 'write':
      name = name.replace(/^(?:delete\s+|\+\+|--)/, '').replace(/(?:\+\+|--)$/, '')
        .split(/\s*(?::|[-+*/%&|^]?=)/, 1)[0]!;
      break;
    case 'return':
    case 'throw':
    case 'await':
      name = name.replace(/^(?:return|throw|await)\s+/, '');
      if (name === kind) return;
      break;
    case 'closure':
      name = name.match(/^(?:async\s+)?function\s+([^\s(]+)\s*\(/)?.[1] ?? '';
      break;
    case 'loop':
      name = name.match(/^while\s*\(\s*([^\s()]+)\s*\)$/)?.[1] ?? name;
      break;
  }
  const negation = name.match(/^!+/)?.[0] ?? '';
  name = name.slice(negation.length);
  const callee = name.match(/^(?:new\s+)?([^\s(]+)\s*\([^()]*\)$/)?.[1];
  if (kind === 'call' && !callee) return;
  const path = callee ?? name;
  if (path.split('.').every(part => identifier.test(part))) return shorten(negation + path, 14);
}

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
  box(p, oakDark, 0, y, z, width + 0.05, height + 0.05, 0.045);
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
  ink.fillStyle = '#fff0ce';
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

// An open bore requires an actual target. A split collar marks a candidate,
// a blind flange marks an unresolved site and a capped elbow points outside.
function couplingFor(operation: BenchOperation) {
  return operation.target && operation.binding === 'resolved' ? 'resolved' :
    operation.target && operation.binding === 'candidate' ? 'candidate' :
    operation.externalModule ? 'external' : 'unresolved';
}

function callValve(p: T.Group, operation: BenchOperation) {
  const coupling = couplingFor(operation);
  const collar = group(p, 0.3, 0.445, 0.27);
  collar.name = 'call-valve';
  collar.userData = { coupling };
  const tint = coupling === 'resolved' ? green : coupling === 'candidate' ? '#e29627' : iron;
  port(collar, 0, 0, 0, 0.176, tint);
  for (const x of [-0.135, 0.135]) for (const y of [-0.135, 0.135])
    face(collar, brassLight, x, y, 0.036, 0.021, 0.026);
  if (coupling === 'resolved') {
    rim(collar, 0, 0, 0.055, 0.114, brassLight);
    shaft(collar, pearl, [v(-0.06, 0.009, 0.073), v(-0.014, -0.044, 0.073), v(0.067, 0.055, 0.073)], 0.019);
  } else if (coupling === 'candidate') {
    for (const side of [-1, 1]) {
      for (const y of [-0.078, 0.078]) box(collar, brass, side * 0.101, y, 0.065, 0.09, 0.037, 0.04);
      box(collar, brassLight, side * 0.13, 0, 0.065, 0.04, 0.17, 0.04);
    }
  } else {
    face(collar, coupling === 'external' ? '#344974' : oxblood, 0, 0, 0.058, 0.143, 0.04);
    if (coupling === 'external') {
      beam(collar, pearl, v(-0.064, -0.064, 0.087), v(0.06, 0.06, 0.087), 0.018);
      shaft(collar, pearl, [v(-0.036, 0.06, 0.087), v(0.06, 0.06, 0.087), v(0.06, -0.036, 0.087)], 0.018);
    } else {
      box(collar, pearl, 0, 0, 0.084, 0.2, 0.05, 0.02);
    }
  }
}

export function machinery(p: T.Group, kind: Operation['kind'], operation: BenchOperation) {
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
    case 'operation':
      box(p, enamel, 0, 0.24, -0.12, 0.75, 0.44, 0.14);
      gear(p, -0.16, 0.32, 0.07, 0.26, 12);
      gear(p, 0.28, 0.22, 0.07, 0.16, 8, brassLight);
      break;
    case 'branch':
      for (const side of [-1, 1]) {
        const tint = side < 0 ? outputs.true[1] : outputs.false[1];
        shaft(p, tint, [v(0, 0.13, 0.25), v(side * 0.18, 0.36, 0.06), v(side * 0.4, 0.48, -0.02)], 0.066);
        port(p, side * 0.4, 0.48, 0, 0.101, tint);
      }
      box(p, oakDark, 0, 0.12, 0.16, 0.42, 0.22, 0.15);
      port(p, 0, 0.135, 0.28, 0.109);
      beam(p, brassLight, v(0, 0.18, 0.31), v(0, 0.56, 0.19), 0.028);
      ball(p, oxblood, 0, 0.57, 0.19, 0.058);
      break;
    case 'loop':
      box(p, oakDark, 0, 0.16, -0.14, 0.66, 0.3, 0.16);
      gear(p, 0, 0.35, 0.075, 0.295, 14);
      rim(p, 0, 0.35, 0.065, 0.285, iron);
      beam(p, brass, v(0.18, 0.51, 0.103), v(0.18, 0.51, 0.29), 0.025);
      ball(p, oakLight, 0.185, 0.51, 0.297, 0.045);
      break;
    case 'call':
      box(p, oakDark, 0.04, 0.065, -0.12, 0.65, 0.13, 0.45);
      shaft(p, brass, [v(-0.29, 0.12, 0.09), v(-0.29, 0.52, 0.09), v(-0.19, 0.63, 0.09),
        v(0.16, 0.63, 0.09), v(0.3, 0.49, 0.09), v(0.3, 0.445, 0.27)], 0.067);
      callValve(p, operation);
      for (const x of [-0.13, 0.08]) beam(p, iron, v(x, 0.63, 0.09), v(x + 0.043, 0.63, 0.09), 0.087);
      face(p, enamel, -0.29, 0.25, 0.08, 0.11, 0.15);
      face(p, brassLight, -0.29, 0.25, 0.17, 0.093, 0.022);
      break;
    case 'read': {
      const stand = group(p, 0, 0.29, 0);
      stand.rotation.x = -0.43;
      box(stand, oak, 0, 0, -0.07, 0.72, 0.5, 0.07);
      box(stand, oakLight, 0, -0.246, 0.02, 0.75, 0.065, 0.19);
      const book = boundBook(stand, enamel, 0.47, 0.365, 0.12);
      book.position.set(0, -0.02, 0.029);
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
      for (const y of [0.06, 0.57]) disc(p, brass, 0, y, 0.035, 0.238, 0.09);
      for (const x of [-0.16, 0.16]) for (const z of [-0.12, 0.2])
        beam(p, iron, v(x, 0.076, z), v(x, 0.55, z), 0.019);
      shape(p, glassProfile, new T.MeshStandardMaterial({ color: '#ffd483', roughness: 0.2,
        transparent: true, opacity: 0.29, depthWrite: false }), 0, 0.315, 0.035);
      ball(p, '#dfb670', 0, 0.13, 0.035, 0.146, 0.047);
      ball(p, '#d9a760', 0, 0.472, 0.035, 0.137, 0.058);
      beam(p, '#d9a760', v(0, 0.171, 0.035), v(0, 0.421, 0.035), 0.009);
      break;
    case 'return': {
      chute(p, 0.1, -0.17, brassLight);
      box(p, enamel, 0.11, 0.04, 0.29, 0.69, 0.08, 0.24);
      for (const side of [-1, 1]) box(p, oak, side * 0.32 + 0.11, 0.1, 0.29, 0.07, 0.18, 0.23);
      for (const side of [-1, 1]) {
        beam(p, iron, v(-0.17 + side * 0.13, 0, -0.08), v(-0.17 + side * 0.13, 0.48, -0.08), 0.035);
        disc(p, brass, -0.17 + side * 0.13, 0.04, -0.08, 0.06, 0.08);
      }
      const dispatch = group(p, -0.17, 0.5, -0.06);
      dispatch.rotation.x = -0.27;
      box(dispatch, oakDark, 0, -0.02, -0.046, 0.543, 0.343, 0.069);
      box(dispatch, pearl, 0, 0, 0, 0.46, 0.277, 0.024);
      shaft(dispatch, oak, [v(-0.222, 0.13, 0.017), v(0, -0.026, 0.017), v(0.222, 0.13, 0.017)], 0.009);
      face(dispatch, oxblood, 0, -0.026, 0.033, 0.052, 0.03);
      break;
    }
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
  const bench = group(p, offset * 1.63, 0, central ? -1.22 : -1.62);
  bench.name = 'function-operation';
  bench.userData = { operationId: operation.id, operationIndex: index, kind: operation.kind,
    ...(operation.binding && { binding: operation.binding }), ...(probed && { probed }) };
  bench.rotation.y = -offset * 0.22;
  if (!central) bench.scale.setScalar(0.86);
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
  const kind = operation.kind === 'call' ? couplingFor(operation) + ' call' : (local ? 'Local ' : '') + operation.kind;
  const caption = kind.toUpperCase() + (operation.line ? ' · L' + operation.line : '');
  plaque(bench, String(index + 1), 0.209, 0.362, 0.352, 0.162, central ? oxblood : oakDark);
  plaque(bench, subject(operation) ?? operationNames[operation.kind], 0.535, 0.361, 0.98, 0.362,
    central ? '#302119' : '#203834', caption);
  for (const x of [-0.282, 0.282]) port(bench, x, 0.204, 0.342, 0.057);
  const fixture = group(bench, 0, 0.884, 0);
  fixture.name = 'operation-mechanism';
  machinery(fixture, local ? 'operation' : operation.kind, operation);
  const trim = group(bench);
  trim.name = 'bench-trim';
  box(trim, oak, 0, 0.204, 0.323, 0.76, 0.17, 0.03);
  for (const y of [0.345, 0.725]) box(trim, brass, 0, y, 0.384, 1.016, 0.022, 0.024);
  for (const side of [-1, 1]) {
    box(trim, oakDark, side * 0.45, 0.058, -0.26, 0.145, 0.116, 0.16);
    for (const y of [0.345, 0.725]) {
      face(trim, brassLight, side * 0.491, y, 0.402, 0.021, 0.016);
    }
    box(trim, brass, side * 0.497, 0.535, 0.384, 0.022, 0.38, 0.024);
    box(trim, brass, side * 0.52, 0.809, 0.385, 0.116, 0.091, 0.024);
    face(trim, iron, side * 0.52, 0.809, 0.402, 0.018, 0.015);
    face(trim, brassLight, side * 0.282, 0.204, 0.382, 0.035, 0.05);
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
  return bench;
}

// Both sockets are in bench coordinates. The side bays are turned and scaled,
// so join them in the room's local frame even when the whole room is displaced.
function sequence(p: T.Group, left: T.Group, right: T.Group) {
  const link = group(p);
  link.name = 'function-sequence';
  link.userData = { from: left.userData.operationId, to: right.userData.operationId };
  left.updateMatrix();
  right.updateMatrix();
  const start = v(0.52, 0.52, 0.13).applyMatrix4(left.matrix);
  const end = v(-0.52, 0.52, 0.13).applyMatrix4(right.matrix);
  const along = (t: number) => start.clone().lerp(end, t);
  beam(link, brass, start, end, 0.081);
  for (const t of [0.14, 0.86]) {
    beam(link, iron, along(t - 0.07), along(t + 0.07), 0.107);
    beam(link, brassLight, along(t - 0.032), along(t + 0.032), 0.119);
  }
  const middle = along(0.5);
  const badge = group(link, middle.x, middle.y, middle.z + 0.152);
  face(badge, iron, 0, 0, -0.047, 0.197, 0.118);
  face(badge, '#241f1b', 0, 0, 0.021, 0.168, 0.032);
  rim(badge, 0, 0, 0.027, 0.177, brassLight);
  for (const x of [-0.085, 0.009])
    shaft(badge, pearl, [v(x, 0.074, 0.052), v(x + 0.075, 0, 0.052), v(x, -0.074, 0.052)], 0.021);
  joinery(link);
}

type Exit = Block['exits'][number];
const socketHeight = 1.463;

// A matching valve and collar distinguish choices without depending on hue.
// The direction marks describe possible flow even when no run was recorded.
function exitValve(gate: T.Group, kind: Exit['kind'], tint: string) {
  const valve = group(gate, 0, socketHeight, 0.274);
  face(valve, iron, 0, 0, -0.117, 0.21, 0.29);
  face(valve, tint, 0, 0, 0.043, 0.184, 0.035);
  rim(valve, 0, 0, 0.048, 0.2, brassLight);
  for (const side of [-1, 1]) {
    beam(valve, brass, v(side * 0.19, 0, 0.046), v(side * 0.292, 0, 0.046), 0.022);
    ball(valve, oakLight, side * 0.293, 0, 0.046, 0.044);
  }
  const stroke = (...points: [number, number][]) => shaft(valve, pearl, points.map(([x, y]) => v(x, y, 0.074)), 0.022);
  switch (kind) {
    case 'true':
    case 'resolve':
      stroke([-0.096, 0], [-0.025, -0.069], [0.098, 0.08]);
      break;
    case 'false':
    case 'reject':
      for (const side of [-1, 1]) stroke([-0.079, side * 0.079], [0.079, -side * 0.079]);
      break;
    case 'return':
    case 'repeat':
      stroke([0.081, 0.083], [0.081, -0.034], [-0.095, -0.034]);
      stroke([-0.027, 0.038], [-0.095, -0.034], [-0.027, -0.105]);
      break;
    case 'throw':
    case 'unknown':
      stroke([0, 0.103], [0, -0.016]);
      ball(valve, pearl, 0, -0.094, 0.074, 0.032);
      break;
    case 'next':
      stroke([-0.09, 0], [0.09, 0]);
      stroke([0.01, 0.08], [0.09, 0], [0.01, -0.08]);
  }
}

// Attachment points sit on the backs of the mechanisms in bench space.
function outletAt(kind: Operation['kind'], exit: Exit, lateral: number) {
  switch (kind) {
    case 'branch':
      if (exit.kind === 'true' || exit.kind === 'false') return v(exit.kind === 'true' ? -0.4 : 0.4, 1.364, -0.015);
      break;
    case 'await': return v(lateral, 1.454, -0.047);
    case 'return': return v(-0.17, 1.384, -0.107);
    case 'throw': return v(-0.16, 1.114, 0.012);
    case 'loop': return v(lateral, 1.234, 0.05);
    case 'unknown': return v(0, 1.184, -0.163);
  }
  return v(lateral, 0.81, -0.34);
}

// Fan out only the real terminal station. If it has scrolled out of the three
// visible bays, leave the door unconnected instead of attributing its exit to
// the selected operation. An empty block still has its own selectable doors.
function connectExits(p: T.Group, terminal: T.Group, outlets: { gate: T.Group; exit: Exit }[]) {
  terminal.updateMatrix();
  for (const [index, { gate, exit }] of outlets.entries()) {
    const link = group(p);
    link.name = 'function-exit-pipe';
    link.userData = { from: terminal.userData.operationId, ...exit };
    const tint = outputs[exit.kind][1];
    const lateral = (index - (outlets.length - 1) / 2) * 0.34;
    const start = outletAt(terminal.userData.kind, exit, lateral).applyMatrix4(terminal.matrix);
    const end = gate.position.clone().add(v(0, socketHeight, 0.19));
    const crossed = terminal.userData.kind === 'branch' && Math.sign(start.x - terminal.position.x) !== Math.sign(end.x);
    const height = crossed && exit.kind === 'false' ? 1.373 : 1.592;
    const rise = v(start.x, height, -2.196);
    const across = v(end.x, height, -2.682);
    const foot = v(start.x, start.y, -2.116);
    shaft(link, brass, [start, foot, rise, across, end], 0.054);
    for (const joint of [start, end]) ball(link, brassLight, joint.x, joint.y, joint.z, 0.072);
    const halfWidth = Math.min(0.069, 0.073 / rise.distanceTo(across));
    const at = (distance: number) => rise.clone().lerp(across, distance);
    for (const t of [0.12, 0.88]) {
      beam(link, iron, at(t - halfWidth), at(t + halfWidth), 0.083);
      beam(link, brassLight, at(t - halfWidth / 2), at(t + halfWidth / 2), 0.09);
    }
    beam(link, tint, at(0.12 + halfWidth), at(0.88 - halfWidth), 0.067);
    joinery(link);
  }
}

function gates(p: T.Group, exits: Block['exits'], blocks: Block[]) {
  const outlets: { gate: T.Group; exit: Exit }[] = [];
  const shown = exits.length > 4 ? exits.slice(0, 3) : exits;
  const slots = exits.length > 4 ? 4 : shown.length;
  const spacing = slots < 4 ? 1.43 : 1.23;
  for (const [index, exit] of shown.entries()) {
    const [label, tint] = outputs[exit.kind];
    const gate = group(p, (index - (slots - 1) / 2) * spacing, 0, -3.2);
    gate.name = 'function-exit';
    gate.userData = { kind: exit.kind, to: exit.to };
    const width = slots < 4 ? 1.11 : 0.99;
    archedPanel(gate, '#352c2a', 0, 0, -0.09, width, 2.27, 0.04);
    archedPanel(gate, tint, 0, 0.068, -0.035, width * 0.78, 1.95, 0.045);
    archedFrame(gate, oakDark, 0, 0, 0, width, 2.28, 0.15);
    archedFrame(gate, oakLight, 0, 0.09, 0.15, width * 0.8, 1.97, 0.032);
    for (const x of [-0.22, 0, 0.22]) {
      box(gate, '#47352a', x, 0.85, 0.015, 0.022, 1.49, 0.028);
    }
    box(gate, oak, 0, 0.2, 0.045, width * 0.76, 0.095, 0.055);
    port(gate, width * 0.25, 1.02, 0.062, 0.053);
    const destination = blocks.findIndex(block => block.id === exit.to);
    if (destination >= 0) {
      outlets.push({ gate, exit });
      exitValve(gate, exit.kind, tint);
    }
    plaque(gate, destination < 0 ? label : label + ' → ' + (destination + 1), 1.9, 0.21, width * 0.85, 0.216, '#302119');
    for (const y of [1.783, 2.017]) box(gate, brass, 0, y, 0.236, width * 0.86, 0.018, 0.018);
    joinery(gate);
  }
  if (exits.length > shown.length) {
    const overflow = group(p, 1.5 * spacing, 0, -3.2);
    overflow.name = 'function-exit-overflow';
    const remaining = exits.length - shown.length;
    overflow.userData.count = remaining;
    plaque(overflow, '+' + remaining + ' exits', 1.9, 0.21, 0.75, 0.187);
    joinery(overflow);
  }
  if (exits.length === 0) {
    const end = group(p, 0, 0, -3.38);
    archWindow(end, 0, 1.22, 0, 0.91, 0.59, true);
    const sill = cagedLantern(end, 0.31);
    sill.position.set(0.32, 1.2, 0.19);
    joinery(end);
  }
  return outlets;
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
  observed?: ReadonlySet<string>, selectedOperationIndex = 0, probes = observed): void {
  const block = definition.blocks[blockIndex];
  if (!block) return;
  const architecture = group(parent);
  architecture.name = 'function-workshop';
  const requested = Number.isFinite(selectedOperationIndex) ? Math.trunc(selectedOperationIndex) : 0;
  const selected = Math.max(0, Math.min(requested, block.operations.length - 1));
  shell(architecture, declarationSign(definition), blockIndex, selected, block.operations.length);
  const outlets = gates(parent, block.exits, definition.blocks);
  let previous: T.Group | undefined;
  for (let index = Math.max(0, selected - 1); index <= selected + 1 && index < block.operations.length; index++) {
    const operation = block.operations[index]!;
    const bench = buildBench(parent, operation, index, index - selected,
      observed?.has(operation.id) ?? false, probes?.has(operation.id) ?? false);
    if (previous) sequence(parent, previous, bench);
    previous = bench;
  }
  if (previous && previous.userData.operationIndex === block.operations.length - 1)
    connectExits(parent, previous, outlets);
}
