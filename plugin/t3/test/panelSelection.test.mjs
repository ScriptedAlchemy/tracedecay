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
    window.readScopes = [];
    window.readSignals = [];
    window.client = {
      commandAvailability: () => ({ available: false }),
      async invoke(_identity, operation, _input, options) {
        if (operation.localId !== 'squad') return { ok: false, code: 'forbidden', retryable: false };
        window.readScopes.push(options.scope);
        window.readSignals.push(options.signal);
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
      actions: { openResource(resource) {
        window.opened.push(resource);
        if (window.finish) return { status: 'pending', result: new Promise(resolve => {
          window.finish[resource.requestId] = resolve;
        }) };
        return { status: 'completed' };
      } },
    });
    window.show = (next = scope) => window.mount(window.client, window.props(next));
    window.showProject = (next = { environmentId: scope.environmentId, projectId: scope.projectId }) => window.mount(window.client, {
      scope: next,
      actions: { async openRuntimeRequest(resource) {
        if (window.refuseRequest) return { status: 'refused', reason: 'unavailable' };
        window.opened.push(resource);
        return window.projectRequestResult ?? { status: 'completed' };
      } },
      openPluginView: async () => false,
    }, 'navigation.page');
  }, scope);
  await install();
  return { page, errors, install };
}

const selectedHeading = page => page.getByRole('region', { name: 'Selected agent' }).locator('h3');
const attention = page => page.getByRole('region', { name: 'Attention' });
async function openAttention(page) {
  const requests = page.getByRole('button', { name: 'Requests', exact: true });
  await requests.waitFor();
  if (!await attention(page).isVisible()) await requests.click();
  await attention(page).waitFor();
}
const focusedRequest = page => page.evaluate(() => {
  const active = document.activeElement;
  return active?.textContent === 'Open request' ? active.closest('li')?.textContent ?? '' : (active?.tagName ?? '');
});
async function remount(page, next) {
  await page.evaluate(() => window.unmount());
  await page.getByRole('region', { name: 'Attention' }).waitFor({ state: 'detached' });
  await page.evaluate(next => window.show(next), next ?? scope);
  await openAttention(page);
}

async function changeScope(page, next) {
  await page.evaluate(async next => {
    window.previousScopeRead = window.readSignals.at(-1);
    await window.show(next);
  }, next);
  // root.render schedules a commit. The old read's cancellation and a new
  // live read establish that the new scope, rather than the old DOM, is ready.
  await page.waitForFunction(() => window.previousScopeRead.aborted &&
    window.readSignals.some(signal => signal !== window.previousScopeRead && !signal.aborted));
  await openAttention(page);
}

test('the project page opens the exact owning request and restores only its own project selection',
  { skip: !process.env.T3_ROOT, timeout: 90000 }, async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => {
      window.requests[0].owner.threadId = 'grandchild';
      window.requests[0].owner.requestId = 'deep-request';
      window.showProject();
    });
    await openAttention(page);
    await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
    await attention(page).getByRole('button', { name: 'Open request' }).click();
    assert.deepEqual(await page.evaluate(() => window.opened), [
      { kind: 'runtime-request', environmentId: 'env', threadId: 'grandchild', requestId: 'deep-request' },
    ]);
    assert.ok((await page.evaluate(() => window.readScopes)).every(value =>
      value.type === 'project' && value.environmentId === 'env' && value.projectId === 'project' && !('threadId' in value)));

    await page.evaluate(() => window.unmount());
    await attention(page).waitFor({ state: 'detached' });
    await page.evaluate(() => window.showProject({ environmentId: 'env', projectId: 'other-project' }));
    await openAttention(page);
    assert.equal(await selectedHeading(page).count(), 0);
    await page.evaluate(() => window.unmount());
    await attention(page).waitFor({ state: 'detached' });
    await page.evaluate(() => window.showProject());
    await openAttention(page);
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.match(await focusedRequest(page), /deep-request/);

    await page.evaluate(() => { window.refuseRequest = true; });
    await attention(page).getByRole('button', { name: 'Open request' }).click();
    await attention(page).getByRole('alert').waitFor();
    assert.equal((await page.evaluate(() => window.opened)).length, 1);
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');

    await page.evaluate(() => {
      window.refuseRequest = false;
      window.projectRequestResult = { status: 'completed', returnFocus: false };
    });
    await attention(page).getByRole('button', { name: 'Open request' }).click();
    await attention(page).getByRole('alert').waitFor({ state: 'detached' });
    assert.equal((await page.evaluate(() => window.opened)).length, 2);
    await page.evaluate(() => window.unmount());
    await attention(page).waitFor({ state: 'detached' });
    await page.evaluate(() => window.showProject());
    await selectedHeading(page).waitFor();
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.equal(await page.getByRole('button', { name: 'Requests', exact: true }).getAttribute('aria-expanded'), 'false');
    assert.doesNotMatch(await focusedRequest(page), /deep-request/);
    assert.deepEqual(errors, []);
  });

test('the emitted panel keeps its scoped selection across ordinary remounts and returns focus to a request once',
  { skip: !process.env.T3_ROOT, timeout: 90000 }, async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => window.show());
    await openAttention(page);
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

test('only the newest workspace request can restore focus once after an asynchronous departure',
  { skip: !process.env.T3_ROOT, timeout: 90000 }, async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => {
      const [request] = window.requests;
      window.requests = ['older', 'newer'].map(requestId =>
        ({ ...request, owner: { ...request.owner, requestId } }));
      window.finish = {};
      return window.show();
    });
    const card = id => attention(page).getByRole('listitem').filter({ hasText: id });
    const open = id => card(id).getByRole('button', { name: 'Open request' });
    const returnToAgent = async () => {
      await remount(page);
      assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
      assert.doesNotMatch(await focusedRequest(page), /older|newer/);
    };

    await openAttention(page);
    await open('older').click();
    await card('newer').getByRole('button', { name: 'Grandchild' }).click();
    await page.evaluate(() => window.finish.older({ status: 'completed' }));
    await returnToAgent();

    await open('older').click();
    await open('newer').click();
    await returnToAgent();
    await page.evaluate(() => window.finish.newer({ status: 'completed' }));
    await open('newer').and(page.locator(':focus')).waitFor();
    await page.evaluate(() => window.finish.older({ status: 'completed' }));
    assert.match(await focusedRequest(page), /newer/);
    await returnToAgent();

    await open('older').click();
    await card('older').getByRole('button', { name: 'Opening…' }).waitFor();
    await page.evaluate(() => window.finish.older({ status: 'refused', reason: 'unavailable' }));
    await card('older').getByRole('alert').waitFor();
    await returnToAgent();

    await open('newer').click();
    await page.evaluate(() => window.finish.newer({ status: 'completed', returnFocus: false }));
    await open('newer').waitFor();
    assert.equal(await card('newer').getByRole('alert').count(), 0);
    await returnToAgent();
    assert.deepEqual(errors, []);
  });

test('a remembered selection never leaks into a foreign scope and returns with its own', {
  skip: !process.env.T3_ROOT, timeout: 90000,
}, async t => {
  const { page, errors } = await mountSquad(t);
  await page.evaluate(() => window.show());
  await openAttention(page);
  await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
  assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
  for (const foreign of [
    { ...scope, threadId: 'other-thread' },
    { ...scope, projectId: 'other-project' },
    { ...scope, environmentId: 'other-env' },
  ]) {
    await remount(page, foreign);
    assert.equal(await selectedHeading(page).count(), 0, JSON.stringify(foreign));
    await page.getByRole('button', { name: 'Agents', exact: true }).click();
    await page.getByRole('region', { name: 'Agent roster' })
      .getByRole('button', { name: 'Delegate, codex, running', exact: true }).click();
    assert.equal(await selectedHeading(page).textContent(), 'Delegate');
  }
  await remount(page);
  assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
  await remount(page, { ...scope, threadId: 'other-thread' });
  assert.equal(await selectedHeading(page).textContent(), 'Delegate');
  assert.deepEqual(await page.evaluate(() => window.opened), []);
  assert.deepEqual(errors, []);
});

test('an in-place thread scope change clears selection and restores only that thread’s remembered choice', {
  skip: !process.env.T3_ROOT, timeout: 90000,
}, async t => {
  const { page, errors } = await mountSquad(t);
  await page.evaluate(() => window.show());
  await openAttention(page);
  await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
  assert.equal(await selectedHeading(page).textContent(), 'Grandchild');

  const foreign = { ...scope, threadId: 'other-thread' };
  await changeScope(page, foreign);
  assert.equal(await selectedHeading(page).count(), 0);
  await page.getByRole('button', { name: 'Agents', exact: true }).click();
  await page.getByRole('region', { name: 'Agent roster' })
    .getByRole('button', { name: 'Delegate, codex, running', exact: true }).click();
  assert.equal(await selectedHeading(page).textContent(), 'Delegate');
  await changeScope(page, scope);
  assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
  await changeScope(page, foreign);
  assert.equal(await selectedHeading(page).textContent(), 'Delegate');
  assert.deepEqual(await page.evaluate(() => window.opened), []);
  assert.deepEqual(errors, []);
});

test('a browser reload restores the scoped selection without replaying request navigation', {
  skip: !process.env.T3_ROOT, timeout: 90000,
}, async t => {
  const { page, errors, install } = await mountSquad(t);
  await page.evaluate(() => window.show());
  await openAttention(page);
  await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
  await attention(page).getByRole('button', { name: 'Open request' }).click();

  await page.reload();
  await page.waitForFunction(() => typeof window.mount === 'function');
  await install();
  await page.evaluate(next => window.show(next), { ...scope, environmentId: 'other-env' });
  await openAttention(page);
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
    await openAttention(page);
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
    await openAttention(page);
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

test('the emitted village follows the local operator without replaying an agent action',
  { skip: !process.env.T3_ROOT, timeout: 90000 }, async t => {
    const { page, errors } = await mountSquad(t);
    const signal = kind => page.evaluate(({ scope, kind }) => window.mount(window.client, {
      ...window.props(scope), ...(kind && { operatorActivity: { kind } }),
    }), { scope, kind });
    await signal('composing');
    const operator = page.locator('.td-town-operator');
    await operator.waitFor();
    assert.match(await operator.textContent(), /composing · Lead/);
    for (const [kind, label] of [
      ['sent', /sent a message/], ['pr', /reviewing a pull request/],
      ['terminal', /at the terminal/], ['approved', /approved a request/], ['focused', /here/],
    ]) {
      await signal(kind);
      await operator.filter({ hasText: label }).waitFor();
      assert.match(await operator.textContent(), /· Lead/);
    }
    await signal(null);
    await operator.waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate(() => window.opened), []);
    assert.deepEqual(errors, []);
  });
