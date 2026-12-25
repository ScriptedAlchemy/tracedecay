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
 * One walk between two doors, from the poses that reached the screen. A trip's clock adds 100 ms per
 * animation frame at most, so a stall earns the walker no distance. `clock` counts the same way.
 * `walkCourse` peaks at .03 units per millisecond, and at 4.5 times its mean pace on a trip that it
 * bounds to 10.5 seconds. The margins allow for bends and for one frame between a step and its draw.
 */
function measure({ poses, frames, presents }, begun) {
  const steps = poses.slice(1).map((pose, i) => ({
    units: Math.hypot(pose.x - poses[i].x, pose.z - poses[i].z), ms: pose.at - Math.max(poses[i].left, begun.at),
    // A frame drawn just before the walk began can reach the screen just after.
    clockMs: Math.max(0, pose.clock - Math.max(poses[i].leftClock, begun.clock)),
  }));
  const units = steps.reduce((sum, step) => sum + step.units, 0);
  const pace = 1.5 * Math.max(.03, 4.5 * units / 10_500);
  const clockMs = poses.at(-1).clock - begun.clock;
  // The distance alone sets the least time a trip is planned to take. A cut anywhere on the way falls short of it.
  const plannedMs = Math.min(10_500, units * 1.5 / .03);
  return { units: Math.round(units), walkMs: Math.round(poses.at(-1).at - begun.at), clockMs: Math.round(clockMs),
    plannedMs: Math.round(plannedMs), poses: poses.length,
    longestStepMs: Math.round(Math.max(0, ...steps.map(step => step.ms))),
    jumps: steps.filter(step => step.units > pace * (step.clockMs + 100) + .5), cut: clockMs + 100 < .8 * plannedMs,
    presentedMs: quantiles(presents.slice(1).map((at, i) => at - presents[i])), frameMs: quantiles(frames), frames };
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
    const deadline = Date.now() + 520_000;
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
    const reads = [], visited = [], titles = [], trace = [], trips = [];
    const brief = ({ frames, ...trip }) => trip;
    const keep = (name, value) => evidence && writeFile(join(evidence, `${mode}-${name}.json`), JSON.stringify(value, null, 1));
    const keepReads = () => keep('reads', reads.map(read => ({ ...read, at: read.at - reads[0].at })));
    // A walk that stops early must still show where and why. A page that no longer answers cannot hold this up.
    const retained = walkAll => async () => {
      try { await walkAll(); } catch (error) {
        const answer = work => Promise.race([work.catch(cause => ({ unavailable: String(cause) })),
          new Promise(resolve => setTimeout(resolve, 10_000, { unavailable: 'no answer in 10 seconds' }))]);
        try {
          const seen = evidence && await answer(page.evaluate(() => {
            const { poses, frames, presents, ...log } = window.walkLog ?? { poses: [], frames: [], presents: [] };
            const walk = document.querySelector('.td-walk'), canvas = document.querySelector('.td-town-viewport canvas');
            return { ...log, presented: presents.length, lastPoses: poses.slice(-200), lastFrames: frames.slice(-200),
              walk: walk && { ...walk.dataset }, canvas: canvas && { ...canvas.dataset, visibility: getComputedStyle(canvas).visibility } };
          }));
          await keep('failure', { error: String(error?.stack ?? error), cause: error?.cause && String(error.cause),
            errors, visited, titles, trace, trips: trips.map(brief), page: seen });
          await keepReads();
          await answer(shot('failed'));
        } catch (lost) { t.diagnostic('Some evidence of the failure was lost: ' + lost); }
        throw error;
      }
    };
    const { load } = serverImports();
    const { ProjectStoreV2 } = await load('orchestration-v2/ProjectStore');

    await host.run(Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      const store = yield* ProjectStoreV2;
      const execute = Effect.runPromiseWith(yield* Effect.context());
      yield* Effect.promise(retained(async () => {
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
          // Watch the frames that reach the screen. A software renderer first stages each scene in a target,
          // may drop it, and shows it later with an output pass. The canal's mirror is drawn to a target too.
          const log = window.walkLog = { frames: [], gaps: [], presents: [], poses: [], surfaces: [], hidden: [], rebuilt: [],
            clock: 0, lostContexts: 0 };
          const canvases = [], walks = [], doors = new Map();
          let scene, screen, last;
          // The clock of a trip: every animation frame counts, for 100 ms at most.
          const clock = () => log.clock + (last === undefined ? 0 : Math.max(0, Math.min(100, performance.now() - last)));
          const shown = canvas => canvas.isConnected && !document.hidden && canvas.clientWidth > 0 && canvas.clientHeight > 0 &&
            canvas.checkVisibility({ opacityProperty: true, visibilityProperty: true });
          const numbered = (list, node) => node ? (list.includes(node) || list.push(node), list.indexOf(node)) : 'none';
          // The walker moves on between staging a frame and showing it. Read the scene as it is drawn.
          const look = drawn => {
            const actor = drawn.getObjectByName('actor');
            if (!actor) return;
            const { x, z } = actor.position;
            return { scene: drawn, actor: actor.id, x, z, clock: clock(),
              tiles: drawn.getObjectsByProperty('name', 'street-hillside').map(({ parent }) => ({ x: parent.position.x, z: parent.position.z })),
              doors: [...doors.keys()].map(key => {
                const root = drawn.children.find(child => child.name === key) ?? drawn.getObjectByName(key);
                return [key, root?.uuid];
              }) };
          };
          const present = (canvas, frame) => {
            if (canvas.dataset.view === 'map' || !shown(canvas)) return;
            scene = frame.scene;
            screen = canvas;
            const { x, z, tiles } = frame, now = performance.now();
            log.presents.push(now);
            // The walk's own element is new after a remount, even when the canvas and the public coast are handed on.
            const surface = [numbered(canvases, canvas), scene.id, frame.actor, numbered(walks, document.querySelector('.td-walk'))].join('/');
            if (log.surfaces.at(-1) !== surface) log.surfaces.push(surface);
            // A street keeps its buildings until the walker is 31 units away. Nearer than 23, a visited door
            // that is missing or was built again proves that the street was mounted anew.
            for (const [key, uuid] of frame.doors) {
              const door = doors.get(key);
              if (!door || door.uuid === uuid) continue;
              if (Math.hypot(x - door.x, z - door.z) < 23) log.rebuilt.push({ key, at: [Math.round(x), Math.round(z)], missing: !uuid });
              if (uuid) door.uuid = uuid;
              else doors.delete(key);
            }
            // Water and leaves redraw a walker who stands still. Keep when each pose was first and last shown.
            const before = log.poses.at(-1);
            if (before?.x === x && before.z === z) Object.assign(before, { left: now, leftClock: frame.clock });
            else log.poses.push({ x, z, at: now, left: now, clock: frame.clock, leftClock: frame.clock });
            if (z < 40) return;
            // Forty units of ground lie each way along the avenue underfoot.
            // The quay, before z = 6, is town and has none.
            for (const dz of [-38, 0, 38])
              if (z + dz >= 6 && !tiles.some(tile => z + dz >= tile.z && z + dz <= tile.z + 40 && Math.abs(x - tile.x) <= 72))
                log.gaps.push({ at: [Math.round(x), Math.round(z)], dz, frame: log.presents.length, tiles: tiles.map(tile => [tile.x, tile.z]) });
          };
          window.__THREE_DEVTOOLS__ = new EventTarget();
          window.__THREE_DEVTOOLS__.addEventListener('observe', ({ detail: renderer }) => {
            if (!renderer.isWebGLRenderer) return;
            const canvas = renderer.domElement, gl = renderer.getContext(), render = renderer.render;
            canvas.addEventListener('webglcontextlost', () => { log.lostContexts++; });
            const info = gl.getExtension('WEBGL_debug_renderer_info');
            log.renderer = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : 'unknown';
            let staged;
            renderer.render = function (content, camera) {
              render.call(this, content, camera);
              const drawn = content.isScene ? camera.isPerspectiveCamera && look(content) : staged;
              if (renderer.getRenderTarget()) {
                if (content.isScene) staged = drawn;
                return;
              }
              staged = undefined;
              // The world uncovers its canvas and names the gate right after this call.
              if (drawn && !gl.isContextLost()) queueMicrotask(() => present(canvas, drawn));
            };
          });
          /** Follow the building at the gate on screen. Returns whether that gate is `key`. */
          window.followDoor = key => {
            if (!screen || !shown(screen) || screen.dataset.gate !== key || !screen.dataset.building) return false;
            const [x, , z] = window.standing(key);
            if (!doors.has(key)) doors.set(key, { x, z, uuid: screen.dataset.building });
            return true;
          };
          window.walkClock = clock;
          window.standing = key => {
            const building = scene?.getObjectByName(key);
            return building && building.matrixWorld.toArray().slice(12, 15).map(n => +n.toFixed(3));
          };
          let covered = false;
          const beat = now => {
            if (last !== undefined) {
              log.frames.push(now - last);
              log.clock += Math.max(0, Math.min(100, now - last));
            }
            last = now;
            // Frames drawn to a canvas that nobody can see are no evidence of a walk.
            const hidden = !!screen && !shown(screen);
            if (hidden && !covered) log.hidden.push({ at: Math.round(now), connected: screen.isConnected });
            covered = hidden;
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
        await page.evaluate(() => { Object.assign(window.walkLog, { frames: [], gaps: [], presents: [], poses: [], surfaces: [], hidden: [], rebuilt: [], lostContexts: 0 }); });
        const load = [loadavg()[0]], started = Date.now();
        await hold('up', () => page.locator('.td-walk[data-zone="Gate"]').waitFor({ timeout: 120_000 }));
        const approachMs = Date.now() - started;

        const seen = new Map();
        let here = await road(), owner = here;
        const first = here;
        const kinds = new Set();
        async function note() {
          const at = await place(here);
          // The canvas names a gate once the walker who stopped there is on screen.
          await page.waitForFunction(key => window.followDoor(key), here);
          if (seen.has(here)) assert.deepEqual(at, seen.get(here), 'a door moved: ' + here);
          seen.set(here, at);
          visited.push(here);
          const title = await walk.locator('.td-walk-sign strong').textContent();
          kinds.add(title);
          if ([1, 13].includes(visited.length)) await shot('door-' + visited.length);
          return title;
        }
        const limit = checkouts ? projects[0].doors : 50;
        titles.push(await note());
        const projectOf = title => projects.find(({ id }) => title.startsWith(id + ' · '))?.id ?? projects[0].id;
        let title = titles[0];
        const step = async key => {
          // Stop before the test's own limit, which would close the page first.
          assert.ok(Date.now() < deadline, `out of time at ${here} after ${visited.length} doors`);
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
            const { poses, frames, presents } = window.walkLog;
            return { pose: poses.length - 1, frame: frames.length, present: presents.length, at: performance.now(), clock: window.walkClock() };
          });
          await press(key);
          here = await arrive(here);
          const from = projectOf(title);
          title = await note();
          const drawn = await page.evaluate(({ pose, frame, present }) => ({ poses: window.walkLog.poses.slice(pose),
            frames: window.walkLog.frames.slice(frame), presents: window.walkLog.presents.slice(present) }), begun);
          trips.push({ from, to: projectOf(title), door: title, waitedMs, ...measure(drawn, begun) });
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
          const { surfaces, hidden, rebuilt, lostContexts, renderer } = window.walkLog;
          return { surfaces: [...surfaces], hidden: [...hidden], rebuilt: [...rebuilt], lostContexts, renderer };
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
        const { frames, gaps, presents } = await page.evaluate(() => window.walkLog);
        const crossings = trips.filter(trip => trip.from !== trip.to), along = trips.filter(trip => trip.from === trip.to);
        const surveys = reads.filter(read => read.operationId === 'project-map' && read.ms).map(read => read.ms).sort((a, b) => a - b);
        const report = { mode, doors: visited.length, distinct: new Set(visited).size, approachMs, presented: presents.length, idleFrameMs: idleMs,
          machine: { platform: process.platform, cpus: cpus().length, renderer: journey.renderer },
          files: Object.fromEntries(projects.map(({ id, root }) => [id, execFileSync('git', ['ls-files', '-z'],
            { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0').length - 1])),
          frameMs: quantiles(frames), streetFrameMs: quantiles(along.flatMap(trip => trip.frames)),
          crossingFrameMs: quantiles(crossings.flatMap(trip => trip.frames)),
          journey, crossings: crossings.map(brief),
          gaps, load, waitedForNextDoorMs: { max: Math.max(...trace), over250: trace.filter(ms => ms > 250).length }, surveyMs: { count: surveys.length, p50: surveys[surveys.length >> 1], max: surveys.at(-1) },
          land: reads.filter(read => read.operationId === 'project-land').map(({ projectId, ok, ms }) => ({ projectId, ok, ms })), titles };
        await keepReads();
        await keep('walk', { ...report, trips: trips.map(brief) });
        t.diagnostic(JSON.stringify({ ...report, titles: titles.length }));
        assert.deepEqual(gaps, [], 'the ground was missing within sight of the walker');
        assert.equal(journey.surfaces.length, 1, 'one canvas, scene, walker and walk element last the whole walk: ' + journey.surfaces.join(', '));
        assert.deepEqual(journey.rebuilt, [], 'a building was lost or built again while the walker was near it');
        assert.deepEqual(journey.hidden, [], 'the canvas was hidden during the walk');
        assert.equal(journey.lostContexts, 0, 'the walk kept its WebGL context');
        assert.deepEqual(trips.filter(trip => trip.jumps.length || trip.cut).map(brief), [], 'the walker jumped between two frames on screen');
        if (!checkouts) assert.deepEqual(crossings.map(({ from, to }) => from + ' to ' + to),
          ['alder to birch', 'birch to cedar', 'cedar to birch', 'birch to alder']);
        // Two ends alone would look the same as a cut from one project to the next.
        for (const { from, to, poses } of crossings)
          assert.ok(poses >= 7, `only ${poses} poses were shown from ${from} to ${to}`);
        assert.deepEqual(errors, []);
      }));
    }));
  });
}
