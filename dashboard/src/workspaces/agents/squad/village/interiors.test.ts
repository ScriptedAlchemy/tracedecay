import { Group } from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { interiors } from './interiors.ts';
import { geometryBytes } from './loadBuilding.testHelper.ts';

afterEach(() => vi.unstubAllGlobals());

it('loads only the workshop, cancels stale visits and reuses its shell at the current address', async () => {
  const bytes = await geometryBytes('workshop');
  let finish!: (value: Response) => void;
  const workshop = new Promise<Response>(resolve => { finish = resolve; });
  const fetchAsset = vi.fn((_url: URL) => workshop);
  vi.stubGlobal('fetch', fetchAsset);
  const scene = new Group();
  const wake = vi.fn();
  const view = interiors(scene, wake);
  const { stage } = view;
  const first = vi.fn(), second = vi.fn();
  try {
    expect(stage.parent).toBe(scene);
    expect(stage.position.toArray()).toEqual([0, 0, 0]);
    expect(fetchAsset).not.toHaveBeenCalled();
    view.show(first);
    expect(first).toHaveBeenCalledWith('loading');
    view.hide();
    stage.position.set(12, .2, -4);
    view.show(second);
    expect(second).toHaveBeenCalledWith('loading');
    expect(stage.children).toHaveLength(0);
    finish(new Response(bytes));
    await vi.waitFor(() => expect(second).toHaveBeenLastCalledWith('ready'));
    expect(first).toHaveBeenCalledTimes(1);
    expect(wake).toHaveBeenCalledOnce();
    expect(stage.children).toHaveLength(1);
    expect(stage.position.toArray()).toEqual([12, .2, -4]);
    const shell = stage.children[0];
    view.hide();
    expect(stage.children).toHaveLength(0);
    view.show();
    expect(stage.children[0]).toBe(shell);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(fetchAsset).toHaveBeenCalledOnce();
    expect(fetchAsset.mock.calls[0]![0].pathname).toMatch(/\/workshop\.glb\.gz$/);
  } finally {
    view.close();
  }
  expect(scene.children).toHaveLength(0);
  expect(stage.children).toHaveLength(0);
});

it('leaves only the street available when the workshop fails and permits a retry', async () => {
  const bytes = await geometryBytes('workshop');
  const fetchAsset = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(bytes));
  vi.stubGlobal('fetch', fetchAsset);
  const view = interiors(new Group(), vi.fn());
  const status = vi.fn();
  try {
    view.show(status);
    await vi.waitFor(() => expect(status).toHaveBeenLastCalledWith('unavailable'));
    expect(view.stage.children).toHaveLength(0);
    view.show(status);
    await vi.waitFor(() => expect(status).toHaveBeenLastCalledWith('ready'));
    expect(view.stage.children).toHaveLength(1);
    expect(fetchAsset).toHaveBeenCalledTimes(2);
  } finally {
    view.close();
  }
});

it('aborts a pending workshop on close without publishing a late failure or reopening the stage', async () => {
  const fetchAsset = vi.fn((_url: URL, { signal }: { signal: AbortSignal }) =>
    new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
  vi.stubGlobal('fetch', fetchAsset);
  const wake = vi.fn(), status = vi.fn();
  const view = interiors(new Group(), wake);
  view.show(status);
  view.close();
  expect(fetchAsset.mock.calls[0]![1].signal.aborted).toBe(true);
  view.show(status);
  await new Promise(resolve => setImmediate(resolve));
  expect(view.stage.parent).toBeNull();
  expect(fetchAsset).toHaveBeenCalledOnce();
  expect(status.mock.calls).toEqual([['loading']]);
  expect(wake).not.toHaveBeenCalled();
});
