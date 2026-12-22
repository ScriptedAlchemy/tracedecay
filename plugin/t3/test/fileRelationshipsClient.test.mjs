import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { untracedTests } from '../src/core/projectCode.ts';
import { openPanel } from './openPanel.mjs';

const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
const path = 'src/lib.ts';
const text = 'export function load() {}\nexport function run() { load(); }\n';
const digest = createHash('sha256').update(text).digest('hex');
const symbol = { id: 'load', name: 'load', path, startLine: 1 };

function views(generation, callerName) {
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

async function mountRelationships(t) {
  const page = await openPanel(t);
  const errors = [];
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
          await new Promise(resolve => { window.release[name] = resolve; });
        }
        return { ok: true, value };
      },
    });
    window.clients = Object.fromEntries(Object.entries(tables).map(([name, table]) => [name, window.makeClient(name, table)]));
    window.file = { path, text, initialLine: null, workspaceRevision: null };
    window.show = (name, data = window.file, owner = scope) =>
      window.mount(window.clients[name], { scope: owner, data }, 'view.contribution');
  }, { scope, path, text, tables: { first: views(7, 'runOld'), second: views(8, 'runNew') } });
  return { page, errors };
}

const toggle = page => page.getByText('Callers and tests', { exact: true });
const select = page => page.getByRole('combobox', { name: 'Symbol' });
const entries = page => page.locator('section li').allTextContents();
const callsFor = (page, client) => page.evaluate(client => window.calls.filter(call => call.client === client), client);
const choose = page => select(page).selectOption({ label: 'load · src/lib.ts:1' });

test('a wider caller sample supersedes the outline but must agree with tests and later freshness reads',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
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
  });

test('tests that were not looked up are never shown as no tests', { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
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
});

test('replacing the host client hides relationships read through the old client without touching the file view',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
    const { page, errors } = await mountRelationships(t);
    await page.evaluate(() => window.show('first'));
    await toggle(page).click();
    await choose(page);
    await page.getByText('Tests that may reach this symbol').waitFor();
    assert.deepEqual(await entries(page), ['runOld src/lib.ts:2', 'covers runOld src/lib.test.ts:3']);
    const details = page.locator('details');
    await details.evaluate(element => { element.dataset.identity = 'kept'; });

    await page.evaluate(() => window.show('first', { ...window.file, initialLine: 2 }));
    assert.equal(await details.evaluate(element => element.open), true);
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
  });

test('a read still running when the client is replaced cannot show its answer', {
  skip: !process.env.T3_ROOT, timeout: 60000,
}, async t => {
  const { page, errors } = await mountRelationships(t);
  const replaced = async () => {
    await page.evaluate(() => window.show('second'));
    await page.waitForFunction(() => window.signals.first.aborted);
    await page.evaluate(() => window.release.first());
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
});

test('a workspace revision aborts late answers and a freshness check enforces revoked access', {
  skip: !process.env.T3_ROOT, timeout: 60000,
}, async t => {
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
  assert.equal(await page.evaluate(() => window.signals.first.aborted), true);
  assert.equal(await details.evaluate(element => element.open && element.dataset.identity === 'kept'), true);
  assert.deepEqual(await entries(page), []);

  await page.evaluate(() => {
    window.held.first = ['callers'];
    window.release.first();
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
  assert.equal(await page.evaluate(() => window.signals.first.aborted), true);
  await page.evaluate(() => {
    window.held.first = [];
    window.release.first();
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
});
