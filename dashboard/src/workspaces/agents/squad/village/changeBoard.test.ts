import { Box3, Group, InstancedMesh, Mesh, MeshBasicMaterial } from 'three';
import { expect, it } from 'vitest';
import { boardPage, boardRows, changeBoard } from './changeBoard.ts';
import { dispose } from './models.ts';

const row = (kind: ' ' | '+' | '-', at: number) => ({ kind, text: 'line ' + at, new: at });

it('starts a long hunk at its first change and fills the board', () => {
  const rows = [...Array.from({ length: 9 }, (_, i) => row(' ', i)), ...Array.from({ length: 30 }, (_, i) => row('+', 9 + i))];
  const page = boardPage(rows);
  expect(page).toHaveLength(boardRows);
  expect(page.findIndex(line => line.kind === '+')).toBe(2);
  expect(boardPage([...Array.from({ length: 20 }, (_, i) => row(' ', i)), row('+', 20)]).at(-1)?.kind).toBe('+');
});

it('hangs inside the framed frontage with one seal for each state', () => {
  const parent = new Group();
  changeBoard(parent, { title: 'a.ts', page: '', added: 1, removed: null, rows: [row('+', 1)], stages: [
    { key: 'attempted', standing: 'yes' }, { key: 'rejected', standing: 'unknown' }, { key: 'applied', standing: 'yes' },
    { key: 'verified', standing: 'unknown' }, { key: 'accepted', standing: 'no' }] });
  parent.updateWorldMatrix(true, true);
  const bounds = new Box3().setFromObject(parent.getObjectByName('change-board')!.children[0]!);
  // The narrowest framed view ends at x = ±4.28, and the roof sign sits above 4.6.
  expect(bounds.max.x).toBeLessThan(4.28);
  expect(bounds.max.y).toBeLessThan(4.6);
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
