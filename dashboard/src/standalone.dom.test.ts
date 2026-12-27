import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { openWorld } from './bramblewick.tsx';

const { launch } = vi.hoisted(() => ({ launch: vi.fn<typeof openWorld>() }));
vi.mock('./bramblewick.tsx', () => ({ openWorld: launch }));

const element = (id: string) => document.getElementById(id)!;
beforeEach(() => {
  const html = readFileSync('src/standalone.html', 'utf8');
  document.body.innerHTML = new DOMParser().parseFromString(html, 'text/html').body.innerHTML;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  launch.mockClear();
  document.body.replaceChildren();
});

const main = { label: 'checkout', projectId: 'project', checkoutId: '12345678a', primary: true, git: true };
const quiet = { ...main, checkoutId: '12345678b', primary: false };
const path = 'long.ts';
const head = 'revision';
const digest = 'original';

it.each(['retained', 'edited', 'withdrawn', 'unreadable'])('rechecks the source page and gate on return when %s', async state => {
  const requests: string[] = [];
  const files: object[] = [];
  let returning = false;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const input = JSON.parse(String(init.body));
    requests.push(url);
    if (url === '/api/projects') {
      if (returning && state === 'unreadable') throw new Error('registry unavailable');
      return Response.json(returning && state === 'withdrawn' ? [main] : [main, quiet]);
    }
    if (url === '/api/directory') return Response.json({
      ...input, head, coverage: { entries: 1, files: 1 }, entries: [{ path }], next: null,
    });
    files.push(input);
    if (returning && state === 'edited') return Response.json({ state: 'stale' }, { status: 409 });
    return Response.json({ ...input, state: 'source', digest, totalLines: 400, text: 'line ' + input.startLine,
      coverage: { state: 'unsupported' } });
  });
  await vi.importActual('./standalone.js');
  await vi.waitFor(() => expect(element('browse').hidden).toBe(false));
  const picker = element('checkout') as HTMLSelectElement;
  picker.value = quiet.checkoutId;
  picker.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(element('browse').hidden).toBe(false));
  element('entries').querySelector('button')!.click();
  await vi.waitFor(() => expect(element('file-source').textContent).toBe('line 1'));
  element('next-source').click();
  await vi.waitFor(() => expect(element('file-source').textContent).toBe('line 201'));
  element('walk-file').click();
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  const [, world] = launch.mock.calls[0]!;
  expect(world.projects.map(row => row.label)).toEqual(['checkout · 12345678a', 'checkout · 12345678b']);
  expect(world.source).toEqual({ path, head, projectId: quiet.projectId, checkoutId: quiet.checkoutId });
  expect(element('file-source').textContent).toBe('');
  world.gates.set(quiet.checkoutId, { ...quiet, path, head, branch: 'main',
    route: { path, near: 1, far: 2, length: 3 }, pose: { path, side: 0, facing: 1, distance: 3 } });
  requests.length = 0;
  returning = true;
  await world.close(quiet.checkoutId, false);
  const restore = state === 'retained' || state === 'edited';
  expect(requests).toEqual(['/api/projects', ...(state === 'unreadable' ? [] : ['/api/directory']),
    ...(restore ? ['/api/file'] : [])]);
  if (restore) expect(files.at(-1)).toEqual({ projectId: quiet.projectId, checkoutId: quiet.checkoutId,
    path, head, digest, startLine: 201, endLine: 400 });
  expect(world.gates.has(quiet.checkoutId)).toBe(state === 'retained');
  expect(element('file-source').textContent).toBe(state === 'retained' ? 'line 201' : '');
});

it.each(['source', 'walk'])('ignores a late %s read after switching to the same path in another checkout', async stage => {
  let release: (() => void) | undefined;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const input = JSON.parse(String(init.body));
    if (url === '/api/projects') return Response.json([main, quiet]);
    if (url === '/api/directory') return Response.json({
      ...input, head, coverage: { entries: 1, files: 1 }, entries: [{ path }], next: null,
    });
    expect(url).toBe('/api/file');
    if (input.checkoutId === main.checkoutId && Boolean(input.digest) === (stage === 'walk')) {
      // A response already in flight can still finish after the browser cancels the request.
      await new Promise<void>(resolve => { release = resolve; });
    }
    return Response.json({ ...input, state: 'source', digest, text: input.checkoutId, coverage: { state: 'unsupported' } });
  });
  await vi.importActual('./standalone.js');
  const file = () => element('entries').querySelector('button')!;
  await vi.waitFor(() => expect(file()).toBeTruthy());
  if (stage === 'walk') {
    file().click();
    await vi.waitFor(() => expect(element('file-source').textContent).toBe(main.checkoutId));
  }
  const button = stage === 'walk' ? element('walk-file') : file();
  const pending = button.onclick!(new PointerEvent('click'));
  await vi.waitFor(() => expect(release).toBeDefined());
  const picker = element('checkout') as HTMLSelectElement;
  picker.value = quiet.checkoutId;
  picker.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(file()).toBeTruthy());
  file().click();
  await vi.waitFor(() => expect(element('file-source').textContent).toBe(quiet.checkoutId));
  release!();
  await pending;
  expect(launch).not.toHaveBeenCalled();
  expect(element('file-source').textContent).toBe(quiet.checkoutId);
  element('walk-file').click();
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  expect(launch.mock.calls[0]![1].source).toEqual({ path, head, projectId: quiet.projectId, checkoutId: quiet.checkoutId });
});
