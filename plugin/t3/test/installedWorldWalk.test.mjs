import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { cpus, loadavg, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as Effect from 'effect/Effect';
import { fixtureHost, serverImports } from './fixtureHost.mjs';
import { openPanel } from './openPanel.mjs';
import { navigationHost } from './projectNavigationHost.mjs';

// One walk through every project by movement keys alone. Real: the installed
// web remote and its WebGL world, T3's runtime, project workers and storage,
// the native engine and Git. T3's page shell is reduced to its project list.
// Name real checkouts to walk them instead: TRACEDECAY_WALK_CHECKOUTS is JSON
// of [{ id, root, doors, visit }]. They are only read. `visit` names a file of
// the first checkout to find, step around and see from the map. `lost` drops
// that many file lookups first, as a busy worker does. `plain` says the file
// stands on a street with no code and is not on a side avenue.
const checkouts = process.env.TRACEDECAY_WALK_CHECKOUTS && JSON.parse(process.env.TRACEDECAY_WALK_CHECKOUTS);
const evidence = process.env.TRACEDECAY_WALK_EVIDENCE || process.env.TRACEDECAY_TOUR_EVIDENCE;
const installed = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE && process.env.T3_ROOT;
const skip = !installed && 'Requires an installed TraceDecay distribution and T3_ROOT.';
const configureHost = navigationHost(join(import.meta.dirname, 'projectTravelWeb.mjs'));

const fixtures = [
  { id: 'alder', paths: ['package.json', ...Array.from({ length: 14 }, (_, i) => `file-${String(i).padStart(2, '0')}.ts`),
    'nested/one.ts', 'nested/deep/two.ts'] },
  { id: 'birch', paths: ['Cargo.toml', 'src/lib.rs', 'src/main.rs'] },
];
// The last project is this repository, so the walk also enters and leaves one of a real size.
const large = 'cedar', largeDoors = 13;
const isolated = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const quantiles = values => {
  const sorted = [...values].sort((a, b) => a - b), at = q => Math.round(sorted[Math.floor(q * (sorted.length - 1))]);
  return { count: sorted.length, p50: at(.5), p95: at(.95), p99: at(.99), max: at(1), over50: values.filter(ms => ms > 50).length };
};

/**
 * One walk between two doors, from the poses that were drawn. `walkCourse` peaks at .03 units per
 * millisecond, and at 4.5 times its mean pace on a trip that it bounds to 10.5 seconds. Its clock
 * adds 100 ms per frame at most, so a slow machine draws longer steps but never outruns that pace.
 */
function measure({ poses, frames }, pressed) {
  const steps = poses.slice(1).map((pose, i) => ({
    units: Math.hypot(pose.x - poses[i].x, pose.z - poses[i].z), ms: pose.at - Math.max(poses[i].left, pressed),
  }));
  const units = steps.reduce((sum, step) => sum + step.units, 0);
  const pace = 1.5 * Math.max(.03, 4.5 * units / 10_500);
  return { units: Math.round(units), walkMs: Math.round(poses.at(-1).at - pressed), poses: poses.length,
    longestStepMs: Math.round(Math.max(0, ...steps.map(step => step.ms))),
    jumps: steps.filter(step => step.units > pace * (step.ms + 100) + .5), frameMs: quantiles(frames), frames };
}

async function world(t) {
  if (checkouts) return checkouts.map(row => ({ doors: 14, ...row }));
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-world-walk-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  for (const project of fixtures) {
    const root = join(scratch, project.id);
    for (const path of project.paths) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), path);
    }
    for (const args of [['init', '-q', '-b', 'main'], ['add', '.'],
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'start']])
      execFileSync('git', args, { cwd: root, env: isolated });
  }
  const source = pathToFileURL(resolve(import.meta.dirname, '../../..')).href;
  execFileSync('git', ['clone', '-q', '--depth', '1', source, join(scratch, large)], { env: isolated });
  return [...fixtures, { id: large }].map(({ id, paths }) => ({ id, root: join(scratch, id), paths }));
}

// T3 admits one plugin host per process. Set TOUCH=1 to walk with a finger.
for (const mode of [process.env.TOUCH ? 'touch' : 'keyboard']) {
  test(`${mode} movement alone walks past a full street, into folders, through every project and back without a break`, { skip, timeout: 600_000 }, async t => {
    const projects = await world(t);
    const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
    const { environment } = JSON.parse(await readFile(join(store, 'selection.json'), 'utf8'));
    const { release } = JSON.parse(environment.T3CODE_FEATURE_PLUGINS).plugins.find(row => row.release.pluginId === 'tracedecay/workspace');
    const { pluginId, releaseId, hostApiVersion } = release;
    const identity = { pluginId, releaseId, hostApiVersion };
    const host = await fixtureHost(t, projects[0].id, release);
    const { environmentId } = host;
    await host.run(Effect.forEach(projects, ({ id, root }) => host.createProjectAt(id, root)), host.infrastructure);
    const page = await openPanel(t, { remote: dirname(join(store, '..', 'public', release.artifacts.web.entry)), configureHost,
      pageOptions: { viewport: mode === 'touch' ? { width: 390, height: 844 } : { width: 1200, height: 800 }, hasTouch: mode === 'touch' } });
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    if (evidence) await mkdir(evidence, { recursive: true });
    let shots = 0;
    const shot = async name => {
      if (evidence) await page.screenshot({ path: join(evidence, `${mode}-${String(++shots).padStart(2, '0')}-${name}.png`) });
    };
    const { load } = serverImports();
    const { ProjectStoreV2 } = await load('orchestration-v2/ProjectStore');

    await host.run(Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      const store = yield* ProjectStoreV2;
      const execute = Effect.runPromiseWith(yield* Effect.context());
      const reads = [];
      yield* Effect.promise(async () => {
        let lost = projects[0].lost ?? 0;
        await page.exposeFunction('walkInvoke', async (operationId, operationVersion, input, scope, deadlineMs) => {
          const read = { operationId, projectId: scope.projectId, input, at: Date.now() };
          reads.push(read);
          if (input?.locate && lost-- > 0) {
            Object.assign(read, { ok: false, code: 'plugin-error', ms: 0 });
            return { ok: false, code: 'plugin-error', retryable: false };
          }
          const result = await execute(runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, scope,
            operationId, operationVersion, input, requestId: 'walk-' + reads.length, deadlineMs: deadlineMs ?? 30_000 }, host.principal).pipe(
            Effect.map(({ value }) => ({ ok: true, value })),
            Effect.catch(error => Effect.succeed({ ok: false, code: error.code ?? 'unavailable', retryable: !!error.retryable }))));
          read.ms = Date.now() - read.at;
          read.ok = result.ok;
          if (!result.ok) read.code = result.code;
          return result;
        });
        // Places are settled in the order projects are first counted. Fix that order for this route.
        for (const { id } of projects) {
          for (let tries = 0; ; tries++) {
            const claim = await execute(Effect.result(runtime.invoke({ ...identity, generation: runtime.catalog[0].generation,
              operationId: 'project-land', operationVersion: '1', input: {}, requestId: 'settle-' + id + tries, deadlineMs: 30_000,
              scope: { type: 'project', environmentId, projectId: id } }, host.principal)));
            if (claim._tag === 'Success' && claim.success.value.land.length) break;
            assert.ok(tries < 60, 'no place for ' + id);
            await new Promise(resolve => setTimeout(resolve, 250));
          }
        }
        const rows = (await execute(store.listShells())).map(row => ({ environmentId, id: row.id, title: row.id,
          archivedAt: null, isScratch: false, workspaceRoot: row.workspaceRoot, createdAt: row.createdAt }));
        // An empty page paces frames by the machine alone. Compare the walk with it.
        const idleMs = await page.evaluate(() => new Promise(resolve => {
          const frames = [];
          let last;
          requestAnimationFrame(function beat(now) {
            if (last !== undefined) frames.push(now - last);
            last = now;
            if (frames.length < 60) requestAnimationFrame(beat);
            else resolve(Math.round(frames.sort((a, b) => a - b)[30]));
          });
        }));
        await page.evaluate(({ identity, scope, rows }) => {
          // Watch completed draws. The ground must be mounted wherever the walker can see it.
          const log = window.walkLog = { frames: [], gaps: [], draws: 0, poses: [], surfaces: [], lostContexts: 0 };
          const canvases = [];
          let scene;
          window.__THREE_DEVTOOLS__ = new EventTarget();
          window.__THREE_DEVTOOLS__.addEventListener('observe', ({ detail }) => {
            if (!detail.isScene) return;
            const after = detail.onAfterRender;
            detail.onAfterRender = function (renderer, world, camera) {
              after.call(this, renderer, world, camera);
              if (!camera.isPerspectiveCamera || !renderer.domElement.isConnected) return;
              scene = detail;
              log.draws++;
              const canvas = renderer.domElement;
              if (!canvases.includes(canvas)) {
                canvases.push(canvas);
                canvas.addEventListener('webglcontextlost', () => { log.lostContexts++; });
                const gl = renderer.getContext(), info = gl.getExtension('WEBGL_debug_renderer_info');
                log.renderer = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : 'unknown';
              }
              const actor = scene.getObjectByName('actor');
              if (!actor || canvas.dataset.view === 'map') return;
              const { x, z } = actor.position;
              const surface = [canvases.indexOf(canvas), scene.id, actor.id].join('/');
              if (log.surfaces.at(-1) !== surface) log.surfaces.push(surface);
              // Water and leaves redraw a walker who stands still. Keep when each pose was first and last drawn.
              const now = performance.now(), before = log.poses.at(-1);
              if (before?.x === x && before.z === z) before.left = now;
              else log.poses.push({ x, z, at: now, left: now });
              if (z < 40) return;
              const tiles = scene.getObjectsByProperty('name', 'street-hillside').map(({ parent }) => parent.position);
              // Forty units of ground lie each way along the avenue underfoot.
              // The quay, before z = 6, is town and has none.
              for (const dz of [-38, 0, 38])
                if (z + dz >= 6 && !tiles.some(tile => z + dz >= tile.z && z + dz <= tile.z + 40 && Math.abs(x - tile.x) <= 72))
                  log.gaps.push({ at: [Math.round(x), Math.round(z)], dz, draw: log.draws, tiles: tiles.map(tile => [tile.x, tile.z]) });
            };
          });
          window.standing = key => {
            const building = scene?.getObjectByName(key);
            return building && building.matrixWorld.toArray().slice(12, 15).map(n => +n.toFixed(3));
          };
          let last;
          const beat = now => {
            if (last !== undefined) log.frames.push(now - last);
            last = now;
            requestAnimationFrame(beat);
          };
          requestAnimationFrame(beat);
          const invoke = (_plugin, operation, input, options) =>
            window.walkInvoke(operation.localId, operation.version, input, options.scope, options.deadlineMs);
          const readProject = window.tourProjectReads({ environmentId: scope.environmentId, rows, isCurrent: () => true, invoke,
            entry: { id: identity.pluginId + '/squad', pluginId: identity.pluginId, releaseId: identity.releaseId, instanceId: 'walk' } });
          const listed = Object.freeze(rows.map(row => ({ projectId: row.id, label: row.title })));
          return window.mount({ availability: () => ({ available: true }), commandAvailability: () => ({ available: false }), invoke },
            { scope, openPluginView: async () => false, projectNavigation: Object.freeze({ readProject, getSnapshot: () => listed,
              subscribe: () => () => {}, openProject: async () => ({ status: 'refused', reason: 'unavailable' }) }) }, 'navigation.page');
        }, { identity, rows, scope: { environmentId, projectId: projects[0].id } });

        const walk = page.getByRole('group', { name: 'Walk Bramblewick' });
        await walk.waitFor();
        const footpath = walk.getByRole('combobox', { name: 'Village footpath' });
        const arrow = { up: '↑', down: '↓', left: '←', right: '→' };
        const names = { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' };
        const cdp = mode === 'touch' && await page.context().newCDPSession(page);
        const spot = async key => {
          const box = await walk.locator('.td-walk-controls button', { hasText: arrow[key] }).boundingBox();
          return [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }];
        };
        const press = async key => {
          if (!cdp) return page.keyboard.press(names[key]);
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: await spot(key) });
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        };
        const hold = async (key, until) => {
          if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: await spot(key) });
          else await page.keyboard.down(names[key]);
          try { await until(); } finally {
            if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            else await page.keyboard.up(names[key]);
          }
        };
        const road = () => walk.getAttribute('data-road');
        const arrive = from => page.waitForFunction(from => {
          const gate = document.querySelector('.td-walk[data-zone="Gate"]:not([data-follow="walking"])');
          return gate && gate.dataset.road !== from && gate.dataset.road;
        }, from, { timeout: 60_000 }).then(handle => handle.jsonValue());
        const place = async key => page.waitForFunction(key => window.standing(key), key).then(handle => handle.jsonValue());

        // Choose the first file road from the square, with the arrow keys the player has.
        await page.waitForFunction(() => [...document.querySelectorAll('[aria-label="Village footpath"] option')]
          .some(option => option.value.startsWith('["path"')), undefined, { timeout: 60_000 });
        // The walk is disabled until its coast stands. Keys pressed before that are dropped.
        await page.locator('.td-walk:not([aria-disabled="true"])').waitFor();
        await walk.focus();
        await page.waitForTimeout(1500);
        await shot('square');
        for (let i = 0; i < 60 && !(await footpath.inputValue()).startsWith('["path"'); i++) await press('right');
        await page.evaluate(() => { Object.assign(window.walkLog, { frames: [], gaps: [], poses: [], surfaces: [], lostContexts: 0 }); });
        const load = [loadavg()[0]], started = Date.now();
        await hold('up', () => page.locator('.td-walk[data-zone="Gate"]').waitFor({ timeout: 120_000 }));
        const approachMs = Date.now() - started;

        const visited = [], seen = new Map();
        let here = await road(), owner = here;
        const first = here;
        const kinds = new Set();
        async function note() {
          const at = await place(here);
          // The canvas names a gate once the walker who stopped there has been drawn.
          await page.waitForFunction(key => [...document.querySelectorAll('canvas')].some(canvas => canvas.dataset.gate === key), here);
          if (seen.has(here)) assert.deepEqual(at, seen.get(here), 'a door moved: ' + here);
          seen.set(here, at);
          visited.push(here);
          const title = await walk.locator('.td-walk-sign strong').textContent();
          kinds.add(title);
          if ([1, 13].includes(visited.length)) await shot('door-' + visited.length);
          return title;
        }
        const limit = checkouts ? projects[0].doors : 50;
        const titles = [await note()];
        const trace = [], trips = [];
        const projectOf = title => projects.find(({ id }) => title.startsWith(id + ' · '))?.id ?? projects[0].id;
        let title = titles[0];
        const step = async key => {
          const label = key === 'right' ? 'Walk to next door' : 'Walk to previous door';
          // The street ahead loads while the walker reads the sign.
          const since = Date.now();
          await walk.getByRole('button', { name: label }).waitFor({ timeout: 20_000 }).catch(async error => {
            await shot('stopped');
            throw new Error(`No ${label} at ${here} after ${visited.length} doors. Reads: ` +
              JSON.stringify(reads.slice(-6).map(({ operationId, projectId, input, ok, ms }) => ({ operationId, projectId, input, ok, ms }))), { cause: error });
          });
          const waitedMs = Date.now() - since;
          trace.push(waitedMs);
          const begun = await page.evaluate(() => {
            const { poses, frames } = window.walkLog;
            return { pose: poses.length - 1, frame: frames.length, at: performance.now() };
          });
          await press(key);
          here = await arrive(here);
          const from = projectOf(title);
          title = await note();
          const drawn = await page.evaluate(({ pose, frame }) => ({
            poses: window.walkLog.poses.slice(pose), frames: window.walkLog.frames.slice(frame) }), begun);
          trips.push({ from, to: projectOf(title), door: title, waitedMs, ...measure(drawn, begun.at) });
          return title;
        };
        while (visited.length < limit && !(!checkouts && titles.filter(title => projectOf(title) === large).length >= largeDoors))
          titles.push(await step('right'));
        await shot('far-end');
        assert.ok(new Set(visited).size === visited.length, 'the road ahead never loops');
        assert.ok(visited.length >= Math.min(limit, 13), 'walked past a full street');
        if (!checkouts) {
          for (const path of projects[0].paths) assert.ok(titles.some(title => title === path), 'walked to ' + path);
          assert.ok(titles.includes('nested/deep') && titles.includes('nested/deep/two.ts'), 'walked into the nested folder');
          for (const path of projects[1].paths) assert.ok(titles.includes(projects[1].id + ' · ' + path), 'walked to ' + path + ' in the second project');
          assert.equal(titles.filter(title => projectOf(title) === large).length, largeDoors, 'walked past a full street of the large project');
        }
        while (here !== first) await step('left');
        await shot('back-at-first-door');
        assert.equal(here, owner);
        const journey = await page.evaluate(() => {
          const { surfaces, lostContexts, renderer } = window.walkLog;
          return { surfaces: [...surfaces], lostContexts, renderer };
        });
        if (projects[0].visit) {
          await walk.getByText('Find file', { exact: true }).click();
          await walk.getByRole('textbox', { name: 'Project file path' }).fill(projects[0].visit);
          await walk.getByRole('button', { name: 'Walk to file' }).click();
          const target = await page.waitForFunction(path => {
            const gate = document.querySelector('.td-walk[data-zone="Gate"]:not([data-follow="walking"])');
            const key = gate?.dataset.road;
            return key?.startsWith('["path"') && JSON.parse(key)[2] === path && window.standing(key);
          }, projects[0].visit, { timeout: 60_000 }).then(handle => handle.jsonValue()).catch(async error => {
            await shot('visit-stopped');
            throw new Error('Stopped at ' + await road() + ' ' + await walk.locator('.td-walk-sign').innerText() + ' Reads: ' +
              JSON.stringify(reads.slice(-12).map(({ operationId, input, ok, code, ms }) => ({ operationId, input, ok, code, ms }))), { cause: error });
          });
          here = await road();
          t.diagnostic(projects[0].visit + ' stands at ' + target.join(', '));
          if (!projects[0].plain) assert.ok(target[0] > 40, 'the file stands on a side avenue');
          await page.waitForTimeout(3000);
          if (projects[0].plain) {
            await walk.getByRole('region', { name: 'Doorstep' }).getByText('Checking connections…').waitFor({ state: 'hidden', timeout: 60_000 });
            t.diagnostic('Doorstep: ' + await walk.getByRole('region', { name: 'Doorstep' }).innerText());
          }
          await shot('side-avenue-door');
          await hold('down', () => page.waitForTimeout(4500));
          await shot('side-avenue-street');
          await page.waitForTimeout(500);
          await walk.focus();
          await page.keyboard.press('m');
          await page.locator('canvas[data-view="map"]').waitFor();
          await page.waitForTimeout(2500);
          await shot('side-avenue-map');
          const plates = page.locator('.td-town-gate:not(.td-town-gate-offscreen)');
          const longest = (await plates.evaluateAll(rows => rows.map(row => row.title.length))).reduce((best, n, i, all) => n > all[best] ? i : best, 0);
          if (await plates.count()) {
            await plates.nth(longest).focus();
            await page.waitForTimeout(300);
            await shot('side-avenue-map-focus');
          }
        }
        load.push(loadavg()[0]);
        const { frames, gaps, draws } = await page.evaluate(() => window.walkLog);
        const crossings = trips.filter(trip => trip.from !== trip.to), along = trips.filter(trip => trip.from === trip.to);
        const brief = ({ frames, ...trip }) => trip;
        const surveys = reads.filter(read => read.operationId === 'project-map' && read.ms).map(read => read.ms).sort((a, b) => a - b);
        const report = { mode, doors: visited.length, distinct: new Set(visited).size, approachMs, draws, idleFrameMs: idleMs,
          machine: { platform: process.platform, cpus: cpus().length, renderer: journey.renderer },
          files: Object.fromEntries(projects.map(({ id, root }) => [id, execFileSync('git', ['ls-files', '-z'],
            { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0').length - 1])),
          frameMs: quantiles(frames), streetFrameMs: quantiles(along.flatMap(trip => trip.frames)),
          crossingFrameMs: quantiles(crossings.flatMap(trip => trip.frames)),
          journey, crossings: crossings.map(brief),
          gaps, load, waitedForNextDoorMs: { max: Math.max(...trace), over250: trace.filter(ms => ms > 250).length }, surveyMs: { count: surveys.length, p50: surveys[surveys.length >> 1], max: surveys.at(-1) },
          land: reads.filter(read => read.operationId === 'project-land').map(({ projectId, ok, ms }) => ({ projectId, ok, ms })), titles };
        if (evidence) await writeFile(join(evidence, mode + '-reads.json'), JSON.stringify(reads.map(read => ({ ...read, at: read.at - reads[0].at }))));
        if (evidence) await writeFile(join(evidence, mode + '-walk.json'), JSON.stringify({ ...report, trips: trips.map(brief) }, null, 1));
        t.diagnostic(JSON.stringify({ ...report, titles: titles.length }));
        assert.deepEqual(gaps, [], 'the ground was missing within sight of the walker');
        assert.equal(journey.surfaces.length, 1, 'one canvas, scene and walker last the whole walk: ' + journey.surfaces.join(', '));
        assert.equal(journey.lostContexts, 0, 'the walk kept its WebGL context');
        assert.deepEqual(trips.filter(trip => trip.jumps.length).map(brief), [], 'the walker jumped between two drawn frames');
        if (!checkouts) assert.deepEqual(crossings.map(({ from, to }) => from + ' to ' + to),
          ['alder to birch', 'birch to cedar', 'cedar to birch', 'birch to alder']);
        // Two drawn ends alone would look the same as a cut from one project to the next.
        for (const { from, to, poses } of crossings)
          assert.ok(poses >= 7, `only ${poses} poses were drawn from ${from} to ${to}`);
        assert.deepEqual(errors, []);
      });
    }));
  });
}
