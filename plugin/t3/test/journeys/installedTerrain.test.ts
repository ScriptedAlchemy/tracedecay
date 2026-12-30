import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from '@rstest/core';
import type { FeatureOperationDeclaration, OrchestrationProjectShell, PluginOperationError, PluginOperationInput, PluginOperationResult } from '@t3tools/contracts';
import type { FeaturePluginIdentity } from '@t3tools/plugin-api/feature';
import type { FeatureInvocationOptions, FeatureReadScope, FeatureResult } from '@t3tools/plugin-api/feature-client';
import type { FeaturePluginRelease } from '@t3tools/plugin-api/feature-release';
import type { ElementHandle } from '@playwright/test';
import * as Effect from 'effect/Effect';
import { avenueHeight } from '../../../../dashboard/src/workspaces/agents/squad/village/avenue.ts';
import { fixtureHost, serverImports } from '../fixtureHost.mjs';
import { openPanel } from '../openPanel.mjs';
import { navigationHost } from '../projectNavigationHost.mjs';

import type {} from '../../../../dashboard/e2e/terrain/installed.ts';

type ProjectRow = Pick<OrchestrationProjectShell, 'id' | 'workspaceRoot' | 'createdAt'>;
type NavigationRow = ProjectRow & { environmentId: string; title: string; archivedAt: null; isScratch: boolean };
type Operation = Pick<FeatureOperationDeclaration, 'localId' | 'version'>;
type Request = Omit<PluginOperationInput, 'scope' | 'input'> & { scope: FeatureReadScope; input: unknown };
type Invoke = (operationId: string, operationVersion: string, input: unknown, scope: FeatureReadScope, deadlineMs?: number) =>
  Promise<FeatureResult<unknown, unknown>>;
type BrowserInvoke = (plugin: FeaturePluginIdentity, operation: Operation, input: unknown, options: FeatureInvocationOptions) =>
  ReturnType<Invoke>;
type Runtime = {
  catalog: readonly { generation: string }[];
  invoke: (request: Request, principal: Awaited<ReturnType<typeof fixtureHost>>['principal']) =>
    Effect.Effect<PluginOperationResult, PluginOperationError>;
};
type ProjectStore = { listShells: () => Effect.Effect<readonly ProjectRow[], unknown> };
type NavigationEntry = Pick<FeaturePluginIdentity, 'pluginId' | 'releaseId'> & { id: string; instanceId: string };
type Mount = (
  client: { availability: () => { available: boolean }; commandAvailability: () => { available: boolean }; invoke: BrowserInvoke },
  props: {
    scope: { environmentId: string; projectId: string };
    openPluginView: () => Promise<boolean>;
    projectNavigation: {
      readProject: BrowserInvoke;
      getSnapshot: () => readonly { projectId: string; label: string }[];
      subscribe: () => () => void;
      openProject: () => Promise<{ status: 'refused'; reason: 'unavailable' }>;
    };
  },
  kind: string,
) => Promise<void>;

declare const window: Window & {
  terrainInvoke: Invoke;
  unmount: () => Promise<void>;
  tourProjectReads: (options: {
    environmentId: string; rows: readonly NavigationRow[]; isCurrent: () => boolean; invoke: BrowserInvoke; entry: NavigationEntry;
  }) => BrowserInvoke;
  mount: Mount;
};

type TerrainMap = ReturnType<Window['installedTerrain']['read']>;
type Point = TerrainMap['eye'];

// The map of an installed plugin on a real hill, while its panel changes shape and after it
// is closed and opened again. Real: the installed web remote and its WebGL world, T3's runtime,
// project workers and storage, the survey and Git. T3's page shell is reduced to its project list.
// Heights are read back from the GPU and compared with the doors, the picked ground and the labels.
const evidence = process.env.TRACEDECAY_TOUR_EVIDENCE;
const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
const skip = !(store && process.env.T3_ROOT) && 'Requires an installed TraceDecay distribution and T3_ROOT.';

// A folder spanning two full blocks starts on the side avenue. Its fourth lane
// reaches the hilltop. The coast avenue stays level even when a hill covers its block.
const projectId = 'ridge', visited = 'ridge/file-040.ts';
const paths = ['package.json', 'shore/a.ts', 'shore/b.ts',
  ...Array.from({ length: 156 }, (_, i) => `ridge/file-${String(i).padStart(3, '0')}.ts`)];

function near(name: string, a: Point | undefined, b: Point | undefined, tolerance: number) {
  assert.ok(a && b && Math.hypot(...a.map((n, i) => n - b[i]!)) < tolerance, `${name}: ${a} is not ${b}`);
}
function checkMap(name: string, map: TerrainMap) {
  const { ground, doors, width, span } = map;
  assert.ok(ground.covered > ground.samples / 2, `${name}: the map shows ground (${ground.covered} of ${ground.samples})`);
  // A ray through a silhouette can fall on either side of it.
  assert.ok(ground.mismatched <= ground.samples * .02, `${name}: ${ground.mismatched} of ${ground.samples} pixels are not the ground the pointer picks`);
  assert.ok(doors.length > 0, `${name}: doors are in view`);
  const standing = doors.filter(({ gap }) => gap !== null && gap < .4);
  assert.ok(standing.length >= doors.length * .75, `${name}: only ${standing.length} of ${doors.length} doors stand on the drawn ground`);
  const labelled = doors.filter((door): door is typeof door & { label: NonNullable<typeof door.label> } => door.label !== null);
  assert.ok(labelled.length > 0, `${name}: a door in view has its label`);
  // Labels sit on whole pixels, and a doorstep can rise a little from the road its label marks.
  const slack = 1.5 + .35 * width / span;
  for (const { path, label } of labelled) {
    const where = `${name}: the label of ${path}`;
    assert.ok([label.pinError, label.shift, label.distance].every(Number.isFinite), `${where} has invalid coordinates`);
    assert.ok(label.pinError < slack, `${where} is anchored ${label.pinError} pixels from its door`);
    assert.equal(label.shift, 0, `${where} moved ${label.shift} pixels to clear obstacles`);
    assert.ok(label.distance < slack, `${where} is ${label.distance} pixels from its door`);
  }
}
/** Every door both maps show has one address, on the same drawn ground. */
function sameDoors(name: string, before: TerrainMap, after: TerrainMap, tolerance: number) {
  const other = new Map(after.doors.map(door => [door.path, door]));
  let shared = 0;
  for (const door of before.doors) {
    const next = other.get(door.path);
    if (!next) continue;
    shared++;
    near(`${name}: the door of ${door.path}`, next.gate, door.gate, 1e-3);
    if (door.gap! < .4 && next.gap! < .4) near(`${name}: the ground at ${door.path}`, next.drawn, door.drawn, tolerance);
  }
  assert.ok(shared > 0, `${name}: no door to compare`);
}

test.skipIf(Boolean(skip))('the installed map stays on its ground when the panel is resized and mounted again', async t => {
  assert.ok(store);
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-terrain-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const root = join(scratch, projectId);
  for (const path of paths) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), path);
  }
  for (const args of [['init', '-q', '-b', 'main'], ['add', '.'],
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'start']])
    execFileSync('git', args, { cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });

  const { environment } = JSON.parse(await readFile(join(store, 'selection.json'), 'utf8'));
  const { plugins }: { plugins: { release: FeaturePluginRelease }[] } = JSON.parse(environment.T3CODE_FEATURE_PLUGINS);
  const selected = plugins.find(row => row.release.pluginId === 'tracedecay/workspace');
  assert.ok(selected);
  const { release } = selected;
  const { pluginId, releaseId, hostApiVersion } = release, identity = { pluginId, releaseId, hostApiVersion };
  const host = await fixtureHost(t, projectId, release), { environmentId } = host;
  await host.run(host.createProjectAt(projectId, root), host.infrastructure);
  const page = await openPanel(t, { remote: dirname(join(store, '..', 'public', release.artifacts.web!.entry)),
    configureHost: navigationHost(join(import.meta.dirname, '../projectTravelWeb.mjs'),
      join(import.meta.dirname, '../../../../dashboard/e2e/terrain/installed.ts')),
    pageOptions: { viewport: { width: 1200, height: 800 }, reducedMotion: 'reduce' } });
  page.setDefaultTimeout(120_000);
  const errors: string[] = [], report: Record<string, TerrainMap> = {};
  page.on('pageerror', error => errors.push(error.message));
  if (evidence) await mkdir(evidence, { recursive: true });
  const shot = async (name: string) => {
    if (evidence) await page.screenshot({ path: join(evidence, `terrain-${name}.png`) });
  };
  const { ProjectStoreV2 } = await serverImports().load('orchestration-v2/ProjectStore');

  await host.run(Effect.gen(function* () {
    const runtime = yield* (host.Runtime.FeatureRuntime as Effect.Effect<Runtime>);
    const projects = yield* (ProjectStoreV2 as Effect.Effect<ProjectStore>);
    const execute = Effect.runPromiseWith(yield* Effect.context());
    let reads = 0;
    yield* Effect.promise(async () => {
      const invoke: Invoke = (operationId, operationVersion, input, scope, deadlineMs) =>
        execute(runtime.invoke({ ...identity, generation: runtime.catalog[0]!.generation, scope, operationId, operationVersion, input,
          requestId: 'terrain-' + ++reads, deadlineMs: deadlineMs ?? 30_000 }, host.principal).pipe(
          Effect.map(({ value }) => ({ ok: true as const, value })),
          Effect.catch(error => Effect.succeed({ ok: false as const, code: error.code ?? 'unavailable', retryable: !!error.retryable }))));
      await page.exposeFunction('terrainInvoke', invoke);
      const rows = (await execute(projects.listShells())).map(row => ({ environmentId, id: row.id, title: row.id,
        archivedAt: null, isScratch: false, workspaceRoot: row.workspaceRoot, createdAt: row.createdAt }));
      const mount = () => page.evaluate(({ identity, scope, rows }) => {
        const invoke: BrowserInvoke = (_plugin, operation, input, options) =>
          window.terrainInvoke(operation.localId, operation.version, input, options.scope, options.deadlineMs);
        const readProject = window.tourProjectReads({ environmentId: scope.environmentId, rows, isCurrent: () => true, invoke,
          entry: { id: identity.pluginId + '/squad', pluginId: identity.pluginId, releaseId: identity.releaseId, instanceId: 'terrain' } });
        const listed = Object.freeze(rows.map(row => ({ projectId: row.id, label: row.title })));
        return window.mount({ availability: () => ({ available: true }), commandAvailability: () => ({ available: false }), invoke },
          { scope, openPluginView: async () => false, projectNavigation: Object.freeze({ readProject, getSnapshot: () => listed,
            subscribe: () => () => {}, openProject: async () => ({ status: 'refused' as const, reason: 'unavailable' as const }) }) }, 'navigation.page');
      }, { identity, rows, scope: { environmentId, projectId } });

      const canvas = page.locator('.td-town canvas');
      const draws = () => page.evaluate(() => window.installedTerrain.draws());
      const settled = async (act: () => Promise<void>) => {
        const since = await draws();
        await act();
        await page.evaluate(since => window.installedTerrain.settle(since), since);
      };
      let checkoutId: string | undefined;
      const read = async (name: string) => {
        // Streets can arrive after the map has settled. Wait for ground that covers the view and no longer changes.
        const shown = () => page.evaluate(([id, paths]) => window.installedTerrain.read(id!, paths), [checkoutId, paths] as const);
        const extent = ({ ground, doors }: TerrainMap) => `${ground.covered}/${doors.length}`;
        let map = await shown();
        for (const deadline = performance.now() + 60_000; performance.now() < deadline;) {
          await new Promise(resolve => setTimeout(resolve, 1000));
          const next = await shown(), still = extent(next) === extent(map);
          map = next;
          if (still && map.ground.covered > map.ground.samples / 2) break;
        }
        report[name] = map;
        await shot(name);
        checkMap(name, map);
        return map;
      };
      /** Walk to the visited door from the square and open the map there, as a visitor does. */
      const openMap = async (doors: readonly TerrainMap['doors'][number][] = []) => {
        const walk = page.getByRole('group', { name: 'Walk Bramblewick' });
        await page.getByRole('button', { name: 'Walk Bramblewick' }).click();
        // A page opened again walks back to the door it closed at. The square's list of doors is only there in passing.
        if (checkoutId) await page.waitForFunction(key =>
          document.querySelector<HTMLElement>('.td-walk[data-zone="Gate"]:not([data-follow="walking"])')?.dataset.road === key,
        JSON.stringify(['path', checkoutId, visited]));
        else await page.waitForFunction(() => [...document.querySelectorAll<HTMLOptionElement>('[aria-label="Village footpath"] option')]
          .some(option => option.value.startsWith('["path"')));
        // The walk is disabled until its coast stands. Keys pressed before that are dropped.
        await page.locator('.td-walk:not([aria-disabled="true"])').waitFor();
        await walk.getByText('Find file', { exact: true }).click();
        await walk.getByRole('textbox', { name: 'Project file path' }).fill(visited);
        await walk.getByRole('button', { name: 'Walk to file' }).click();
        const road = await page.waitForFunction(path => {
          const key = document.querySelector<HTMLElement>('.td-walk[data-zone="Gate"]:not([data-follow="walking"])')?.dataset.road;
          return key?.startsWith('["path"') && JSON.parse(key)[2] === path && key;
        }, visited).then(handle => handle.jsonValue());
        checkoutId = JSON.parse(road as string)[1];
        // The lens at file 040 spans three streets. The previous street can arrive
        // after the terrain stops changing, even on the first mount.
        const adjacent = ['ridge/file-024.ts', 'ridge/file-048.ts'];
        await page.waitForFunction(paths => {
          const listed = new Set([...document.querySelectorAll<HTMLOptionElement>('[aria-label="Walk to another door"] option')]
            .flatMap(({ value }) => value.startsWith('["path"') ? [JSON.parse(value)[2]] : []));
          return paths.every(path => listed.has(path));
        }, [...adjacent, ...doors.map(({ path }) => path).filter(path => path !== visited)]);
        await walk.focus();
        await settled(() => page.keyboard.press('m'));
      };
      // Only the panel changes. The window keeps its size, as when T3's divider is dragged.
      const resizePanel = (width: string) => settled(() => page.evaluate(width => { document.getElementById('root')!.style.width = width; }, width));
      const wheel = async (point: { x: number; y: number }, ticks: number, delta: number) => {
        await page.mouse.move(point.x, point.y);
        await settled(async () => { for (let i = 0; i < ticks; i++) await page.mouse.wheel(0, delta); });
      };
      const bare = (above: number) => page.evaluate(above => window.installedTerrain.bare(above), above);

      try {
        await mount();
        await openMap();
        const first = await read('opened');
        const door = first.doors.find(({ path }) => path === visited);
        assert.ok(door, 'the map opens at the visited door');
        assert.ok(door.gate[1] > avenueHeight(door.gate[2]) + 3, 'the visited door stands on a hill');
        const above = door.gate[1] - 1.5;

        // Choose a span that only the wide panel can show.
        await wheel(await bare(above), 6, 120);
        const wide = await read('wide');
        const limit = ({ width, height }: TerrainMap) => Math.max(52, 74 * width / height);
        await resizePanel('420px');
        const narrow = await read('narrow');
        assert.ok(Math.abs(narrow.width - 420) < 2, 'the panel is narrow');
        assert.ok(wide.span > limit(narrow) + 1, `the wide panel shows more (${wide.span}) than the narrow one can`);
        assert.ok(Math.abs(narrow.span - limit(narrow)) < .01, `the narrow panel shows ${narrow.span}, not the span that fits`);
        sameDoors('a narrow panel', wide, narrow, .5);
        await resizePanel('');
        const again = await read('wide-again');
        assert.deepEqual([again.width, again.height, again.span], [wide.width, wide.height, wide.span]);
        near('the lens after resizing back', again.eye, wide.eye, 1e-3);
        sameDoors('resizing back', wide, again, .01);

        // The pointer still picks the drawn hill: the wheel holds it, and a click goes there.
        const held = await bare(above);
        await wheel(held, 9, -120);
        // One slow frame can look like quiet while wheel steps still wait.
        await page.waitForFunction(() => Number(document.querySelector<HTMLCanvasElement>('.td-town canvas')?.dataset.span) === 6, undefined, { timeout: 30_000 });
        await shot('close');
        near('the ground under the wheel', await page.evaluate(point => window.installedTerrain.under(point), held), held.at, .5);
        const picked = await bare(above);
        await settled(() => page.mouse.click(picked.x, picked.y));
        const [x, y, z] = picked.at;
        // The map looks at a point .9 above the ground it was sent to.
        const off = await page.evaluate(at => window.installedTerrain.offCentre(at), [x, y + .9, z] as Point);
        assert.ok(off < .5, `the map went ${off} units past the ground that was clicked`);

        // Close the page and open it again. Nothing of the first canvas may remain.
        const old = await canvas.elementHandle() as ElementHandle<HTMLCanvasElement>;
        await page.evaluate(() => window.unmount());
        await canvas.waitFor({ state: 'detached' });
        await mount();
        await openMap(first.doors);
        assert.equal(await canvas.count(), 1);
        assert.ok(await canvas.evaluate((canvas, old) => canvas !== old && !old.isConnected, old), 'a new canvas draws the map');
        const reopened = await read('reopened');
        assert.equal(reopened.span, first.span);
        near('the lens after a new mount', reopened.eye, first.eye, 1e-3);
        assert.deepEqual(reopened.doors.map(({ path }) => path), first.doors.map(({ path }) => path));
        sameDoors('a new mount', first, reopened, .01);
        // A closed page may keep its cleared canvas for another page for twenty seconds.
        await page.waitForFunction(old => old.getContext('webgl2')!.isContextLost(), old, { timeout: 40_000 });
        // The same door must remain reachable on the flat map, even with no residents.
        await canvas.dispatchEvent('webglcontextlost');
        await page.getByRole('button', { name: 'File doors' }).click();
        const files = page.getByRole('region', { name: 'File doors' });
        await files.waitFor({ timeout: 30_000 });
        await shot('flat-root');
        await files.getByRole('button', { name: 'Folder · ridge' }).click({ timeout: 15_000 });
        for (let i = 0; i < 3; i++) await files.getByRole('button', { name: 'Next street' }).click({ timeout: 20_000 });
        await files.getByText(visited, { exact: true }).click({ timeout: 20_000 });
        await files.locator('details[open]').getByText('Hillside · Elevation ' + door.gate[1].toFixed(2), { exact: true }).waitFor({ timeout: 20_000 });
        await page.waitForFunction(() => {
          const list = document.querySelector('.td-map-doors')!.getBoundingClientRect();
          const detail = document.querySelector('.td-map-doors details[open] small')!.getBoundingClientRect();
          return detail.top >= list.top && detail.bottom <= list.bottom;
        }, undefined, { timeout: 5000 });
        await shot('flat');
        assert.deepEqual(errors, []);
      } catch (error) {
        if (!page.isClosed()) {
          await shot('failure');
          console.error(await page.getByRole('region', { name: 'Squad map' }).allTextContents());
        }
        throw error;
      } finally {
        if (evidence) await writeFile(join(evidence, 'terrain.json'), JSON.stringify(report, null, 1));
        console.log(JSON.stringify(Object.fromEntries(Object.entries(report).map(([name, { doors, ...map }]) =>
          [name, { ...map, doors: doors.length, labels: doors.filter(({ label }) => label !== null).length }]))));
      }
    });
  }));
}, 420_000);
