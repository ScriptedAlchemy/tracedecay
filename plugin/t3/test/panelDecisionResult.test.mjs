import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decisionResultKey } from '../src/backgroundConsumerSearch.ts';
import { openPanel } from './openPanel.mjs';

test('the project page reopens a decision only in the selected thread and revision',
  { skip: !process.env.T3_ROOT, timeout: 90000 }, async t => {
    const page = await openPanel(t);
    const key = decisionResultKey('src/account.ts', 9);
    await page.evaluate(async resultKey => {
      const client = {
        invoke: async (_, operation, input, options) => {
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
