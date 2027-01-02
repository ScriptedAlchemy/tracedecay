import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import type { Locator, Page } from '@playwright/test';
import { openPanel, openTools } from '../openPanel.mjs';

type Operation = { localId: string };
type Read = { operation: string; input: { linkedPullRequest?: unknown; path?: string } };
// Types for the page globals the browser callbacks use.
declare const window: Window & {
  reads: Read[];
  mount(client: unknown, props: unknown): Promise<void>;
};

const head = 'a'.repeat(40);
const earlier = 'c'.repeat(40);
const base = 'b'.repeat(40);

test.skipIf(!process.env.T3_ROOT)('impact panel and Orchard show only the checks revisions reported by the provider',
  { timeout: 60000 }, async t => {
    const page: Page = await openPanel(t);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.evaluate(async ({ head, earlier, base }) => {
      const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
      const linkKey = { host: 'github.com', repository: 'demo/mill', number: 1 };
      window.reads = [];
      const linked = (checks: object) => ({
        state: 'observed', linkKey, revision: 'core:1:1', pullRequestState: 'open', headSha: head,
        headRef: 'feature', baseRef: 'main', observedAt: 90, detailObservedAt: 123,
        parts: [
          { part: 'detail', state: 'observed', observedAt: 123 },
          { part: 'activity', state: 'observed', observedAt: null },
          { part: 'checks', state: 'observed', observedAt: 90 },
        ],
        comparedToLocalCommit: 'same', counts: [{ status: 'success', count: 1 }], attention: [],
        approvals: 0, activity: null, coverage: 'partial', ...checks,
      });
      const variants = [
        linked({ checksCommit: earlier, checksBase: base, checksTargetCommit: 'different',
          checksMatchHead: 'different', incomplete: true }),
        linked({ checksCommit: null, checksBase: null, checksTargetCommit: 'unknown',
          checksMatchHead: 'unknown', incomplete: false }),
        linked({
          pullRequestState: null, headSha: null, headRef: null, baseRef: null, counts: [], approvals: null,
          checksCommit: null, checksBase: null, checksTargetCommit: 'unknown', checksMatchHead: 'unknown',
          comparedToLocalCommit: 'unknown', observedAt: null, detailObservedAt: null, incomplete: true,
          parts: [
            { part: 'detail', state: 'unavailable', observedAt: null },
            { part: 'activity', state: 'observed', observedAt: 123456789 },
            { part: 'checks', state: 'unavailable', observedAt: null },
          ],
          activity: {
            commentCount: 2, commentsShown: 0, commentsTruncated: true, reviewThreadsTruncated: null,
            commitCount: 1, commits: [head],
          },
        }),
      ];
      // Boat checks have no local checkout comparison.
      const boatReports = variants.map(report => ({
        ...report, comparedToLocalCommit: 'unknown', checksTargetCommit: 'unknown',
      }));
      await window.mount({
        availability: () => ({ available: false }),
        commandAvailability: () => ({ available: false }),
        async command() { return { ok: false, code: 'unavailable', retryable: false }; },
        async invoke(_identity: unknown, operation: Operation, input: Read['input']) {
          window.reads.push({ operation: operation.localId, input });
          if (operation.localId === 'roster') return { ok: true, value: {
            revision: 1, state: 'ready', next: null, threads: [{
              type: 'thread', threadId: 'thread', revision: 'opaque', watermark: 1, gaps: [], operations: [],
              requests: [],
              actors: [{ id: JSON.stringify(['thread', 'thread']), name: 'Scout', provider: 'codex', status: 'running',
                parentId: null, link: 'root', startedAt: null, endedAt: null, files: [],
                work: [{ id: 'pr-1', kind: 'pr', scope: 'demo/mill', key: '#1', title: 'Repair the bridge', linkKey }] }],
            }],
          } };
          if (operation.localId === 'boat-checks') return { ok: true, value: boatReports.shift() };
          if (operation.localId !== 'impact') return { ok: false, code: 'unavailable', retryable: false };
          return { ok: true, value: { decisions: [], more: false, projectRevision: 1,
            linkedChecks: variants.shift(), analysis: {
              state: 'ready', path: input.path, selection: 'file', generation: 'sample', head,
              digest: 'd'.repeat(64), worktree: 'e'.repeat(64), sourceDigest: 'sanitized', reused: false,
              omitted: 0, symbols: [], callers: [], tests: [], coverage: {
                state: 'partial', scope: 'supplied_files', relationSemantics: 'static_candidates',
                filesListed: 1, filesIndexed: 1, filesUnsupported: 0, filesPartial: 0,
                testAttributionLimited: false, testProviderState: 'ready', edgeAbstentions: 0, resultLimitReached: false,
              },
            } } };
        },
      }, {
        scope,
        activity: { subscribe() { return () => {}; } },
        actions: { async openRuntimeRequest() { return { status: 'completed' }; } },
      });
    }, { head, earlier, base });
    // T3 can give the plugin a side panel narrower than the browser viewport.
    // Keep that viewport intact so a viewport-relative drawer width fails here.
    await page.locator('#root').evaluate(element => { element.style.width = '320px'; });
    const requests = page.getByRole('button', { name: 'Requests', exact: true });
    const requestDrawer = page.getByRole('complementary', { name: 'Requests', exact: true });
    await requests.click();
    await requestDrawer.waitFor();
    const drawer: Locator = await openTools(page);
    const host = await page.locator('#root').boundingBox();
    const tools = await page.locator('.td-world-tools-content').boundingBox();
    assert.ok(host && tools);
    assert.equal(host.width, 320);
    assert.ok((page.viewportSize()?.width ?? 0) > host.width);
    assert.ok(tools.x >= host.x - 1 && tools.x + tools.width <= host.x + host.width + 1,
      'Tools fits the actual T3 panel without clipping either horizontal edge');
    const toolsTrigger = drawer.locator(':scope > summary');
    await toolsTrigger.focus();
    await page.keyboard.press('Escape');
    assert.equal(await drawer.evaluate(element => (element as HTMLDetailsElement).open), false, 'Escape closes the topmost Tools drawer');
    assert.equal(await requests.getAttribute('aria-expanded'), 'true', 'the underlying Requests drawer stays open');
    assert.equal(await requestDrawer.isVisible(), true);
    assert.equal(await toolsTrigger.evaluate(element => element === document.activeElement), true);
    await page.keyboard.press('Escape');
    await requestDrawer.waitFor({ state: 'detached' });
    assert.equal(await requests.getAttribute('aria-expanded'), 'false');
    assert.equal(await requests.evaluate(element => element === document.activeElement), true,
      'closing Requests restores its own trigger');
    await openTools(page);
    await page.getByText('Code impact and decisions').click();
    await page.getByLabel('Repository path').fill('src/lib.rs');
    await page.getByLabel('Compare checks').selectOption({ label: 'demo/mill #1' });
    const inspect = page.getByRole('button', { name: 'Inspect', exact: true });
    const section = page.locator('.td-impact section').filter({ hasText: 'Linked pull request checks' });

    await inspect.click();
    const attributed = section.getByText(/^Check target [0-9a-f]{40}/);
    await attributed.waitFor();
    assert.equal(await attributed.innerText(),
      `Check target ${earlier} · base ${base} when observed · not the current pull request head · Compared with the local commit different · CI checkout unverified`);
    assert.match(await section.innerText(), new RegExp(`Pull request head ${head} on feature · base main`));
    assert.equal(await section.getByText('Check target unknown.').count(), 0);
    const read = await page.evaluate(() => window.reads.filter(r => r.operation === 'impact').at(-1)?.input);
    assert.deepEqual(read?.linkedPullRequest, { host: 'github.com', repository: 'demo/mill', number: 1 });

    await inspect.click();
    await section.getByText('Check target unknown.').waitFor();
    assert.equal(await section.getByText(/^Check target [0-9a-f]{40}/).count(), 0);
    // The detail head stays labelled as the pull request head, never as the checks commit.
    assert.match(await section.innerText(), new RegExp(`Pull request head ${head}`));

    const activityTime = await page.evaluate(() => new Date(123456789).toLocaleString());
    const checkActivity = async (container: Locator) => {
      await container.getByText(/PR state unknown · Checks unavailable/).waitFor();
      const text = await container.innerText();
      assert.ok(text.includes('Activity observed ' + activityTime));
      assert.match(text, /Comments truncated/);
      assert.match(text, /Check target unknown/);
      assert.doesNotMatch(text, /1 success|[0-9a-f]{40}/);
    };
    await inspect.click();
    await checkActivity(section);

    await toolsTrigger.click();
    const explore = page.getByText('Explore', { exact: true });
    await explore.click();
    await page.getByLabel('Visit issue or pull request').selectOption('pr-1');
    assert.equal(await explore.getAttribute('aria-expanded'), 'false');
    const inspectChecks = page.getByRole('button', { name: 'Inspect checks', exact: true });
    await inspectChecks.waitFor();
    const providerReads = () => page.evaluate(() => window.reads
      .filter(r => ['impact', 'boat-checks', 'open-issues'].includes(r.operation))
      .map(r => r.operation));
    assert.deepEqual(await providerReads(), ['impact', 'impact', 'impact'], 'visiting the PR does not read checks');

    await inspectChecks.click();
    const report = page.getByRole('status').filter({ hasText: 'Provider report' });
    const mismatch = await report.innerText();
    assert.match(mismatch, new RegExp(`PR head ${head}`));
    assert.match(mismatch, new RegExp(`Check target ${earlier}`));
    assert.doesNotMatch(mismatch, /Check target unknown/);
    assert.match(mismatch, /not the current PR head/);
    assert.match(mismatch, new RegExp(`Base at observation ${base}`));
    assert.match(mismatch, /CI checkout unverified/);
    assert.deepEqual(await providerReads(), ['impact', 'impact', 'impact', 'boat-checks']);

    await page.getByRole('button', { name: 'Refresh checks', exact: true }).click();
    await report.getByText(/Check target unknown/).waitFor();
    const unknown = await report.innerText();
    assert.match(unknown, new RegExp(`PR head ${head}`));
    assert.match(unknown, /Base at observation unknown/);
    assert.doesNotMatch(unknown, /Check target [0-9a-f]{40}|not the current PR head/i);
    assert.deepEqual(await providerReads(), ['impact', 'impact', 'impact', 'boat-checks', 'boat-checks']);
    await page.getByRole('button', { name: 'Refresh checks', exact: true }).click();
    await checkActivity(report);
    assert.deepEqual(errors, []);
  });
