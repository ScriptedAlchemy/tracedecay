import * as T from 'three';
import { ball, batch, box, group, panel } from './models.ts';
import type { FileView } from './program.ts';

export const studySlots = [[4], [3, 5], [3, 4, 5], [0, 2, 3, 5], [0, 1, 2, 3, 5], [0, 1, 2, 3, 4, 5]];

type Declaration = FileView['definitions'][number];
const graphemes = typeof Intl.Segmenter === 'function' && new Intl.Segmenter();

function fit(name: string, limit: number) {
  const chars = graphemes ? Array.from(graphemes.segment(name), part => part.segment) : Array.from(name);
  if (limit < 3) return chars.slice(0, Math.max(0, limit)).join('');
  const tail = Math.floor(limit / 3);
  return chars.length <= limit ? name : chars.slice(0, limit - tail - 1).join('') + '…' + chars.slice(-tail).join('');
}

function title({ name, kind, line, owner }: Declaration, detail: 'name' | 'owner' | 'line', suffix = '') {
  const callback = kind === 'callback';
  const short = callback ? name.replace(/^<callback (.+)>$/, '$1') : name;
  const label = detail !== 'name' && owner ? owner + '.' + short : short;
  const location = (callback || detail === 'line' ? ' · L' + line : '') + suffix;
  return fit(label, 22 - location.length) + location;
}

export function declarationSign(definition: Declaration) {
  return definition.kind === 'callback' ? title(definition, 'name') : definition.name;
}

function floorSigns(shown: FileView['definitions']) {
  // Compare what fits on the plaque. A long owner can hide the same letters
  // that distinguish two methods, and overloads can even share a source line.
  let labels = shown.map(item => title(item, 'name'));
  function repeated(label: string) {
    return labels.filter(text => text.normalize() === label.normalize()).length > 1;
  }
  for (const detail of ['owner', 'line'] as const) {
    labels = labels.map((label, i) => repeated(label) ? title(shown[i]!, detail) : label);
  }
  const taken = new Set(labels.map(text => text.normalize()));
  return labels.map((label, i) => {
    if (!repeated(label)) return label;
    let number = 1;
    let choice = label;
    while (taken.has(choice.normalize())) choice = title(shown[i]!, 'line', ' #' + number++);
    taken.add(choice.normalize());
    return choice;
  });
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

export function fileHouse(parent: T.Group, file: FileView['file'], definitions: FileView['definitions']) {
  const header = group(parent);
  header.name = 'file-house';
  sign(header, file.path.split('/').at(-1)!, true);
  const shown = definitions.slice(0, 6);
  const labels = floorSigns(shown);
  const slots = studySlots[shown.length - 1] ?? [];
  for (const [i, definition] of shown.entries()) {
    const slot = slots[i]!;
    const bay = group(parent, (slot % 3 - 1) * 2.16, slot < 3 ? 1.865 : .249);
    bay.name = 'file-declaration';
    bay.userData.definitionId = definition.id;
    sign(bay, labels[i]!, false);
    const opening = new T.MeshBasicMaterial({ colorWrite: false, depthWrite: false });
    panel(bay, opening, 0, .674, .805, 1.953, 1.215);
  }
  for (const x of [-2.16, 0, 2.16]) {
    const lamp = new T.PointLight(0xffb449, 2.9, 3.36);
    lamp.position.set(x, 1.79, 1.22);
    header.add(lamp);
  }
}
