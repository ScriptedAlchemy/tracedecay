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
import type { Locator } from '@playwright/test';
import type { RepositoryGraph } from '../../src/core/survey.ts';
import * as Effect from 'effect/Effect';
import { fixtureHost, serverImports } from '../fixtureHost.mjs';
import { openPanel } from '../openPanel.mjs';
import { navigationHost } from '../projectNavigationHost.mjs';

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
  walkInvoke: Invoke;
  __THREE_DEVTOOLS__: EventTarget;
  standingAt: (key: string | null) => Pose | false | undefined;
  tourProjectReads: (options: {
    environmentId: string; rows: readonly NavigationRow[]; isCurrent: () => boolean; invoke: BrowserInvoke; entry: NavigationEntry;
  }) => BrowserInvoke;
  mount: Mount;
};

type Transform = { toArray: () => number[] };
type Object3D = { id: number; matrixWorld: Transform; updateWorldMatrix: (parents: boolean, children: boolean) => void };
type Camera = Object3D & { position: Transform; projectionMatrix: Transform; isPerspectiveCamera?: boolean };
type Scene = Object3D & {
  isScene: boolean;
  getObjectByName: (name: string) => Object3D | undefined;
  onAfterRender: (renderer: { domElement: HTMLCanvasElement }, world: Scene, camera: Camera) => void;
};
type Pose = { scene: number; actor: number; matrix: number[]; eye: number[]; world: number[]; projection: number[] };
type Graph = typeof RepositoryGraph.Type;
type GraphInput = { head: string; paths: string[] };
type GraphRead = { operationId: string; input: unknown; result?: Awaited<ReturnType<Invoke>> };

// Trace an import, commit its removal, read the notice, walk away and return to the same step.
// Then restore it, follow it again and withdraw it while the walker stands on another street.
// Real: the installed web remote and its WebGL world, T3's runtime and project worker, the
// native engine and Git. T3's page shell is reduced to its project list.
const evidence = process.env.TRACEDECAY_TOUR_EVIDENCE;
const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
const skip = !(store && process.env.T3_ROOT) && 'Requires an installed TraceDecay distribution and T3_ROOT.';
const id = 'hazel';
const files = {
  'package.json': '{ "name": "hazel" }\n',
  'main.ts': "import { route } from './routes';\n\nexport const path = route;\n",
  'routes.ts': "export const route = '/hazel';\n",
  // A street of its own, whose graph sample holds neither end of the link.
  'lib/notes.ts': "export const notes = 'hazel';\n",
  'lib/words.ts': "export const words = 'grove';\n",
};
const strideMs = 120_000;

test.skipIf(Boolean(skip))('a withdrawn link leaves a notice, the keyboard and the way back to the same step', async t => {
  assert.ok(store);
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-link-return-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const root = join(scratch, id);
  await mkdir(root);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'start');
  const firstHead = git('rev-parse', 'HEAD');

  const { environment } = JSON.parse(await readFile(join(store, 'selection.json'), 'utf8'));
  const { plugins }: { plugins: { release: FeaturePluginRelease }[] } = JSON.parse(environment.T3CODE_FEATURE_PLUGINS);
  const selected = plugins.find(row => row.release.pluginId === 'tracedecay/workspace');
  assert.ok(selected);
  const { release } = selected;
  const { pluginId, releaseId, hostApiVersion } = release;
  const identity = { pluginId, releaseId, hostApiVersion };
  const host = await fixtureHost(t, id, release);
  const { environmentId } = host;
  await host.run(host.createProjectAt(id, root), host.infrastructure);
  // Motion stays on, so both trips between the doors are walked.
  const page = await openPanel(t, { remote: dirname(join(store, '..', 'public', release.artifacts.web!.entry)),
    configureHost: navigationHost(join(import.meta.dirname, '../projectTravelWeb.mjs')),
    pageOptions: { viewport: { width: 1280, height: 840 } } });
  page.setDefaultTimeout(45_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  if (evidence) await mkdir(evidence, { recursive: true });
  let shots = 0;
  const shot = async (name: string) => {
    if (evidence) await page.screenshot({ path: join(evidence, `link-return-${++shots}-${name}.png`) });
  };
  const { load } = serverImports();
  const { ProjectStoreV2 } = await load('orchestration-v2/ProjectStore');

  await host.run(Effect.gen(function* () {
    const runtime = yield* (host.Runtime.FeatureRuntime as Effect.Effect<Runtime>);
    const projects = yield* (ProjectStoreV2 as Effect.Effect<ProjectStore>);
    const execute = Effect.runPromiseWith(yield* Effect.context());
    yield* Effect.promise(async () => {
      const reads: GraphRead[] = [];
      const invoke: Invoke = async (operationId, operationVersion, input, scope, deadlineMs) => {
        const read: GraphRead = { operationId, input };
        reads.push(read);
        read.result = await execute(runtime.invoke({ ...identity, generation: runtime.catalog[0]!.generation, scope,
          operationId, operationVersion, input, requestId: 'link-' + reads.length, deadlineMs: deadlineMs ?? 30_000 }, host.principal).pipe(
          Effect.map(({ value }) => ({ ok: true as const, value })),
          Effect.catch(error => Effect.succeed({ ok: false as const, code: error.code ?? 'unavailable', retryable: !!error.retryable }))));
        return read.result;
      };
      await page.exposeFunction('walkInvoke', invoke);
      const rows = (await execute(projects.listShells())).map(row => ({ environmentId, id: row.id, title: row.id,
        archivedAt: null, isScratch: false, workspaceRoot: row.workspaceRoot, createdAt: row.createdAt }));
      await page.evaluate(({ identity, scope, rows }) => {
        let frame: Scene | undefined, lens: Camera | undefined, rendered: Pose | undefined;
        const place = (scene: Scene, actor: Object3D, camera: Camera) => ({ scene: scene.id, actor: actor.id,
          // Adding zero turns -0 into 0, which strict equality tells apart.
          matrix: actor.matrixWorld.toArray().map(n => n + 0), eye: camera.position.toArray().map(n => n + 0),
          world: camera.matrixWorld.toArray().map(n => n + 0), projection: camera.projectionMatrix.toArray().map(n => n + 0) });
        window.__THREE_DEVTOOLS__ = new EventTarget();
        window.__THREE_DEVTOOLS__.addEventListener('observe', event => {
          const scene = (event as CustomEvent<Scene>).detail;
          if (!scene.isScene) return;
          const after = scene.onAfterRender;
          scene.onAfterRender = function (renderer, world, camera) {
            after.call(this, renderer, world, camera);
            if (!camera.isPerspectiveCamera || !renderer.domElement.isConnected) return;
            const actor = scene.getObjectByName('actor');
            if (!actor) return;
            frame = scene;
            lens = camera;
            rendered = place(scene, actor, camera);
          };
        });
        /** The walker and camera at a door, once the last completed draw shows where they are now. */
        window.standingAt = key => {
          const gate = document.querySelector<HTMLElement>('.td-walk[data-zone="Gate"]:not([data-follow="walking"])');
          const actor = frame?.getObjectByName('actor');
          if (gate?.dataset.road !== key || !actor) return;
          actor.updateWorldMatrix(true, false);
          lens!.updateWorldMatrix(true, false);
          return JSON.stringify(rendered) === JSON.stringify(place(frame!, actor, lens!)) && rendered;
        };
        const invoke: BrowserInvoke = (_plugin, operation, input, options) =>
          window.walkInvoke(operation.localId, operation.version, input, options.scope, options.deadlineMs);
        const readProject = window.tourProjectReads({ environmentId: scope.environmentId, rows, isCurrent: () => true, invoke,
          entry: { id: identity.pluginId + '/squad', pluginId: identity.pluginId, releaseId: identity.releaseId, instanceId: 'walk' } });
        const listed = Object.freeze(rows.map(row => ({ projectId: row.id, label: row.title })));
        return window.mount({ availability: () => ({ available: true }), commandAvailability: () => ({ available: false }), invoke },
          { scope, openPluginView: async () => false, projectNavigation: Object.freeze({ readProject, getSnapshot: () => listed,
            subscribe: () => () => {}, openProject: async () => ({ status: 'refused' as const, reason: 'unavailable' as const }) }) }, 'navigation.page');
      }, { identity, rows, scope: { environmentId, projectId: id } });

      const walk = page.getByRole('group', { name: 'Walk Bramblewick' });
      await page.getByRole('button', { name: 'Walk Bramblewick' }).click();
      const button = (name: string) => walk.getByRole('button', { name, exact: true });
      const focused = (locator: Locator) => locator.evaluate(element => element === document.activeElement);
      /** Waits until two draws, half a second apart, show the same walker and camera at this door. */
      const standing = async (key: string | null) => {
        const read = () => page.waitForFunction(key => window.standingAt(key), key, { timeout: strideMs }).then(handle => handle.jsonValue());
        let last = await read() as Pose;
        for (let tries = 0; tries < 40; tries++) {
          await page.waitForTimeout(500);
          const next = await read() as Pose;
          if (JSON.stringify(next) === JSON.stringify(last)) return next;
          last = next;
        }
        throw new Error('The walker never came to rest at ' + key);
      };
      try {
        await page.locator('.td-walk:not([aria-disabled="true"])').waitFor();
        const footpath = walk.getByRole('combobox', { name: 'Village footpath' });
        const road = footpath.getByRole('option', { name: 'main.ts', exact: true });
        await road.waitFor({ state: 'attached' });
        const door = await road.getAttribute('value');
        await footpath.selectOption(door!);
        await button('Walk to gate').click();
        const straight = await standing(door);
        const link = walk.locator('details').filter({ has: page.locator('summary', { hasText: 'routes.ts · Code link' }) });
        await link.waitFor();

        // Stand aside with the back to the door. One task, so a slow frame cannot stretch a step.
        await walk.focus();
        await walk.evaluate(element => {
          for (const [key, count] of [['ArrowUp', 4], ['ArrowRight', 4], ['ArrowDown', 2]] as const)
            for (let i = 0; i < count; i++)
              for (const type of ['keydown', 'keyup'])
                element.dispatchEvent(new KeyboardEvent(type, { key, code: key, bubbles: true, cancelable: true }));
        });
        const turned = await standing(door);
        assert.ok(turned.matrix[8]! * straight.matrix[8]! + turned.matrix[10]! * straight.matrix[10]! < -.99, 'the walker turned around');
        const [dx, , dz] = [12, 13, 14].map(i => turned.matrix[i]! - straight.matrix[i]!);
        assert.ok(Math.abs(dx! * straight.matrix[10]! - dz! * straight.matrix[8]!) > .1, 'the walker stands to one side');

        // Look around by dragging an uncovered part of the street.
        const spot = await walk.evaluate(element => {
          const { x, y, width, height } = element.getBoundingClientRect();
          for (const down of [.5, .4, .6, .3, .7])
            for (const across of [.5, .4, .6, .3, .7])
              if (document.elementFromPoint(x + width * across, y + height * down) === element)
                return [x + width * across, y + height * down] as const;
        });
        assert.ok(spot, 'part of the street is free to drag');
        await page.mouse.move(...spot);
        await page.mouse.down();
        await page.mouse.move(spot[0] + 60, spot[1] + 20, { steps: 4 });
        await page.mouse.up();
        const left = await standing(door);
        assert.deepEqual(left.matrix, turned.matrix, 'looking around moves no feet');
        assert.notDeepEqual(left.world, turned.world, 'the view turned');

        await link.locator('summary').click();
        const trace = button('Trace outgoing pipe main.ts → routes.ts');
        await trace.click();
        await walk.getByText('Static pipe trace · main.ts → routes.ts.', { exact: false }).waitFor();
        assert.ok(await focused(trace), 'the traced link holds the keyboard');
        assert.deepEqual(await standing(door), left);
        await shot('traced');

        // Commit the removal, then show the page again as T3 does. The host reads the new revision itself.
        await writeFile(join(root, 'main.ts'), "export const path = '/hazel';\n");
        git('commit', '-qam', 'Inline the route');
        const head = git('rev-parse', 'HEAD');
        assert.notEqual(head, firstHead);
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        const notice = walk.getByText('Link main.ts → routes.ts is no longer in the verified graph.', { exact: true });
        await notice.waitFor({ timeout: strideMs });
        const imports = (at: string) => reads.filter(({ operationId, input, result }) => operationId === 'project-graph' &&
          (input as GraphInput).head === at && ['main.ts', 'routes.ts'].every(path => (input as GraphInput).paths.includes(path)) && result?.ok)
          .map(({ result }) => {
            const value = (result as { value: Graph }).value;
            return { state: value.state, truncated: value.coverage.truncated,
              imports: value.edges.filter(edge => edge.kind === 'imports').length };
          });
        assert.ok(imports(firstHead).some(graph => graph.imports > 0), 'the engine verified the import first');
        assert.ok(imports(head).length, 'the engine read the new commit');
        for (const graph of imports(head)) assert.deepEqual(graph, { state: 'partial', truncated: false, imports: 0 });
        assert.equal(await trace.count(), 0);
        assert.equal(await link.count(), 0);
        assert.ok(await focused(walk), 'the keyboard stays on the walk when the link controls leave');
        assert.deepEqual(await standing(door), left, 'a withdrawn link never moves the walker');
        assert.equal(await button('Return to main.ts').count(), 0, 'nobody returns to where they stand');
        await shot('withdrawn');

        const doors = walk.getByRole('combobox', { name: 'Walk to another door' });
        const other = await doors.getByRole('option', { name: 'routes.ts', exact: true }).getAttribute('value');
        await doors.selectOption(other!);
        const away = await standing(other);
        assert.notDeepEqual(away.matrix, left.matrix);
        assert.ok(await notice.isVisible(), 'the notice stays on the way');
        await shot('away');

        const back = button('Return to main.ts');
        await back.focus();
        await page.keyboard.press('Enter');
        await back.waitFor({ state: 'detached' });
        assert.ok(await focused(walk), 'the walk takes the keyboard for the way back');
        assert.deepEqual(await standing(door), left, 'the same step, facing and look');
        await notice.waitFor({ state: 'detached' });
        assert.ok(await focused(walk));
        await shot('returned');

        // Restore the import and follow it again. This time it is withdrawn while the walker is on another street.
        const showAgain = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        await writeFile(join(root, 'main.ts'), files['main.ts']);
        git('commit', '-qam', 'Import the route again');
        await showAgain();
        await link.waitFor({ timeout: strideMs });
        await link.locator('summary').click();
        await trace.click();
        const followed = await standing(door);
        /** Walks to a door on a street that loads as the walker nears it. */
        const visit = async (path: string) => {
          const option = doors.getByRole('option', { name: path, exact: true });
          await option.waitFor({ state: 'attached', timeout: strideMs });
          const key = await option.getAttribute('value');
          await doors.selectOption(key!);
          return standing(key);
        };
        await visit('lib/notes.ts');
        assert.equal(await notice.count(), 0, 'the link is still verified from another street');
        await visit('lib/words.ts');
        assert.equal(await notice.count(), 0);

        await writeFile(join(root, 'main.ts'), "export const path = '/hazel';\n");
        git('commit', '-qam', 'Inline the route again');
        const last = git('rev-parse', 'HEAD');
        await showAgain();
        await notice.waitFor({ timeout: strideMs });
        assert.ok(imports(last).length, 'the original sample was read at the new commit');
        for (const graph of imports(last)) assert.deepEqual(graph, { state: 'partial', truncated: false, imports: 0 });
        await visit('lib/notes.ts');
        assert.ok(await notice.isVisible(), 'the notice stays on the next door');
        await shot('withdrawn-away');

        await back.click({ timeout: strideMs });
        await button('Stop walking').click();
        assert.ok(await notice.isVisible(), 'stopping the return keeps the notice');
        await back.click();
        assert.deepEqual(await standing(door), followed, 'the same step after a withdrawal on another street');
        await notice.waitFor({ state: 'detached' });
        await shot('returned-again');
        assert.deepEqual(errors, []);
      } catch (error) {
        await shot('stopped').catch(() => {});
        console.error(await page.evaluate(() => document.body.innerText.slice(0, 1500)).catch(() => ''), errors,
          JSON.stringify(reads.slice(-8).map(({ operationId, input, result }) => ({ operationId, input, ok: result?.ok, code: (result as { code?: string } | undefined)?.code }))));
        throw error;
      }
    });
  }));
}, 780_000);
