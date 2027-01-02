import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import type { Page } from '@playwright/test';
import { decisionResultKey } from '../../src/decisionSearchSource.ts';
import { openPanel } from '../openPanel.mjs';
import { file, history, lineage, resident } from '../residentEvidenceFixture.mjs';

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
  mount: (client: Client, state: unknown) => Promise<void>;
  opened: unknown[];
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

async function mount(page: Page, threadId?: string) {
  await page.evaluate(async threadId => {
    const scope = { environmentId: 'env', projectId: 'project', ...(threadId && { threadId }) };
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
        if (operation.localId !== 'roster') return { ok: false, code: 'unavailable', retryable: true };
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
      projects: { getSnapshot: () => projects, subscribe: () => () => {} },
    });
  }, threadId);
}

/** Every control a finger can reach, with its box, and how far the page scrolls sideways. */
function measure(page: Page, selector = controls) {
  return page.evaluate(selector => ({
    overflow: document.scrollingElement!.scrollWidth - innerWidth,
    boxes: [...document.querySelectorAll<HTMLElement>(selector)].flatMap(element => {
      const box = element.getBoundingClientRect();
      if (!box.width || !box.height || getComputedStyle(element).visibility === 'hidden') return [];
      const name = (element.getAttribute('aria-label') ?? element.textContent ?? element.tagName).trim().slice(0, 40) || element.tagName;
      return [{ name, left: box.left, right: box.right, width: box.width, height: box.height }];
    }),
  }), selector);
}

/** At each size: nothing scrolls sideways, and at least `least` controls take a finger and stay on screen. */
async function fits(page: Page, selector: string, least: number) {
  for (const { name, width, height } of sizes) {
    await page.setViewportSize({ width, height });
    const { overflow, boxes } = await measure(page, selector);
    assert.equal(overflow, 0, `nothing scrolls sideways on a ${name}`);
    assert.ok(boxes.length >= least, `at least ${least} controls are measured on a ${name}: ${JSON.stringify(boxes)}`);
    assert.deepEqual(boxes.filter(box => box.width < 44 || box.height < 44), [], `every control takes a finger on a ${name}`);
    assert.deepEqual(boxes.filter(box => box.left < 0 || box.right > width), [], `every control stays on a ${name}`);
  }
}

const touch = { viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce' } as const;

test.skipIf(!process.env.T3_ROOT)('every control of the world fits a phone, with a thread and without one, and takes a finger, folded or not', async t => {
  const page = await openPanel(t, { pageOptions: touch });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), true, 'the page reports a finger');

  await mount(page);
  await page.locator('.td-squad').waitFor();
  await fits(page, controls, 3);
  await page.setViewportSize(sizes[0]!);
  await mount(page, 'thread');
  const tools = page.locator('details.td-world-tools');
  await page.locator('.td-squad').waitFor();
  await tools.locator(':scope > summary').tap();
  for (const title of ['Code impact and decisions', 'Project memory', 'Project summaries'])
    await tools.locator('summary', { hasText: title }).first().tap();
  await page.getByLabel('Repository path').waitFor();

  // The toolbar and the three opened tools.
  await fits(page, controls, 8);

  // A tap opens a control as a click does: the drawer closes from its own summary.
  await tools.locator(':scope > summary').tap();
  assert.equal(await tools.evaluate(element => (element as HTMLDetailsElement).open), false);
  assert.deepEqual(errors, []);
}, 60000);

test.skipIf(!process.env.T3_ROOT)('a mouse keeps the compact desktop controls', async t => {
  const page = await openPanel(t, { pageOptions: { viewport: { width: 1200, height: 800 }, reducedMotion: 'reduce' } });
  assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), false);
  await mount(page, 'thread');
  await page.locator('.td-squad').waitFor();
  const { boxes } = await measure(page);
  assert.ok(boxes.some(box => box.height < 44), `a fine pointer keeps the denser toolbar: ${JSON.stringify(boxes)}`);
}, 60000);

test.skipIf(!process.env.T3_ROOT)('a finger traces a resident’s edit evidence and expands its run on any phone', async t => {
  const page = await openPanel(t, { pageOptions: touch });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const builder = { ...resident(JSON.stringify(['thread', 'parent']), [file('parent', 'mine', 'src/lib.rs')]), work: [] };
  await page.evaluate(async ({ builder, traced, run }) => {
    window.opened = [];
    await window.mount({
      availability: () => ({ available: true }),
      commandAvailability: () => ({ available: false }),
      async invoke(_identity, operation, input) {
        window.opened.push([operation.localId, input]);
        if (operation.localId === 'code-lineage') return { ok: true, value: traced };
        if (operation.localId === 'project-summary') return { ok: true, value: run };
        if (operation.localId !== 'roster') return { ok: false, code: 'unavailable', retryable: true };
        return { ok: true, value: { revision: 1, state: 'ready', next: null, threads: [{
          type: 'thread', threadId: 'parent', revision: 'opaque', watermark: 1, gaps: [], operations: [], requests: [], actors: [builder],
        }] } };
      },
    }, {
      scope: { environmentId: 'env', projectId: 'project', threadId: 'parent' },
      activity: { subscribe: () => () => {} },
      actions: {},
    });
  }, { builder, traced: lineage('parent', [['mine', ['sym-load']]]), run: history('parent') });
  await page.getByRole('button', { name: 'Residents', exact: true }).tap();
  await page.getByRole('region', { name: 'Agent roster' }).getByRole('button', { name: /^Builder/ }).tap();
  const evidence = page.locator('details.td-resident');
  await evidence.locator(':scope > summary').tap();
  await evidence.getByRole('button', { name: 'Trace symbols' }).tap();
  await evidence.getByText(/lib::load · line 1/).waitFor();
  await evidence.getByRole('button', { name: 'Expand run summary' }).tap();
  await evidence.getByText('The user asked to keep load pure.').waitFor();
  assert.deepEqual((await page.evaluate(() => window.opened as [string, unknown][])).map(([id]) => id)
    .filter(id => ['code-lineage', 'project-summary', 'expand-delegation'].includes(id)),
  ['code-lineage', 'project-summary'], 'each tap made exactly its own evidence read');
  // The summary, the trace and the run controls.
  await fits(page, '.td-resident :is(summary, button)', 3);
  assert.deepEqual(errors, []);
}, 60000);

/** What a finger at the middle of each playback control would touch. */
const playback = (page: Page) => page.evaluate(() =>
  [...document.querySelectorAll<HTMLElement>('.td-town-playback :is(button, input, select)')].map(control => {
    const { left, top, right, bottom } = control.getBoundingClientRect();
    const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    return { name: control.getAttribute('aria-label') ?? control.closest('label')?.firstChild?.textContent ?? control.textContent,
      reached: hit !== null && control.contains(hit), inside: left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight,
      tall: control.tagName !== 'BUTTON' || bottom - top >= 44 };
  }));

test.skipIf(!process.env.T3_ROOT)('a finger replays recorded work with every playback control on any phone', async t => {
  const page = await openPanel(t, { pageOptions: touch });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const files = ['one', 'two', 'three'].map((name, index) =>
    ({ ...file('parent', name, `src/${name}.ts`), at: `2026-12-01T00:00:0${index}.000Z` }));
  await page.evaluate(builder => window.mount({
    availability: () => ({ available: true }),
    commandAvailability: () => ({ available: false }),
    async invoke(_identity, operation) {
      if (operation.localId !== 'roster') return { ok: false, code: 'unavailable', retryable: true };
      return { ok: true, value: { revision: 1, state: 'ready', next: null, threads: [{
        type: 'thread', threadId: 'parent', revision: 'opaque', watermark: 1, gaps: [], operations: [], requests: [], actors: [builder],
      }] } };
    },
  }, {
    scope: { environmentId: 'env', projectId: 'project', threadId: 'parent' },
    activity: { subscribe: () => () => {} }, actions: {},
  }), { ...resident(JSON.stringify(['thread', 'parent']), files), work: [] });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const overview = button('Map overview');
  await overview.or(button('Replay')).first().waitFor();
  if (await overview.isVisible()) await overview.tap();
  const position = page.getByRole('slider', { name: 'Replay position' });
  const shows = (text: string) => page.locator('.td-town-playback').getByText(text).first().waitFor();
  for (const { name, width, height } of sizes) {
    await page.setViewportSize({ width, height });
    await button('Replay').tap();
    await shows('src/one.ts');
    assert.deepEqual(await playback(page), ['Back to live', 'Play', 'Previous observation', 'Replay position', 'Next observation', 'Playback speed']
      .map(control => ({ name: control, reached: true, inside: true, tall: true })), `a finger reaches every playback control on a ${name}`);
    await button('Next observation').tap();
    await shows('src/two.ts');
    await position.tap();
    assert.equal(await position.getAttribute('aria-valuetext'), '2 of 3', 'the middle of the bar is the middle observation');
    await page.getByRole('combobox', { name: 'Playback speed' }).selectOption('2×');
    await button('Play').tap();
    await shows('src/three.ts');
    await button('Previous observation').tap();
    await shows('src/two.ts');
    await button('Back to live').tap();
    await position.waitFor({ state: 'detached' });
  }
  assert.deepEqual(errors, []);
}, 60000);

test.skipIf(!process.env.T3_ROOT)('a decision found by search opens as a card in the world at every width', async t => {
  const citation = { path: 'packages/billing/src/invoices/reconciliation/accountTotals.ts', revision: 9, threadId: 'author',
    digest: 'a'.repeat(64), worktree: 'b'.repeat(64), note: 'Check invoice totals before closing the month.' };
  const show = (page: Page) => page.evaluate(async ({ citation, resultKey }) => {
    window.opened = [];
    await window.mount({
      availability: () => ({ available: false }),
      commandAvailability: () => ({ available: false }),
      projectCollectionAvailability: () => ({ available: false }),
      async invoke(_identity, { localId }) {
        if (localId === 'roster') return { ok: true, value: { revision: 1, state: 'ready', next: null, threads: [] } };
        return localId === 'decision-search' ? { ok: true, value: { state: 'ready', decisions: [citation] } }
          : { ok: false, code: 'unavailable', retryable: true };
      },
    }, {
      scope: { environmentId: 'env', projectId: 'project', threadId: 'reader' }, resultKey,
      actions: { async openSource(location: unknown) { window.opened.push(location); return { status: 'completed' }; } },
    });
  }, { citation, resultKey: decisionResultKey(citation.path, citation.revision) });

  const phone = await openPanel(t, { pageOptions: touch });
  await show(phone);
  const open = phone.getByRole('button', { name: 'Open cited file' });
  await open.waitFor();
  await fits(phone, '.td-decision-card button', 2);
  await phone.setViewportSize(sizes[0]!);
  await open.tap();
  await phone.waitForFunction(() => window.opened.length === 1);

  const desktop = await openPanel(t, { pageOptions: { viewport: { width: 1200, height: 800 } } });
  await show(desktop);
  await desktop.getByText(citation.note).waitFor();
  const { overflow } = await measure(desktop, '.td-decision-card button');
  assert.equal(overflow, 0);
  await desktop.getByRole('button', { name: 'Open cited file' }).click();
  await desktop.waitForFunction(() => window.opened.length === 1);
}, 90000);
