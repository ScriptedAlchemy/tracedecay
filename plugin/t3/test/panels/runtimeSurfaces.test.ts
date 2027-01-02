import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { identity } from '../../src/schema.ts';
import { hostCode } from '../hostCodeFixture.mjs';
import { openPanel } from '../openPanel.mjs';

type Scope = { environmentId: string; projectId: string; threadId?: string };
type Read = { scope: Scope; operation: string; generation: string; ok?: boolean; code?: string };
type Results = { sourceId: string; done: boolean; results: { pageId: string }[]; query: string };
type Kind = 'screen.view' | 'search.source';
declare const window: Window & {
  mountRuntime: (input: { kind: Kind; release: unknown; scope: Scope; feature: unknown; contributionId?: string }) => Promise<string>;
  query: (text: string) => void;
  serverReads: Read[];
  hostStates: { status: string; reason?: string }[];
  drawn: number;
  /** T3 moves the mounted view. False when it refuses the state. */
  moveView: (thread: string | undefined) => boolean;
  searchResults: Results[];
  serverInvoke: (params: unknown, generation: string) => Promise<unknown>;
};

const root = process.env.T3_ROOT;
// Only a T3 whose mobile plugin runtime mounts screen views hosts all of them on phones. CI runs this file in its
// runtime-candidate job, pinned to T3_RUNTIME_SHA.
const runtimeHost = !!root && existsSync(join(root, 'packages/client-runtime/src/pluginRuntime/screenViewHost.ts'));
const release = () => readFile(resolve(import.meta.dirname, '../../dist/release.json'), 'utf8').then(JSON.parse);

test.skipIf(!runtimeHost)('every surface the built release declares has a host on every T3 client', async () => {
  const parity = await import(pathToFileURL(join(root!, 'packages/plugin-api/src/surfaceParity.ts')).href);
  const built = await release();
  assert.deepEqual(parity.pluginParityGaps(built), []);
  parity.assertPluginSurfaceParity(built);
  const kinds = new Set(parity.pluginSurfaceParity(built).map(({ kind }: { kind: string }) => kind));
  for (const kind of ['screen', 'screen.view', 'view.contribution:file.preview.actions', 'search.source'])
    assert.ok(kinds.has(kind), `the release declares ${kind}`);
});

// A phone mounts each of these in T3's plugin runtime page. All of it is T3's production code except
// the WebView between host and page: the composed registry and runtime surface on the page, the host
// with the mount builders and feature bridge of the candidate, and the server's feature runtime with the
// real worker and engine behind each read.
async function phone(t: TestContext) {
  const { host, scope } = await hostCode(t);
  const built = await release();
  const page = await openPanel(t, {
    pageOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce' },
    configureHost: async ({ web, root: dir, require }) => {
      const entry = join(dir, 'runtime.mjs');
      const runtime = (name: string) => JSON.stringify('@t3tools/client-runtime/pluginRuntime/' + name);
      await writeFile(entry, `
        import ${JSON.stringify(join(web, 'src/i18n/initializeI18n.ts'))};
        import { I18nProvider } from ${JSON.stringify(join(web, 'src/i18n/I18nProvider.tsx'))};
        import { startI18n, whenLocaleReady } from ${JSON.stringify(join(web, 'src/i18n/runtime.ts'))};
        import { SharedTooltipProvider } from ${JSON.stringify(join(web, 'src/components/ui/shared-tooltip.tsx'))};
        import ${JSON.stringify(join(web, 'src/index.css'))};
        import { createElement } from 'react';
        import { createRoot } from 'react-dom/client';
        import { createPluginRuntimeClient } from ${runtime('client')};
        import { createPluginRuntimeHost } from ${runtime('host')};
        import { answerFeatureInvoke } from ${runtime('featureBridge')};
        import { ServerFeaturePlugin } from '@t3tools/contracts/plugins';
        import * as Schema from 'effect/Schema';
        import { screenViewMount } from ${runtime('screenViewHost')};
        import { pluginSearchMount } from ${runtime('search')};
        import { loadHostRemote } from ${JSON.stringify(join(web, 'src/federation/host.ts'))};
        import { initializeFederatedFeaturePlugins } from ${JSON.stringify(join(web, 'src/federation/featurePlugins.ts'))};
        import { getUiComposition } from ${JSON.stringify(join(web, 'src/federation/uiComposition.ts'))};
        import { PluginRuntimeSurface } from ${JSON.stringify(join(web, 'src/pluginRuntime/PluginRuntimeSurface.tsx'))};
        startI18n();
        window.mountRuntime = async ({ kind, release, scope, feature, contributionId }) => {
          window.serverReads = [];
          window.hostStates = [];
          window.searchResults = [];
          window.drawn = 0;
          // The catalog as the server's config sends it, encoded with the candidate's own schema.
          feature = { ...feature, config: { ...feature.config,
            featurePlugins: feature.config.featurePlugins.map(Schema.encodeUnknownSync(ServerFeaturePlugin)) } };
          await initializeFederatedFeaturePlugins(undefined, { format: 1, plugins: [{ enabled: true, release }] },
            () => loadHostRemote({ entry: '/remote/mf-manifest.json', expose: './ui' }));
          const registry = getUiComposition();
          const owner = { pluginId: release.pluginId, releaseId: release.releaseId };
          const { environmentId, projectId } = scope;
          // The whole state that a phone sends, once to mount and again for each change.
          const standing = threadId => ({
            scene: 1, environmentId, place: { projectId, stay: 1 }, movingTo: null, canReadFiles: true,
            projects: [{ projectId, label: 'Fixture' }], feature: { ...feature, owner: { environmentId, projectId, threadId: threadId ?? null } },
            hand: threadId === undefined ? { at: 'none' } : { at: 'here', thread: { threadId, projectId }, attach: null,
              activity: { scope: { environmentId, projectId, threadId }, status: 'live', sequence: 1, actors: [], entries: [], truncated: false } },
          });
          const mount = kind === 'screen.view'
            ? screenViewMount({ contributionId, release: owner, state: standing(scope.threadId) })
            : pluginSearchMount(scope, [owner], feature);
          if (!mount) return 'refused';
          let page;
          const host = createPluginRuntimeHost({
            mount, theme: 'light', locale: 'en',
            handlers: () => ({
              'feature.invoke': (params, signal) => answerFeatureInvoke(feature, params, signal, (params, generation) => {
                const read = { scope: params.scope, operation: params.operation.localId, generation };
                window.serverReads.push(read);
                return window.serverInvoke(params, generation).then(result => {
                  Object.assign(read, { ok: result.ok }, !result.ok && { code: result.code });
                  return result;
                });
              }),
            }),
            onSearchResults: (results, query) => window.searchResults.push({ ...results, query }),
            send: message => page.receive(JSON.stringify(message)),
            onState: state => window.hostStates.push(state),
            onScreenViewReady: () => window.drawn++,
          });
          window.moveView = threadId => host.updateScreenView(standing(threadId));
          window.query = text => host.query(text);
          page = createPluginRuntimeClient(message => host.receive(JSON.stringify(message)));
          // As the runtime page's entry renders a mount: inside its translations and tooltips.
          // The runtime page's own root, as plugin-runtime.html declares it.
          const shell = document.createElement('div');
          shell.id = 't3-plugin-runtime';
          shell.className = 'flex min-h-dvh flex-col bg-background text-foreground';
          document.getElementById('root').hidden = true;
          document.body.append(shell);
          page.onMount(message => void whenLocaleReady().then(() => createRoot(shell).render(
            createElement(I18nProvider, null, createElement(SharedTooltipProvider, null,
              createElement(PluginRuntimeSurface, { bridge: page, mount: message.mount, registry, locale: message.locale }))))));
          page.post({ _tag: 'ready' });
          return 'mounted';
        };
      `);
      const { pluginQueryImports } = await import(pathToFileURL(join(web, 'rsbuild/assets.ts')).href);
      return {
        source: { preEntry: [entry], tsconfigPath: join(web, 'tsconfig.json') },
        plugins: [pluginQueryImports(), require('@rsbuild/plugin-react').pluginReact(),
          require('@rsbuild/plugin-tailwindcss').pluginTailwindcss()],
      };
    },
  });
  const errors: string[] = [];
  const logged: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') logged.push(message.text().slice(0, 600)); });
  /** Runs `check` against a mount of `kind` while the server answers every bridged read. */
  const mounted = (kind: Kind, scope: Scope, contributionId: string | undefined, check: () => Promise<void>) =>
    host.run(Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      const execute = Effect.runPromiseWith(yield* Effect.context());
      assert.equal(runtime.catalog[0]?.available, true, 'TraceDecay failed to activate');
      let requests = 0;
      yield* Effect.promise(() => page.exposeFunction('serverInvoke', (params: {
        identity: object; operation: { localId: string; version: string }; input: unknown; scope: Scope; deadlineMs?: number;
      }, generation: string) => execute(runtime.invoke({
        ...params.identity, generation, operationId: params.operation.localId, operationVersion: params.operation.version,
        requestId: 'phone-' + ++requests, scope: params.scope, input: params.input, deadlineMs: params.deadlineMs ?? 30000,
      }, host.principal).pipe(
        Effect.map(({ value }) => ({ ok: true as const, value })),
        Effect.catch((error: { code?: string; retryable?: boolean }) =>
          Effect.succeed({ ok: false as const, code: error.code ?? 'unavailable', retryable: !!error.retryable })),
      ))));
      const feature = {
        owner: { environmentId: scope.environmentId, projectId: scope.projectId, threadId: scope.threadId ?? null },
        config: { environment: { environmentId: host.environmentId }, featurePlugins: runtime.catalog },
        canRead: true, canReadFiles: true, canOperate: false,
      };
      yield* Effect.promise(async () => {
        assert.equal(await page.evaluate(input => window.mountRuntime(input),
          { kind, release: built, scope, feature, ...(contributionId && { contributionId }) } as never), 'mounted');
        await page.waitForFunction(() => window.hostStates.some(({ status }) => status !== 'loading'), null, { timeout: 30000 })
          .catch(() => {});
        const states = await page.evaluate(() => window.hostStates);
        assert.ok(states.some(({ status }) => status === 'mounted'), `the runtime page rendered ${kind}: ${JSON.stringify({ states, errors, logged }).slice(0, 4000)}`);
        await check();
        // The world keeps reading while it shows. Judge every read the server has answered.
        const reads = (await page.evaluate(() => window.serverReads)).filter(read => read.ok !== undefined);
        assert.ok(reads.length > 0, 'the server answered the mount’s reads');
        for (const read of reads) assert.deepEqual([read.generation, read.ok], [runtime.catalog[0]!.generation, true], JSON.stringify(read));
      });
    }));
  return { page, scope, errors, mounted };
}

test.skipIf(!runtimeHost)('the world opens on a phone, says when it is drawn, and stays mounted when T3 takes its thread away', async t => {
  const { page, scope, errors, mounted } = await phone(t);
  await mounted('screen.view', scope, `${identity.pluginId}/bramblewick`, async () => {
    await page.locator('.td-squad').waitFor().catch(async error => {
      throw new Error(JSON.stringify(await page.evaluate(() => {
        const chain: string[] = [];
        for (let node = document.querySelector('.td-squad'); node; node = node.parentElement) {
          const box = node.getBoundingClientRect(), style = getComputedStyle(node);
          chain.push(`${node.tagName}.${node.className} ${box.width}x${box.height} ${style.display} ${style.visibility} ${style.flex}`);
        }
        const rules = [...document.styleSheets].flatMap(sheet => { try { return [...sheet.cssRules].flatMap(function all(rule: any): string[] { return rule.cssRules?.length ? [...rule.cssRules].flatMap(all) : [rule.cssText]; }); } catch { return []; } });
        chain.push('RULES ' + rules.length + ' ' + rules.filter(rule => /dvh/.test(rule)).join(' | ').slice(0, 800));
        return chain;
      })), { cause: error });
    });
    await page.waitForFunction(() => window.serverReads.some(read => read.operation === 'squad' && read.ok));
    const world = await page.locator('.td-project-world').boundingBox();
    assert.ok(world && world.width >= 380, `the world fills the phone's width: ${JSON.stringify(world)}`);
    const tools = page.locator('details.td-world-tools');
    await tools.locator(':scope > summary').tap();
    await tools.getByText('Code impact and decisions', { exact: true }).waitFor({ timeout: 10000 }).catch(async error => {
      // Say where the tap went and what the drawer did, not only that its tools stayed hidden.
      const seen = await tools.evaluate(drawer => {
        const box = (element: Element | null) => element && JSON.stringify(element.getBoundingClientRect());
        const summary = drawer.querySelector(':scope > summary')!.getBoundingClientRect();
        const hit = document.elementFromPoint(summary.x + summary.width / 2, summary.y + summary.height / 2);
        return { open: (drawer as HTMLDetailsElement).open, summary: box(drawer.querySelector(':scope > summary')),
          content: box(drawer.querySelector('.td-world-tools-content')), hit: hit && (hit.className || hit.tagName),
          world: box(drawer.closest('.td-project-world')), viewport: [innerWidth, innerHeight] };
      });
      throw new Error(`The Tools drawer did not show its tools: ${JSON.stringify(seen)}`, { cause: error });
    });
    // T3 shows its native list until the page says that the world has a picture.
    await page.waitForFunction(() => window.drawn > 0, null, { timeout: 60000 });
    await page.evaluate(() => { document.querySelector('.td-project-world canvas')!.setAttribute('data-kept', 'yes'); });
    const reads = await page.evaluate(() => window.serverReads.length);
    assert.equal(await page.evaluate(() => window.moveView(undefined)), true);
    await tools.waitFor({ state: 'detached' });
    await page.waitForFunction(count => window.serverReads.slice(count).some(read => read.operation === 'squad' && read.ok), reads);
    assert.equal(await page.locator('.td-project-world canvas[data-kept]').count(), 1, 'the same canvas');
    assert.equal(await page.locator('canvas').count(), 1);
    assert.equal(await page.evaluate(() => window.drawn), 1, 'the page says so once');
  });
  assert.deepEqual(errors, []);
}, 120000);

test.skipIf(!runtimeHost)('decision search answers a phone’s query and opens only the world', async t => {
  const { page, scope, errors, mounted } = await phone(t);
  await mounted('search.source', scope, undefined, async () => {
    await page.evaluate(() => window.query('greet'));
    await page.waitForFunction(() => window.searchResults.some(({ done }) => done), null, { timeout: 30000 });
    const answers = await page.evaluate(() => window.searchResults);
    assert.ok(answers.every(({ sourceId, query }) => sourceId === `tracedecay/workspace/decision-search` && query === 'greet'),
      JSON.stringify(answers));
    for (const { results } of answers)
      for (const { pageId } of results) assert.equal(pageId, `${identity.pluginId}/bramblewick`);
  });
  assert.deepEqual(errors, []);
}, 120000);
