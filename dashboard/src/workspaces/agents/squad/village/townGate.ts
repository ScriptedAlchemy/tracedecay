import * as T from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { CivicView } from './civicInterior.ts';
import { plate, seedOf } from './fileHouseRooms.ts';
import { batch, box, group, shape } from './models.ts';
import { finishSurface, type SurfaceKind } from './surfaces.ts';
import type { TownFacts } from './townFacts.ts';
import { canopyTree, ivyCascade, meadowClump } from './vegetation.ts';

// A project is a town, so its lot holds a gate and never a house. The road runs
// under the arch. Local +z faces the street, as it does for every house.

const partNames = ['drum', 'square', 'battlement', 'cone', 'hip', 'arch', 'cheeks', 'timber', 'glass', 'gable',
  'metal', 'glow', 'finial', 'pennant', 'leaf'] as const;
type PartName = typeof partNames[number];
export type GateParts = Readonly<Record<PartName, T.BufferGeometry>>;

/** The meshes of `gate.glb`, or nothing when one is missing. */
export function gateParts(model: T.Object3D): GateParts | undefined {
  const found = partNames.flatMap(name => {
    const mesh = model.getObjectByName(name);
    return mesh instanceof T.Mesh ? [[name, mesh.geometry as T.BufferGeometry] as const] : [];
  });
  return found.length === partNames.length ? Object.fromEntries(found) as Record<PartName, T.BufferGeometry> : undefined;
}

const stones = ['#d9c3a0', '#b9bfc4', '#cf9f7f', '#a9ad92', '#e6dcc6'];
const roofs = ['#c9502f', '#2f7f86', '#54639a', '#6d7f43', '#8a4a63', '#c98a35'];
const cloths = [
  ['#21518a', '#ffc75c'], ['#9b2f3a', '#fff0cf'], ['#2c6b4a', '#f4d77a'], ['#5b3a83', '#ffd6ef'],
  ['#d0752a', '#2b2238'], ['#1f7f8a', '#fff3c4'], ['#2d2f45', '#ff9b6b'], ['#c9a227', '#5a1f2b'],
] as const;
const trees = ['green', 'amber', 'blossom'] as const;
const crowns = ['cone', 'hip', 'battlement'] as const;
const charges = ['star', 'tower', 'wave', 'leaf', 'sun', 'chevrons', 'key', 'diamond'] as const;

/** How a project's gate looks. Only the project's own identifier decides it, on every device. */
export function townStyle(id: string) {
  let state = seedOf(id);
  const pick = <Value>(from: readonly Value[]) => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d);
    state = Math.imul(state ^ (state >>> 12), 0x297a2d39);
    state ^= state >>> 15;
    return from[(state >>> 0) % from.length]!;
  };
  return { stone: pick(stones), roof: pick(roofs), cloth: pick(cloths), tower: pick(['drum', 'square'] as const),
    crown: pick(crowns), charge: pick(charges), tree: pick(trees) };
}
type TownStyle = ReturnType<typeof townStyle>;

function drawCharge(pen: CanvasRenderingContext2D, charge: TownStyle['charge'], x: number, y: number, r: number) {
  const path = (points: readonly (readonly [number, number])[]) => {
    pen.beginPath();
    for (const [i, [px, py]] of points.entries()) pen[i ? 'lineTo' : 'moveTo'](x + px * r, y + py * r);
    pen.closePath();
    pen.fill();
  };
  const wheel = (count: number, inner: number) => path(Array.from({ length: count * 2 }, (_, i) => {
    const a = i * Math.PI / count - Math.PI / 2, reach = i % 2 ? inner : 1;
    return [Math.cos(a) * reach, Math.sin(a) * reach] as const;
  }));
  switch (charge) {
    case 'star': return wheel(5, .42);
    case 'sun': return wheel(12, .66);
    case 'diamond': return path([[0, -1], [.68, 0], [0, 1], [-.68, 0]]);
    case 'tower': return path([[-.7, 1], [-.55, -.3], [-.8, -.3], [-.8, -1], [-.45, -1], [-.45, -.7], [-.18, -.7], [-.18, -1],
      [.18, -1], [.18, -.7], [.45, -.7], [.45, -1], [.8, -1], [.8, -.3], [.55, -.3], [.7, 1]]);
    case 'leaf': return path([[0, -1], [.55, -.45], [.72, .15], [.35, .62], [.09, .7], [.09, 1], [-.09, 1], [-.09, .7], [-.35, .62], [-.72, .15], [-.55, -.45]]);
    case 'key': return path([[-.5, -1], [.5, -1], [.5, -.25], [.16, -.25], [.16, .3], [.55, .3], [.55, .55], [.16, .55], [.16, .72], [.4, .72], [.4, 1], [-.16, 1], [-.16, -.25], [-.5, -.25]]);
    case 'chevrons': for (const lift of [-.75, -.1, .55]) path([[-.85, lift + .45], [0, lift - .25], [.85, lift + .45], [.85, lift + .1], [0, lift - .6], [-.85, lift + .1]]);
      return;
    case 'wave': for (const lift of [-.7, 0, .7]) path([...Array.from({ length: 13 }, (_, i) => [i / 6 - 1, lift - .16 + .15 * Math.sin(i * Math.PI / 3)] as const),
      ...Array.from({ length: 13 }, (_, i) => [1 - i / 6, lift + .16 + .15 * Math.sin((12 - i) * Math.PI / 3)] as const)]);
  }
}

// The name, both notices and the banner share one texture, so a gate's lettering is one draw.
const sheet = 1024;
type Patch = readonly [x: number, y: number, width: number, height: number];
const nameAt: Patch = [0, 0, 1024, 224], bannerAt: Patch = [0, 540, 320, 480];
const noticeAt: readonly [Patch, Patch] = [[0, 232, 500, 300], [524, 232, 500, 300]];

const graphemes = typeof Intl.Segmenter === 'function' && new Intl.Segmenter();
const letters = (text: string) => graphemes ? Array.from(graphemes.segment(text), part => part.segment) : [...text];

/** Cut the middle of a text that does not fit. Both ends of a branch name tell it apart. */
function shorten(text: string, fits: (text: string) => boolean) {
  if (fits(text)) return text;
  const all = letters(text);
  for (let kept = all.length - 1; kept > 1; kept--) {
    const part = all.slice(0, Math.ceil(kept / 2)).join('') + '…' + all.slice(all.length - Math.floor(kept / 2)).join('');
    if (fits(part)) return part;
  }
  return '…';
}

function lettering(name: string, facts: TownFacts | undefined, style: TownStyle) {
  if (typeof document === 'undefined') return;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = sheet;
  const pen = canvas.getContext('2d');
  if (!pen) return;
  const [cloth, ink] = style.cloth;
  pen.textAlign = 'center';
  pen.textBaseline = 'middle';
  function write(text: string, x: number, y: number, size: number, width: number, color: string) {
    pen!.font = `bold ${size}px Georgia, serif`;
    const fitted = Math.max(size * .5, Math.min(size, Math.floor(size * width / Math.max(1, pen!.measureText(text).width))));
    pen!.font = `bold ${fitted}px Georgia, serif`;
    pen!.fillStyle = color;
    pen!.fillText(shorten(text, part => pen!.measureText(part).width <= width), x, y, width);
  }
  function board([x, y, width, height]: Patch, rim: string) {
    pen!.fillStyle = '#33241f';
    pen!.fillRect(x, y, width, height);
    pen!.strokeStyle = rim;
    pen!.lineWidth = 10;
    pen!.strokeRect(x + 14, y + 14, width - 28, height - 28);
  }
  board(nameAt, '#efb551');
  write(name, 512, 116, 150, 920, '#ffedc8');
  for (const [i, notice] of notices(facts).entries()) {
    const at = noticeAt[i]!;
    board(at, notice.urgent ? '#ffb02e' : '#d6aa6e');
    write(notice.caption, at[0] + 250, at[1] + 70, 50, 420, '#e4b45c');
    write(notice.title, at[0] + 250, at[1] + 150, 84, 430, notice.urgent ? '#ffc156' : '#ffedc8');
    write(notice.detail, at[0] + 250, at[1] + 232, 50, 430, notice.urgent ? '#ffc156' : '#e9d3ac');
  }
  const [x, y, width, height] = bannerAt;
  pen.fillStyle = cloth;
  pen.fillRect(x, y, width, height);
  pen.fillStyle = ink;
  for (const edge of [x + 14, x + width - 30]) pen.fillRect(edge, y, 16, height);
  drawCharge(pen, style.charge, x + width / 2, y + 180, 98);
  write(letters(name).slice(0, 2).join('').toUpperCase(), x + width / 2, y + 340, 110, 220, ink);
  const map = new T.CanvasTexture(canvas);
  map.colorSpace = T.SRGBColorSpace;
  map.anisotropy = 8;
  const material = new T.MeshBasicMaterial({ map });
  // A departing walker must not carry a project's name into another scope.
  material.userData.scopeLabel = true;
  return material;
}

const plural = (count: number, noun: string, more = false) => count + (more ? '+ ' : ' ') + noun + (count === 1 && !more ? '' : 's');
/** What the two towers say. A fact nobody has read stays unread, and is never shown as zero. */
export function notices(facts: TownFacts | undefined) {
  const { branch, coverage, agents, requests, moreAgents, moreRequests } = facts ?? {};
  return [
    { caption: 'Branch', title: branch ?? 'Not read yet', detail: coverage ?? 'Walk in to survey', urgent: false },
    { caption: 'Agents', title: agents === undefined ? 'Not read yet' : agents ? plural(agents, 'agent', moreAgents) : 'None here',
      detail: requests === undefined ? 'Requests unknown' : requests ? plural(requests, 'request', moreRequests) + ' waiting' : 'No requests',
      urgent: !!requests },
  ] as const;
}

/** A flat board in the lettering sheet. A swallowtail cuts a notch from its lower edge. */
function sign([px, py, pw, ph]: Patch, x: number, y: number, z: number, width: number, height: number, back = false, tail = 0) {
  const outline = [[-.5, .5], [.5, .5], [.5, -.5], [0, -.5 + tail], [-.5, -.5]] as const;
  const positions: number[] = [], uv: number[] = [];
  for (const [a, b, c] of [[0, 4, 3], [0, 3, 1], [1, 3, 2]] as const) for (const i of [a, b, c]) {
    const [u, v] = outline[i]!;
    positions.push(x + (back ? -u : u) * width, y + v * height, z);
    uv.push((px + (u + .5) * pw) / sheet, 1 - (py + (.5 - v) * ph) / sheet);
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  geometry.computeVertexNormals();
  return geometry;
}

const towerX = 1.86, towerTop = 4.55, nameY = 3.79, noticeY = 1.72;

/** Raise a project's gate on its own lot. Every part keeps clear of the passage below `|x| < 1`. */
export function townGate(parent: T.Object3D, parts: GateParts, key: string, id: string, name: string, facts: TownFacts | undefined) {
  const style = townStyle(id), root = group(parent);
  root.name = 'town-gate';
  const add = (surface: SurfaceKind | undefined, part: PartName, tint: string, x = 0, y = 0, z = 0) => {
    const mesh = shape(root, parts[part], tint, x, y, z);
    if (surface) finishSurface(mesh, surface);
    return mesh;
  };
  const [cloth, trim] = style.cloth;
  for (const side of [-1, 1]) {
    const tower = add('stone', style.tower, style.stone, side * towerX);
    if (side < 0) tower.rotation.y = Math.PI;
    if (style.crown === 'battlement') add('stone', 'battlement', style.stone, side * towerX, towerTop);
    else add('terracotta', style.crown, style.roof, side * towerX, towerTop + .04);
    const tip = towerTop + { battlement: .5, cone: 2.72, hip: 2.0 }[style.crown];
    add('metal', 'finial', '#d99b3c', side * towerX, tip);
    add('fabric', 'pennant', cloth, side * towerX, tip + .82).rotation.y = side < 0 ? Math.PI : 0;
    add('stone', 'cheeks', style.stone).rotation.y = side < 0 ? Math.PI : 0;
    // The open leaves lie along the passage walls.
    add('timber', 'leaf', '#8a4f2c', side * .95, 0, -.04);
  }
  add('stone', 'arch', style.stone);
  // The gallery's plaster and timber carry their own colours.
  add('timber', 'timber', '#ffffff');
  add('terracotta', 'gable', style.roof);
  add('metal', 'finial', '#d99b3c', 0, 5.98).scale.setScalar(.62);
  add('metal', 'metal', '#b98945');
  shape(root, parts.glass, '!#ffd884', 0, 0, 0);
  // Every gate keeps a lamp. A waiting request turns both lamps amber.
  shape(root, parts.glow, facts?.requests ? '!#ff8a1f' : '!#fff1b8', 0, 0, 0);
  const wood = group(root);
  for (const side of [-1, 1]) {
    box(wood, '#5b3626', 0, nameY, side * 1.05, 3.3, .84, .1);
    box(wood, trim, side * 1.66, nameY, 1.06, .09, .9, .13);
  }
  for (const side of [-1, 1]) {
    box(wood, '#5b3626', side * towerX, noticeY, .93, 1.02, .68, .1);
    box(wood, '#8f5a35', side * towerX, noticeY + .38, .97, 1.14, .08, .24);
    // Flower tubs stand where a house has them, either side of the path.
    box(wood, '#875035', side * 1.74, .13, 1.73, .76, .26, .42);
    box(wood, '#b27449', side * 1.74, .26, 1.73, .81, .065, .47);
  }
  finishSurface(wood, 'timber');
  // Flagstones carry the path on through the passage.
  const paving = group(root);
  for (let row = 0; row < 8; row++) for (let i = 0; i < 4; i++) {
    const shift = row % 2 ? .1 : -.1;
    box(paving, ['#cdb99a', '#bba88b', '#ddcbae', '#ada08a'][(row * 3 + i) % 4]!,
      (i - 1.5) * .46 + shift * .5, -.01, 1.3 - row * .44, .43, .05, .41);
  }
  finishSurface(paving, 'stone');
  const grove = group(root);
  grove.name = 'town-planting';
  for (const [side, z, scale] of [[-1, -1.75, 3.1], [1, -2.05, 3.6]] as const) {
    const tree = canopyTree(grove, seedOf(id + side), style.tree);
    tree.position.set(side * 2.15, 0, z);
    tree.scale.setScalar(scale);
  }
  for (const side of [-1, 1]) for (let i = -1; i <= 1; i++) {
    const plant = meadowClump(grove, seedOf(id + '/tub/' + side + i));
    plant.position.set(side * 1.74 + i * .216, .285, 1.73);
  }
  // Ivy hangs from the corbels, clear of the boards and the passage.
  for (const [i, [x, y, z, scale]] of ([[-2.3, 4.05, .74, 2.3], [2.36, 4.05, .7, 2.6], [1.3, 3.36, .8, 1.5]] as const).entries()) {
    const ivy = ivyCascade(grove, seedOf(id + '/ivy/' + i));
    ivy.position.set(x, y, z);
    ivy.scale.setScalar(scale);
  }
  batch(grove);
  batch(root);
  // Every address carries its sign under this name, whatever stands on the lot.
  const board = group(root);
  board.name = 'directory-sign-' + key;
  const paint = lettering(name, facts, style);
  if (paint) {
    const boards = [sign(nameAt, 0, nameY, 1.112, 3.2, .7), sign(nameAt, 0, nameY, -1.112, 3.2, .7, true),
      ...[-1, 1].flatMap((side, i) => [sign(noticeAt[i]!, side * towerX, noticeY, .985, .94, .58),
        ...[-1, 1].map(face => sign(bannerAt, side * 1.9, 2.63, face * 1.03, .62, 1.02, face < 0, .16))])];
    // The arms that carry the banners stand at one depth on each face.
    shape(board, mergeGeometries(boards), paint, 0, 0, 0);
    for (const face of boards) face.dispose();
  }
  return root;
}

/** Street boards hang in the arch only while the walker reads them. The passage stays open. */
export function gateBoard(parent: T.Group, view: CivicView) {
  // The room frame is scaled for a house. Undo it, so the boards stand in the lot's own metres.
  const root = group(parent);
  root.scale.setScalar(1 / parent.scale.x);
  root.position.copy(parent.position).multiplyScalar(-1 / parent.scale.x);
  for (const [i, room] of view.rooms.slice(0, 6).entries()) {
    const place = group(root, i % 2 ? .47 : -.47, 1.74 - Math.floor(i / 2) * .46, .98);
    place.name = 'civic-room';
    place.userData.civicRoom = room.id;
    plate(place, room.title.length > 26 ? '…' + room.title.slice(-25) : room.title, 0, 0, 0, .86, .34, '#33241f', '#ffedc8', room.detail);
    batch(place);
  }
}
