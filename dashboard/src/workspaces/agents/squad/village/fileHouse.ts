import * as T from 'three';
import { ball, batch, box, group, panel } from './models.ts';
import type { Definition, SourceFile } from './program.ts';

export const studySlots = [[4], [3, 5], [3, 4, 5], [0, 2, 3, 5], [0, 1, 2, 3, 5], [0, 1, 2, 3, 4, 5]];

function fit(name: string, limit: number) {
  const chars = Array.from(name);
  const tail = Math.floor(limit / 3);
  return chars.length <= limit ? name : chars.slice(0, limit - tail - 1).join('') + '…' + chars.slice(-tail).join('');
}

export function declarationSign({ name, kind, line }: Definition) {
  if (kind !== 'callback') return name;
  const location = ' · L' + line;
  return fit(name.replace(/^<callback (.+)>$/, '$1'), 22 - location.length) + location;
}

function sign(parent: T.Group, value: string, file: boolean) {
  const w = file ? 2.89 : 1.832;
  const h = file ? .356 : .263;
  const y = file ? 3.736 : 1.39;
  const frame = group(parent, 0, y, file ? .896 : .913);
  for (const [tint, margin, depth] of [['#4f291c', .053, 0], ['#e9af4f', .023, .039],
    ['#4e2419', .007, .064]] as const) {
    box(frame, tint, 0, 0, depth, w + margin, h + margin, .037);
    box(frame, tint, 0, 0, depth, w + margin - .118, h + margin + .042, .036);
  }
  for (const side of [-1, 1]) ball(frame, '#f6bc62', side * (w / 2 - .048), 0, .096, .022);
  batch(frame);
  if (typeof document === 'undefined') return;
  const canvas = document.createElement('canvas');
  canvas.width = 896;
  canvas.height = Math.round(canvas.width * h / w);
  const ink = canvas.getContext('2d');
  if (!ink) return;
  ink.textBaseline = 'middle';
  ink.textAlign = 'center';
  ink.shadowColor = '#2e1006';
  ink.shadowBlur = 8;
  ink.shadowOffsetY = 6;
  ink.fillStyle = '#ffeabc';
  ink.font = 'bold ' + Math.round(canvas.height * .718) + 'px Georgia, serif';
  ink.fillText(fit(value, file ? 27 : 22), canvas.width / 2, canvas.height * .52, canvas.width - 88);
  const map = new T.CanvasTexture(canvas);
  map.colorSpace = T.SRGBColorSpace;
  map.anisotropy = 4;
  panel(frame, new T.MeshBasicMaterial({ map, depthWrite: false, transparent: true, toneMapped: false }),
    0, 0, .091, w, h);
}

export function fileHouse(parent: T.Group, file: SourceFile, definitions: readonly Definition[]) {
  const header = group(parent);
  header.name = 'file-house';
  sign(header, file.path.split('/').at(-1)!, true);
  const shown = definitions.slice(0, 6);
  const slots = studySlots[shown.length - 1] ?? [];
  for (const [i, definition] of shown.entries()) {
    const slot = slots[i]!;
    const bay = group(parent, (slot % 3 - 1) * 2.16, slot < 3 ? 1.865 : .249);
    bay.name = 'file-declaration';
    bay.userData.definitionId = definition.id;
    sign(bay, declarationSign(definition), false);
    const opening = new T.MeshBasicMaterial({ colorWrite: false, depthWrite: false });
    panel(bay, opening, 0, .674, .805, 1.953, 1.215);
  }
  for (const x of [-2.16, 0, 2.16]) {
    const lamp = new T.PointLight(0xffb449, 2.9, 3.36);
    lamp.position.set(x, 1.79, 1.22);
    header.add(lamp);
  }
}
