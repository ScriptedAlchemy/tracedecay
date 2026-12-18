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
async function showRequests(page) {
  const requests = page.getByRole('button', { name: 'Requests', exact: true });
  await requests.or(attention(page)).first().waitFor();
  if (!await attention(page).isVisible()) await requests.click();
  await attention(page).waitFor();
}
async function remount(page, next) {
  await page.evaluate(() => window.unmount());
  await page.getByRole('region', { name: 'Attention' }).waitFor({ state: 'detached' });
  await page.evaluate(next => window.show(next), next ?? scope);
  await showRequests(page);
}

test('the emitted panel keeps its scoped selection across ordinary remounts and returns focus to a request once',
  { skip: !process.env.T3_ROOT, timeout: 90000 }, async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => window.show());
    await showRequests(page);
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

    await showRequests(page);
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
  await showRequests(page);
  await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
  assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
  for (const foreign of [
    { ...scope, threadId: 'other-thread' },
    { ...scope, projectId: 'other-project' },
    { ...scope, environmentId: 'other-env' },
  ]) {
    await remount(page, foreign);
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
  await showRequests(page);
  await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
  await attention(page).getByRole('button', { name: 'Open request' }).click();

  await page.reload();
  await page.waitForFunction(() => typeof window.mount === 'function');
  await install();
  await page.evaluate(next => window.show(next), { ...scope, environmentId: 'other-env' });
  await showRequests(page);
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
    await showRequests(page);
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
    await showRequests(page);
    assert.equal(await selectedHeading(page).count(), 0, 'the revoked selection came back');

    await showRequests(page);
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

test('the project page opens the exact owner and restores the selected agent and request on return',
  { skip: !process.env.T3_ROOT, timeout: 90000 }, async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => {
      window.show = () => window.mount(window.client, {
        scope: { environmentId: 'env', projectId: 'project' },
        ...(window.navigate && { openRuntimeRequest: window.navigate }),
      }, 'navigation.page');
      return window.show();
    });
    await showRequests(page);
    const open = attention(page).getByRole('button', { name: 'Open request' });
    assert.equal(await open.count(), 0, 'hosts without request navigation remain read-only');
    await page.evaluate(() => {
      window.navigate = async owner => {
        window.opened.push(owner);
        return window.refuse ? { status: 'refused', reason: 'unavailable' } : { status: 'completed' };
      };
      window.refuse = true;
      return window.show();
    });
    await showRequests(page);
    await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
    await open.click();
    await attention(page).getByRole('alert').waitFor();
    await remount(page);
    assert.doesNotMatch(await focusedRequest(page), /root-approval/);

    await page.evaluate(() => { window.refuse = false; });
    await open.focus();
    await page.keyboard.press('Enter');
    const owner = { environmentId: 'env', projectId: 'project', threadId: 'lead', requestId: 'root-approval' };
    assert.deepEqual(await page.evaluate(() => window.opened), [owner, owner]);
    await remount(page);
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.match(await focusedRequest(page), /root-approval/);
    await remount(page);
    assert.doesNotMatch(await focusedRequest(page), /root-approval/);
    assert.deepEqual(errors, []);
  });

test('the town keeps a blocked grandchild reachable among fifty residents and revalidates after missed events',
  { skip: !process.env.T3_ROOT, timeout: 90000 }, async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => {
      for (let i = 3; i < 50; i++) window.roster.push({
        ...window.roster[1], id: JSON.stringify(['thread', 'worker-' + i]), name: 'Worker ' + i,
      });
      const read = window.client.invoke;
      window.client.invoke = async (...args) => {
        if (args[1].localId === 'squad' && window.mode === 'retrying')
          return { ok: true, value: { revision: 1, state: 'retrying', threads: [], next: null } };
        return read(...args);
      };
      return window.show();
    });
    await page.locator('.td-town[data-ready=true]').waitFor();
    const button = name => page.getByRole('button', { name, exact: true });
    for (const width of [320, 460, 1080]) {
      await page.setViewportSize({ width, height: 780 });
      const layout = await page.locator('.td-village').evaluate(town => {
        const { width, height } = town.getBoundingClientRect();
        const canvas = town.querySelector('canvas').getBoundingClientRect();
        const dock = town.querySelector('.td-village-dock').getBoundingClientRect();
        return { full: canvas.width === width && canvas.height === height,
          fits: dock.width <= width && dock.bottom <= canvas.bottom && dock.left >= canvas.left };
      });
      assert.deepEqual(layout, { full: true, fits: true });
    }
    await button('Residents').click();
    await page.getByRole('searchbox', { name: 'Find an agent' }).fill('Grandchild');
    await page.getByRole('region', { name: 'Agent roster' }).getByRole('button', { name: /^Grandchild,/ }).click();
    await page.getByText('1 pending request · View').click();
    await button('Open request').click();
    assert.deepEqual(await page.evaluate(() => window.opened),
      [{ kind: 'runtime-request', environmentId: 'env', threadId: 'lead', requestId: 'root-approval' }]);
    await remount(page);
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.match(await focusedRequest(page), /root-approval/);
    await page.evaluate(() => { window.mode = 'retrying'; window.refresh(); });
    await page.getByText('Showing stale observations').waitFor();
    assert.equal(await button('Open request').count(), 0);
    await page.evaluate(() => { window.requests = []; window.mode = 'ready'; window.refresh(); });
    await page.getByText('No requests observed.').waitFor();
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.equal(await button('Open request').count(), 0);
    assert.deepEqual(errors, []);
  });

test('a lost WebGL context shows an active map and keeps request navigation available',
  { skip: !process.env.T3_ROOT, timeout: 90000 }, async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => window.show());
    await page.locator('.td-town[data-ready=true] canvas').dispatchEvent('webglcontextlost');
    await page.getByText(/3D is unavailable/).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Map', exact: true }).getAttribute('aria-pressed'), 'true');
    await attention(page).getByRole('button', { name: 'Open request' }).click();
    assert.equal(await page.evaluate(() => window.opened[0].requestId), 'root-approval');
    await page.getByRole('button', { name: 'Village' }).click();
    await page.locator('.td-town[data-ready=true]').waitFor();
    assert.deepEqual(errors, []);
  });

test('a grandchild’s recorded edit leads to its verified symbol and cited run in the emitted town',
  { skip: !process.env.T3_ROOT, timeout: 90000 }, async t => {
    const { file, lineage, history } = await import('./residentEvidenceFixture.mjs');
    const { page, errors } = await mountSquad(t);
    await page.evaluate(({ observation, trace, summary }) => {
      window.roster[2].files = [observation];
      window.evidenceReads = [];
      const invoke = window.client.invoke;
      window.client.availability = (_identity, operation) => ({ available: operation.localId === 'expand-delegation' });
      window.client.invoke = async (identity, operation, input, options) => {
        if (operation.localId !== 'expand-delegation') return invoke(identity, operation, input, options);
        window.evidenceReads.push({ scope: options.scope, input });
        return { ok: true, value: input.read === 'lineage' ? trace : summary };
      };
      return window.show();
    }, {
      observation: file('grandchild', 'patch', 'src/lib.rs'),
      trace: lineage('grandchild', [['patch', ['sym-load']], ['other-edit', ['sym-run']]]),
      summary: history('grandchild'),
    });
    await showRequests(page);
    await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
    await page.getByText('Edit evidence', { exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.evidenceReads), []);
    await page.getByRole('button', { name: 'Trace symbols' }).click();
    await page.getByText('lib::load', { exact: true }).waitFor();
    assert.equal(await page.getByText('lib::run', { exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Expand run summary' }).click();
    await page.getByText('Please keep load pure.', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.evidenceReads), [
      { scope, input: { threadId: 'grandchild', read: 'lineage', input: { filePath: 'src/lib.rs' } } },
      { scope, input: { threadId: 'grandchild', read: 'history', input: { runId: 'run-1', maxChars: 2000 } } },
    ]);
    assert.deepEqual(errors, []);
  });

test('a delayed workspace request only restores focus after the host confirms navigation',
  { skip: !process.env.T3_ROOT, timeout: 90000 }, async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => {
      const props = window.props;
      window.props = scope => ({
        ...props(scope),
        actions: { openResource() {
          const { promise, resolve } = Promise.withResolvers();
          window.finish = resolve;
          return { status: 'pending', result: promise };
        } },
      });
      return window.show();
    });
    await showRequests(page);
    const open = attention(page).getByRole('button', { name: 'Open request' });
    await open.click();
    assert.equal(await attention(page).getByRole('alert').count(), 0);
    await page.evaluate(() => window.finish({ status: 'refused', reason: 'unavailable' }));
    await attention(page).getByRole('alert').waitFor();
    await remount(page);
    assert.doesNotMatch(await focusedRequest(page), /root-approval/);
    await open.click();
    await page.evaluate(() => window.finish({ status: 'completed' }));
    await remount(page);
    assert.match(await focusedRequest(page), /root-approval/);
    assert.deepEqual(errors, []);
  });

test('a threadless project page opens the selected resident’s current file in its owning checkout',
  { skip: !process.env.T3_ROOT, timeout: 90000 }, async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => {
      const child = window.roster[2];
      child.checkout = { id: 'child', name: 'Child', digest: 'a'.repeat(64), branch: 'child' };
      child.files = [{ id: 'edit', kind: 'file_change', checkoutId: 'child', status: 'completed',
        at: '2026-12-12T00:00:00Z', path: 'src/lib.rs' }];
      const invoke = window.client.invoke;
      window.client.invoke = async (...args) => {
        const result = await invoke(...args);
        if (result.ok) result.value.threads.push({ ...result.value.threads[0],
          threadId: 'grandchild', actors: [child], requests: [] });
        return result;
      };
      window.show = () => window.mount(window.client, {
        scope: { environmentId: 'env', projectId: 'project' },
        openSource: async destination => {
          window.opened.push(destination);
          return window.allow ? { status: 'completed' } : { status: 'refused', reason: 'scope-mismatch' };
        },
      }, 'navigation.page');
      return window.show();
    });
    await page.getByRole('button', { name: 'Residents', exact: true }).click();
    await page.getByRole('region', { name: 'Agent roster' }).getByRole('button', { name: /^Grandchild,/ }).click();
    await page.getByRole('button', { name: 'Inspect current file' }).click();
    await page.getByText(/could not open this file .*scope-mismatch/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.opened), [{
      kind: 'workspace', environmentId: 'env', projectId: 'project', threadId: 'grandchild',
      checkoutDigest: 'a'.repeat(64), path: 'src/lib.rs',
    }]);
    const inspect = page.getByRole('button', { name: 'Inspect current file' });
    async function back() {
      await page.evaluate(() => window.unmount());
      await inspect.waitFor({ state: 'detached' });
      await page.evaluate(() => window.show());
      await inspect.waitFor();
      await page.locator('.td-town[data-ready=true]').waitFor();
    }
    await back();
    assert.equal(await inspect.evaluate(button => button === document.activeElement), false);
    await page.evaluate(() => { window.allow = true; });
    const label = page.locator('.td-town-label[aria-pressed=true]');
    await label.waitFor();
    const center = () => label.evaluate(node => node.getBoundingClientRect().y);
    const initial = await center();
    await page.getByRole('button', { name: 'Zoom in' }).click();
    await page.waitForFunction(y => {
      const label = document.querySelector('.td-town-label[aria-pressed=true]');
      return label && Math.abs(label.getBoundingClientRect().y - y) > 5;
    }, initial);
    await inspect.click();
    await back();
    await page.waitForFunction(() => document.activeElement?.textContent === 'Inspect current file');
    await label.waitFor();
    assert.ok(Math.abs(await center() - initial) > 5, 'kept the custom zoom on return');
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    await back();
    assert.equal(await inspect.evaluate(button => button === document.activeElement), false);
    await inspect.click();
    await page.evaluate(() => { window.roster[2].checkout.digest = 'b'.repeat(64); });
    await back();
    assert.equal(await inspect.evaluate(button => button === document.activeElement), false);
    assert.deepEqual(errors, []);
  });
