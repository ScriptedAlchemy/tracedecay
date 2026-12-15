// @vitest-environment jsdom
import * as T from 'three';
import { OBB } from 'three/examples/jsm/math/OBB.js';
import { describe, expect, it, vi } from 'vitest';
import type { RepositoryEntry } from '../model.ts';
import { folderLandmark } from './estateLayout.ts';
import { fileBuilding, flag, folderBuilding } from './fileStreet.ts';
import { dispose } from './models.ts';
import type * as paint from './paint.ts';
import { WALK_EYE_HEIGHT } from './walking.ts';

vi.mock('./paint.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof paint>()),
  paper: () => ({
    c: { fillRect() {}, translate() {}, scale() {}, stroke() {}, fillText() {} },
    dab() {}, wash: () => '#ffffff', finish: () => new T.Texture(),
  }),
  leaves: () => new T.Texture(),
  shingles: () => new T.Texture(),
}));

type Part = { mesh: T.Mesh; shape: OBB; bounds: T.Box3 };
function parts(root: T.Object3D) {
  root.updateMatrixWorld(true);
  const found: Part[] = [];
  root.traverse((mesh) => {
    if (!(mesh instanceof T.Mesh)) return;
    if (!mesh.geometry.userData.shared || !mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    const local = mesh.geometry.boundingBox!;
    const bounds = local.clone().applyMatrix4(mesh.matrixWorld);
    const shape = new OBB().fromBox3(local).applyMatrix4(mesh.matrixWorld);
    bounds.getCenter(shape.center);
    found.push({ mesh, shape, bounds });
  });
  return found;
}
const touch = (a: Part, b: Part) => a.bounds.intersectsBox(b.bounds) && a.shape.intersectsOBB(b.shape, 1e-4);
const members = (root: T.Object3D | undefined) => {
  const set = new Set<T.Object3D>();
  root?.traverse((part) => set.add(part));
  return set;
};
const where = (part: Part) => part.bounds.getCenter(new T.Vector3()).toArray().map((n) => n.toFixed(2)).join();

const roles = [['src', '.rs'], ['docs', '.md'], ['tests', '.ts'], ['mockups', '.png'],
  ['config', '.toml'], ['generated', '.rs'], ['tools', '.sh'], ['packages/toolbox', '.zzz']] as const;
const manors = [400, 730, 2000, 4146];
const folder = (path: string, extension: string, files: number): RepositoryEntry =>
  ({ path, extension, files, folder: true, changed: 0 });

describe('street clearance', () => {
  it.each(roles)('keeps %s manor gate walls, the plaque, the front annex and a change flag apart', (path, extension) => {
    const clashes: string[] = [];
    for (const files of manors) for (const stamp of [7, 4242, 913_337]) {
      const landmark = folderLandmark(folder(path, extension, files));
      expect(landmark.plan.podium, path + ' ' + files).toBeGreaterThan(0);
      const lot = new T.Group();
      folderBuilding(lot, landmark, stamp);
      const built = members(lot);
      flag(lot, 4);
      const all = parts(lot);
      const gathered = (name: string) => {
        const set = new Set<T.Object3D>();
        for (const root of lot.getObjectsByProperty('name', name)) for (const part of members(root)) set.add(part);
        return set;
      };
      const walls = gathered('gate-wall'), annexes = gathered('annex'), plaque = gathered('plaque');
      expect(walls.size, path).toBeGreaterThan(0);
      const label = `${path} ${files} #${stamp}`;
      const subjects = all.filter((part) => walls.has(part.mesh) || plaque.has(part.mesh) || !built.has(part.mesh));
      for (const a of subjects) for (const b of all) {
        if (!touch(a, b)) continue;
        const wallClash = walls.has(a.mesh) && (plaque.has(b.mesh) || annexes.has(b.mesh) || !built.has(b.mesh));
        const plaqueClash = plaque.has(a.mesh) && !plaque.has(b.mesh);
        const flagClash = !built.has(a.mesh) && built.has(b.mesh);
        if (wallClash || plaqueClash || flagClash)
          clashes.push(`${label}: ${a.mesh.userData.tint} at ${where(a)} x ${b.mesh.userData.tint} at ${where(b)}`);
      }
      dispose(lot);
    }
    expect(clashes).toEqual([]);
  });

  it('shows the whole manor plaque over the lantern piers from the lane before the gate', () => {
    const hidden: string[] = [];
    for (const [path, extension] of roles) for (const files of manors) {
      const landmark = folderLandmark(folder(path, extension, files));
      const lot = new T.Group();
      lot.scale.setScalar(landmark.scale);
      folderBuilding(lot, landmark, 42);
      lot.updateMatrixWorld(true);
      const plaque = members(lot.getObjectByName('plaque'));
      const board = lot.getObjectByName('hanging-role-sign')!;
      for (const reach of [3.4, 3.9, 4.6]) {
        const eye = new T.Vector3(0, WALK_EYE_HEIGHT, reach);
        let seen = 0;
        for (const u of [-0.45, -0.22, 0, 0.22, 0.45]) for (const v of [-0.2, 0, 0.2]) {
          const at = board.localToWorld(new T.Vector3(u, v, 0.06));
          const ray = new T.Raycaster(eye, at.clone().sub(eye).normalize(), 0, eye.distanceTo(at) - 0.01);
          if (!ray.intersectObject(lot, true).some((hit) => !plaque.has(hit.object))) seen++;
        }
        if (seen < 15) hidden.push(`${path} ${files} from z=${reach}: ${seen}/15`);
      }
      dispose(lot);
    }
    expect(hidden).toEqual([]);
  });

  it.each(['.ts', '.rs', '.md', '.json', '.png', '.css', '.yml', ''])(
    'stands a change flag clear of every workshop for file%s', extension => {
      const pierced: string[] = [];
      for (let i = 0; i < 40; i++) {
        const stamp = Math.imul(i + 1, 2654435761) >>> 0;
        const lot = new T.Group();
        fileBuilding(lot, { path: 'src/file' + extension, extension, files: 1, folder: false, changed: 0 }, stamp);
        const built = members(lot);
        flag(lot, 3);
        const all = parts(lot);
        const pole = all.filter((part) => !built.has(part.mesh));
        for (const part of all)
          if (built.has(part.mesh) && pole.some((piece) => touch(piece, part)))
            pierced.push(`${extension} #${stamp}: ${part.mesh.userData.tint} at ${where(part)}`);
        dispose(lot);
      }
      expect(pierced).toEqual([]);
    },
  );
});
