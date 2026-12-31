import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from '@rstest/core';
import * as Schema from 'effect/Schema';
import { readCode } from '../../src/codeQueryDefinition.ts';
import { identity } from '../../src/schema.ts';
import { openPanel } from '../openPanel.mjs';
import { data, decodeQuery, fixture, scope } from '../nativeRelationships.ts';

declare const window: Window & {
  mount: (client: unknown, props: unknown, kind: 'view.contribution') => Promise<void>;
  bridgedClient: (context: unknown, mount: unknown) => unknown;
  bridgeContext: Record<string, unknown>;
  bridgeReads: { scope: typeof scope; operation: string; generation: string }[];
  bridgeAnswers: unknown[];
};

// The bridge ships with T3's mobile plugin runtime (ScriptedAlchemy/t3code#1085). CI's pinned host
// predates it, so exempt.txt keeps this file out of CI until the pin moves.
const runtimeBridge = !!process.env.T3_ROOT &&
  existsSync(join(process.env.T3_ROOT, 'packages/client-runtime/src/pluginRuntime/featureBridge.ts'));

// T3's phones open this view in a plugin runtime page. Every read crosses T3's production feature
// bridge: the page's bridged client encodes it with this plugin's schema, the host checks it against
// its current context, and the answer comes back from the native engine encoded as the server sends it.
test.skipIf(!runtimeBridge)('reads through the production runtime bridge, and a refusal there clears what was shown', async t => {
  const { query } = await fixture(t);
  const page = await openPanel(t, {
    configureHost: async ({ web, root }) => {
      const bridge = join(root, 'bridge.mjs');
      await writeFile(bridge, `
        import { createPluginRuntimeClient } from '@t3tools/client-runtime/pluginRuntime/client';
        import { createPluginRuntimeHost } from '@t3tools/client-runtime/pluginRuntime/host';
        import { answerFeatureInvoke } from '@t3tools/client-runtime/pluginRuntime/featureBridge';
        import { createBridgedFeatureClient } from ${JSON.stringify(join(web, 'src/pluginRuntime/bridgedFeatureClient.ts'))};
        window.bridgedClient = (context, mount) => {
          window.bridgeContext = context;
          window.bridgeReads = [];
          window.bridgeAnswers = [];
          let client;
          const host = createPluginRuntimeHost({
            mount: { ...mount, feature: context },
            theme: 'light',
            locale: 'en',
            handlers: () => ({
              'feature.invoke': (params, signal) => answerFeatureInvoke(window.bridgeContext, params, signal,
                async (params, generation) => {
                  window.bridgeReads.push({ scope: params.scope, operation: params.operation.localId, generation });
                  return { ok: true, value: await window.nativeQuery(params.input) };
                }),
            }),
            send: message => {
              window.bridgeAnswers.push(message);
              client.receive(JSON.stringify(message));
            },
            onState: () => {},
          });
          client = createPluginRuntimeClient(message => host.receive(JSON.stringify(message)));
          return createBridgedFeatureClient(client, context);
        };
      `);
      return { source: { preEntry: [bridge] } };
    },
  });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  // The wire carries encoded values both ways, as T3's server does. T3's worker answers one read at a
  // time, so the view's concurrent callers and tests reads wait their turn here as they do there.
  let turn: Promise<unknown> = Promise.resolve();
  await page.exposeFunction('nativeQuery', (input: unknown) => {
    const read = turn.then(async () => Schema.encodeSync(readCode.output)(await query(decodeQuery(input))));
    turn = read.catch(() => {});
    return read;
  });
  const context = {
    owner: scope,
    config: {
      environment: { environmentId: scope.environmentId },
      featurePlugins: [{
        ...identity, available: true, generation: 'g1',
        operations: [{ localId: readCode.localId, version: readCode.version, scope: readCode.scope, access: readCode.access }],
      }],
    },
    canRead: true,
    canReadFiles: true,
    canOperate: false,
  };
  await page.evaluate(async ({ context, scope, data }) => {
    const mount = {
      surface: 'view', view: 'file.preview.actions', scope, data,
      selection: { contributionId: 'tracedecay/workspace/file-relationships', pluginId: context.config.featurePlugins[0]!.pluginId,
        releaseId: context.config.featurePlugins[0]!.releaseId },
    };
    await window.mount(window.bridgedClient(context, mount) as never, { scope, data }, 'view.contribution');
  }, { context, scope, data });
  const toggle = page.getByText('Callers and tests', { exact: true });
  const entries = page.locator('section li');
  const showRelationships = async () => {
    await toggle.click();
    await page.getByRole('combobox', { name: 'Symbol' }).selectOption({ label: 'load · lib.ts:1' });
    await page.getByText('Tests that may reach this symbol').waitFor().catch(async error => {
      // Say what the host answered and what the view shows, not only that the list never came.
      const seen = await page.evaluate(() => ({ answers: window.bridgeAnswers, view: document.body.innerText }));
      throw new Error(`No relationships came through the bridge: ${JSON.stringify(seen).slice(0, 4000)}`, { cause: error });
    });
    assert.deepEqual(await entries.allTextContents(), ['run lib.ts:2', 'works lib.test.ts:2']);
  };
  await showRelationships();
  const reads = await page.evaluate(() => window.bridgeReads);
  assert.ok(reads.length >= 4, `the outline, callers, tests and freshness crossed the bridge: ${reads.length}`);
  for (const read of reads) assert.deepEqual(read, { scope, operation: 'code-query', generation: 'g1' });

  // The host's grant changes while the relationships are shown. The next freshness check is refused
  // by the host itself, and nothing read earlier stays on screen.
  for (const [change, notice] of [
    [{ canRead: false }, 'T3 declined this read.'],
    [{ owner: { ...scope, threadId: 'other' } }, 'File relationships are unavailable for this checkout right now.'],
  ] as const) {
    const before = await page.evaluate(() => window.bridgeReads.length);
    await page.evaluate(change => {
      window.bridgeContext = { ...window.bridgeContext, ...change };
      window.dispatchEvent(new Event('focus'));
    }, change);
    await page.getByText(notice, { exact: false }).waitFor();
    assert.equal(await entries.count(), 0, `${notice} cleared the earlier relationships`);
    assert.equal(await page.getByText('Tests that may reach this symbol').count(), 0);
    assert.equal(await page.evaluate(() => window.bridgeReads.length), before, 'the refused read never reached the engine');
    // Restored, the same client reads again from the start.
    await page.evaluate(context => { window.bridgeContext = context; }, context);
    await toggle.click();
    await showRelationships();
  }
  assert.deepEqual(errors, []);
}, 60000);
