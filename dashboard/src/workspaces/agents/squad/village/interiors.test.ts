import { Group } from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { interiors } from './interiors.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';

afterEach(() => vi.unstubAllGlobals());

it('keeps the whole file house in view until the workshop is built and ignores late arrivals', async () => {
  const [garden, house, room] = await Promise.all(['garden', 'house', 'workshop'].map(geometryBytes));
  let finish!: (value: Response) => void;
  const workshop = new Promise<Response>(resolve => { finish = resolve; });
  vi.stubGlobal('fetch', (url: URL) => url.pathname.includes('workshop') ? workshop
    : Promise.resolve(new Response(url.pathname.includes('garden') ? garden : house)));
  const scene = new Group();
  const view = interiors(scene, 180, vi.fn());
  const stage = scene.children[0]!;
  const status = vi.fn();
  try {
    view.show(['garden', 'house'], status);
    await vi.waitFor(() => expect(status).toHaveBeenLastCalledWith('ready'));
    const shell = [...stage.children];
    expect(shell).toHaveLength(2);
    const opening = vi.fn();
    view.show(['workshop'], opening);
    expect(opening).toHaveBeenLastCalledWith('loading');
    expect(stage.children.map(item => item.uuid)).toEqual(shell.map(item => item.uuid));
    view.hide();
    finish(new Response(room));
    view.show(['workshop'], status);
    await vi.waitFor(() => expect(stage.children).toHaveLength(1));
    expect(opening).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenLastCalledWith('ready');
    expect(shell).not.toContain(stage.children[0]);
    view.show(['garden', 'house'], status);
    expect(stage.children.map(item => item.uuid)).toEqual(shell.map(item => item.uuid));
  } finally {
    view.close();
  }
});

it('leaves only the street available when a building fails, and permits a retry', async () => {
  const bytes = await geometryBytes('workshop');
  const fetchAsset = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(bytes));
  vi.stubGlobal('fetch', fetchAsset);
  const scene = new Group();
  const view = interiors(scene, 180, vi.fn());
  const status = vi.fn();
  try {
    view.show(['workshop'], status);
    await vi.waitFor(() => expect(status).toHaveBeenLastCalledWith('unavailable'));
    expect(scene.children[0]!.children).toHaveLength(0);
    view.show(['workshop'], status);
    await vi.waitFor(() => expect(status).toHaveBeenLastCalledWith('ready'));
    expect(scene.children[0]!.children).toHaveLength(1);
  } finally {
    view.close();
  }
});
