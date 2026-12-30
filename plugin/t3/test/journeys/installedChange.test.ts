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
  tourProjectReads: (options: {
    environmentId: string; rows: readonly NavigationRow[]; isCurrent: () => boolean; invoke: BrowserInvoke; entry: NavigationEntry;
  }) => BrowserInvoke;
  mount: Mount;
};

// Change a file, see it at its door, read the change inside, follow one caller and come back.
// Real: the installed web remote and its WebGL world, T3's runtime and project worker, the
// native engine and Git. T3's page shell is reduced to its project list.
const evidence = process.env.TRACEDECAY_TOUR_EVIDENCE;
const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
const skip = !(store && process.env.T3_ROOT) && 'Requires an installed TraceDecay distribution and T3_ROOT.';
const narrow = process.env.TOUCH === '1';
const id = 'willow';

const before = `export function price(count: number) {
  const each = 4;
  return count * each;
}

export function retired() {
  return price(1);
}
`;
const after = `export function price(count: number) {
  const each = count > 10 ? 3 : 4;
  return count * each;
}

export function discount(count: number) {
  return price(count) - 1;
}
`;
const files = {
  'package.json': '{ "name": "willow" }\n', 'src/price.ts': before,
  'src/till.ts': "import { price } from './price';\n\nexport function checkout(count: number) {\n  return price(count);\n}\n",
};

test.skipIf(Boolean(skip))('a changed file shows its lines inside its building, a caller and the way back', async t => {
  assert.ok(store);
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-change-walk-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const root = join(scratch, id);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'start');
  await writeFile(join(root, 'src/price.ts'), after);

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
  const page = await openPanel(t, { remote: dirname(join(store, '..', 'public', release.artifacts.web!.entry)),
    configureHost: navigationHost(join(import.meta.dirname, '../projectTravelWeb.mjs')),
    pageOptions: { viewport: narrow ? { width: 460, height: 840 } : { width: 1280, height: 840 }, hasTouch: narrow, reducedMotion: 'reduce' } });
  page.setDefaultTimeout(45_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  if (evidence) await mkdir(evidence, { recursive: true });
  let shots = 0;
  async function shot(name: string) {
    await page.waitForTimeout(700);
    if (evidence) await page.screenshot({ path: join(evidence, `${narrow ? '460' : 'desktop'}-${++shots}-${name}.png`) });
  }
  const { load } = serverImports();
  const { ProjectStoreV2 } = await load('orchestration-v2/ProjectStore');

  await host.run(Effect.gen(function* () {
    const runtime = yield* (host.Runtime.FeatureRuntime as Effect.Effect<Runtime>);
    const projects = yield* (ProjectStoreV2 as Effect.Effect<ProjectStore>);
    const execute = Effect.runPromiseWith(yield* Effect.context());
    yield* Effect.promise(async () => {
      let principal = host.principal, count = 0;
      const invoke: Invoke = (operationId, operationVersion, input, scope, deadlineMs) => execute(runtime.invoke({
        ...identity, generation: runtime.catalog[0]!.generation, scope, operationId, operationVersion, input,
        requestId: 'change-' + ++count, deadlineMs: deadlineMs ?? 30_000 }, principal).pipe(
        Effect.map(({ value }) => ({ ok: true as const, value })),
        Effect.catch(error => Effect.succeed({ ok: false as const, code: error.code ?? 'unavailable', retryable: !!error.retryable }))));
      await page.exposeFunction('walkInvoke', invoke);
      const rows = (await execute(projects.listShells())).map(row => ({ environmentId, id: row.id, title: row.id,
        archivedAt: null, isScratch: false, workspaceRoot: row.workspaceRoot, createdAt: row.createdAt }));
      await page.evaluate(({ identity, scope, rows }) => {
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
      const use = (locator: Locator) => narrow ? locator.tap() : locator.click();
      await use(page.getByRole('button', { name: 'Walk Bramblewick' }));
      const button = (name: string | RegExp, exact = false) => page.getByRole('button', { name, exact });
      const directory = page.getByRole('region', { name: 'Symbol directory' });
      const lines = page.getByRole('list', { name: 'Changed lines' });
      const gate = (path: string) => page.waitForFunction(path => {
        const key = document.querySelector<HTMLElement>('.td-walk[data-zone="Gate"]:not([data-follow="walking"])')?.dataset.road;
        return key?.startsWith('["path"') && JSON.parse(key)[2] === path && key;
      }, path, { timeout: 60_000 }).then(handle => handle.jsonValue());
      try {
        // The walk is disabled until its coast stands. Presses before that are dropped.
        await page.locator('.td-walk:not([aria-disabled="true"])').waitFor({ timeout: 120_000 });
        await use(walk.getByText('Find file', { exact: true }));
        await walk.getByRole('textbox', { name: 'Project file path' }).fill('src/price.ts');
        await use(walk.getByRole('button', { name: 'Walk to file' }));
        const door = await gate('src/price.ts');
        assert.match(await walk.locator('.td-walk-sign').innerText(), /1 file changed/i);
        await shot('door');

        await use(button('Enter building'));
        await button('See what changed').waitFor();
        await shot('rooms');
        await use(button('See what changed'));
        await lines.waitFor();
        const text = (await lines.locator('li').evaluateAll(rows => rows.filter(row => row.dataset.kind)
          .map(row => (row.dataset.kind === 'added' ? '+' : '-') + row.querySelector('code')!.textContent)));
        const expected = git('diff', '-U0', '--', 'src/price.ts').split('\n').filter(line => /^[+-](?![+-]{2} )/.test(line));
        assert.deepEqual([...text].sort(), [...expected].sort());
        const stages = () => page.locator('.td-change-stages > div').evaluateAll(rows => rows.map(row => row.dataset.standing));
        assert.deepEqual(await stages(), ['unknown', 'unknown', 'yes', 'unknown', 'no']);
        const declarations = await page.getByRole('region', { name: 'Changed declarations' }).getByRole('button').allInnerTexts();
        assert.deepEqual(declarations.map(row => row.split('\n')[0]!.trim()), ['Changed price', 'Added discount', 'Removed retired']);
        await page.locator('.td-symbols[data-interior="change"][data-model="ready"]').waitFor();
        await shot('change');
        await directory.evaluate(panel => panel.querySelector('.td-change-stages')!.scrollIntoView({ block: 'end' }));
        await shot('how-far');

        await use(button(/^Changed price/));
        // Its own room is one step away, and Back returns to the same change.
        await use(button('Enter price'));
        await page.locator('.td-symbols[data-interior="function"][data-model="ready"]').waitFor();
        await use(directory.getByRole('button', { name: 'Back', exact: true }));
        await lines.waitFor();
        assert.equal(await button(/^Changed price/).getAttribute('aria-pressed'), 'true');
        await use(button('Before'));
        await use(button('Callers and tests of price'));
        const caller = button(/^Walk to checkout/);
        await caller.scrollIntoViewIfNeeded();
        await shot('callers');
        await use(caller);
        await gate('src/till.ts');
        await directory.getByText('checkout', { exact: true }).first().waitFor();
        await shot('caller');
        await use(directory.getByRole('button', { name: 'Back', exact: true }));
        assert.equal(await gate('src/price.ts'), door, 'the walker stands at the same door');
        await page.getByRole('list', { name: 'Lines before this change' }).waitFor();
        assert.equal(await button(/^Changed price/).getAttribute('aria-pressed'), 'true');
        await use(button('Change', true));
        await lines.waitFor();
        await shot('back');

        // A page shown again holds its lines back until the checkout answers for this reader.
        const hide = (hidden: boolean) => page.evaluate(hidden => {
          if (hidden) Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
          else Reflect.deleteProperty(document, 'hidden');
          document.dispatchEvent(new Event('visibilitychange'));
        }, hidden);
        const scene = await page.locator('canvas[data-scene="file"]').elementHandle();
        await hide(true);
        await lines.waitFor({ state: 'hidden' });
        // The scene draws nothing now, so its last frame has to go too.
        await page.waitForFunction(canvas => getComputedStyle(canvas).visibility === 'hidden', scene);
        await shot('hidden');
        await hide(false);
        await lines.waitFor();
        await page.locator('canvas[data-scene="file"]').waitFor();
        await shot('shown-again');

        // An edit under the reader leaves the lines alone and says so.
        await writeFile(join(root, 'src/price.ts'), after.replace('- 1', '- 2'));
        await page.getByText('changed while it was open.', { exact: false }).waitFor();
        assert.match(await lines.innerText(), /- 1;/);
        await shot('changed-underneath');
        await use(button('Show the current change'));
        await lines.getByText('return price(count) - 2;').waitFor();

        // The host refuses the next read. Nothing that was read stays on the page or in the scene.
        principal = { ...principal, scopes: [] };
        await lines.waitFor({ state: 'detached' });
        assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /price\(count\)|count \* each/);
        await shot('revoked');
        assert.deepEqual(errors, []);
      } catch (error) {
        await shot('stopped').catch(() => {});
        console.error(await page.evaluate(() => document.body.innerText.slice(0, 1500)), errors);
        throw error;
      }
    });
  }));
}, 420_000);
