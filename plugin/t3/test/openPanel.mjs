/** @import { BrowserContextOptions, Page } from '@playwright/test' */
/** @import { TestContext } from '@rstest/core' */
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

// Build browser fixtures next to the host entry. Bare imports must use the host's
// React and feature client contexts, even if the plugin was built with another SDK.
export async function hostFixture(root, name) {
  const target = join(root, name);
  await copyFile(join(import.meta.dirname, name), target);
  await copyFile(join(import.meta.dirname, 'hostSurface.mjs'), join(root, 'hostSurface.mjs'));
  return target;
}

/** The file a request names inside a served directory, or undefined if it names anything else.
 * The directory may be unnormalized: macOS ends TMPDIR with a slash, so mktemp paths can hold `//`.
 * @param {string} directory
 * @param {string} path
 */
export function servedFile(directory, path) {
  const root = resolve(directory);
  const file = resolve(root, path);
  return file.startsWith(root + sep) ? file : undefined;
}

/** Utility panels stay closed until the user chooses Tools.
 * @param {Page} page
 */
export async function openTools(page) {
  await page.locator('.td-squad').waitFor({ state: 'visible' });
  const drawer = page.locator('details.td-world-tools');
  await drawer.waitFor({ state: 'visible' });
  assert.equal(await drawer.evaluate(element => element.open), false, 'Tools starts collapsed');
  await drawer.locator(':scope > summary').click();
  assert.equal(await drawer.evaluate(element => element.open), true, 'the Tools disclosure opens its panels');
  return drawer;
}

/**
 * @param {TestContext} t
 * @param {{ remote?: string, pageOptions?: BrowserContextOptions, presence?: boolean, presenceOnly?: boolean,
 *   configureHost?: (context: { web: string, require: NodeJS.Require, root: string }) => unknown,
 *   share?: (serve: (page: Page) => Promise<unknown>) => void }} options
 * @returns {Promise<Page>}
 */
export async function openPanel(t, {
  remote = process.env.TRACEDECAY_WEB_DIST ?? resolve(import.meta.dirname, '../dist/web'),
  pageOptions, configureHost, presence = false, presenceOnly = false, share,
} = {}) {
  const web = resolve(process.env.T3_ROOT, 'apps/web');
  const require = createRequire(join(web, 'package.json'));
  const { createRsbuild } = await import(pathToFileURL(require.resolve('@rsbuild/core')));
  const { chromium } = require('playwright');
  const root = await mkdtemp(join(tmpdir(), 'td-curation-web-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  await symlink(join(web, 'node_modules'), join(root, 'node_modules'), 'dir');
  const presenceImports = presence ? `
    import { useOperatorPresenceSnapshot } from ${JSON.stringify(join(web, 'src/components/plugins/useOperatorPresence.ts'))};
    import { HiddenThreadContext } from ${JSON.stringify(join(web, 'src/components/chat/backgroundThread.ts'))};
    import { scopedThreadKey, scopeThreadRef } from '@t3tools/client-runtime/environment';
  ` : '';
  const presenceMounts = presence ? `
    window.addPresenceColumn = (scope) => {
      const column = document.createElement('section');
      column.dataset.chatColumn = '';
      column.dataset.chatThreadKey = scopedThreadKey(scopeThreadRef(scope.environmentId, scope.threadId));
      column.dataset.chatProjectId = scope.projectId;
      column.innerHTML = '<form data-chat-composer-form><input data-testid="composer-editor" aria-label="' + scope.projectId + '"></form>';
      document.body.prepend(column);
    };
    function Instrumented({ World, props, generation }) {
      const { environmentId, threadId, projectId } = props.scope;
      const signals = useOperatorPresenceSnapshot(window, scopeThreadRef(environmentId, threadId), projectId, generation);
      return createElement(World, {
        ...props,
        operatorPresence: signals.value,
        ${presenceOnly ? '' : 'operatorActivity: signals.activity,'}
      });
    }
    window.mountPresence = async (client, panels, generation, hidden) => {
      const World = await loadWorld();
      return renderPanel(createElement(FeatureClientProvider, { client },
        createElement(HiddenThreadContext.Provider, { value: hidden },
          // T3 ends a scene when the connection changes, and starts another.
          ...panels.map(({ connection = 0, ...props }) => createElement(Instrumented, {
            key: JSON.stringify([props.scope, connection]), World, props, generation,
          })))));
    };
  ` : '';
  const entry = join(root, 'host.mjs');
  await hostFixture(root, 'hostSurface.mjs');
  await writeFile(entry, `
    import { createTestFederationHost } from ${JSON.stringify(join(web, 'test/federationHost.ts'))};
    import { loadHostRemote } from ${JSON.stringify(join(web, 'src/federation/host.ts'))};
    import { FeatureClientProvider } from '@t3tools/plugin-api/feature-client';
    import { createElement } from 'react';
    import { createPanelRenderer, worldOf } from './hostSurface.mjs';
    ${presenceImports}
    const bounds = document.createElement('style');
    bounds.textContent = 'html, body { height: 100%; margin: 0; } body { display: flex; flex-direction: column; } #root { display: flex; flex: 1; min-width: 0; min-height: 0; } #root[hidden] { display: none; }';
    document.head.append(bounds);
    createTestFederationHost();
    const { render: renderPanel } = createPanelRenderer(document.getElementById('root'));
    ${presenceMounts}
    let loaded;
    const loadWorld = async () => loaded ??= worldOf((await loadHostRemote({ entry: '/remote/mf-manifest.json', expose: './ui' })).uiPlugin);
    /** Shows the world in this state. The next call changes the state of the same mount. */
    window.mount = async (client, state) =>
      renderPanel(createElement(FeatureClientProvider, { client }, createElement(await loadWorld(), state)));
    /** Mounts the one contribution of this kind that the remote exports. */
    window.mountContribution = async (client, props, kind) => {
      const { uiPlugin } = await loadHostRemote({ entry: '/remote/mf-manifest.json', expose: './ui' });
      const { Component } = uiPlugin.contributions.find(item => item.kind === kind);
      return renderPanel(createElement(FeatureClientProvider, { client }, createElement(Component, props)));
    };
    window.unmount = () => renderPanel(null);
  `);
  const host = join(root, 'host');
  const config = await configureHost?.({ web, require, root });
  const builder = await createRsbuild({
    cwd: root,
    rsbuildConfig: {
      // Rstest sets NODE_ENV=test. The browser bundle needs React's production branches resolved at build time.
      mode: 'production',
      ...config,
      ...(presence ? { resolve: { ...config?.resolve, alias: { ...config?.resolve?.alias, '~': join(web, 'src') } } } : {}),
      source: { ...config?.source, entry: { host: entry } },
      output: { ...config?.output, assetPrefix: '/', distPath: { root: host } },
    },
  });
  await builder.build();
  const expected = process.env.TRACEDECAY_TEST_WEBGL;
  if (expected) assert.ok(['nvidia', 'metal', 'software'].includes(expected), 'expected nvidia, metal or software');
  const args = expected === 'nvidia'
    ? ['--enable-gpu', '--use-angle=vulkan', '--enable-features=Vulkan', '--disable-vulkan-surface']
    : [...expected === 'software' ? ['--use-angle=swiftshader'] : ['--enable-gpu'], '--enable-unsafe-swiftshader'];
  const browser = await chromium.launch({ headless: true, args });
  t.onTestFinished(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 460, height: 840 }, ...pageOptions });
  // A narrow walk keeps what is not needed at every step in a menu, and remembers when someone opens it.
  // These tests drive every control, so they walk as that person does, past their first visit and its one line.
  // installedLook.test.ts walks as a newcomer, with the menu shut.
  await page.addInitScript(() => {
    localStorage.setItem('tracedecay.walk.menu', 'open');
    localStorage.setItem('tracedecay.world.welcomed', '1');
  });
  if (expected) {
    const renderer = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      const info = gl?.getExtension('WEBGL_debug_renderer_info');
      return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : 'WebGL 2 renderer unavailable';
    });
    console.log(renderer);
    assert.match(renderer, { nvidia: /NVIDIA/i, metal: /Metal/i, software: /SwiftShader/i }[expected]);
  }
  // Several browser tests share the machine.
  page.setDefaultTimeout(20_000);
  const origin = 'http://127.0.0.1:41273';
  const serve = page => page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || url.pathname.startsWith('/.well-known/')) return route.abort();
    const isRemote = url.pathname.startsWith('/remote/');
    const file = servedFile(isRemote ? remote : host, url.pathname.slice(isRemote ? 8 : 1));
    return file ? route.fulfill({ path: file }) : route.abort();
  });
  await serve(page);
  share?.(serve);
  const startupErrors = [];
  const recordError = error => startupErrors.push(error.message);
  page.on('pageerror', recordError);
  await page.goto(origin + '/host.html');
  page.off('pageerror', recordError);
  assert.deepEqual(startupErrors, [], 'Panel host failed during startup');
  return page;
}
