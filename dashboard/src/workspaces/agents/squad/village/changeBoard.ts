import * as T from 'three';
import type { ChangedLine } from '../model.ts';
import type { Stage, Standing } from './changeStages.ts';
import { galleryLights } from './fileHouse.ts';
import { brass, brassLight, iron, oak, oakDark, plate, walnut } from './fileHouseRooms.ts';
import { ball, batch, beam, box, group, panel, v } from './models.ts';
import { finishSurface } from './surfaces.ts';

/** One hunk pinned up in the file's own house, with how far this content got. */
export interface ChangeBoard {
  readonly title: string;
  readonly page: string;
  readonly added: number | null;
  readonly removed: number | null;
  readonly rows: readonly Pick<ChangedLine, 'kind' | 'text' | 'old' | 'new'>[];
  /** What the board says when the lines cannot be shown. */
  readonly notice?: string | undefined;
  readonly stages: readonly Pick<Stage, 'key' | 'standing'>[];
}

export const boardRows = 13;
const seals: Record<Stage['key'], string> = {
  attempted: 'Attempted', rejected: 'Rejected', applied: 'Applied', verified: 'Verified', accepted: 'Accepted',
};
const marks: Record<Standing, string> = { yes: 'Yes', no: 'No', unknown: 'Unknown' };
// A seal's shape and word carry its state. Colour only repeats it.
const faces: Record<Standing, string> = { yes: '#2f5a37', no: '#6d2f25', unknown: '#4a4550' };
// Being rejected is bad news, so its yes wears the colour of a no.
const faceOf = ({ key, standing }: Pick<Stage, 'key' | 'standing'>) => faces[key === 'rejected' && standing === 'yes' ? 'no' : standing];
const inks = { '+': ['#d6ecc0', '#17421f'], '-': ['#f3cfc0', '#6d1f16'], ' ': ['#f7ecd0', '#4b3a2a'] } as const;

/** Show the first change with its context, then as much of the hunk as fits. */
export function boardPage(rows: ChangeBoard['rows']) {
  if (rows.length <= boardRows) return rows;
  const first = Math.max(0, rows.findIndex(row => row.kind !== ' ') - 2);
  return rows.slice(Math.min(first, rows.length - boardRows)).slice(0, boardRows);
}

function sheet(parent: T.Group, board: ChangeBoard, w: number, h: number) {
  if (typeof document === 'undefined') return;
  const canvas = document.createElement('canvas');
  canvas.width = 2048;
  canvas.height = Math.round(canvas.width * h / w);
  const pen = canvas.getContext('2d');
  if (!pen) return;
  const { width, height } = canvas;
  pen.fillStyle = '#f7ecd0';
  pen.fillRect(0, 0, width, height);
  pen.textBaseline = 'middle';
  const line = height / (boardRows + 1.35);
  pen.fillStyle = '#3b2418';
  pen.fillRect(0, 0, width, line * 1.25);
  pen.fillStyle = '#ffe8b8';
  pen.font = `bold ${Math.round(line * .72)}px Georgia, serif`;
  const page = boardPage(board.rows);
  const facts = [board.page, board.added !== null && `+${board.added} −${board.removed}`,
    page.length < board.rows.length && `${page.length} of ${board.rows.length} lines`].filter(Boolean).join(' · ');
  pen.fillText(board.title, 32, line * .66, width * .56);
  pen.textAlign = 'right';
  pen.fillText(facts, width - 32, line * .66, width * .38);
  pen.textAlign = 'left';
  if (board.notice) {
    pen.fillStyle = '#4b3a2a';
    pen.font = `bold ${Math.round(line)}px Georgia, serif`;
    pen.textAlign = 'center';
    pen.fillText(board.notice, width / 2, height * .55, width - 120);
  } else page.forEach(({ kind, text, old, new: now }, i) => {
    const y = line * (1.3 + i), [paper, ink] = inks[kind];
    pen.fillStyle = paper;
    pen.fillRect(0, y, width, line + 1);
    pen.fillStyle = ink;
    pen.font = `600 ${Math.round(line * .74)}px ui-monospace, Menlo, monospace`;
    const middle = y + line * .52;
    pen.textAlign = 'right';
    pen.fillText(String((kind === '-' ? old : now) ?? ''), 150, middle, 130);
    pen.textAlign = 'left';
    pen.fillText(kind === ' ' ? '' : kind === '+' ? '+' : '−', 174, middle);
    const shown = text.replaceAll('\t', '  ');
    const columns = Math.floor((width - 244) / (pen.measureText('0').width || 1));
    pen.fillText(shown.length > columns ? shown.slice(0, columns - 1) + '…' : shown, 222, middle, width - 244);
  });
  const map = new T.CanvasTexture(canvas);
  map.colorSpace = T.SRGBColorSpace;
  map.anisotropy = 8;
  panel(parent, new T.MeshBasicMaterial({ map, toneMapped: false }), 0, 0, .034, w, h);
}

export function changeBoard(parent: T.Group, board: ChangeBoard) {
  const header = group(parent);
  header.name = 'change-board';
  // Hang it on the far wall, over the doors of the workshop.
  header.scale.setScalar(.8);
  header.position.set(0, -.2, -3.6);
  const w = 6.1, h = 2.62;
  const frame = group(header, 0, 2.28, 1.12);
  box(frame, walnut, 0, 0, -.02, w + .2, h + .2, .07);
  for (const side of [-1, 1]) {
    box(frame, oak, side * (w / 2 + .06), 0, .02, .12, h + .24, .09);
    box(frame, oak, 0, side * (h / 2 + .06), .02, w + .24, .12, .09);
    for (const end of [-1, 1]) ball(frame, brassLight, side * (w / 2 + .06), end * (h / 2 + .06), .07, .035);
    // Two iron straps hang the board from the gallery beam.
    beam(frame, iron, v(side * 2.2, h / 2 + .1, .02), v(side * 2.2, h / 2 + .46, -.1), .018);
  }
  finishSurface(frame, 'timber', mesh => [oak, walnut].includes(mesh.userData.tint));
  batch(frame);
  sheet(frame, board, w, h);
  const rail = group(header, 0, .69, 1.14);
  box(rail, oakDark, 0, 0, -.03, w + .24, .52, .06);
  board.stages.forEach(({ key, standing }, i) => {
    const x = (i - (board.stages.length - 1) / 2) * 1.24;
    const seal = plate(rail, marks[standing], x, 0, .03, 1.14, .42, faceOf({ key, standing }), '#fff2cf', seals[key]);
    seal.name = 'change-seal';
    seal.userData.standing = standing;
    // A raised knob marks yes, a bar marks no and an open ring marks unknown.
    if (standing === 'yes') ball(seal, brass, .47, .13, .04, .034);
    else if (standing === 'no') box(seal, brassLight, .47, .13, .036, .09, .022, .02);
  });
  // Batching paints the parts, so it follows the last seal.
  batch(rail);
  galleryLights(header);
}
