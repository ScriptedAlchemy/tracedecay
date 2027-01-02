import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test, type TestContext } from '@rstest/core';
import type { Page } from '@playwright/test';
import { untracedTests } from '../../src/core/projectCode.ts';
import { openPanel } from '../openPanel.mjs';

const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
const path = 'src/lib.ts';
const text = 'export function load() {}\nexport function run() { load(); }\n';
const digest = createHash('sha256').update(text).digest('hex');
const symbol = { id: 'load', name: 'load', path, startLine: 1 };

type Operation = keyof Views;
type Group = { symbol: string; tests: string[] };
type Views = Record<'freshness' | 'symbols' | 'callers' | 'tests', {
  checkoutPath: string;
  index: { state: string; generation: number; indexedCommit: string; indexedAt: number };
  sourceDigests: { verified: boolean; path: string; digest: string }[];
  coverage: { state: string; filesIndexed: number; filesListed: number; resultLimitReached: boolean; limitations: string[] };
  selection: { state: string; candidates: (typeof symbol)[] };
  edges: { source: string; target: string; evidenceGrade: string }[];
  nodes: (typeof symbol)[];
  symbolGroups: Group[] | undefined;
}>;
type FileData = { path: string; text: string; initialLine: number | null; workspaceRevision: string | null };
type Client = {
  invoke: (identity: unknown, operation: unknown, query: { operation: Operation },
    options: { scope: typeof scope; signal: AbortSignal }) => Promise<unknown>;
};
declare const window: Window & {
  mountContribution: (client: Client, props: { scope: typeof scope; data: FileData }, kind: 'view.contribution') => Promise<void>;
  calls: { client: string; operation: Operation; scope: typeof scope }[];
  held: Partial<Record<string, Operation[]>>;
  signals: Partial<Record<string, AbortSignal | null>>;
  release: Partial<Record<string, () => void>>;
  denied: boolean;
  makeClient: (name: string, table: Views) => Client;
  clients: Partial<Record<string, Client>>;
  focused: Views;
  file: FileData;
  show: (name: string, data?: FileData, owner?: typeof scope) => Promise<void>;
};

function views(generation: number, callerName: string): Views {
  const caller = { id: 'caller-' + generation, name: callerName, path, startLine: 2 };
  const test = { id: 'test-' + generation, name: 'covers ' + callerName, path: 'src/lib.test.ts', startLine: 3 };
  const base = {
    checkoutPath: '/checkout',
    index: { state: 'partial', generation, indexedCommit: 'a', indexedAt: generation * 1000 },
    sourceDigests: [{ verified: true, path, digest }],
    coverage: { state: 'partial', filesIndexed: 2, filesListed: 2, resultLimitReached: false, limitations: [] },
    selection: { state: 'matched', candidates: [symbol] },
    edges: [{ source: caller.id, target: symbol.id, evidenceGrade: 'static-candidate' }],
  };
  return {
    freshness: { ...base, nodes: [], symbolGroups: [] },
    symbols: { ...base, nodes: [symbol], symbolGroups: [] },
    callers: { ...base, nodes: [caller], symbolGroups: [] },
    tests: { ...base, nodes: [caller, test], symbolGroups: [{ symbol: symbol.id, tests: [test.id] }] },
  };
}

async function mountRelationships(t: TestContext, pageOptions?: NonNullable<Parameters<typeof openPanel>[1]>['pageOptions']) {
  const page = await openPanel(t, pageOptions && { pageOptions });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.evaluate(({ scope, path, text, tables }) => {
    window.calls = [];
    window.held = {};
    window.signals = {};
    window.release = {};
    window.denied = false;
    window.makeClient = (name, table) => ({
      async invoke(_identity, _operation, query, { scope, signal }) {
        window.calls.push({ client: name, operation: query.operation, scope });
        if (window.denied) return { ok: false, code: 'forbidden' };
        const value = structuredClone(table[query.operation]);
        if (window.held[name]?.includes(query.operation)) {
          window.signals[name] = signal;
          await new Promise<void>(resolve => { window.release[name] = resolve; });
        }
        return { ok: true, value };
      },
    });
    window.clients = Object.fromEntries(Object.entries(tables).map(([name, table]) => [name, window.makeClient(name, table)]));
    window.file = { path, text, initialLine: null, workspaceRevision: null };
    window.show = (name, data = window.file, owner = scope) =>
      window.mountContribution(window.clients[name]!, { scope: owner, data }, 'view.contribution');
  }, { scope, path, text, tables: { first: views(7, 'runOld'), second: views(8, 'runNew') } });
  return { page, errors };
}

const toggle = (page: Page) => page.getByText('Callers and tests', { exact: true });
const select = (page: Page) => page.getByRole('combobox', { name: 'Symbol' });
const entries = (page: Page) => page.locator('section li').allTextContents();
const callsFor = (page: Page, client: string) => page.evaluate(client => window.calls.filter(call => call.client === client), client);
const choose = (page: Page) => select(page).selectOption({ label: 'load · src/lib.ts:1' });

// T3 shows the file preview's actions on phones too, folded and unfolded.
test.skipIf(!process.env.T3_ROOT)('a finger reaches every relationship control on a folded phone', async t => {
  const { page, errors } = await mountRelationships(t, { viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true });
  assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), true, 'the page reports a finger');
  await page.evaluate(() => window.show('first'));
  await toggle(page).tap();
  await choose(page);
  await page.getByText('Tests that may reach this symbol').waitFor();
  const boxes = await page.locator('.td-relationships').evaluate(root =>
    [...root.querySelectorAll<HTMLElement>('summary, button, select, input')].map(element => {
      const { left, right, width, height } = element.getBoundingClientRect();
      return { name: (element.textContent ?? '').trim() || element.tagName, left, right, width, height };
    }));
  assert.ok(boxes.length >= 2, `the summary and symbol choice are measured: ${JSON.stringify(boxes)}`);
  assert.deepEqual(boxes.filter(box => box.width < 44 || box.height < 44 || box.left < 0 || box.right > 320), []);
  assert.equal(await page.evaluate(() => document.scrollingElement!.scrollWidth - innerWidth), 0, 'nothing scrolls sideways');
  assert.deepEqual(errors, []);
}, 60000);

test.skipIf(!process.env.T3_ROOT)('a wider caller sample supersedes the outline but must agree with tests and later freshness reads', async t => {
    const { page, errors } = await mountRelationships(t);
    const focused = { ...views(8, 'runNew'), symbols: views(7, 'runOld').symbols };
    await page.evaluate(table => {
      window.focused = table;
      window.clients.focused = window.makeClient('focused', table);
      return window.show('focused');
    }, focused);
    await toggle(page).click();
    await choose(page);
    await page.getByText('Tests that may reach this symbol').waitFor();
    const expected = ['runNew src/lib.ts:2', 'covers runNew src/lib.test.ts:3'];
    assert.deepEqual(await entries(page), expected);

    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(() => window.calls.filter(call => call.operation === 'freshness').length >= 2);
    assert.deepEqual(await entries(page), expected);
    await page.evaluate(next => {
      window.focused.freshness = next;
      window.dispatchEvent(new Event('focus'));
    }, views(9, 'later').freshness);
    await page.getByText(/Relationships are hidden/).waitFor();
    assert.deepEqual(await entries(page), []);

    for (const changed of [
      { tests: views(9, 'later').tests },
      { callers: { ...focused.callers, sourceDigests: [{ verified: true, path, digest: '0'.repeat(64) }] } },
      { symbols: { ...focused.symbols, checkoutPath: '/another' } },
      { symbols: views(9, 'later').symbols },
    ]) {
      await page.evaluate(table => Object.assign(window.focused, table), { ...focused, ...changed });
      await page.getByRole('button', { name: 'Refresh relationships' }).click();
      await choose(page);
      await page.getByText(/Relationships are hidden/).waitFor();
      assert.deepEqual(await entries(page), []);
    }
    assert.deepEqual(errors, []);
  }, 60000);

test.skipIf(!process.env.T3_ROOT)('tests that were not looked up are never shown as no tests', async t => {
  const { page, errors } = await mountRelationships(t);
  const table = views(7, 'runOld');
  table.tests = { ...table.tests, nodes: [symbol], edges: [], symbolGroups: undefined,
    coverage: { ...table.tests.coverage, resultLimitReached: true, limitations: [untracedTests] } };
  await page.evaluate(table => {
    window.clients.untraced = window.makeClient('untraced', table);
    return window.show('untraced');
  }, table);
  await toggle(page).click();
  await choose(page);
  await page.getByText('Tests were not looked up. This symbol may still have tests.').waitFor();
  assert.equal(await page.getByText('No reaching tests in this index.').count(), 0);
  assert.equal((await entries(page)).length, 1, 'The caller still shows.');
  assert.deepEqual(errors, []);
}, 60000);

test.skipIf(!process.env.T3_ROOT)('replacing the host client hides relationships read through the old client without touching the file view', async t => {
    const { page, errors } = await mountRelationships(t);
    await page.evaluate(() => window.show('first'));
    await toggle(page).click();
    await choose(page);
    await page.getByText('Tests that may reach this symbol').waitFor();
    assert.deepEqual(await entries(page), ['runOld src/lib.ts:2', 'covers runOld src/lib.test.ts:3']);
    const details = page.locator('details');
    await details.evaluate(element => { element.dataset.identity = 'kept'; });

    await page.evaluate(() => window.show('first', { ...window.file, initialLine: 2 }));
    assert.equal(await details.evaluate(element => (element as HTMLDetailsElement).open), true);
    assert.deepEqual(await entries(page), ['runOld src/lib.ts:2', 'covers runOld src/lib.test.ts:3']);
    assert.equal((await callsFor(page, 'first')).length, 4);

    await page.evaluate(() => window.show('second'));
    await page.waitForFunction(() => !document.querySelector('details')?.open);
    assert.deepEqual(await entries(page), []);
    assert.equal(await select(page).count(), 0);
    assert.equal(await page.getByText('Tests that may reach this symbol').count(), 0);
    assert.deepEqual(await callsFor(page, 'second'), []);
    assert.equal(await details.evaluate(element => element.dataset.identity), 'kept', 'the view was remounted');

    await toggle(page).click();
    await choose(page);
    await page.getByText('Tests that may reach this symbol').waitFor();
    assert.deepEqual(await entries(page), ['runNew src/lib.ts:2', 'covers runNew src/lib.test.ts:3']);
    assert.deepEqual((await callsFor(page, 'second')).map(call => [call.operation, call.scope]),
      ['symbols', 'callers', 'tests', 'freshness'].map(operation => [operation, scope]));
    assert.equal((await callsFor(page, 'first')).length, 4, 'the old client was read again');
    assert.deepEqual(errors, []);
  }, 60000);

test.skipIf(!process.env.T3_ROOT)('a read still running when the client is replaced cannot show its answer', async t => {
  const { page, errors } = await mountRelationships(t);
  const replaced = async () => {
    await page.evaluate(() => window.show('second'));
    await page.waitForFunction(() => window.signals.first?.aborted);
    await page.evaluate(() => window.release.first!());
    await page.waitForTimeout(100);
  };

  await page.evaluate(() => { window.held.first = ['symbols']; return window.show('first'); });
  await toggle(page).click();
  await page.waitForFunction(() => window.signals.first);
  await replaced();
  assert.equal(await select(page).count(), 0, 'a reply for the old client populated the symbol list');
  assert.equal(await page.getByRole('status').count(), 0);
  assert.deepEqual(await callsFor(page, 'second'), []);

  await page.evaluate(() => { window.held.first = ['callers']; window.signals.first = null; return window.show('first'); });
  await page.waitForFunction(() => !document.querySelector('details')?.open);
  await toggle(page).click();
  await choose(page);
  await page.waitForFunction(() => window.signals.first);
  await replaced();
  assert.deepEqual(await entries(page), []);
  assert.equal(await page.getByText('Tests that may reach this symbol').count(), 0);
  assert.equal(await page.getByRole('status').count(), 0);
  assert.deepEqual(await callsFor(page, 'second'), []);
  assert.deepEqual(errors, []);
}, 60000);

test.skipIf(!process.env.T3_ROOT)('a workspace revision aborts late answers and a freshness check enforces revoked access', async t => {
  const { page, errors } = await mountRelationships(t);
  await page.evaluate(() => window.show('first'));
  await toggle(page).click();
  await choose(page);
  await page.getByText('Tests that may reach this symbol').waitFor();
  const details = page.locator('details');
  await details.evaluate(element => { element.dataset.identity = 'kept'; });

  await page.evaluate(() => {
    window.held.first = ['freshness'];
    window.dispatchEvent(new Event('focus'));
  });
  await page.waitForFunction(() => window.signals.first);
  const revision = () => page.evaluate(() => {
    window.file = { ...window.file, workspaceRevision: 'changed elsewhere' };
    return window.show('first');
  });
  await revision();
  await page.getByText(/Relationships are hidden/).waitFor();
  assert.equal(await page.evaluate(() => window.signals.first?.aborted), true);
  assert.equal(await details.evaluate(element => (element as HTMLDetailsElement).open && element.dataset.identity === 'kept'), true);
  assert.deepEqual(await entries(page), []);

  await page.evaluate(() => {
    window.held.first = ['callers'];
    window.release.first!();
    window.signals.first = null;
  });
  await page.getByRole('button', { name: 'Refresh relationships' }).click();
  await choose(page);
  await page.waitForFunction(() => window.signals.first);
  await page.evaluate(() => {
    window.file = { ...window.file, workspaceRevision: 'changed again' };
    return window.show('first');
  });
  await page.getByText(/Relationships are hidden/).waitFor();
  assert.equal(await page.evaluate(() => window.signals.first?.aborted), true);
  await page.evaluate(() => {
    window.held.first = [];
    window.release.first!();
  });
  await page.getByRole('button', { name: 'Refresh relationships' }).click();
  await choose(page);
  await page.getByText('Tests that may reach this symbol').waitFor();
  assert.equal((await callsFor(page, 'first')).filter(call => call.operation === 'freshness').length, 3);

  await page.evaluate(() => {
    window.denied = true;
    window.dispatchEvent(new Event('focus'));
  });
  await page.getByText(/T3 declined/).waitFor();
  assert.deepEqual(await entries(page), []);
  assert.equal(await select(page).count(), 0);
  const count = (await callsFor(page, 'first')).length;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  assert.equal((await callsFor(page, 'first')).length, count, 'revoked access kept issuing reads');
  assert.deepEqual(errors, []);
}, 60000);

// T3's mobile clients open this view in a plugin runtime page. Its feature bridge runs only reads the
// release declares, re-checks that each scope is the mounted thread's, and refuses with `retryable: false`.
test.skipIf(!process.env.T3_ROOT)('every read stays within what a mobile runtime mount grants, and a bridge refusal is reported', async t => {
  const { page, errors } = await mountRelationships(t);
  type Request = { identity: { pluginId: string }; localId: string; version: string; kind: string; access: string; deadlineMs?: number };
  await page.evaluate(table => {
    const bridged = (name: string, answer: (operation: Operation) => unknown): Client => ({
      async invoke(identity, operation, query, options) {
        const { localId, version, scope: kind, access } = operation as Record<string, unknown>;
        window.calls.push({ client: name, operation: query.operation, scope: options.scope,
          request: { identity, localId, version, kind, access, deadlineMs: (options as { deadlineMs?: number }).deadlineMs } } as never);
        return answer(query.operation);
      },
    });
    window.clients.granted = bridged('granted', operation => ({ ok: true, value: structuredClone(table[operation]) }));
    window.clients.forbidden = bridged('forbidden', () => ({ ok: false, code: 'forbidden', retryable: false }));
    window.clients.foreign = bridged('foreign', () => ({ ok: false, code: 'invalid-scope', retryable: false }));
    return window.show('granted');
  }, views(7, 'runOld'));
  await toggle(page).click();
  await choose(page);
  await page.getByText('Tests that may reach this symbol').waitFor();
  const granted = await callsFor(page, 'granted') as unknown as { scope: typeof scope; request: Request }[];
  assert.ok(granted.length >= 4, `the outline, callers, tests and freshness were read: ${granted.length}`);
  for (const { scope: owner, request } of granted) {
    assert.deepEqual(owner, scope, 'every read names the mounted thread and nothing wider');
    assert.equal(request.identity.pluginId, 'tracedecay/workspace');
    assert.deepEqual([request.localId, request.version, request.kind, request.access], ['code-query', '1', 'thread', 'read']);
    assert.equal(request.deadlineMs, 20000, 'each read carries its own deadline');
  }

  // The bridge refuses a thread without file access as forbidden, and a scope it does not own as invalid.
  for (const [name, notice] of [
    ['forbidden', 'T3 declined this read.'],
    ['foreign', 'File relationships are unavailable for this checkout right now.'],
  ] as const) {
    await page.evaluate(name => window.show(name), name);
    await page.waitForFunction(() => !document.querySelector('details')?.open);
    await toggle(page).click();
    await page.getByText(notice, { exact: false }).waitFor();
    assert.ok((await callsFor(page, name)).length > 0, `${name}: the refusal came from a read`);
    assert.deepEqual(await entries(page), [], `${name}: nothing from the granted client remains`);
    assert.equal(await page.getByText('Tests that may reach this symbol').count(), 0);
  }
  assert.deepEqual(errors, []);
}, 60000);
