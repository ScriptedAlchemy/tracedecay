import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { availableParallelism, loadavg, totalmem, uptime } from 'node:os';
import { basename, dirname, join } from 'node:path';
import * as Effect from 'effect/Effect';
import { fixtureHost, serverImports } from '../fixtureHost.mjs';
import { openPanel } from '../openPanel.mjs';
import { navigationHost } from '../projectNavigationHost.mjs';

// Real: the installed web remote and its WebGL world, T3's plugin runtime,
// project workers and storage, the native engine and Git. T3's page shell is
// reduced to its project list, as in installedWorldWalk.test.mjs.
export function machine() {
  const processes = execFileSync('ps', ['-A', '-o', 'pid=,pcpu=,comm='], { encoding: 'utf8' })
    .trim().split('\n').map(line => line.trim().split(/\s+/))
    .sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 6)
    .map(([pid, cpu, ...command]) => [pid, cpu, basename(command.join(' '))]);
  const cores = availableParallelism(), load = loadavg();
  return { platform: process.platform + '-' + process.arch, cores, memoryGiB: Math.round(totalmem() / 2 ** 30),
    uptime: Math.round(uptime()), load, processes, at: new Date().toISOString() };
}

/** Memory these processes hold, on Linux and macOS. */
export function residentBytes(pids) {
  if (process.platform === 'linux') return pids.reduce((sum, pid) => {
    try { return sum + 1024 * Number(/^VmRSS:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0); }
    catch { return sum; }
  }, 0);
  return execFileSync('ps', ['-o', 'rss=', '-p', pids.join(',')], { encoding: 'utf8' })
    .trim().split('\n').reduce((sum, kib) => sum + 1024 * Number(kib), 0);
}

/** Small quiet repositories, so the registry can be as long as a real one. */
export async function smallProjects(directory, count) {
  return Promise.all(Array.from({ length: count }, async (_, i) => {
    const id = 'quiet-' + String(i + 1).padStart(3, '0'), root = join(directory, id);
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'README.md'), id);
    for (const name of ['index', 'read', 'write']) await writeFile(join(root, 'src', name + '.ts'), `export const ${name} = ${i};\n`);
    const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    for (const args of [['init', '-q', '-b', 'main'], ['add', '.'],
      ['-c', 'user.name=Tour', '-c', 'user.email=tour@example.invalid', 'commit', '-qm', 'start']]) execFileSync('git', args, { cwd: root, env });
    return { id, root };
  }));
}

/** Runs in the page. Watches completed draws and answers where things stand. */
function watch() {
  const log = window.tourLog = { frames: [], draws: [], gaps: 0, gapAt: [], clicks: [] };
  let scene, renderer;
  window.__THREE_DEVTOOLS__ = new EventTarget();
  window.__THREE_DEVTOOLS__.addEventListener('observe', ({ detail }) => {
    if (!detail.isScene) return;
    const after = detail.onAfterRender;
    detail.onAfterRender = function (gl, world, camera) {
      after.call(this, gl, world, camera);
      if (!camera.isPerspectiveCamera || !gl.domElement.isConnected) return;
      scene = detail;
      renderer = gl;
      log.draws.push(performance.now());
    };
  });
  addEventListener('pointerdown', event => log.clicks.push(event.timeStamp), true);
  const point = object => object?.matrixWorld.toArray().slice(12, 15).map(n => +n.toFixed(2));
  window.tourPlace = key => point(scene?.getObjectByName(key));
  window.tourWalker = () => point(scene?.getObjectByName('actor'));
  window.tourGraphics = () => renderer && { ...renderer.info.memory, calls: renderer.info.render.calls,
    triangles: renderer.info.render.triangles };
  let last;
  requestAnimationFrame(function beat(now) {
    if (last !== undefined) log.frames.push(now - last);
    last = now;
    requestAnimationFrame(beat);
  });
}

/**
 * Open one world and hand it to `use`. T3 admits one plugin host per process,
 * so another world needs another process.
 */
export async function openWorld({ projects, viewport = { width: 1200, height: 800 }, video }, use) {
  const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
  assert.ok(store && process.env.T3_ROOT, 'Install the plugin first: worldTour.mjs install.');
  const { environment } = JSON.parse(await readFile(join(store, 'selection.json'), 'utf8'));
  const { release } = JSON.parse(environment.T3CODE_FEATURE_PLUGINS).plugins.find(row => row.release.pluginId === 'tracedecay/workspace');
  const { pluginId, releaseId, hostApiVersion } = release;
  const identity = { pluginId, releaseId, hostApiVersion };
  const remote = dirname(join(store, '..', 'public', release.artifacts.web.entry));
  // The game is the same on every platform. Only the engine beside it differs.
  const web = releaseId + ' ' + createHash('sha256').update(await readFile(join(remote, 'mf-manifest.json'))).digest('hex').slice(0, 16);
  const cleanups = [];
  const t = { after: fn => cleanups.push(fn), diagnostic: () => {} };
  try {
    const host = await fixtureHost(t, projects[0].id, release);
    const { environmentId } = host;
    await host.run(Effect.forEach(projects, ({ id, root }) => host.createProjectAt(id, root)), host.infrastructure);
    const { ProjectStoreV2 } = await serverImports().load('orchestration-v2/ProjectStore');
    return await host.run(Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      const shells = yield* ProjectStoreV2;
      const execute = Effect.runPromiseWith(yield* Effect.context());
      let requests = 0;
      const invoke = (operationId, operationVersion, input, scope, deadlineMs = 30_000) =>
        execute(runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, scope, operationId, operationVersion,
          input, requestId: 'tour-' + ++requests, deadlineMs }, host.principal).pipe(
          Effect.map(({ value }) => ({ ok: true, value })),
          Effect.catch(error => Effect.succeed({ ok: false, code: error.code ?? 'unavailable', retryable: !!error.retryable }))));
      return yield* Effect.promise(async () => {
        let serve;
        const first = await openPanel(t, { remote, share: fn => { serve = fn; }, configureHost: navigationHost(join(import.meta.dirname, '..', 'projectTravelWeb.mjs')),
          pageOptions: { viewport, ...(video && { recordVideo: { dir: video, size: viewport } }) } });
        const browser = first.context().browser(), url = first.url();
        // Places are settled in the order projects are first counted. Fix that order.
        const settling = Date.now();
        for (const { id } of projects) for (let tries = 0; ; tries++) {
          const claim = await invoke('project-land', '1', {}, { type: 'project', environmentId, projectId: id });
          if (claim.ok && claim.value.land.length) break;
          assert.ok(tries < 240, 'No place on the map for ' + id);
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        const settledMs = Date.now() - settling;
        const rows = (await execute(shells.listShells())).map(row => ({ environmentId, id: row.id, title: row.id,
          archivedAt: null, isScratch: false, workspaceRoot: row.workspaceRoot, createdAt: row.createdAt }));
        const system = await browser.newBrowserCDPSession();
        const processes = async () => (await system.send('SystemInfo.getProcessInfo')).processInfo;
        async function open(page, roster) {
          const reads = [], errors = [];
          page.setDefaultTimeout(30_000);
          page.on('pageerror', error => errors.push(error.message));
          await page.exposeFunction('tourInvoke', async (operationId, version, input, scope, deadlineMs) => {
            const read = { operationId, projectId: scope.projectId, at: Date.now() };
            reads.push(read);
            const result = operationId === 'squad' && roster && scope.projectId === projects[0].id ? roster(input) : await invoke(operationId, version, input, scope, deadlineMs);
            Object.assign(read, { ms: Date.now() - read.at, ok: result.ok, ...(!result.ok && { code: result.code }) });
            return result;
          });
          await page.evaluate(watch);
          await page.evaluate(({ identity, scope, rows }) => {
            const invoke = (_plugin, operation, input, options) =>
              window.tourInvoke(operation.localId, operation.version, input, options.scope, options.deadlineMs);
            const readProject = window.tourProjectReads({ environmentId: scope.environmentId, rows, isCurrent: () => true, invoke,
              entry: { id: identity.pluginId + '/squad', pluginId: identity.pluginId, releaseId: identity.releaseId, instanceId: 'tour' } });
            const listed = Object.freeze(rows.map(row => ({ projectId: row.id, label: row.title })));
            const opened = window.tourOpened = [];
            window.tourLog.mountAt = performance.now();
            return window.mount({ availability: () => ({ available: true }), commandAvailability: () => ({ available: false }), invoke },
              { scope, actions: { async openRuntimeRequest(resource) { opened.push({ ...resource, at: performance.now() }); return { status: 'completed' }; } },
                openPluginView: async () => false, projectNavigation: Object.freeze({ readProject, getSnapshot: () => listed,
                  subscribe: () => () => {}, openProject: async () => ({ status: 'refused', reason: 'unavailable' }) }) }, 'navigation.page');
          }, { identity, rows, scope: { environmentId, projectId: projects[0].id } });
          return { page, reads, errors, cdp: await page.context().newCDPSession(page) };
        }
        async function another() {
          const page = await browser.newPage({ viewport });
          await serve(page);
          await page.goto(url);
          return page;
        }
        const renderer = await first.evaluate(() => {
          const gl = document.createElement('canvas').getContext('webgl2');
          const info = gl?.getExtension('WEBGL_debug_renderer_info');
          return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : 'WebGL 2 unavailable';
        });
        return use({ first, open, another, invoke, environmentId, settledMs, renderer, processes,
          chromium: browser.version(), release: web });
      });
    }));
  } finally {
    for (const fn of cleanups.reverse()) await fn();
  }
}
