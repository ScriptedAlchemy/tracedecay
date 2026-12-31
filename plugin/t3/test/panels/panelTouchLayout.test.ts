import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import type { Page } from '@playwright/test';
import { openPanel } from '../openPanel.mjs';

type Scope = { environmentId: string; projectId: string; threadId: string };
type Operation = { localId: string; version: string };
type Client = {
  availability?: (identity: unknown, operation: Operation) => { available: boolean };
  commandAvailability?: (identity: unknown, domain: string, command: Operation) => { available: boolean };
  projectCollectionAvailability?: (identity: unknown, collection: string, scope: Scope) => { available: boolean };
  watchProjectCollection?: (identity: unknown, collection: string, options: { signal?: AbortSignal }) => Promise<void>;
  invoke: (identity: unknown, operation: Operation, input: unknown, options: { scope: Scope }) => Promise<unknown>;
};
declare const window: Window & {
  mount: (client: Client, props: unknown, kind?: 'navigation.page') => Promise<void>;
};

// T3 shows these same remotes on phones, folded and unfolded. Nothing tells the panel which one it is in:
// it reads its own width and treats a coarse pointer as a finger.
const sizes = [
  { name: 'folded phone', width: 320, height: 640 },
  { name: 'phone', width: 390, height: 844 },
  { name: 'unfolded phone', width: 717, height: 768 },
];
const controls = [
  '.td-project-navigation-controls :is(button, select)',
  '.td-world-toolbar > button',
  '.td-world-tools > summary',
  '.td-world-tools-content :is(summary, button, input, select)',
].join(', ');

async function mount(page: Page, kind?: 'navigation.page') {
  await page.evaluate(async kind => {
    const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
    const actor = JSON.stringify(['thread', 'thread']);
    const projects = [{ projectId: 'project', label: 'Library' }, { projectId: 'other', label: 'Harbor' }];
    await window.mount({
      availability: () => ({ available: true }),
      commandAvailability: () => ({ available: true }),
      projectCollectionAvailability: () => ({ available: true }),
      // Project memory stays watched until the panel lets go.
      watchProjectCollection: (_identity, _collection, { signal }) =>
        new Promise(resolve => signal?.addEventListener('abort', () => resolve(), { once: true })),
      async invoke(_identity, operation) {
        if (operation.localId !== 'squad') return { ok: false, code: 'unavailable', retryable: true };
        return { ok: true, value: { revision: 1, state: 'ready', next: null, threads: [{
          type: 'thread', threadId: 'thread', revision: 'opaque', watermark: 1, gaps: [], operations: [], requests: [],
          actors: [{ id: actor, name: 'Scout', provider: 'codex', status: 'running', parentId: null, link: 'root',
            startedAt: null, endedAt: null, files: [], work: [] }],
        }] } };
      },
    }, {
      scope,
      activity: { subscribe: () => () => {} },
      actions: { async openSource() { return { status: 'completed' }; } },
      projectNavigation: {
        getSnapshot: () => projects,
        subscribe: () => () => {},
        openProject: async () => ({ status: 'completed' }),
      },
    }, kind);
  }, kind);
}

/** Every control a finger can reach, with its box, and how far the page scrolls sideways. */
function measure(page: Page) {
  return page.evaluate(selector => ({
    overflow: document.scrollingElement!.scrollWidth - innerWidth,
    boxes: [...document.querySelectorAll<HTMLElement>(selector)].flatMap(element => {
      const box = element.getBoundingClientRect();
      if (!box.width || !box.height || getComputedStyle(element).visibility === 'hidden') return [];
      const name = (element.getAttribute('aria-label') ?? element.textContent ?? element.tagName).trim().slice(0, 40) || element.tagName;
      return [{ name, left: box.left, right: box.right, width: box.width, height: box.height }];
    }),
  }), controls);
}

test.skipIf(!process.env.T3_ROOT)('every panel and page control fits a phone and takes a finger, folded or not', async t => {
  const page = await openPanel(t, { pageOptions: { viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce' } });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), true, 'the page reports a finger');

  await mount(page, 'navigation.page');
  await page.locator('.td-project-navigation-controls').getByRole('combobox').waitFor();
  await mount(page);
  const tools = page.locator('details.td-world-tools');
  await page.locator('.td-squad').waitFor();
  await tools.locator(':scope > summary').tap();
  for (const title of ['Code impact and decisions', 'Project memory', 'Project summaries'])
    await tools.locator('summary', { hasText: title }).first().tap();
  await page.getByLabel('Repository path').waitFor();

  for (const { name, width, height } of sizes) {
    await page.setViewportSize({ width, height });
    const { overflow, boxes } = await measure(page);
    assert.equal(overflow, 0, `nothing scrolls sideways on a ${name}`);
    assert.ok(boxes.length >= 8, `the toolbar and three opened tools are measured on a ${name}: ${boxes.length}`);
    const small = boxes.filter(box => box.width < 44 || box.height < 44);
    assert.deepEqual(small, [], `every control takes a finger on a ${name}`);
    const outside = boxes.filter(box => box.left < 0 || box.right > width);
    assert.deepEqual(outside, [], `every control stays on a ${name}`);
  }

  // A tap opens a control as a click does: the drawer closes from its own summary.
  await tools.locator(':scope > summary').tap();
  assert.equal(await tools.evaluate(element => (element as HTMLDetailsElement).open), false);
  assert.deepEqual(errors, []);
}, 60000);

test.skipIf(!process.env.T3_ROOT)('a mouse keeps the compact desktop controls', async t => {
  const page = await openPanel(t, { pageOptions: { viewport: { width: 1200, height: 800 }, reducedMotion: 'reduce' } });
  assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), false);
  await mount(page);
  await page.locator('.td-squad').waitFor();
  const { boxes } = await measure(page);
  assert.ok(boxes.some(box => box.height < 44), `a fine pointer keeps the denser toolbar: ${JSON.stringify(boxes)}`);
}, 60000);
