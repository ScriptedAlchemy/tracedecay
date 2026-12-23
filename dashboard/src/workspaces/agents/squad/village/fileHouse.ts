import * as T from 'three';
import { bayAt, conduits } from './fileHouseConduits.ts';
import { houseEvidence, type HouseSource, type RoomSource } from './fileHouseEvidence.ts';
import { furnishRoom, plate } from './fileHouseRooms.ts';
import { ball, batch, box, group, panel } from './models.ts';
import { fit, floorSigns } from './declarationSigns.ts';
import { stationSign } from './operationLabel.ts';
import { cabinet, displayFloor } from './studyMachinery.ts';

export const studySlots = [[4], [3, 5], [3, 4, 5], [0, 2, 3, 5], [0, 1, 2, 3, 5], [0, 1, 2, 3, 4, 5]];

function sign(parent: T.Group, value: string) {
  const w = 1.88;
  const h = .287;
  const frame = group(parent, 0, 1.39, .96);
  for (const [tint, margin, depth] of [['#4f291c', .053, 0], ['#e9af4f', .023, .039],
    ['!#351d12', .007, .064]] as const) {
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
  ink.font = 'bold ' + Math.round(canvas.height * .79) + 'px Georgia, serif';
  ink.fillText(fit(value, 22), canvas.width / 2, canvas.height * .52, canvas.width - 88);
  const map = new T.CanvasTexture(canvas);
  map.colorSpace = T.SRGBColorSpace;
  map.anisotropy = 4;
  panel(frame, new T.MeshBasicMaterial({ map, depthWrite: false, transparent: true, toneMapped: false }),
    0, 0, .091, w, h);
}

export function fileHouse(parent: T.Group, file: HouseSource, definitions: readonly RoomSource[]) {
  const header = group(parent);
  header.name = 'file-house';
  // The permanent doorplate already names this address.
  const shown = definitions.slice(0, 6);
  const evidence = houseEvidence(file, shown);
  const labels = floorSigns(shown);
  const floor = displayFloor(shown);
  const slots = studySlots[shown.length - 1] ?? [];
  for (const [i, definition] of shown.entries()) {
    const slot = slots[i]!;
    const { x, y } = bayAt(slot);
    const bay = group(parent, x, y);
    bay.name = 'file-declaration';
    bay.userData.definitionId = definition.id;
    sign(bay, labels[i]!);
    furnishRoom(bay, evidence.rooms[i]!);
    const display = floor[i]!;
    if (shown.length > 1 && display.length) cabinet(bay, display[0]!, definition.id);
    // A lone declaration has the gallery to itself. Keep its doorway clear.
    if (shown.length === 1) for (const [j, station] of display.entries()) {
      const { x } = bayAt(studySlots[display.length - 1]![j]!);
      const gallery = group(parent, x, 1.865);
      gallery.userData.definitionId = definition.id;
      sign(gallery, stationSign(station.operation));
      cabinet(gallery, station, definition.id, true);
    }
  }
  conduits(parent, evidence, slots);
  galleryLights(header);
  const facts: RoofFact[] = [];
  if (evidence.owner) facts.push({ title: evidence.owner, caption: 'declared in' });
  if (evidence.total !== undefined && evidence.total > shown.length) {
    facts.push({ title: shown.length + ' of ' + evidence.total, caption: 'declarations shown' });
  }
  roofFacts(header, facts).name = 'file-facts';
}

export function galleryLights(header: T.Group) {
  // Keep one fixed light budget across floors. Scale distances and intensity
  // with the Blender gallery so changing its scale cannot bleach the labels.
  for (const x of [-2.16, 0, 2.16]) for (const y of [.249, 1.865]) {
    const lamp = new T.PointLight(0xffb45c, 1.1, 2.4, 1.6);
    lamp.position.set(x, y + .95, 1.2);
    header.add(lamp);
  }
}

type RoofFact = { title: string; caption?: string };

// The street sign occupies the same space in all six shells. Mount the
// short facts above its roof so they remain legible from the lane.
export function roofFacts(header: T.Group, facts: readonly RoofFact[]) {
  const attic = group(header);
  facts.slice(0, 2).forEach(({ title, caption }, index) => {
    const x = facts.length === 1 ? 0 : index ? .94 : -.94;
    plate(attic, title, x, 5.02, 1.96, 1.78, .42, index ? '#3b2418' : '#2f2a4a', '#ffe8b8', caption);
  });
  // Seat the plates on the lowest course of roof tiles, above the eave.
  for (const plaque of [...attic.children]) {
    const { x, z } = plaque.position;
    for (const side of [-1, 1]) box(attic, '#93532a', x + side * .63, 4.76, z, .055, .14, .06);
  }
  batch(attic);
  return attic;
}
