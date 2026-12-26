import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import type { Page } from '@playwright/test';
import { decisionResultKey } from '../../src/decisionSearchSource.ts';
import { openPanel } from '../openPanel.mjs';

type Operation = { localId: string };
type InvokeOptions = { scope: { threadId: string }; signal: AbortSignal };
type Input = { path: string; revision: number; limit: number };
type Citation = { path: string; revision: number; threadId: string; digest: string; worktree: string; note: string };
type Scope = { environmentId: string; projectId: string; threadId: string };
// Types for the page globals the browser callbacks use.
declare const window: Window & {
  requests: { threadId: string; operation: string; input: Input }[];
  selectHit(threadId?: string): Promise<void>;
  mount(client: unknown, props: unknown, kind: string): Promise<void>;
  reads: { operation: string; input: Input; scope: Scope }[];
  opened: unknown[];
  hit: Citation | null;
  hold?: boolean;
  signal: AbortSignal;
  finish(): void;
  show(threadId: string): Promise<void>;
  refusal: string;
};

test.skipIf(!process.env.T3_ROOT)('the project page reopens a decision only in the selected thread and revision',
  { timeout: 90000 }, async t => {
    const page: Page = await openPanel(t);
    const key = decisionResultKey('src/account.ts', 9);
    await page.evaluate(async resultKey => {
      const client = {
        invoke: async (_: unknown, operation: Operation, input: Input, options: InvokeOptions) => {
          const { threadId } = options.scope;
          window.requests.push({ threadId, operation: operation.localId, input });
          if (threadId === 'denied') return { ok: false, code: 'forbidden', retryable: false };
          return { ok: true, value: { state: 'ready', decisions: [{
            path: 'src/account.ts', revision: threadId === 'first' ? 9 : 10,
            note: threadId === 'first' ? 'Check invoice totals.' : 'Different revision.',
          }] } };
        },
      };
      window.requests = [];
      window.selectHit = threadId => window.mount(client, {
        scope: { environmentId: 'env', projectId: 'project', threadId }, resultKey,
      }, 'navigation.page');
      await window.selectHit('first');
    }, key);
    await page.getByText('Check invoice totals.').waitFor();
    for (const id of ['other', 'denied']) {
      await page.evaluate(id => window.selectHit(id), id);
      await page.getByText(/decision is unavailable/).waitFor();
      assert.doesNotMatch(await page.locator('body').innerText(), /Check invoice totals|Different revision/);
    }
    await page.evaluate(() => window.selectHit());
    await page.getByText(/Open this decision from a thread/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.requests), ['first', 'other', 'denied'].map(threadId => ({
      threadId, operation: 'decision-search', input: { path: 'src/account.ts', revision: 9, limit: 1 },
    })));
  });

test.skipIf(!process.env.T3_ROOT)('search opens only the current citation in the selected checkout and withdraws a retracted result',
  { timeout: 90000 }, async t => {
    const page: Page = await openPanel(t);
    const scope = { environmentId: 'env', projectId: 'project', threadId: 'reader' };
    const citation = { path: 'src/account.ts', revision: 9, threadId: 'author',
      digest: 'a'.repeat(64), worktree: 'b'.repeat(64), note: 'Check invoice totals.' };
    const key = decisionResultKey(citation.path, citation.revision);
    await page.evaluate(async ({ scope, citation, key }) => {
      window.reads = [];
      window.opened = [];
      window.hit = citation;
      const client = {
        async invoke(_: unknown, operation: Operation, input: Input, options: InvokeOptions & { scope: Scope }) {
          window.reads.push({ operation: operation.localId, input, scope: options.scope });
          if (window.hold) {
            window.hold = false;
            window.signal = options.signal;
            await new Promise<void>(resolve => { window.finish = resolve; });
          }
          return { ok: true, value: { state: 'ready', decisions: window.hit ? [window.hit] : [] } };
        },
      };
      window.show = threadId => window.mount(client, {
        scope: { ...scope, threadId }, resultKey: key,
        actions: { async openSource(location: unknown) {
          window.opened.push(location);
          return { status: 'refused', reason: window.refusal };
        } },
      }, 'navigation.page');
      window.refusal = 'source-changed';
      await window.show(scope.threadId);
    }, { scope, citation, key });

    const open = page.getByRole('button', { name: 'Open cited file' });
    await open.waitFor();
    assert.deepEqual(await page.evaluate(() => window.opened), []);
    await open.click();
    await page.getByText(/no longer matches this citation/).waitFor();
    const exact = { kind: 'workspace', ...scope, path: citation.path,
      checkoutDigest: citation.worktree, sha256: citation.digest };
    const read = { operation: 'decision-search', input: { path: citation.path, revision: 9, limit: 1 }, scope };
    assert.deepEqual(await page.evaluate(() => window.reads), [read, read]);
    assert.deepEqual(await page.evaluate(() => window.opened), [exact]);
    await page.evaluate(() => { window.refusal = 'permission-denied'; });
    await open.click();
    await page.getByText(/could not open this citation/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.opened), [exact, exact]);

    await page.evaluate(() => { window.hold = true; });
    await open.click();
    await page.waitForFunction(() => window.finish);
    await page.evaluate(() => window.show('other'));
    await page.waitForFunction(() => window.signal.aborted && window.reads.at(-1)?.scope.threadId === 'other');
    await page.evaluate(() => window.finish());
    await page.evaluate(() => { window.hit = window.hit && { ...window.hit, digest: 'c'.repeat(64) }; });
    await open.click();
    await page.getByText(/decision is unavailable/).waitFor();
    assert.equal(await page.getByText(citation.note).count(), 0);
    assert.deepEqual(await page.evaluate(() => window.opened), [exact, exact]);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await open.waitFor();
    await page.evaluate(() => { window.hit = null; window.dispatchEvent(new Event('focus')); });
    await page.getByText(/decision is unavailable/).waitFor();
    assert.equal(await open.count(), 0);
  });
