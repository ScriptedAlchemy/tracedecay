import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPanel } from './openPanel.mjs';

const scope = { environmentId: 'env', projectId: 'project', threadId: 'lead' };

async function mountSquad(t) {
  const page = await openPanel(t);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const install = () => page.evaluate(scope => {
    const actorId = id => JSON.stringify(['thread', id]);
    const actor = (id, name, parent = null, status = 'idle') => ({
      id: actorId(id), name, provider: 'codex', parentId: parent && actorId(parent),
      link: parent ? 'linked' : 'root', status, startedAt: null, endedAt: null,
    });
    const owner = (threadId, requestId) => ({ environmentId: 'env', projectId: 'project', threadId, requestId });
    const request = (threadId, requestId, actor, kind) => ({
      owner: owner(threadId, requestId), kind, reason: kind + ' evidence',
      implicated: { actorId: actorId(actor), precision: 'exact' }, response: { type: 'live' },
    });
    const everyone = [
      actor('lead', 'Lead'), actor('delegate', 'Delegate', 'lead', 'running'),
      actor('grandchild', 'Grandchild', 'delegate', 'waiting'),
    ];
    window.roster = everyone;
    window.requests = [request('lead', 'root-approval', 'grandchild', 'Nested approval')];
    window.mode = 'ready';
    window.opened = [];
    window.client = {
      commandAvailability: () => ({ available: false }),
      async invoke(_identity, operation) {
        if (operation.localId !== 'squad') return { ok: false, code: 'forbidden', retryable: false };
        if (window.mode === 'denied') return { ok: false, code: 'forbidden', retryable: false };
        return { ok: true, value: { revision: 1, state: 'ready', next: null, threads: [{
          type: 'thread', threadId: 'lead', revision: '1', watermark: 1, gaps: [],
          actors: window.roster, operations: [], requests: window.requests,
        }] } };
      },
    };
    window.props = scope => ({
      scope,
      activity: { subscribe(refresh) { window.refresh = refresh; return () => {}; } },
      actions: { openResource(resource) { window.opened.push(resource); return { status: 'completed' }; } },
    });
    window.show = (next = scope) => window.mount(window.client, window.props(next));
  }, scope);
  await install();
  return { page, errors, install };
}

const selectedHeading = page => page.getByRole('region', { name: 'Selected agent' }).locator('h3');
const attention = page => page.getByRole('region', { name: 'Attention' });
const focusedRequest = page => page.evaluate(() => {
  const active = document.activeElement;
  return active?.textContent === 'Open request' ? active.closest('li')?.textContent ?? '' : (active?.tagName ?? '');
});
async function remount(page, next) {
  await page.evaluate(() => window.unmount());
  await page.getByRole('region', { name: 'Attention' }).waitFor({ state: 'detached' });
  await page.evaluate(next => window.show(next), next ?? scope);
  await attention(page).waitFor();
}

test('the emitted panel keeps its scoped selection across ordinary remounts and returns focus to a request once',
  { skip: !process.env.T3_ROOT, timeout: 90000 }, async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => window.show());
    await attention(page).waitFor();
    await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.deepEqual(await page.evaluate(() => window.opened), []);

    const open = attention(page).getByRole('button', { name: 'Open request' });
    await open.focus();
    await page.keyboard.press('Enter');
    assert.deepEqual(await page.evaluate(() => window.opened),
      [{ kind: 'runtime-request', environmentId: 'env', threadId: 'lead', requestId: 'root-approval' }]);

    await remount(page);
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.match(await focusedRequest(page), /root-approval/);
    await page.keyboard.press('Enter');
    assert.equal((await page.evaluate(() => window.opened)).length, 2);

    await remount(page);
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.match(await focusedRequest(page), /root-approval/);

    await remount(page);
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.doesNotMatch(await focusedRequest(page), /root-approval/);
    await remount(page);
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.doesNotMatch(await focusedRequest(page), /root-approval/);
    assert.equal((await page.evaluate(() => window.opened)).length, 2);

    await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
    assert.equal(await selectedHeading(page).count(), 0);
    await remount(page);
    assert.equal(await selectedHeading(page).count(), 0);
    assert.deepEqual(errors, []);
  });

test('a remembered selection never leaks into a foreign scope and returns with its own', {
  skip: !process.env.T3_ROOT, timeout: 90000,
}, async t => {
  const { page, errors } = await mountSquad(t);
  await page.evaluate(() => window.show());
  await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
  assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
  for (const foreign of [
    { ...scope, threadId: 'other-thread' },
    { ...scope, projectId: 'other-project' },
    { ...scope, environmentId: 'other-env' },
  ]) {
    await page.evaluate(() => window.unmount());
    await page.evaluate(next => window.show(next), foreign);
    await page.getByRole('region', { name: 'Agent roster' }).waitFor();
    assert.equal(await selectedHeading(page).count(), 0, JSON.stringify(foreign));
  }
  await remount(page);
  assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
  assert.deepEqual(errors, []);
});

test('a browser reload restores the scoped selection without replaying request navigation', {
  skip: !process.env.T3_ROOT, timeout: 90000,
}, async t => {
  const { page, errors, install } = await mountSquad(t);
  await page.evaluate(() => window.show());
  await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
  await attention(page).getByRole('button', { name: 'Open request' }).click();

  await page.reload();
  await page.waitForFunction(() => typeof window.mount === 'function');
  await install();
  await page.evaluate(next => window.show(next), { ...scope, environmentId: 'other-env' });
  await attention(page).waitFor();
  assert.equal(await selectedHeading(page).count(), 0);
  await remount(page);
  assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
  assert.doesNotMatch(await focusedRequest(page), /root-approval/);
  assert.deepEqual(await page.evaluate(() => window.opened), []);
  assert.deepEqual(errors, []);
});

test('a remembered selection is released when project access is revoked and never replaced by another actor',
  { skip: !process.env.T3_ROOT, timeout: 90000 }, async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => window.show());
    await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    await remount(page);
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');

    await page.evaluate(() => { window.mode = 'denied'; window.refresh(); });
    await page.getByText('Project evidence is unavailable for this project.').waitFor();
    assert.equal(await attention(page).count(), 0);
    await page.evaluate(() => { window.mode = 'ready'; });
    await page.evaluate(() => window.unmount());
    await page.evaluate(() => window.show());
    await attention(page).waitFor();
    assert.equal(await selectedHeading(page).count(), 0, 'the revoked selection came back');

    await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
    await page.evaluate(() => {
      window.roster = window.roster.filter(actor => actor.name !== 'Grandchild');
      window.requests = [];
      window.unmount();
    });
    await page.evaluate(() => window.show());
    await page.getByRole('heading', { name: 'Selected agent unavailable' }).waitFor();
    assert.equal(await selectedHeading(page).filter({ hasText: /^(Lead|Delegate)$/ }).count(), 0);
    assert.deepEqual(errors, []);
  });
