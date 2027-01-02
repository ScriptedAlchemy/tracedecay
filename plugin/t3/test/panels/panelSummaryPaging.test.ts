import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { openPanel, openTools } from '../openPanel.mjs';

type Search = { query?: string; cursor?: { offset: number; revision: number } };
declare const window: Window & {
  searches: Search[];
  mount: (client: unknown, props: unknown) => Promise<void>;
};

test.skipIf(!process.env.T3_ROOT)('summary pagination restarts the submitted search on a collection conflict', async t => {
  const page = await openPanel(t);
  await page.evaluate(async () => {
    window.searches = [];
    const first = { offset: 1, revision: 4 };
    await window.mount({
      availability: (_identity: unknown, operation: { localId: string }) => ({ available: operation.localId === 'project-summaries' }),
      commandAvailability: () => ({ available: false }),
      async invoke(_identity: unknown, operation: { localId: string }, input: Search) {
        if (operation.localId === 'roster')
          return { ok: true, value: { revision: 1, state: 'ready', next: null, threads: [] } };
        if (operation.localId !== 'project-summaries') return { ok: false, code: 'unavailable', retryable: false };
        const { length } = window.searches;
        window.searches.push(input);
        if (input.cursor) return { ok: true, value: { state: 'conflict' } };
        return { ok: true, value: { state: 'ready', enabled: true, hidden: 0, coverage: 'complete', next: length ? null : first,
          summaries: [{ id: String(length), threadTitle: 'Ledger', turn: 1, threadId: 'thread', completedAt: '2026-12-01T00:00:00Z',
            excerpt: length ? 'First page after publication' : 'First page before publication', truncated: false }] } };
      },
    }, {
      scope: { environmentId: 'env', projectId: 'project', threadId: 'thread' },
      activity: { subscribe() { return () => {}; } },
      actions: { async openRuntimeRequest() { return { status: 'completed' }; } },
    });
  });
  await openTools(page);
  await page.getByText('Project summaries', { exact: true }).click();
  const query = page.getByLabel('Search the summaries, or leave this empty for the newest');
  await query.fill('ledger');
  await page.getByRole('button', { name: 'Search summaries' }).click();
  await page.getByText('First page before publication').waitFor();
  await query.fill('Unsubmitted text');
  await page.getByRole('button', { name: 'Next summaries' }).click();
  await page.getByText('First page after publication').waitFor();
  assert.deepEqual(await page.evaluate(() => window.searches),
    [{ query: 'ledger' }, { query: 'ledger', cursor: { offset: 1, revision: 4 } }, { query: 'ledger' }]);
});
