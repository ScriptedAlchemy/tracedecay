import * as T from 'three';
import { subject } from './operationLabel.ts';
import { machinery } from './functionRoom.ts';
import { ball, batch, box, disc, group, panel } from './models.ts';
import type { FileView, Operation } from './program.ts';

type Station = { block: number; index: number; operation: Operation };
const effects = new Set(['call', 'branch', 'loop', 'write', 'throw', 'await', 'return', 'closure']);

// Prefer a call with a visible endpoint. Otherwise sample effects from one
// block, never splice different branches together into a fictitious sequence.
export function displayFloor(shown: FileView['definitions']) {
  const visible = new Set(shown.map(d => d.id));
  return shown.map(definition => {
    const slots: Station[] = [];
    let first: Station | undefined;
    for (const [block, body] of (definition.blocks ?? []).entries()) {
      for (const [index, operation] of body.operations.entries()) {
        if (operation.kind === 'unknown') continue;
        const station = { block, index, operation };
        if (operation.kind === 'call' && operation.binding === 'resolved' && operation.target &&
            operation.target !== definition.id && visible.has(operation.target)) return [station];
        first ??= station;
        if (slots.length < (shown.length === 1 ? 3 : 1) && effects.has(operation.kind) &&
            (!slots.length || slots[0]!.block === block)) slots.push(station);
        if (slots.length === 3) return slots;
      }
    }
    return slots.length ? slots : first ? [first] : [];
  });
}

const bronze = '#a65524', brass = '#e6aa4b', oak = '#67361d', ivory = '!#ffe7a3';

function inscription(parent: T.Group, name: string) {
  if (typeof document === 'undefined') return;
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 96;
  const ink = canvas.getContext('2d');
  if (!ink) return;
  ink.fillStyle = '#123637';
  ink.fillRect(0, 0, 640, 96);
  ink.fillStyle = '#fff1c3';
  ink.textBaseline = 'middle';
  ink.textAlign = 'center';
  ink.font = 'bold 76px Georgia, serif';
  ink.fillText(name, 320, 51, 610);
  const map = new T.CanvasTexture(canvas);
  map.colorSpace = T.SRGBColorSpace;
  panel(parent, new T.MeshBasicMaterial({ map, toneMapped: false }), 0, .174, .393, 1.43, .215);
}

export function cabinet(parent: T.Group, { operation, block, index }: Station, id: string, gallery = false) {
  const stand = group(parent, 0, .01, 1.05);
  stand.name = 'study-station';
  stand.userData.station = { id, block, index, operationId: operation.id };
  if (gallery) parent.userData.station = stand.userData.station;
  const label = operation.kind + ' · L' + operation.line;
  const fittings = group(stand);
  box(fittings, oak, 0, .18, .04, 1.78, .34, .6);
  box(fittings, brass, 0, .174, .352, 1.52, .26, .066);
  box(fittings, '#9f5730', 0, .356, .04, 1.87, .087, .71);
  box(fittings, brass, 0, .408, .04, 1.83, .027, .69);
  for (const side of [-1, 1]) {
    const x = side * .81;
    box(fittings, bronze, x, .174, .354, .10, .27, .08);
    ball(fittings, brass, x, .176, .398, .047);
    // Twin glazed lamps frame the actual mechanism without obscuring the arch.
    disc(fittings, bronze, x, .586, .12, .039, .36);
    disc(fittings, ivory, x, .846, .12, .065, .22);
    for (const y of [.462, .73, .97]) disc(fittings, brass, x, y, .12, .094, .054);
    ball(fittings, bronze, x, 1.034, .12, .051);
  }
  const mechanism = group(fittings, 0, .425, .04);
  mechanism.scale.setScalar(.96);
  const local = operation.reference === 'local' && (operation.kind === 'read' || operation.kind === 'write');
  machinery(mechanism, local ? 'operation' : operation.kind, operation.binding);
  batch(fittings);
  inscription(stand, gallery ? subject(operation) ?? 'Block ' + (block + 1) : label);
}
