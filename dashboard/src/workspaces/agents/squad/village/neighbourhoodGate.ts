import * as T from 'three';
import type { DistrictSite } from './coastalDistrict.ts';
import { flag } from './fileStreet.ts';
import { ball, box, disc, group, panel, point, shape } from './models.ts';
import { brush } from './paint.ts';
import { folderRole, quarterStyle, roleNames, type Quarter, type QuarterStyle, type Way } from './quarter.ts';
import { finial, tone } from './springJoinery.ts';
import { finishSurface } from './surfaces.ts';
import { canopyMass, meadowClump } from './vegetation.ts';

// A folder is entered on foot under its gate. The arch spans the lane just past
// the avenue, clear of the camera that follows the walker. Local +x looks back
// at the avenue and z runs along it.
const reach = 1.78, head = 3.35;
const oak = '#5b3626', brass = '#efb551';

/** Painted boards, legible from the avenue and, on the back, when leaving. */
function lettering(lines: readonly { text: string; size: number; color?: string }[], width: number, height: number, ground: string, rim: string) {
  if (typeof document === 'undefined') return;
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = Math.round(1024 * height / width);
  const ink = canvas.getContext('2d');
  if (!ink) return;
  ink.fillStyle = ground;
  ink.fillRect(0, 0, canvas.width, canvas.height);
  ink.strokeStyle = rim;
  ink.lineWidth = 12;
  ink.strokeRect(16, 16, canvas.width - 32, canvas.height - 32);
  ink.textAlign = 'center';
  ink.textBaseline = 'middle';
  const whole = lines.reduce((sum, { size }) => sum + size * 1.12, 0);
  let y = (canvas.height - whole) / 2;
  for (const { text, size, color = '#ffedc8' } of lines) {
    ink.font = `bold ${size}px Georgia, serif`;
    const fitted = Math.min(size, Math.floor(size * (canvas.width - 90) / Math.max(1, ink.measureText(text).width)));
    ink.font = `bold ${fitted}px Georgia, serif`;
    ink.fillStyle = color;
    y += size * .56;
    ink.fillText(text, canvas.width / 2, y, canvas.width - 90);
    y += size * .56;
  }
  const paint = new T.CanvasTexture(canvas);
  paint.colorSpace = T.SRGBColorSpace;
  paint.anisotropy = 4;
  const material = new T.MeshBasicMaterial({ map: paint });
  material.userData.scopeLabel = true;
  return material;
}

/** What kind of files the folder's name and file types suggest. A convention, never a finding. */
function emblem(parent: T.Group, role: keyof typeof roleNames, tint: string) {
  switch (role) {
    case 'tests':
      disc(parent, brass, 0, 0, 0, .13, .05).rotation.x = Math.PI / 2;
      disc(parent, tint, 0, 0, .03, .085, .03).rotation.x = Math.PI / 2;
      break;
    case 'docs':
      for (const side of [-1, 1]) box(parent, '#fff3d2', side * .085, 0, 0, .16, .2, .04).rotation.y = side * .35;
      break;
    case 'config':
      disc(parent, brass, 0, 0, 0, .1, .05).rotation.x = Math.PI / 2;
      for (let i = 0; i < 4; i++) box(parent, brass, 0, 0, 0, .27, .055, .05).rotation.z = i * Math.PI / 4;
      break;
    case 'assets':
      for (const [x, y] of [[0, .08], [-.08, -.05], [.08, -.05]] as const) ball(parent, x ? tint : brass, x, y, .01, .075);
      break;
    case 'generated':
      for (const y of [-.07, .02, .11]) box(parent, brass, y * .4, y, 0, .22 - y * .4, .05, .05);
      break;
    case 'source':
      for (const side of [-1, 1]) for (const tilt of [-1, 1])
        box(parent, brass, side * .1, tilt * .045, 0, .13, .04, .05).rotation.z = -side * tilt * .75;
  }
}

function lamp(parent: T.Group, x: number, y: number, z: number, style: QuarterStyle) {
  const light = group(parent, x, y, z);
  if (style.lamp === 'brazier') {
    disc(light, '#3f3536', 0, .05, 0, .16, .12);
    ball(light, '!#ffbe55', 0, .17, 0, .11, .14, .11);
    return;
  }
  if (style.lamp === 'crook') {
    box(light, '#3f3536', .16, .3, 0, .36, .035, .035);
    box(light, '#3f3536', .32, .22, 0, .02, .14, .02);
  }
  const hung = style.lamp === 'crook' ? .32 : 0, base = style.lamp === 'crook' ? .02 : .12;
  box(light, '#3f3536', hung, base - .1, 0, .2, .04, .2);
  box(light, '!#ffd884', hung, base, 0, .14, .17, .14);
  point(light, style.trim, hung, base + .15, 0, .15, .13);
}

/** The gate of a neighbourhood. A package's is of stone and wears banners, and nested ones are smaller. */
function arch(root: T.Group, site: DistrictSite, title: string) {
  const { gateway, quarter } = site, entry = (site.entry ?? site.region?.entry)!;
  const style = quarterStyle(quarter ?? { folder: entry.path, district: '' });
  const role = folderRole(entry), civic = gateway!.civic;
  const material = civic ? 'stone' : style.gate, masonry = material === 'stone';
  const top = head + (civic ? .5 : Math.max(-.15, .15 - .1 * style.depth));
  const pale = style.stone.edging[1]!, post = masonry ? style.stone.edging[0]! : material === 'iron' ? '#3b3a44' : oak;
  const thick = civic ? .62 : masonry ? .46 : material === 'hedge' ? .4 : .2;
  const frame = group(root);
  for (const side of [-1, 1]) {
    const pier = group(frame, 0, 0, side * (reach + thick / 2 - .1));
    box(pier, post, 0, (top - .4) / 2, 0, thick, top + .4, thick);
    box(pier, pale, 0, .16, 0, thick + .16, .5, thick + .16);
    box(pier, pale, 0, top - .02, 0, thick + .14, .12, thick + .14);
    if (masonry) for (let i = 0; i < 5; i++) for (const face of [-1, 1])
      box(pier, tone(post, i % 2 ? .05 : -.04), face * thick / 2, .62 + i * (top - .8) / 5, 0, .04, (top - .9) / 6, thick * .78);
    if (material === 'hedge') for (let i = 0; i < 6; i++)
      shape(pier, canopyMass, i % 2 ? '#4f7a37' : '#75993f', 0, .4 + i * (top - .3) / 6, 0, .4, .38, .4);
    lamp(pier, 0, top + .06, 0, style);
  }
  // The head of the arch leaves over three metres for the walker and the lens behind.
  const span = 2 * reach + thick;
  if (masonry) for (let i = 0; i < 9; i++) {
    const a = Math.PI * (i + .5) / 9, radius = reach + .12;
    const stone = box(frame, i === 4 ? pale : tone(post, i % 2 ? .045 : -.03), 0, top - .06 + Math.sin(a) * radius * .42, -Math.cos(a) * radius,
      thick * .86, .42, .66);
    stone.rotation.x = Math.atan2(Math.cos(a) * .42, Math.sin(a)) ;
  } else if (material === 'hedge') for (let i = 0; i < 11; i++) {
    const u = i / 10 * 2 - 1;
    shape(frame, canopyMass, i % 3 ? '#4f7a37' : style.bloom, 0, top + .1 + .42 * (1 - u * u), u * reach, .36, .32, .42);
  } else {
    box(frame, post, 0, top + .04, 0, material === 'iron' ? .1 : .2, material === 'iron' ? .1 : .24, span + .5);
    if (material === 'timber') for (const side of [-1, 1]) {
      box(frame, post, 0, top - .34, side * (reach - .3), .12, .8, .1).rotation.x = side * Math.PI / 4;
      // A narrow ridge behind the name, never across it.
      box(frame, style.trim, side * .11, top + .68, 0, .28, .06, span + .5).rotation.z = -side * .6;
      box(frame, post, 0, top + .36, side * (reach + .06), .14, .6, .14);
    } else for (let i = 0; i < 13; i++) {
      const u = i / 12 * 2 - 1;
      box(frame, post, 0, top + .1 + .34 * (1 - u * u), u * reach, .06, .5 * (1 - u * u) + .08, .05);
    }
  }
  finishSurface(frame, masonry ? 'stone' : material === 'iron' ? 'metal' : 'timber', mesh => mesh.geometry !== canopyMass);

  // The name hangs where both directions can read it.
  // It covers the head of the arch, so a walker who stops below can still see it.
  const wide = civic ? 3.3 : 2.8, tall = civic ? .86 : .74, proud = (masonry ? thick * .43 : .2) + .08;
  const board = group(root, 0, top + tall / 2 - .12, 0);
  for (const side of [-1, 1]) {
    box(board, style.trim, side * proud, 0, 0, .1, tall + .12, wide + .14);
    finial(board, brass, side * proud, tall / 2 + .04, side * (wide / 2 + .02), .26);
  }
  finishSurface(board, 'timber');
  const paint = lettering([{ text: title, size: 150 },
    ...(entry.files ? [{ text: entry.files + (entry.files === 1 ? ' file' : ' files'), size: 72, color: '#ffd690' }] : [])],
    wide, tall, '#33241f', brass);
  if (paint) for (const side of [-1, 1]) panel(board, paint, side * (proud + .06), 0, 0, wide, tall).rotation.y = side * Math.PI / 2;
  // One crest over the name, on both faces.
  for (const side of [-1, 1]) {
    const crest = group(root, side * (proud + .08), top + tall + .16, 0);
    crest.rotation.y = side * Math.PI / 2;
    disc(crest, style.cloth, 0, 0, 0, .25, .05).rotation.x = Math.PI / 2;
    const mark = group(crest, 0, 0, .05);
    emblem(mark, role, style.bloom);
  }
  if (civic) for (const side of [-1, 1]) {
    // A package flies its district's colours from both piers.
    const cloth = group(root, thick / 2 + .05, top - .72, side * (reach + thick / 2 - .1));
    box(cloth, brass, 0, .5, 0, .06, .05, .62);
    box(cloth, style.cloth, 0, 0, 0, .03, 1, .5);
    box(cloth, style.bloom, .02, -.32, 0, .015, .12, .5);
  }
  if (site.entry?.changed) flag(root, site.entry.changed, { x: .1, z: -(reach + .95), scale: .78 });
  return style;
}

/** A low wall, fence or planted kerb along a line of points, so a neighbourhood reads as an enclosed place. */
function hedgerow(root: T.Object3D, style: QuarterStyle, seed: number, line: readonly T.Vector3[]) {
  const random = brush(seed), run = group(root);
  run.name = 'neighbourhood-edge';
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1]!, b = line[i]!, dx = b.x - a.x, dz = b.z - a.z, length = Math.hypot(dx, dz);
    const part = group(run, a.x + dx / 2, a.y, a.z + dz / 2);
    part.rotation.y = -Math.atan2(dz, dx);
    const tint = style.stone.edging[Math.floor(random() * 4)]!;
    if (style.hedge === 'fence') {
      box(part, oak, -length / 2, .3, 0, .09, .74, .09);
      for (const y of [.24, .5]) box(part, style.cloth, 0, y, 0, length, .08, .05);
    } else {
      box(part, tint, 0, .14, 0, length - .02, .5, .34);
      if (style.hedge === 'wall') box(part, tone(tint, .07), 0, .42, 0, length, .09, .44);
      else shape(part, canopyMass, random() < .5 ? '#527c39' : '#83a346', 0, .5, 0, length * .62, .27, .34);
      if (i % 3 === 1) shape(part, canopyMass, style.bloom, .1, .64, .04, .15, .11, .15);
    }
    if (i % 5 === 2) meadowClump(part, Math.floor(random() * 0x100000000)).position.set(0, 0, .36);
  }
  finishSurface(run, style.hedge === 'fence' ? 'timber' : 'stone', mesh => mesh.geometry !== canopyMass);
}
const pieces = (from: number, to: number, size: number) => {
  const count = Math.max(1, Math.ceil(Math.abs(to - from) / size));
  return Array.from({ length: count + 1 }, (_, i) => from + (to - from) * i / count);
};
/** Behind the last garden of a neighbourhood's first lane, up to the corner by its gate. */
export const borderDepth = 8.3;
export function neighbourhoodBorder(root: T.Object3D, quarter: Quarter, seed: number, from: number, to: number, at: (x: number) => T.Vector3) {
  hedgerow(root, quarterStyle(quarter), seed, pieces(from, to, 1.2).map(at));
}

const armLimit = 3;
/** Away from the road, or back along it past the walker's shoulder. */
const outward = (angle: number) => Math.cos(angle) < -.3 || Math.sin(angle) > .3;
const bearing = (site: DistrictSite, way: Way) => Math.atan2(way.x - site.x, way.z - site.z);
/** Boards point along the road to the first few subfolders. The card lists the rest. */
function fingerpost(root: T.Group, site: DistrictSite, ways: readonly Way[], further: number, style: { trim: string; cloth: string }) {
  const shown = ways.slice(0, armLimit), more = ways.length - shown.length + further;
  const height = 1.75 + .42 * shown.length;
  root.name = 'fingerpost';
  disc(root, '#8d7a67', 0, .06, 0, .27, .2);
  disc(root, oak, 0, height / 2, 0, .075, height);
  finial(root, brass, 0, height, 0, .36);
  for (const [i, way] of shown.entries()) {
    const arm = group(root, 0, height - .3 - i * .42, 0);
    // Mostly the road lies inland. Another avenue is reached along the cross street.
    const angle = arm.rotation.y = bearing(site, way);
    // A board that would run out of the picture hangs across its post, on the walker's side.
    const face = outward(angle) ? group(arm, 2 * Math.cos(angle) > 3 * Math.sin(angle) ? .12 : -.12) : group(arm, 0, 0, .86);
    box(face, i % 2 ? style.cloth : style.trim, 0, 0, 0, .07, .34, 1.62);
    for (const tilt of [-1, 1]) box(face, i % 2 ? style.cloth : style.trim, 0, 0, .81, .068, .235, .235).rotation.x = tilt * Math.PI / 4;
    const paint = lettering([{ text: way.path.split('/').at(-1)!, size: 150 }], 1.5, .29, '#33241f', '#d6aa6e');
    if (paint) for (const side of [-1, 1]) panel(face, paint, side * .04, 0, 0, 1.5, .29).rotation.y = side * Math.PI / 2;
  }
  if (more > 0) {
    const paint = lettering([{ text: '+ ' + more + ' more', size: 130 }], .8, .24, '#33241f', '#d6aa6e');
    const note = group(root, 0, height - .34 - shown.length * .42, 0);
    box(note, style.trim, 0, 0, 0, .2, .28, .86);
    if (paint) for (const side of [-1, 1]) panel(note, paint, side * .11, 0, 0, .8, .24).rotation.y = side * Math.PI / 2;
  }
  finishSurface(root, 'timber');
}

/** Mounted at the walker's stop. The furniture stands ahead of it and beside it. */
export function neighbourhoodGate(root: T.Group, site: DistrictSite, title: string, seed: number) {
  const { kind, ways, further } = site.gateway!;
  let style = { trim: '#6d402b', cloth: '#9a6a34' };
  if (kind === 'gate') {
    const gate = group(root, -1.15);
    const own = arch(gate, site, title);
    for (const side of [-1, 1]) hedgerow(gate, own, seed ^ side, pieces(reach + .9, side < 0 ? borderDepth : 6.2, .9).map(z => new T.Vector3(0, 0, side * z)));
    style = own;
  }
  // On the right as the walker arrives. The panel covers the left of the picture.
  // Such an arm reaches for the edge of the picture, so its post stands close to the pier.
  const close = ways.slice(0, armLimit).some(way => outward(bearing(site, way)));
  if (ways.length) fingerpost(group(root, -.25, 0, kind !== 'gate' ? -2.1 : close ? -2.65 : -3.05), site, ways, further, style);
}

/** A folder whose streets have no surveyed place: two piers and a closed bar on its parent's street. */
export function waysideGate(house: T.Group, site: DistrictSite, title: string) {
  const entry = (site.entry ?? site.region?.entry)!, style = quarterStyle({ folder: entry.path, district: '' });
  const gate = group(house, 0, 0, .35);
  for (const side of [-1, 1]) {
    box(gate, style.stone.edging[0]!, side * 1.25, .95, 0, .46, 1.9, .46);
    box(gate, style.stone.edging[1]!, side * 1.25, 1.95, 0, .6, .12, .6);
    lamp(gate, side * 1.25, 2.02, 0, style);
  }
  box(gate, oak, 0, 2.62, 0, 3.1, .2, .2);
  for (const side of [-1, 1]) box(gate, oak, side * 1.25, 2.3, 0, .14, .64, .14);
  for (const y of [.42, .86]) box(gate, style.cloth, 0, y, 0, 2.06, .1, .08);
  for (let i = -3; i <= 3; i++) box(gate, style.cloth, i * .29, .64, 0, .07, .86, .06);
  for (let i = -4; i <= 4; i++) if (Math.abs(i) > 1)
    shape(gate, canopyMass, i % 2 ? '#527c39' : '#83a346', i * .47, .3, -.35, .4, .42, .4);
  finishSurface(gate, 'timber', mesh => mesh.geometry !== canopyMass);
  const paint = lettering([{ text: title, size: 150 }, ...(entry.repository ? [{ text: 'Git repository', size: 76, color: '#ffd690' }] : [])],
    2.5, .62, '#33241f', brass);
  box(gate, style.trim, 0, 2.62, 0, 2.64, .74, .24);
  if (paint) panel(gate, paint, 0, 2.62, .13, 2.5, .62);
}
