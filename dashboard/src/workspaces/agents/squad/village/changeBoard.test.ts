import { Box3, Group, InstancedMesh, Mesh, MeshBasicMaterial, PerspectiveCamera, Vector3 } from 'three';
import { expect, it } from 'vitest';
import { boardPage, boardRows, changeBoard, type ChangeBoard } from './changeBoard.ts';
import { dispose } from './models.ts';
import type { InteriorView } from './program.ts';
import { fitRoom, frameRoom, indoors, pace } from './streetRooms.ts';

const row = (kind: ' ' | '+' | '-', at: number) => ({ kind, text: 'line ' + at, new: at });

it('starts a long hunk at its first change and fills the board', () => {
  const rows = [...Array.from({ length: 9 }, (_, i) => row(' ', i)), ...Array.from({ length: 30 }, (_, i) => row('+', 9 + i))];
  const page = boardPage(rows);
  expect(page).toHaveLength(boardRows);
  expect(page.findIndex(line => line.kind === '+')).toBe(2);
  expect(boardPage([...Array.from({ length: 20 }, (_, i) => row(' ', i)), row('+', 20)]).at(-1)?.kind).toBe('+');
});

it('hangs indoors, whole and in view beside the panel, with one seal for each state', () => {
  const parent = new Group();
  const board: ChangeBoard = { title: 'a.ts', page: '', added: 1, removed: null, rows: [row('+', 1)], stages: [
    { key: 'attempted', standing: 'yes' }, { key: 'rejected', standing: 'unknown' }, { key: 'applied', standing: 'yes' },
    { key: 'verified', standing: 'unknown' }, { key: 'accepted', standing: 'no' }] };
  const file = { path: 'a.ts', digest: '', status: 'analyzed' as const, limitations: [], diagnostics: [], definitions: [] };
  const view: InteriorView = { file, definitions: [], board };
  expect(indoors(view)).toBe(true);
  expect(indoors({ file, definitions: [] })).toBe(false);
  // Only a function's workshop is walked through.
  expect(pace(view)).toBe(1);
  expect(pace({ definition: {}, distance: 3 } as InteriorView)).toBe(3);
  fitRoom(parent, !indoors(view));
  changeBoard(parent, board);
  parent.updateWorldMatrix(true, true);
  const { min, max } = new Box3().setFromObject(parent.getObjectByName('change-board')!);
  // The panel covers the right third on a desktop and the lower part of a narrow screen.
  for (const [width, height, right, bottom] of [[1280, 742, .34, -1], [460, 742, 1, -.12]] as const) {
    const camera = new PerspectiveCamera(50, width / height, .01, 10);
    frameRoom(camera, view, parent, width, height);
    for (const x of [min.x, max.x]) for (const y of [min.y, max.y]) for (const z of [min.z, max.z]) {
      const at = new Vector3(x, y, z).project(camera);
      expect(at.x).toBeGreaterThan(-1);
      expect(at.x).toBeLessThan(right);
      expect(at.y).toBeGreaterThan(bottom);
      expect(at.y).toBeLessThan(1);
    }
  }
  const seals: unknown[] = [];
  parent.traverse(node => { if (node.name === 'change-seal') seals.push(node.userData.standing); });
  expect(seals).toEqual(['yes', 'unknown', 'yes', 'unknown', 'no']);
  // An unbatched part keeps its tint unpainted and draws white.
  const unpainted: unknown[] = [];
  parent.traverse(node => {
    if (node instanceof Mesh && !(node instanceof InstancedMesh && node.instanceColor) && !(node.material instanceof MeshBasicMaterial) && !node.geometry.hasAttribute('color')) unpainted.push(node);
  });
  expect(unpainted).toEqual([]);
  dispose(parent);
});
