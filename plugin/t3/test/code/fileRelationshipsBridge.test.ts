import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { identity } from '../../src/schema.ts';
import { hostCode, symbol } from '../hostCodeFixture.mjs';
import { openPanel } from '../openPanel.mjs';

type Scope = { environmentId: string; projectId: string; threadId: string };
type Read = { scope: Scope; operation: string; generation: string; started: number; ended?: number; ok?: boolean };
type Feature = Record<string, unknown> & { owner: Scope; canRead: boolean };
declare const window: Window & {
  mountFileActions: (input: {
    release: unknown; config: unknown; scope: Scope; file: unknown; session: unknown; contributionId: string;
  }) => Promise<string>;
  feature: Feature;
  serverReads: Read[];
  hostStates: { status: string; reason?: string }[];
  serverInvoke: (params: unknown, generation: string) => Promise<unknown>;
};

const contributionId = `${identity.pluginId}/file-relationships`;

// A phone opens a file's actions in T3's plugin runtime page. Everything here is T3's production code
// for that path except the WebView between host and page: the composed registry and the runtime surface
// on the page, the file-actions mount and handlers on the host, and the server's feature runtime, which
// queues each plugin's reads to its one project worker. The worker reads the checkout with the native
// engine. Only a T3 with the mobile plugin runtime has these. The normal pin does not, so CI runs this
// file in its runtime-candidate job, pinned to T3_RUNTIME_SHA.
const runtimeHost = !!process.env.T3_ROOT &&
  existsSync(join(process.env.T3_ROOT, 'packages/client-runtime/src/pluginRuntime/filePreviewActions.ts'));
test.skipIf(!runtimeHost)('a phone’s file actions read through T3’s runtime mount and worker queue, and a revoked grant clears them', async t => {
  const { host, scope, workspaceRoot } = await hostCode(t);
  const text = await readFile(join(workspaceRoot, symbol.filePath), 'utf8');
  const release = JSON.parse(await readFile(resolve(import.meta.dirname, '../../dist/release.json'), 'utf8'));
  const page = await openPanel(t, {
    configureHost: async ({ web, root, require }) => {
      const entry = join(root, 'fileActions.mjs');
      const runtime = (name: string) => JSON.stringify('@t3tools/client-runtime/pluginRuntime/' + name);
      await writeFile(entry, `
        import ${JSON.stringify(join(web, 'src/i18n/initializeI18n.ts'))};
        import { I18nProvider } from ${JSON.stringify(join(web, 'src/i18n/I18nProvider.tsx'))};
        import { startI18n, whenLocaleReady } from ${JSON.stringify(join(web, 'src/i18n/runtime.ts'))};
        import { SharedTooltipProvider } from ${JSON.stringify(join(web, 'src/components/ui/shared-tooltip.tsx'))};
        import { createElement } from 'react';
        import { createRoot } from 'react-dom/client';
        import { createPluginRuntimeClient } from ${runtime('client')};
        import { createPluginRuntimeHost } from ${runtime('host')};
        import { decodePluginRuntimeInbound, PluginRuntimeInbound } from ${runtime('protocol')};
        import { ServerFeaturePlugin } from '@t3tools/contracts/plugins';
        import * as Schema from 'effect/Schema';
        import { filePreviewActionsHandlers, filePreviewActionsScreen } from ${runtime('filePreviewActions')};
        import { loadHostRemote } from ${JSON.stringify(join(web, 'src/federation/host.ts'))};
        import { initializeFederatedFeaturePlugins } from ${JSON.stringify(join(web, 'src/federation/featurePlugins.ts'))};
        import { getUiComposition } from ${JSON.stringify(join(web, 'src/federation/uiComposition.ts'))};
        import { PluginRuntimeSurface } from ${JSON.stringify(join(web, 'src/pluginRuntime/PluginRuntimeSurface.tsx'))};
        startI18n();
        window.mountFileActions = async ({ release, config, scope, file, session, contributionId }) => {
          // Parallel reads can start in the same millisecond. Record dispatch and completion order.
          let eventOrder = 0;
          window.serverReads = [];
          window.hostStates = [];
          // Composed as the runtime page composes the installed selection.
          await initializeFederatedFeaturePlugins(undefined, { format: 1, plugins: [{ enabled: true, release }] },
            () => loadHostRemote({ entry: '/remote/mf-manifest.json', expose: './ui' }));
          const registry = getUiComposition();
          // The catalog as the server's config sends it, encoded with the candidate's own schema.
          config = { ...config, featurePlugins: config.featurePlugins.map(Schema.encodeUnknownSync(ServerFeaturePlugin)) };
          const screen = filePreviewActionsScreen({ view: 'file.preview.actions', config, scope, session, initialLine: null,
            contribution: { id: contributionId, pluginId: release.pluginId, releaseId: release.releaseId },
            read: { status: 'read', file } });
          if (screen.status !== 'mounted') return screen.status;
          window.feature = screen.mount.feature;
          let page;
          const host = createPluginRuntimeHost({
            mount: screen.mount, theme: 'light', locale: 'en',
            // The host reads its grant per request, as a client does after a session change.
            handlers: () => filePreviewActionsHandlers({
              feature: () => window.feature,
              invoke: (params, generation) => {
                const read = { scope: params.scope, operation: params.operation.localId, generation, started: ++eventOrder };
                window.serverReads.push(read);
                return window.serverInvoke(params, generation).then(result => {
                  Object.assign(read, { ended: ++eventOrder, ok: result.ok });
                  return result;
                });
              },
            }),
            send: message => {
              const raw = JSON.stringify(message);
              // The page drops a message it cannot decode. Keep that visible.
              if (decodePluginRuntimeInbound(raw) === null) {
                const issue = Schema.decodeUnknownExit(PluginRuntimeInbound, { onExcessProperty: 'error' })(message);
                window.hostStates.push({ status: 'undecodable', reason: message._tag + ': ' + String(issue).slice(0, 1500) });
              }
              page.receive(raw);
            },
            onState: state => window.hostStates.push(state),
          });
          page = createPluginRuntimeClient(message => host.receive(JSON.stringify(message)));
          // As the runtime page's entry does: wait for the mount, then render the surface it names.
          // As the runtime page's entry renders a mount: inside its translations and tooltips.
          page.onMount(message => void whenLocaleReady().then(() => createRoot(document.getElementById('root')).render(
            createElement(I18nProvider, null, createElement(SharedTooltipProvider, null,
              createElement(PluginRuntimeSurface, { bridge: page, mount: message.mount, registry, locale: message.locale }))))));
          page.post({ _tag: 'ready' });
          return screen.status;
        };
      `);
      // The runtime page is part of T3's web app: build it with the app's paths, asset imports and React transform.
      const { pluginQueryImports } = await import(pathToFileURL(join(web, 'rsbuild/assets.ts')).href);
      return {
        source: { preEntry: [entry], tsconfigPath: join(web, 'tsconfig.json') },
        plugins: [pluginQueryImports(), require('@rsbuild/plugin-react').pluginReact()],
      };
    },
  });
  const errors: string[] = [];
  const logged: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') logged.push(message.text()); });

  await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const execute = Effect.runPromiseWith(yield* Effect.context());
    const [plugin] = runtime.catalog;
    assert.equal(plugin?.available, true, 'TraceDecay failed to activate');
    let requests = 0;
    // The server's own entry for a bridged read: the page's wire input, its generation and the session.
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
    yield* Effect.promise(async () => {
      const status = await page.evaluate(input => window.mountFileActions(input), {
        release, scope, contributionId,
        config: { environment: { environmentId: host.environmentId }, featurePlugins: runtime.catalog },
        session: { authenticated: true, scopes: host.principal.scopes },
        file: { relativePath: symbol.filePath, contents: text, byteLength: Buffer.byteLength(text), truncated: false },
      } as never);
      assert.equal(status, 'mounted');
      // The page reports whether it rendered the view. Say what it reported, not only that nothing appeared.
      await page.waitForFunction(() => window.hostStates.some(({ status }) => status !== 'loading'), null, { timeout: 30000 })
        .catch(() => {});
      const reported = await page.evaluate(() => ({ states: window.hostStates, view: document.body.innerText.slice(0, 2000) }));
      assert.ok(reported.states.some(({ status }) => status === 'mounted'),
        `the runtime page rendered the view: ${JSON.stringify({ ...reported, errors, logged }).slice(0, 4000)}`);
      const toggle = page.getByText('Callers and tests', { exact: true });
      const entries = page.locator('section li');
      const show = async () => {
        await toggle.click();
        await page.getByRole('combobox', { name: 'Symbol' }).selectOption({ label: `greet · ${symbol.filePath}:1` });
        await page.getByText('Tests that may reach this symbol').waitFor().catch(async error => {
          const seen = await page.evaluate(() => ({ reads: window.serverReads, states: window.hostStates, view: document.body.innerText }));
          throw new Error(`No relationships reached the phone's page: ${JSON.stringify(seen).slice(0, 4000)}`, { cause: error });
        });
        assert.deepEqual(await entries.allTextContents(), ['caller src/use.ts:2', 'reaches src/reach.test.ts:2']);
      };
      await show();
      const reads = await page.evaluate(() => window.serverReads);
      assert.ok(reads.length >= 4, `the outline, callers, tests and freshness reached the server: ${reads.length}`);
      for (const { scope: owner, operation, generation, ok } of reads) {
        assert.deepEqual(owner, scope);
        assert.deepEqual([operation, generation, ok], ['code-query', plugin.generation, true]);
      }
      // The view asks for callers and tests together. The server queues them to the one worker, and both answer.
      const overlapped = reads.some((a, i) => reads.some((b, j) => i !== j && a.started < b.started && b.started < a.ended!));
      assert.ok(overlapped, `two reads were in flight at once: ${JSON.stringify(reads)}`);

      for (const [change, notice] of [
        [{ canRead: false }, 'T3 declined this read.'],
        [{ owner: { ...scope, threadId: 'other' } }, 'File relationships are unavailable for this checkout right now.'],
      ] as const) {
        const before = await page.evaluate(() => window.serverReads.length);
        const granted = await page.evaluate(() => window.feature);
        await page.evaluate(change => {
          window.feature = { ...window.feature, ...change };
          window.dispatchEvent(new Event('focus'));
        }, change);
        await page.getByText(notice, { exact: false }).waitFor();
        assert.equal(await entries.count(), 0, `${notice} cleared the earlier relationships`);
        assert.equal(await page.getByText('Tests that may reach this symbol').count(), 0);
        assert.equal(await page.evaluate(() => window.serverReads.length), before, 'the refused read never reached the server');
        await page.evaluate(granted => { window.feature = granted; }, granted);
        await toggle.click();
        await show();
      }
    });
  }));
  assert.deepEqual(errors, []);
}, 120000);
