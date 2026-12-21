import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { hostCode, installedHostCode, symbol } from './hostCodeFixture.mjs';
import { openPanel } from './openPanel.mjs';

test('emitted PR Lens uses changed lines only for matching TraceDecay workspace bytes', {
  skip: (!process.env.T3_ROOT || !process.env.T3_PR_LENS_DIST) && 'Requires an emitted T3 PR Lens v2 remote.',
  timeout: 60000,
}, async t => {
  const fixture = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE ? installedHostCode : hostCode;
  const { host, query, edit, git, workspaceRoot, head, scope } = await fixture(t);
  const text = await readFile(join(workspaceRoot, symbol.filePath), 'utf8');
  assert.equal(git(workspaceRoot, 'hash-object', '--no-filters', symbol.filePath),
    git(workspaceRoot, 'rev-parse', head + ':' + symbol.filePath));
  const digest = value => createHash('sha256').update(value).digest('hex');
  const page = await openPanel(t, { remote: process.env.T3_PR_LENS_DIST });
  const calls = [];
  await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const execute = Effect.runPromiseWith(yield* Effect.context());
    const plugin = runtime.catalog.find(row => row.pluginId === 'tracedecay/workspace');
    assert.ok(plugin.available);
    const { pluginId, releaseId, hostApiVersion } = plugin;
    const identity = { pluginId, releaseId, hostApiVersion };
    const declaration = plugin.operations.find(row => row.localId === 'code-query');
    assert.equal(declaration.access, 'read');
    yield* Effect.promise(async () => {
      await page.exposeFunction('readWorkspace', async input => {
        if (input.operation === 'affected') {
          assert.equal(input.filePath, symbol.filePath);
          assert.deepEqual(input.lineRanges, [{ start: 2, end: 2 }]);
        }
        const result = await execute(query(input, { scope, generation: plugin.generation }));
        calls.push(result);
        return { ok: true, value: result };
      });
      await page.evaluate(async ({ text, scope, head, path, operation }) => {
        const read = async (input, signal) => {
          const cancelled = { ok: false, code: 'cancelled' };
          if (signal.aborted) return cancelled;
          const result = await window.readWorkspace(input);
          return signal.aborted ? cancelled : result;
        };
        await window.mount({}, {
          url: 'https://github.com/example/fixture/pull/7', environmentId: scope.environmentId,
          headOid: head, commitOid: null, headChecks: null, locale: 'en', hasMoreFiles: false,
          reviewThreadsTruncated: false, featureContext: { scope, operations: [{ ...operation, read }] },
          files: [{ path, additions: 1, deletions: 0, viewed: null, unresolvedThreads: 0,
            changedRanges: [{ side: 'right', startLine: 2, endLine: 2 }] }],
          readRevisionFile: async file => file === path
            ? { status: 'ok', revision: head, text } : { status: 'unavailable' },
          revealLocation: async (path, position, options) => {
            window.revealed = { path, position, options };
            return { status: 'accepted' };
          },
          onRevealFile: () => {},
        }, 'pull-request.code-view');
      }, { text, scope, head, path: symbol.filePath, operation: { ...identity, ...declaration } });
      await page.getByText('Partial static index').waitFor();
      await page.getByRole('button', { name: 'Changed symbols' }).waitFor();
      const affected = calls.find(result => result.operation === 'affected');
      assert.equal(affected.checkoutPath, workspaceRoot);
      assert.equal(affected.index.indexedCommit, head);
      assert.equal(affected.index.headCommit, head);
      assert.deepEqual(affected.sourceDigests.find(row => row.path === symbol.filePath),
        { path: symbol.filePath, digest: digest(text), verified: true });
      const group = affected.symbolGroups[0];
      assert.equal(affected.nodes.find(row => row.id === group.symbol).name, 'greet');
      assert.deepEqual(group.tests.map(id => affected.nodes.find(row => row.id === id).name), ['reaches']);
      assert.equal(calls.at(-1).operation, 'freshness');
      const openDiff = page.getByRole('button', { name: 'Open diff' });
      await page.getByRole('main').getByRole('button', { name: /Explore greet in/ }).first().click();
      await page.getByRole('region', { name: 'Code explorer' }).and(page.locator('[aria-busy="false"]')).waitFor();
      await openDiff.click();
      await page.getByText('Opened in the review diff.').waitFor();
      assert.deepEqual(await page.evaluate(() => window.revealed), {
        path: symbol.filePath, position: { side: 'right', line: 1 }, options: { pathSide: 'right' },
      });
      await page.getByRole('button', { name: 'Back to map' }).click();
      assert.equal(await openDiff.evaluate(button => button === document.activeElement), true);
      await page.getByRole('tab', { name: 'Source', exact: true }).click();
      await page.getByText(/Indexed source matches this review/).waitFor();
      await edit('dirty');
      await page.evaluate(() => { window.revealed = null; });
      await openDiff.click();
      await page.getByText(/workspace index changed or is stale/).waitFor();
      assert.equal(calls.at(-1).operation, 'freshness');
      assert.equal(calls.at(-1).index.state, 'stale');
      assert.equal(await page.evaluate(() => window.revealed), null);
      assert.equal(await page.getByLabel('Review source preview').count(), 0);
      calls.length = 0;
      await page.getByRole('button', { name: 'File overview' }).click();
      await page.getByRole('main').getByRole('button', { name: /separate function/ }).waitFor();
      await page.getByRole('button', { name: 'Refresh index' }).click();
      await page.getByRole('main').getByRole('button', { name: /separate function/ }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Changed symbols' }).count(), 0);
      assert.equal(calls.some(result => result.operation === 'affected'), false);
      await page.getByRole('main').getByRole('button', { name: /separate function/ }).click();
      await page.getByRole('region', { name: 'Code explorer' }).and(page.locator('[aria-busy="false"]')).waitFor();
      await openDiff.click();
      await page.getByText(/Its indexed lines could not be verified/).waitFor();
      assert.deepEqual(await page.evaluate(() => window.revealed), {
        path: symbol.filePath, position: undefined, options: { pathSide: 'right' },
      });
      const symbols = calls.find(result => result.operation === 'symbols');
      assert.equal(symbols.index.headCommit, head);
      const dirty = await readFile(join(workspaceRoot, symbol.filePath), 'utf8');
      assert.notEqual(digest(dirty), digest(text));
      assert.deepEqual(symbols.sourceDigests.find(row => row.path === symbol.filePath),
        { path: symbol.filePath, digest: digest(dirty), verified: true });
    });
  }));
});
