import * as T from 'three';
import { expect, it, vi } from 'vitest';
import type { BranchTip, RepositoryGraph, RepositorySurvey } from '../model.ts';
import { checkoutLandings, worktreeDoor, worktreeLanding } from './checkoutLandings.ts';
import { districtPlaces, districtRoute, streetFork, streetStyle } from './coastalDistrict.ts';
import { coastalStreets, streetSigns } from './coastalStreets.ts';
import * as interiors from './interiors.ts';
import { loadBuilding } from './loadBuilding.testHelper.ts';
import { dispose, v, walkableLayer } from './models.ts';
import { streetKit } from './streetKit.ts';
import { worldMap } from './worldmap.ts';

const current: BranchTip = { name: 'main', current: true, checkoutId: 'here', worktree: 'app',
  primary: true, prunable: false, ahead: 0, behind: 0, at: null };
const linked = { ...current, name: 'feature/read', current: false, primary: false, checkoutId: 'other' };
const local = { ...linked, name: 'archive/read', checkoutId: null, worktree: null };
const survey: RepositorySurvey = {
  checkoutId: 'here', branch: 'main', head: 'abc', observedAt: 10, total: 2, count: 2, partial: false, shallow: false,
  baseline: 'main', tips: [current, linked, local], largest: [], changes: [],
  entries: ['a/b/c/d/src.ts', 'a/b/c/d/lib.ts'].map(path => ({ path, files: 1, changed: 0, extension: '.ts', folder: false })),
};

it('reserves separate shore plots without moving existing landings when Git reorders or replaces a neighbor', () => {
  const homes = [{ id: 'home', label: 'Aster', style: 'forge' as const, slot: 1 }];
  const before = checkoutLandings(survey, homes, new Map());
  const changed = { ...linked, checkoutId: 'replacement' };
  const after = checkoutLandings({ ...survey, tips: [changed, local, { ...current, behind: 1 }] }, homes, before.slots);
  const first = districtPlaces([], survey, 0, [...homes, ...before.gates]);
  const second = districtPlaces([], survey, 0, [...homes, ...after.gates]);
  expect(new Set(first.map(site => [site.x, site.z].join())).size).toBe(first.length);
  for (const site of first) {
    const retained = second.find(s => s.key === site.key);
    if (before.tips.get(site.key) === linked) expect(retained).toBeUndefined();
    else expect(retained).toEqual(site);
  }
  const signs = streetSigns(second);
  expect(signs.get(after.gates[1]!.id)).toMatch(/^Local/);
  expect(after.gates[0]!.slot).toBe(before.gates[1]!.slot);
  const graph: RepositoryGraph = {
    checkoutId: survey.checkoutId, head: survey.head, generation: 'snapshot', state: 'partial', observedAt: 10,
    nodes: survey.entries.map(({ path }) => ({ id: path, path, kind: 'file' })),
    edges: [{ id: 'import', source: survey.entries[0]!.path, target: survey.entries[1]!.path, kind: 'imports', authority: 'module_resolved' }],
    coverage: { filesListed: 2, filesIndexed: 2, unresolved: 0, truncated: false, limitations: [] },
  };
  const routes = (sites: typeof first, reading?: RepositoryGraph) =>
    worldMap(sites.flatMap(site => site.entry ? [site.entry] : []), survey, reading);
  expect(routes(first, graph).routes[0]!.origins).toEqual([survey.entries[0]!.path]);
  expect(routes(second, graph)).toEqual(routes(first, graph));
  expect(routes(second, { ...graph, edges: [] })).toMatchObject({ routes: [], generation: 'snapshot' });
  expect(routes(second)).toMatchObject({ routes: [], generation: null, state: 'unavailable' });
});

it.each(['', 'a/b/c/d/'])('measures both directions to %ssrc.ts and shares the turn with the opposite door', prefix => {
  const entries = survey.entries.map(entry => ({ ...entry, path: prefix + entry.path.split('/').at(-1) }));
  const roads = districtPlaces([], { ...survey, entries }).map(districtRoute);
  const first = roads[0]!, opposite = roads[1]!;
  const fork = streetFork(first.site, opposite.site);
  expect(streetFork(opposite.site, first.site)).toBe(fork);
  for (const road of roads) {
    const point = (distance: number) => road.position({ path: road.path, distance, side: 0, facing: 1 }).at;
    expect(point(fork).distanceTo(first.position({ path: first.path, distance: fork, side: 0, facing: 1 }).at)).toBeLessThan(.001);
    for (const direction of [-1, 1]) {
      let last = point(direction > 0 ? 0 : road.length), travelled = 0;
      for (let i = 1; i <= 8192; i++) {
        const at = point(road.length * (direction > 0 ? i / 8192 : 1 - i / 8192));
        travelled += last.distanceTo(at);
        last = at;
      }
      expect(Math.abs(travelled - road.length * 16)).toBeLessThan(.015);
    }
  }
});

it('keeps the mounted checkout thresholds and walkable paving together across a branch update', async () => {
  const shells = await loadBuilding('streets');
  shells.getObjectByName('forge')!.position.z += .4;
  shells.getObjectByName('mill_studies')!.position.z -= .2;
  const read = vi.spyOn(interiors, 'readBuilding').mockResolvedValue(shells);
  const scene = new T.Scene(), paving = new T.MeshBasicMaterial(), kit = streetKit();
  const street = coastalStreets(scene, 15, paving, undefined, kit);
  try {
    expect(await kit.load()).toBeDefined();
    const plan = checkoutLandings(survey, [], new Map());
    const plots = districtPlaces([], survey, 0, plan.gates);
    const center = v(0, 0, 16);
    street.update(plots, []);
    street.focus(center, '', { center, radius: 60 });
    await vi.waitFor(() => expect(street.building(plan.gates[0]!.id)).toBeDefined());
    scene.updateMatrixWorld(true);
    const support = new T.Raycaster(v(), v(0, -1, 0), 0, .3);
    support.layers.set(walkableLayer);
    for (const site of plots) {
      const route = districtRoute(site);
      const pose = { distance: route.length, path: site.key, facing: 1 as const, side: 0 };
      const at = route.position(pose).at;
      const parcel = street.building(site.key)!;
      const studies = parcel.getObjectByName(streetStyle(site) + '_studies')!;
      const ray = new T.Raycaster(at.clone().add(v(0, .012, 0)), v(0, 0, site.side));
      const hit = ray.intersectObject(parcel)[0]!;
      expect(hit.object.parent).toBe(studies);
      expect(hit.distance).toBeCloseTo(.4884, 3);
      for (const x of [-.29, .29]) {
        for (let d = -2; d < hit.distance; d += .08) {
          support.ray.origin.set(at.x + x, at.y + .2, at.z + site.side * d);
          const floor = support.intersectObject(scene)[0]!;
          expect(floor.point.y).toBeCloseTo(at.y, 3);
          expect((floor.object as T.Mesh).material).toBe(paving);
        }
      }
    }
    const id = plan.gates[1]!.id, building = street.building(id);
    const landing = plots.find(site => site.key === id)!;
    support.ray.origin.set(landing.x, landing.y + .2, landing.z);
    const lane = support.intersectObject(scene)[0]!.object as T.InstancedMesh;
    expect(lane).toBeInstanceOf(T.InstancedMesh);
    const disposed = vi.fn();
    lane.addEventListener('dispose', disposed);
    const next = checkoutLandings({ ...survey, tips: [current, { ...linked, name: 'new', behind: 9 }, local] }, [], plan.slots);
    street.update(districtPlaces([], survey, 0, next.gates), []);
    street.focus(center, id);
    expect(street.building(id)).toBe(building);
    scene.updateMatrixWorld(true);
    expect(support.intersectObject(scene)[0]!.object).toBe(lane);
    expect(disposed).not.toHaveBeenCalled();
    expect(street.fittings(id, 'new')).toBeUndefined();
    street.update([], []);
    expect(disposed).toHaveBeenCalledOnce();
    expect(street.building(id)).toBeUndefined();
  } finally {
    street.release();
    kit.close();
    dispose(scene);
    paving.dispose();
    read.mockRestore();
  }
});

it('opens a linked worktree only through a project whose survey proves the same checkout, and leads back to its landing', () => {
  const project = { id: 'tree', label: 'app', group: 'env' };
  const door = (checkoutId: string) => {
    const [entry] = survey.entries;
    const [site] = districtPlaces([], survey);
    const { entry: _own, ...place } = site!;
    return new Map([['door', { site: { ...place, key: 'door', region: { project, entry: entry! } }, survey: { ...survey, checkoutId } }]]);
  };
  const { tips } = checkoutLandings(survey, [], new Map());
  const [landing] = [...tips].find(([, tip]) => tip === linked)!;
  expect(worktreeDoor(linked, door('other'))).toEqual({ key: 'door', project });
  expect(worktreeLanding(tips, { ...survey, checkoutId: 'other' })).toBe(landing);
  // The same worktree name in another checkout proves nothing.
  expect(worktreeDoor(linked, door('another'))).toBeUndefined();
  expect(worktreeLanding(tips, { ...survey, checkoutId: 'another' })).toBeUndefined();
  for (const tip of [local, current, { ...linked, prunable: true }]) expect(worktreeDoor(tip, door('other'))).toBeUndefined();
});
