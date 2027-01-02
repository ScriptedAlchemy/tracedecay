import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { availableParallelism, loadavg, uptime } from 'node:os';
import { basename, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from '@rstest/core';
import type { CDPSession, Locator, Page } from '@playwright/test';
import { openPanel } from '../openPanel.mjs';
import { population } from '../population.mjs';

type Size = 1 | 10 | 50 | 200;
type Actor = {
  id: string; name: string; provider: string; parentId: string | null; link: string; status: string;
  startedAt: null; endedAt: null; files?: unknown[];
};
type Owner = { environmentId: string; projectId: string; threadId: string; requestId: string };
type Request = {
  owner: Owner; implicated: { actorId: string; precision: string };
  kind: string; reason: string; response: { type: string };
};
type Thread = {
  type: string; threadId: string; revision: string; watermark: number;
  actors: Actor[]; operations: unknown[]; requests: Request[]; gaps: unknown[];
};
type Read = { localId: string; at: number; revision: number; state: unknown };
type Log = {
  mountAt: number; reads: Read[]; opened: unknown[]; frames: number[]; failures: string[]; draws: number; lost: number;
  requestPath: (string | null)[];
  input?: string; inputAt?: number; clickAt?: number; eventAt?: number; badgeAt?: number; openAt?: number;
  offscreen?: boolean; presented?: { span: string; at: number };
};
type Fixture = { scope: Omit<Owner, 'requestId'>; threads: Thread[]; request: Request };
type Scene = Record<string, string | undefined>;
type Result = {
  size: Size; touch: boolean; phase: string; tabs: number; errors: (string | undefined)[];
  beforeMountHeapBytes?: number | undefined; mountToDrawMs?: number; scene?: Scene; individualLabel?: boolean;
  emitted?: boolean; tabsToRequests?: number; requestPath?: (string | null)[]; tabsToOpen?: number; correct?: boolean;
  eventToReadMs?: number; eventToBadgeMs?: number; eventToOpenMs?: number; inputToOpenMs?: number; clickToOpenMs?: number;
  refreshHeapBytes?: number | undefined;
  focus?: boolean; directoryScene?: Scene & { counts: string | null }; counts?: string | null;
  filteredCounts?: string; outsideDirectoryPage?: boolean; zoomInputToDrawMs?: number[]; resetLevel?: string | null;
  idleMs?: number; idleTaskMs?: number; idleThreadCpuMs?: number; idleFrames?: number; heapBytes?: number | undefined;
  hiddenFrames?: number; resumedZoomFrameIntervalsMs?: number[]; afterDisposeHeapBytes?: number | undefined;
  opened?: unknown[]; draws?: number; lost?: number; calls?: number; fixtureBytes?: number;
};

/** What the fixture page adds to `window`. Only browser callbacks in this file read it. */
declare const window: Window & typeof globalThis & {
  log: Log;
  fixtureBytes(): number;
  refresh?: () => void;
  releaseRefresh?: () => void;
  change(pending: boolean): void;
  show(): Promise<void>;
  mount(client: unknown, props: unknown): Promise<void>;
  unmount(): Promise<void>;
};

function install({ scope, threads, request }: Fixture) {
  const log: Log = window.log = {
    mountAt: performance.now(), reads: [], opened: [], frames: [], failures: [], draws: 0, lost: 0, requestPath: [],
  };
  const payloads: unknown[] = [];
  window.fixtureBytes = () => payloads.reduce<number>((n, value) => n + new Blob([JSON.stringify(value)]).size, 0);
  type Draw = 'drawElements' | 'drawArrays' | 'drawElementsInstanced' | 'drawArraysInstanced';
  const gl: Record<Draw, (...args: number[]) => void> = WebGL2RenderingContext.prototype;
  let tick: CSSNumberish | null;
  for (const draw of ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced'] as const) {
    const submit = gl[draw];
    gl[draw] = function (this: WebGL2RenderingContext, ...args: number[]) {
      submit.apply(this, args);
      log.draws++;
      if (tick !== document.timeline.currentTime) {
        tick = document.timeline.currentTime;
        log.frames.push(performance.now());
      }
    };
  }
  for (const event of ['pointerdown', 'keydown']) {
    addEventListener(event, e => {
      const { pointerType, key } = e as PointerEvent & KeyboardEvent;
      log.input = pointerType || key;
      log.inputAt = e.timeStamp;
    }, true);
  }
  addEventListener('focusin', ({ target }) => {
    const node = target as HTMLElement;
    if (log.eventAt && !log.clickAt) log.requestPath.push(node.getAttribute('aria-label') || node.textContent!.trim());
  });
  addEventListener('click', e => { log.clickAt = performance.now(); }, true);
  let revision = 1;
  const client = {
    commandAvailability: () => ({ available: false }),
    async invoke(_: unknown, { localId }: { localId: string }, input: { knownRevision?: number }) {
      let value: { state?: string; [key: string]: unknown };
      if (localId === 'roster') {
        // Keep a read in flight while the operator opens the still-current request.
        if (revision === 3 && !log.openAt) {
          await new Promise<void>(resolve => { window.releaseRefresh = resolve; });
        }
        const same = input.knownRevision === revision;
        value = { revision, state: same ? 'unchanged' : 'ready', next: null, threads: same ? [] : threads };
      } else if (localId === 'checkout-map') {
        value = { checkoutId: 'fixture', branch: 'main', head: null, baseline: null, shallow: false,
          count: 0, total: 0, partial: false, observedAt: Date.now(), tips: [], entries: [], largest: [], changes: [] };
      } else if (localId === 'open-pull-requests') {
        value = { state: 'unsupported' };
      } else {
        log.failures.push(localId);
        return { ok: false, code: 'unavailable', retryable: false };
      }
      payloads.push(value);
      log.reads.push({ localId, at: performance.now(), revision, state: value.state });
      return { ok: true, value };
    },
  };
  const props = {
    scope,
    activity: { subscribe(refresh: () => void) { window.refresh = refresh; return () => { delete window.refresh; }; } },
    actions: { async openRuntimeRequest(resource: unknown) {
      log.opened.push(resource);
      log.openAt = performance.now();
      return { status: 'completed' };
    } },
  };
  window.change = pending => {
    const last = threads.at(-1)!;
    revision++;
    threads = [...threads.slice(0, -1), { ...last, revision: String(revision), watermark: revision,
      requests: pending ? [request] : [] }];
    if (pending) log.eventAt ??= performance.now();
    window.refresh!();
  };
  window.show = () => window.mount(client, props);
  return window.show();
}

async function activate(page: Page, cdp: CDPSession, control: Locator, result: Result) {
  await control.waitFor();
  if (result.touch) {
    await control.scrollIntoViewIfNeeded();
    const point = await control.evaluate(node => {
      const rect = node.getBoundingClientRect();
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
      return node.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    });
    assert.ok(point, 'touch target obscured');
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    const limit = await page.locator('button, a, input, select, summary, [tabindex]').count();
    for (let i = 0; !await control.evaluate(node => node.matches(':focus')); i++) {
      assert.ok(i <= limit, 'unreachable by Tab');
      await page.keyboard.press('Tab');
      result.tabs++;
    }
    await page.keyboard.press('Enter');
  }
}

async function sample(cdp: CDPSession) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  return Object.fromEntries(metrics.map(({ name, value }) => [name, value]));
}

async function dispose(canvas: Locator, page: Page, count: number) {
  await canvas.evaluate(node => {
    node.addEventListener('webglcontextlost', () => window.log.lost++, { once: true });
    return window.unmount();
  });
  await page.waitForFunction(count => window.log.lost === count && !document.querySelector('.td-squad'), count);
}

async function exercise(page: Page, cdp: CDPSession, result: Result, native: boolean) {
  const { size, touch } = result;
  const fixture: Fixture = population(size);
  const { environmentId, projectId, threadId, requestId } = fixture.request.owner;
  const initial = size > 1 ? 1 : 0;
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const requests = button('Requests');
  const card = page.locator('.td-squad-request').filter({ has: page.getByText(requestId, { exact: true }) });
  const open = card.getByRole('button', { name: 'Open request', exact: true });
  const canvas = page.locator('.td-town[data-ready=true] canvas[data-level]');
  await page.setViewportSize({ width: touch ? 390 : 1300, height: 900 });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: touch });
  await page.emulateMedia({ reducedMotion: touch ? 'reduce' : 'no-preference' });
  result.beforeMountHeapBytes = (await sample(cdp)).JSHeapUsedSize;
  await page.evaluate(install, fixture);
  await canvas.waitFor();
  await page.waitForFunction(native => window.log.draws && (!native ||
    window.log.reads.some(r => r.localId === 'checkout-map')), native);
  result.mountToDrawMs = await page.evaluate(() => window.log.frames[0]! - window.log.mountAt);
  assert.equal((await button('Residents').textContent())!.trim(), 'Residents ' + size);
  assert.equal((await requests.textContent())!.trim(), 'Requests ' + initial);
  result.scene = await canvas.evaluate((node: HTMLCanvasElement) => {
    const gl = node.getContext('webgl2')!;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer: string = gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
    return { ...node.dataset, renderer };
  });
  function checkDetail(scene: Scene) {
    const detail = Number(scene.detail);
    assert.ok(detail >= 0 && detail <= Math.min(16, size), 'unexpected resident detail count ' + detail);
    return detail;
  }
  checkDetail(result.scene!);
  result.individualLabel = await page.locator('.td-town-label').getByText('Resident ' + size, { exact: true }).isVisible();

  result.phase = 'arrival';
  await page.evaluate(() => window.change(true));
  result.emitted = true;
  await page.waitForFunction(count => {
    const node = document.querySelector('button[aria-label="Requests"]');
    if (node?.textContent!.trim() !== 'Requests ' + count || !node.checkVisibility()) return false;
    const rect = node.getBoundingClientRect();
    if (!node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) return false;
    window.log.badgeAt = performance.now();
    return true;
  }, initial + 1);
  result.phase = 'open';
  await activate(page, cdp, requests, result);
  result.tabsToRequests = result.tabs;
  await open.waitFor();
  if (!touch) {
    result.requestPath = await page.evaluate(() => window.log.requestPath);
    const attention = page.getByRole('heading', { name: 'Attention', exact: true });
    assert.ok(await attention.evaluate(node => node.matches(':focus')), 'Requests did not focus Attention');
    assert.deepEqual(await page.evaluate(() => window.log.opened), [], 'opening the drawer dispatched a request');
  }
  assert.deepEqual(await card.locator('dd').allTextContents(), [environmentId, projectId, threadId, requestId]);
  await card.getByRole('button', { name: 'Resident ' + size, exact: true }).waitFor();
  result.phase = 'refresh';
  await page.evaluate(() => window.change(true));
  await page.waitForFunction(() => Boolean(window.releaseRefresh));
  result.refreshHeapBytes = (await sample(cdp)).JSHeapUsedSize;
  await activate(page, cdp, open, result);
  await page.waitForFunction(() => window.log.opened.length);
  const { opened, eventAt, badgeAt, inputAt, clickAt, input, openAt, reads } = await page.evaluate(() => window.log as Required<Log>);
  result.tabsToOpen = result.tabs;
  if (!touch) assert.ok(result.tabsToOpen - result.tabsToRequests! <= 2 * (initial + 1), 'Tab traversed controls outside the request list');
  assert.deepEqual(opened, [{ kind: 'runtime-request', environmentId, threadId, requestId }]);
  assert.equal(input, touch ? 'touch' : 'Enter');
  const readAt = reads.find(r => r.localId === 'roster' && r.revision === 2 && r.state === 'ready')!.at;
  assert.ok(eventAt <= readAt && readAt <= badgeAt && badgeAt <= inputAt && inputAt <= clickAt && clickAt <= openAt,
    JSON.stringify({ eventAt, readAt, badgeAt, inputAt, clickAt, openAt }));
  Object.assign(result, { correct: true, eventToReadMs: readAt - eventAt, eventToBadgeMs: badgeAt - eventAt,
    eventToOpenMs: openAt - eventAt, inputToOpenMs: openAt - inputAt, clickToOpenMs: openAt - clickAt });

  await page.evaluate(() => window.releaseRefresh!());
  await page.waitForFunction(() => window.log.reads.some(r => r.localId === 'roster' && r.revision === 3 && r.state === 'ready'));

  result.phase = 'return';
  await dispose(canvas, page, 1);
  await page.evaluate(() => window.show());
  await open.waitFor();
  assert.ok(await open.evaluate(node => node.matches(':focus')), 'focus did not return to the exact request');
  result.focus = true;
  await page.evaluate(() => window.change(false));
  await card.waitFor({ state: 'detached' });
  assert.equal((await requests.textContent())!.trim(), 'Requests ' + initial);
  await activate(page, cdp, button('Close details'), result);
  await canvas.waitFor();
  if (native) await page.waitForFunction(() => window.log.reads.filter(r => r.localId === 'checkout-map').length >= 2);
  // Inspect the directory after returning so Explore cannot change the initial Tab path.
  result.phase = 'directory';
  await activate(page, cdp, button('Explore'), result);
  // Mount may have sampled an earlier frame of the camera's move to the current street.
  await page.locator('.td-town-map-counts').waitFor();
  result.directoryScene = await canvas.evaluate(node => ({
    detail: node.dataset.detail, level: node.dataset.level,
    counts: node.closest('.td-town')!.querySelector('.td-town-map-counts')!.textContent,
  }));
  result.counts = result.directoryScene.counts;
  const detail = checkDetail(result.directoryScene);
  const rest = result.directoryScene.level === 'home' ? 'outside view' : 'folded';
  assert.equal(result.counts, detail + ' visible · ' + (size - detail) + ' ' + rest + ' · 0 omitted');
  if (size >= 50) {
    const streets = page.locator('.td-streets-row button');
    assert.ok(await streets.count() > 0, 'missing street directory');
    const titles = await streets.evaluateAll(nodes => nodes.map(node => (node as HTMLElement).title));
    result.outsideDirectoryPage = titles.every(title => !title.includes('Resident ' + size));
    assert.ok(result.outsideDirectoryPage, 'target already present on current directory page');
  }
  await activate(page, cdp, button('Explore'), result);
  result.phase = 'frames';
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await button('Resume animation').waitFor();
  // The span changes when the camera is staged. On software WebGL the
  // matching frame can reach the canvas several paints later.
  await canvas.evaluate(node => {
    new MutationObserver(() => {
      const { span, view } = (node as HTMLCanvasElement).dataset;
      if (span && view === 'map') window.log.presented = { span, at: performance.now() };
    }).observe(node, { attributes: true, attributeFilter: ['data-view'] });
  });
  result.zoomInputToDrawMs = [];
  for (const name of ['Zoom in', 'Reset view', 'Zoom in', 'Reset view']) {
    const before = await canvas.getAttribute('data-span');
    if (touch) await activate(page, cdp, button(name), result);
    else await button(name).press('Enter');
    await page.waitForFunction(before => {
      const { presented, inputAt } = window.log;
      return presented && presented.span !== before && presented.at >= inputAt!;
    }, before);
    result.zoomInputToDrawMs.push(await page.evaluate(() => window.log.presented!.at - window.log.inputAt!));
  }
  await page.waitForFunction(() => performance.now() - window.log.frames.at(-1)! >= 200);
  // The initial camera follows the current resident. Reset frames the entire settlement.
  result.resetLevel = await canvas.getAttribute('data-level');
  if (size >= 50) assert.ok(['street', 'district'].includes(result.resetLevel!), 'expected grouped view after reset');
  result.phase = 'idle';
  const before = await sample(cdp);
  const n = await page.evaluate(() => window.log.frames.length);
  await delay(500);
  const after = await sample(cdp);
  result.idleMs = 1000 * (after.Timestamp! - before.Timestamp!);
  result.idleTaskMs = 1000 * (after.TaskDuration! - before.TaskDuration!);
  result.idleThreadCpuMs = 1000 * (after.ThreadTime! - before.ThreadTime!);
  assert.ok(result.idleMs > 0 && result.idleThreadCpuMs >= 0 && result.idleThreadCpuMs <= result.idleMs);
  result.idleFrames = await page.evaluate(() => window.log.frames.length) - n;
  result.heapBytes = after.JSHeapUsedSize;
  assert.equal(result.idleFrames, 0, 'paused village continued drawing');
  result.phase = 'offscreen';
  await canvas.evaluate(node => {
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry!.isIntersecting) { observer.disconnect(); window.log.offscreen = true; }
    });
    observer.observe(node);
    node.style.transform = 'translateX(-200vw)';
  });
  await page.waitForFunction(() => window.log.offscreen);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await button('Pause animation').waitFor();
  await button('Zoom in').press('Enter');
  await delay(500);
  result.hiddenFrames = await page.evaluate(() => window.log.frames.length) - n;
  assert.equal(result.hiddenFrames, 0, 'offscreen village continued drawing');
  await canvas.evaluate(node => { node.style.transform = ''; });
  await page.waitForFunction(n => window.log.frames.length >= n + 5, n);
  const frames = await page.evaluate(n => window.log.frames.slice(n, n + 5), n);
  result.resumedZoomFrameIntervalsMs = frames.slice(1).map((time, i) => time - frames[i]!);
  // Search after timing the request and zoom so the roster cannot shorten either path.
  if (size > 1) {
    result.phase = 'roster';
    await activate(page, cdp, button('Residents'), result);
    const roster = page.getByRole('region', { name: 'Agent roster' });
    const search = roster.getByRole('searchbox', { name: 'Find an agent' });
    const rows = roster.getByRole('listitem');
    await search.fill('Resident ' + size);
    const counts = 'Showing 1 of 1 matching · ' + (size - 1) + ' filtered out · ' + size + ' observed · 0 omitted';
    await roster.getByText(counts, { exact: true }).waitFor();
    assert.equal(await rows.count(), 1);
    assert.equal(await rows.getByRole('button').getAttribute('data-resident-id'), fixture.request.implicated.actorId);
    result.filteredCounts = counts;
    await search.clear();
    await roster.getByText(new RegExp('of ' + size + ' observed · 0 omitted$')).waitFor();
    assert.ok(await rows.count() > 1);
    await activate(page, cdp, button('Close details'), result);
    assert.equal((await requests.textContent())!.trim(), 'Requests ' + initial);
  }
  await dispose(canvas, page, 2);
  result.afterDisposeHeapBytes = (await sample(cdp)).JSHeapUsedSize;
  result.phase = 'disposed';
  if (!touch) assert.ok(result.tabsToRequests! <= 5,
    'Requests must be reachable within the display and HUD controls, got ' + result.tabsToRequests + ' Tabs');
}

function machine() {
  const processes = execFileSync('ps', ['-A', '-o', 'pid=,pcpu=,comm='], { encoding: 'utf8' })
    .trim().split('\n').map(line => line.trim().split(/\s+/))
    .sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 8)
    .map(([pid, cpu, ...command]) => [pid, cpu, basename(command.join(' '))]);
  return { cores: availableParallelism(), uptime: uptime(), load: loadavg(), processes };
}

const mode = process.env.BRAMBLEWICK_SCALE;
test.skipIf(!mode)('Synthetic WebGL request qualification', { timeout: 0 }, async (t: TestContext) => {
  assert.ok(['full', 'smoke'].includes(mode!) && process.env.T3_ROOT && process.env.TD_BUILD_DIST,
    'Set T3_ROOT, TD_BUILD_DIST and BRAMBLEWICK_SCALE=full or smoke');
  const web = resolve(process.env.TD_BUILD_DIST!, 'web');
  process.env.TRACEDECAY_WEB_DIST = web;
  const native = existsSync(resolve(process.env.TD_BUILD_DIST!, 'native-build.json'));
  const manifest = createHash('sha256').update(readFileSync(resolve(web, 'mf-manifest.json'))).digest('hex');
  console.log(JSON.stringify({ mode, web, manifest, native, t3: process.env.T3_ROOT, node: process.version, before: machine() }));
  const page: Page = await openPanel(t);
  console.log(JSON.stringify({ chromium: page.context().browser()!.version() }));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const results: Result[] = [];
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('requestfailed', request => errors.push(request.url() + ' ' + request.failure()?.errorText));
  page.on('response', response => { if (!response.ok()) errors.push(response.status() + ' ' + response.url()); });
  for (const size of [1, 10, 50, 200] as const) for (const touch of [false, true]) {
    if (mode === 'smoke' && size !== (touch ? 200 : 1)) continue;
    const result: Result = { size, touch, phase: 'mount', tabs: 0, errors: [] };
    try {
      await page.reload();
      await exercise(page, cdp, result, native);
    } catch (error) {
      result.errors.push((error as Error).stack);
    }
    try {
      const { opened, reads, draws, lost, failures, fixtureBytes } = await page.evaluate(() =>
        ({ ...window.log, fixtureBytes: window.fixtureBytes() }));
      Object.assign(result, { opened, draws, lost, calls: reads.length, fixtureBytes });
      result.errors.push(...failures);
      if (result.correct && opened.length !== 1) {
        result.correct = false;
        result.errors.push('duplicate request action on return');
      }
    } catch (error) {
      result.errors.push((error as Error).message);
    }
    result.errors.push(...errors.splice(0));
    results.push(result);
    console.log(JSON.stringify(result));
  }
  const failed = results.filter(r => r.errors.length);
  const emitted = results.filter(r => r.emitted).length;
  const correct = results.filter(r => r.correct).length;
  console.log(JSON.stringify({ cases: results.length, successes: results.length - failed.length, errors: failed.length,
    emitted, correct, missed: emitted - correct, unattempted: results.length - emitted, after: machine() }));
  assert.equal(failed.length, 0, 'see failed cases above');
});
