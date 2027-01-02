import assert from 'node:assert/strict';
import type { Page } from '@playwright/test';
import { test, type TestContext } from '@rstest/core';
import { openPanel } from '../openPanel.mjs';

const scope = { environmentId: 'env', projectId: 'project', threadId: 'lead' };

type Scope = typeof scope;
type ReadScope = { type?: string; environmentId: string; projectId: string; threadId?: string | undefined };
type Outcome = { status: string; reason?: string; returnFocus?: boolean };
type Settle = (outcome: Outcome) => void;
type Resource = { kind: string; requestId: string; [field: string]: unknown };
type FileChange = { id: string; kind: string; path: string; status: string; at: string; checkoutId: string | null };
type Actor = {
  id: string; name: string; provider: string; parentId: string | null; link: string; status: string | null;
  startedAt: null; endedAt: null; files?: FileChange[];
  checkout?: { id: string; name: string; digest: string; branch: string };
};
type AttentionRequest = {
  owner: { environmentId: string; projectId: string; threadId: string; requestId: string };
  kind: string; reason: string;
  implicated: { actorId: string; precision: string };
  response: { type: string };
};
type Thread = {
  type: string; threadId: string; revision: string; watermark: number; gaps: never[]; operations: never[];
  actors: Actor[]; requests: AttentionRequest[];
};
type Reply =
  | { ok: false; code: string; retryable: boolean }
  | { ok: true; value: { revision: number; state: string; next: null; threads: Thread[] } | object };
type Operation = { localId: string };
type Client = {
  availability?: (identity: unknown, operation: Operation) => { available: boolean };
  commandAvailability: () => { available: boolean };
  invoke: (identity: unknown, operation: Operation, input: object,
    options: { scope: ReadScope; signal: AbortSignal }) => Promise<Reply>;
};
type OpenDestination = (destination: Resource) => Promise<Outcome>;
type Actions = {
  openRuntimeRequest?: OpenDestination;
  openSource?: OpenDestination;
};
type Props = {
  scope: ReadScope;
  activity?: { subscribe: (refresh: () => void) => () => void };
  actions?: Actions;
  projects?: { getSnapshot: () => { projectId: string; label: string }[]; subscribe: () => () => void };
  go?: (id: string) => Promise<Outcome>;
  operatorPresence?: string;
  operatorActivity?: { kind: string };
};

declare const window: Window & typeof globalThis & {
  client: Client;
  roster: Actor[];
  requests: AttentionRequest[];
  resident: (index: number) => Actor;
  request: () => AttentionRequest;
  mode: string;
  opened: Resource[];
  readScopes: ReadScope[];
  readSignals: AbortSignal[];
  props: (scope: ReadScope) => Props & { actions: Actions };
  show: (next?: ReadScope) => Promise<void>;
  showProject: (next?: ReadScope) => Promise<void>;
  showTravel: (threadId: string | undefined, authorized: boolean) => Promise<void>;
  mount: (client: Client, state: Props) => Promise<void>;
  unmount: () => Promise<void>;
  refresh: () => void;
  finish?: Record<string, Settle>;
  settle: (requestId: string, outcome: Outcome) => void;
  finishOpen: Settle;
  finishSource: Settle;
  delaySource: boolean;
  allow: boolean;
  refuse: boolean;
  refuseRequest: boolean;
  projectRequestResult: Outcome;
  navigate: OpenDestination;
  visits: string[];
  previousScopeRead: AbortSignal | undefined;
  requestRead: AbortSignal | undefined;
  evidenceReads: { operation: string; scope: ReadScope; input: object }[];
};

async function mountSquad(t: TestContext) {
  const page = await openPanel(t);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const install = () => page.evaluate(scope => {
    const actorId = (id: string) => JSON.stringify(['thread', id]);
    const actor = (id: string, name: string, parent: string | null = null, status = 'idle'): Actor => ({
      id: actorId(id), name, provider: 'codex', parentId: parent && actorId(parent),
      link: parent ? 'linked' : 'root', status, startedAt: null, endedAt: null,
    });
    const owner = (threadId: string, requestId: string) => ({ environmentId: 'env', projectId: 'project', threadId, requestId });
    const request = (threadId: string, requestId: string, actor: string, kind: string): AttentionRequest => ({
      owner: owner(threadId, requestId), kind, reason: kind + ' evidence',
      implicated: { actorId: actorId(actor), precision: 'exact' }, response: { type: 'live' },
    });
    const everyone = [
      actor('lead', 'Lead'), actor('delegate', 'Delegate', 'lead', 'running'),
      actor('grandchild', 'Grandchild', 'delegate', 'waiting'),
    ];
    window.roster = everyone;
    window.resident = index => {
      const resident = window.roster[index];
      if (!resident) throw new Error('No resident at ' + index);
      return resident;
    };
    window.request = () => {
      const [first] = window.requests;
      if (!first) throw new Error('No observed request');
      return first;
    };
    window.settle = (requestId, outcome) => {
      const finish = window.finish?.[requestId];
      if (!finish) throw new Error('No pending navigation for ' + requestId);
      finish(outcome);
    };
    window.requests = [request('lead', 'root-approval', 'grandchild', 'Nested approval')];
    window.mode = 'ready';
    window.opened = [];
    window.readScopes = [];
    window.readSignals = [];
    window.client = {
      commandAvailability: () => ({ available: false }),
      async invoke(_identity, operation, _input, options) {
        if (operation.localId !== 'roster') return { ok: false, code: 'forbidden', retryable: false };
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
      actions: { async openRuntimeRequest(resource) {
        if (window.refuseRequest) return { status: 'refused', reason: 'unavailable' };
        window.opened.push(resource);
        if (window.finish) return new Promise<Outcome>(resolve => {
          if (!window.finish) throw new Error('Deferred navigation was turned off');
          window.finish[resource.requestId] = resolve;
        });
        return window.projectRequestResult ?? { status: 'completed' };
      } },
    });
    window.show = (next = scope) => window.mount(window.client, window.props(next));
    window.showProject = (next = { environmentId: scope.environmentId, projectId: scope.projectId }) => window.show(next);
  }, scope);
  await install();
  return { page, errors, install };
}

const selectedHeading = (page: Page) => page.getByRole('region', { name: 'Selected agent' }).locator('h3');
const attention = (page: Page) => page.getByRole('region', { name: 'Needs you' });

test.skipIf(!process.env.T3_ROOT)('the world sends only the selected project ID to T3, with a thread in hand and without one', async t => {
    const { page } = await mountSquad(t);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(scope => {
      window.visits = [];
      const projects = [
        { projectId: scope.projectId, label: 'Orchard' },
        { projectId: 'another-orchard', label: 'Orchard' },
      ];
      const list = { getSnapshot: () => projects, subscribe: () => () => {} };
      window.showTravel = (threadId, authorized) => window.mount(window.client, {
        ...window.props({ ...scope, threadId }),
        async go(id) {
          window.visits.push(id);
          return { status: 'refused', reason: 'unavailable' };
        },
        ...(authorized && { projects: list }),
      });
    }, scope);
    const picker = page.getByRole('combobox', { name: 'Project', exact: true });
    const visit = page.getByRole('button', { name: 'Visit project', exact: true });
    const overview = page.getByRole('button', { name: 'Map overview' });
    const walk = page.getByRole('button', { name: 'Walk Bramblewick' });
    for (const [index, threadId] of [scope.threadId, undefined].entries()) {
      await page.evaluate(threadId => window.showTravel(threadId, true), threadId);
      await picker.waitFor();
      assert.equal(await picker.inputValue(), scope.projectId);
      assert.deepEqual(await picker.locator('option').allTextContents(), [
        'Orchard · project (current)', 'Orchard · another-orchard',
      ]);
      await picker.selectOption({ label: 'Orchard · another-orchard' });
      await overview.or(walk).first().waitFor();
      if (await walk.isVisible()) await walk.click();
      await overview.click();
      await walk.waitFor();
      assert.equal(await picker.inputValue(), 'another-orchard');
      assert.equal(await page.evaluate(() => window.visits.length), index);
      await visit.click();
      await page.getByText('This project is no longer available.').waitFor();
      assert.equal((await page.evaluate(() => window.visits)).at(index), 'another-orchard');
      await page.evaluate(threadId => window.showTravel(threadId, false), threadId);
      await page.getByText('Project navigation is unavailable.').waitFor();
      assert.equal(await picker.isDisabled(), true);
    }
    await page.evaluate(() => {
      window.mode = 'denied';
      window.showTravel('lead', true);
      window.refresh();
    });
    await page.getByText('Project evidence is unavailable for this project.').waitFor();
    await picker.selectOption('another-orchard');
    await visit.click();
    assert.equal((await page.evaluate(() => window.visits)).at(2), 'another-orchard');
  }, 90000);

async function openAttention(page: Page) {
  const requests = page.getByRole('button', { name: 'Requests', exact: true });
  await requests.waitFor();
  if (!await attention(page).isVisible()) await requests.click();
  await attention(page).waitFor();
}
const focusedRequest = (page: Page) => page.evaluate(() => {
  const active = document.activeElement;
  return active?.textContent === 'Open request' ? active.closest('li')?.textContent ?? '' : (active?.tagName ?? '');
});
/** T3 takes the world off the screen when a request covers it on a narrow window, and ends its scene after a while. */
const takeAway = (page: Page, away = true) => page.evaluate(away => { document.getElementById('root')!.hidden = away; }, away);
async function remount(page: Page, next?: Scope) {
  await page.evaluate(() => window.unmount());
  await page.getByRole('region', { name: 'Needs you' }).waitFor({ state: 'detached' });
  await takeAway(page, false);
  await page.evaluate(next => window.show(next), next ?? scope);
  await openAttention(page);
}
/** Opens the request under the pointer while T3 covers the world with it. */
async function leaveFor(page: Page, open: () => Promise<void>) {
  await page.evaluate(() => { window.finish = {}; });
  await open();
  await page.waitForFunction(() => Object.keys(window.finish ?? {}).length === 1);
  await takeAway(page);
  await page.evaluate(async () => {
    const [finish] = Object.values(window.finish ?? {});
    delete window.finish;
    finish!({ status: 'completed' });
    await new Promise(done => setTimeout(done));
  });
}

async function changeScope(page: Page, next: Scope) {
  await page.evaluate(async next => {
    window.previousScopeRead = window.readSignals.at(-1);
    // T3 binds another client to each thread.
    window.client = { ...window.client };
    await window.show(next);
  }, next);
  // root.render schedules a commit. The old read's cancellation and a new
  // live read establish that the new scope, rather than the old DOM, is ready.
  await page.waitForFunction(() => window.previousScopeRead?.aborted === true &&
    window.readSignals.some(signal => signal !== window.previousScopeRead && !signal.aborted));
  await openAttention(page);
}

test.skipIf(!process.env.T3_ROOT)('without a thread the world opens the exact owning request and restores only its own project selection', async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => {
      window.request().owner.threadId = 'grandchild';
      window.request().owner.requestId = 'deep-request';
      window.showProject();
    });
    await openAttention(page);
    await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
    await leaveFor(page, () => attention(page).getByRole('button', { name: 'Open request' }).click());
    assert.deepEqual(await page.evaluate(() => window.opened), [
      { kind: 'runtime-request', environmentId: 'env', projectId: 'project', threadId: 'grandchild', requestId: 'deep-request' },
    ]);
    assert.ok((await page.evaluate(() => window.readScopes)).every(value =>
      value.type === 'project' && value.environmentId === 'env' && value.projectId === 'project' && !('threadId' in value)));

    await page.evaluate(() => window.unmount());
    await attention(page).waitFor({ state: 'detached' });
    await takeAway(page, false);
    await page.evaluate(() => window.showProject({ environmentId: 'env', projectId: 'other-project' }));
    await openAttention(page);
    assert.equal(await selectedHeading(page).count(), 0);
    await page.evaluate(() => window.unmount());
    await attention(page).waitFor({ state: 'detached' });
    await page.evaluate(() => window.showProject());
    await openAttention(page);
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.match(await focusedRequest(page), /Nested approval evidence/);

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
    assert.doesNotMatch(await focusedRequest(page), /Nested approval evidence/);
    assert.deepEqual(errors, []);
  }, 90000);

test.skipIf(!process.env.T3_ROOT)('the emitted world keeps its scoped selection across scenes and returns focus once to a request that covered it', async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => window.show());
    await openAttention(page);
    await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.deepEqual(await page.evaluate(() => window.opened), []);

    // The request opens beside the world or over it. Nothing was left, so a later scene claims no focus.
    const open = attention(page).getByRole('button', { name: 'Open request' });
    await open.click();
    await remount(page);
    assert.doesNotMatch(await focusedRequest(page), /Nested approval evidence/);

    await leaveFor(page, () => open.press('Enter'));
    const asked = { kind: 'runtime-request', environmentId: 'env', projectId: 'project', threadId: 'lead', requestId: 'root-approval' };
    assert.deepEqual(await page.evaluate(() => window.opened), [asked, asked]);

    await remount(page);
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.match(await focusedRequest(page), /Nested approval evidence/);
    await leaveFor(page, () => page.keyboard.press('Enter'));
    assert.equal((await page.evaluate(() => window.opened)).length, 3);

    await remount(page);
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.match(await focusedRequest(page), /Nested approval evidence/);

    await remount(page);
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.doesNotMatch(await focusedRequest(page), /Nested approval evidence/);
    await remount(page);
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.doesNotMatch(await focusedRequest(page), /Nested approval evidence/);
    assert.equal((await page.evaluate(() => window.opened)).length, 3);

    await openAttention(page);
    await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
    assert.equal(await selectedHeading(page).count(), 0);
    await remount(page);
    assert.equal(await selectedHeading(page).count(), 0);
    assert.deepEqual(errors, []);
  }, 90000);

test.skipIf(!process.env.T3_ROOT)('only the newest request that took the world away can restore focus, and once', async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => {
      const request = window.request();
      window.requests = ['older', 'newer'].map(requestId =>
        ({ ...request, reason: requestId + ' question', owner: { ...request.owner, requestId } }));
      window.finish = {};
      return window.show();
    });
    const card = (id: string) => attention(page).getByRole('listitem').filter({ hasText: id });
    const open = (id: string) => card(id).getByRole('button', { name: 'Open request' });
    const returnToAgent = async () => {
      await remount(page);
      assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
      assert.doesNotMatch(await focusedRequest(page), /older|newer/);
    };

    /** T3 answers after it has taken the world off the screen. */
    const settleAway = async (id: string, outcome: Outcome) => {
      await takeAway(page);
      await page.evaluate(async ({ id, outcome }) => {
        window.settle(id, outcome);
        await new Promise(done => setTimeout(done));
      }, { id, outcome });
    };
    await openAttention(page);
    await open('older').click();
    await card('newer').getByRole('button', { name: 'Grandchild' }).click();
    await settleAway('older', { status: 'completed' });
    await returnToAgent();

    await open('older').click();
    await open('newer').click();
    await settleAway('newer', { status: 'completed' });
    await settleAway('older', { status: 'completed' });
    await remount(page);
    assert.match(await focusedRequest(page), /newer/);
    await returnToAgent();

    await open('older').click();
    await card('older').getByRole('button', { name: 'Opening…' }).waitFor();
    await page.evaluate(() => window.settle('older', { status: 'refused', reason: 'unavailable' }));
    await card('older').getByRole('alert').waitFor();
    await returnToAgent();

    await page.evaluate(() => { window.requestRead = window.readSignals.at(-1); });
    await open('newer').click();
    await settleAway('newer', { status: 'completed', returnFocus: false });
    await takeAway(page, false);
    await open('newer').waitFor();
    assert.equal(await page.evaluate(() => window.requestRead?.aborted), false);
    assert.equal(await card('newer').getByRole('alert').count(), 0);
    await returnToAgent();
    assert.deepEqual(errors, []);
  }, 90000);

test.skipIf(!process.env.T3_ROOT)('a remembered selection never leaks into a foreign scope and returns with its own', async t => {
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
      .getByRole('button', { name: 'Delegate, codex, Working', exact: true }).click();
    assert.equal(await selectedHeading(page).textContent(), 'Delegate');
  }
  await remount(page);
  assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
  await remount(page, { ...scope, threadId: 'other-thread' });
  assert.equal(await selectedHeading(page).textContent(), 'Delegate');
  assert.deepEqual(await page.evaluate(() => window.opened), []);
  assert.deepEqual(errors, []);
}, 90000);

test.skipIf(!process.env.T3_ROOT)('an in-place thread scope change clears selection and restores only that thread’s remembered choice', async t => {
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
    .getByRole('button', { name: 'Delegate, codex, Working', exact: true }).click();
  assert.equal(await selectedHeading(page).textContent(), 'Delegate');
  await changeScope(page, scope);
  assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
  await changeScope(page, foreign);
  assert.equal(await selectedHeading(page).textContent(), 'Delegate');
  assert.deepEqual(await page.evaluate(() => window.opened), []);
  assert.deepEqual(errors, []);
}, 90000);

test.skipIf(!process.env.T3_ROOT)('a browser reload restores the scoped selection without replaying request navigation', async t => {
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
  assert.doesNotMatch(await focusedRequest(page), /Nested approval evidence/);
  assert.deepEqual(await page.evaluate(() => window.opened), []);
  assert.deepEqual(errors, []);
}, 90000);

test.skipIf(!process.env.T3_ROOT)('a remembered selection is released when project access is revoked and never replaced by another actor', async t => {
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

    await openAttention(page);
    await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
    await page.evaluate(() => {
      window.roster = window.roster.filter(actor => actor.name !== 'Grandchild');
      window.requests = [];
      return window.unmount();
    });
    await page.evaluate(() => window.show());
    await page.getByRole('heading', { name: 'Selected agent unavailable' }).waitFor();
    assert.equal(await selectedHeading(page).filter({ hasText: /^(Lead|Delegate)$/ }).count(), 0);
    assert.deepEqual(errors, []);
  }, 90000);

test.skipIf(!process.env.T3_ROOT)('without a thread the world opens the exact owner and restores the selected agent and request on return', async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => {
      window.show = () => window.mount(window.client, {
        scope: { environmentId: 'env', projectId: 'project' },
        ...(window.navigate && { actions: { openRuntimeRequest: window.navigate } }),
      });
      return window.show();
    });
    await openAttention(page);
    const open = attention(page).getByRole('button', { name: 'Open request' });
    assert.equal(await open.count(), 0, 'hosts without request navigation remain read-only');
    await page.evaluate(() => {
      window.navigate = async owner => {
        window.opened.push(owner);
        if (window.refuse) return { status: 'refused', reason: 'unavailable' };
        return new Promise(resolve => { window.finish = { [owner.requestId]: resolve }; });
      };
      window.refuse = true;
      return window.show();
    });
    await openAttention(page);
    await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
    await open.click();
    await attention(page).getByRole('alert').waitFor();
    await remount(page);
    assert.doesNotMatch(await focusedRequest(page), /Nested approval evidence/);

    await page.evaluate(() => { window.refuse = false; });
    await leaveFor(page, () => open.press('Enter'));
    const owner = { kind: 'runtime-request', environmentId: 'env', projectId: 'project', threadId: 'lead', requestId: 'root-approval' };
    assert.deepEqual(await page.evaluate(() => window.opened), [owner, owner]);
    await remount(page);
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.match(await focusedRequest(page), /Nested approval evidence/);
    await remount(page);
    assert.doesNotMatch(await focusedRequest(page), /Nested approval evidence/);
    assert.deepEqual(errors, []);
  }, 90000);

test.skipIf(!process.env.T3_ROOT)('the town keeps a blocked grandchild reachable among fifty residents and revalidates after missed events', async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => {
      for (let i = 3; i < 50; i++) window.roster.push({
        ...window.resident(1), id: JSON.stringify(['thread', 'worker-' + i]), name: 'Worker ' + i,
      });
      const read = window.client.invoke;
      window.client.invoke = async (...args) => {
        if (args[1].localId === 'roster' && window.mode === 'retrying')
          return { ok: true, value: { revision: 1, state: 'retrying', threads: [], next: null } };
        return read(...args);
      };
      return window.show();
    });
    await page.locator('.td-town[data-ready=true]').waitFor();
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    for (const width of [320, 460, 1080]) {
      await page.setViewportSize({ width, height: 780 });
      const layout = await page.locator('.td-town').evaluate(town => {
        const { width, height } = town.getBoundingClientRect();
        const drawing = town.querySelector('canvas');
        const header = town.closest('.td-squad')?.querySelector('.td-squad-header');
        if (!drawing || !header) throw new Error('The town has no canvas or header');
        const canvas = drawing.getBoundingClientRect();
        const dock = header.getBoundingClientRect();
        return { full: canvas.width === width && canvas.height === height,
          fits: dock.width <= width && dock.bottom <= canvas.bottom && dock.left >= canvas.left };
      });
      assert.deepEqual(layout, { full: true, fits: true });
    }
    await button('Agents').click();
    await page.getByRole('searchbox', { name: 'Find an agent' }).fill('Grandchild');
    await page.getByRole('region', { name: 'Agent roster' }).getByRole('button', { name: /^Grandchild,/ }).click();
    await openAttention(page);
    await leaveFor(page, () => button('Open request').click());
    assert.deepEqual(await page.evaluate(() => window.opened),
      [{ kind: 'runtime-request', environmentId: 'env', projectId: 'project', threadId: 'lead', requestId: 'root-approval' }]);
    await remount(page);
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.match(await focusedRequest(page), /Nested approval evidence/);
    await page.evaluate(() => { window.mode = 'retrying'; window.refresh(); });
    await page.getByText('Showing stale observations').waitFor();
    assert.equal(await button('Open request').count(), 0);
    await page.evaluate(() => { window.requests = []; window.mode = 'ready'; window.refresh(); });
    await page.getByText('No requests observed.').waitFor();
    assert.equal(await selectedHeading(page).textContent(), 'Grandchild');
    assert.equal(await button('Open request').count(), 0);
    assert.deepEqual(errors, []);
  }, 90000);

test.skipIf(!process.env.T3_ROOT)('a lost WebGL context shows an active map and keeps request navigation available', async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => window.show());
    await page.locator('.td-town[data-ready=true] canvas').dispatchEvent('webglcontextlost');
    await page.getByText(/3D is unavailable/).waitFor();
    await page.getByRole('region', { name: 'Squad map' }).waitFor();
    assert.equal(await page.locator('.td-town canvas').count(), 0);
    await openAttention(page);
    await attention(page).getByRole('button', { name: 'Open request' }).click();
    assert.equal(await page.evaluate(() => window.opened[0]?.requestId), 'root-approval');
    await page.getByRole('button', { name: 'Retry village', exact: true }).click();
    await page.locator('.td-town[data-ready=true]').waitFor();
    assert.deepEqual(errors, []);
  }, 90000);

test.skipIf(!process.env.T3_ROOT)('a grandchild’s recorded edit leads to its verified symbol and cited run in the emitted town', async t => {
    const { file, lineage, history } = await import('../residentEvidenceFixture.mjs');
    const { page, errors } = await mountSquad(t);
    await page.evaluate(({ observation, trace, summary }) => {
      window.resident(2).files = [observation];
      window.evidenceReads = [];
      const invoke = window.client.invoke;
      const replies = new Map<string, object>([['expand-delegation', trace], ['project-summary', summary]]);
      window.client.availability = (_identity, operation) => ({ available: replies.has(operation.localId) });
      window.client.invoke = async (identity, operation, input, options) => {
        const value = replies.get(operation.localId);
        if (!value) return invoke(identity, operation, input, options);
        window.evidenceReads.push({ operation: operation.localId, scope: options.scope, input });
        return { ok: true, value };
      };
      return window.show();
    }, {
      observation: file('grandchild', 'patch', 'src/lib.rs'),
      trace: lineage('grandchild', [['patch', ['sym-load']], ['other-edit', ['sym-run']]]),
      summary: history('grandchild'),
    });
    await openAttention(page);
    await attention(page).getByRole('button', { name: 'Grandchild', exact: true }).click();
    await page.getByText('Edit evidence', { exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.evidenceReads), []);
    await page.getByRole('button', { name: 'Trace symbols' }).click();
    await page.getByText('lib::load', { exact: true }).waitFor();
    assert.equal(await page.getByText('lib::run', { exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Expand run summary' }).click();
    await page.getByText('Please keep load pure.', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.evidenceReads), [
      { operation: 'expand-delegation', scope, input: { threadId: 'grandchild', read: 'lineage', input: { filePath: 'src/lib.rs' } } },
      { operation: 'project-summary', scope, input: { threadId: 'grandchild', runId: 'run-1', source: 1, maxChars: 2000 } },
    ]);
    assert.deepEqual(errors, []);
  }, 90000);

test.skipIf(!process.env.T3_ROOT)('a delayed request only restores focus after T3 confirms that it opened', async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => {
      const props = window.props;
      window.props = scope => ({
        ...props(scope),
        actions: { async openRuntimeRequest() {
          const { promise, resolve } = Promise.withResolvers<Outcome>();
          window.finishOpen = resolve;
          return promise;
        } },
      });
      return window.show();
    });
    await openAttention(page);
    const open = attention(page).getByRole('button', { name: 'Open request' });
    await open.click();
    assert.equal(await attention(page).getByRole('alert').count(), 0);
    await page.evaluate(() => window.finishOpen({ status: 'refused', reason: 'unavailable' }));
    await attention(page).getByRole('alert').waitFor();
    await remount(page);
    assert.doesNotMatch(await focusedRequest(page), /Nested approval evidence/);
    await open.click();
    await takeAway(page);
    await page.evaluate(async () => {
      window.finishOpen({ status: 'completed' });
      await new Promise(done => setTimeout(done));
    });
    await remount(page);
    assert.match(await focusedRequest(page), /Nested approval evidence/);
    assert.deepEqual(errors, []);
  }, 90000);

test.skipIf(!process.env.T3_ROOT)('without a thread the world opens the selected resident’s current file over itself, in its owning checkout', async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => {
      const child = window.resident(2);
      child.checkout = { id: 'child', name: 'Child', digest: 'a'.repeat(64), branch: 'child' };
      child.files = [{ id: 'edit', kind: 'file_change', checkoutId: 'child', status: 'completed',
        at: '2026-12-12T00:00:00Z', path: 'src/lib.rs' }];
      const invoke = window.client.invoke;
      window.client.invoke = async (...args) => {
        const result = await invoke(...args);
        if (result.ok) {
          const threads = 'threads' in result.value ? result.value.threads : [];
          const [lead] = threads;
          if (!lead) throw new Error('The roster has no thread to copy');
          threads.push({ ...lead, threadId: 'grandchild', actors: [child], requests: [] });
        }
        return result;
      };
      window.show = () => window.mount(window.client, {
        scope: { environmentId: 'env', projectId: 'project' },
        actions: {
          async openRuntimeRequest() { throw new Error('Unexpected request'); },
          async openSource(destination) {
            window.opened.push(destination);
            if (window.delaySource) return new Promise<Outcome>(resolve => { window.finishSource = resolve; });
            return window.allow ? { status: 'completed' } : { status: 'refused', reason: 'scope-mismatch' };
          },
        },
      });
      return window.show();
    });
    await page.locator('.td-town[data-ready=true]').waitFor();
    await page.locator('.td-town-label').getByText('Grandchild', { exact: true }).click();
    await page.getByRole('button', { name: 'Inspect current file' }).click();
    await page.getByText('This item belongs to a different workspace.', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.opened), [{
      kind: 'workspace', environmentId: 'env', projectId: 'project', threadId: 'grandchild',
      checkoutDigest: 'a'.repeat(64), path: 'src/lib.rs',
    }]);
    const inspect = page.getByRole('button', { name: 'Inspect current file' });
    // T3 shows the file over the world, which stays as it is under it.
    await page.evaluate(() => { document.querySelector('.td-town canvas')!.setAttribute('data-kept', 'yes'); });
    const map = page.locator('.td-town canvas[data-span]');
    const span = () => map.getAttribute('data-span');
    const initial = await span();
    await page.getByRole('button', { name: 'Zoom in' }).click();
    const zoomed = await map.and(page.locator(`canvas:not([data-span="${initial}"])`)).getAttribute('data-span');
    await page.evaluate(() => { window.allow = true; });
    await inspect.press('Enter');
    await page.waitForFunction(() => window.opened.length === 2);
    await page.getByText('This item belongs to a different workspace.', { exact: true }).waitFor({ state: 'detached' });
    assert.equal(await inspect.evaluate(button => button === document.activeElement), true);
    assert.equal(await span(), zoomed, 'kept the custom zoom');
    assert.equal(await page.locator('.td-town canvas[data-kept]').count(), 1);

    // A file that fails to open says so, however long T3 took.
    await page.evaluate(() => { window.delaySource = true; });
    await inspect.click();
    await page.waitForFunction(() => !!window.finishSource);
    await page.evaluate(() => window.finishSource({ status: 'refused', reason: 'unavailable' }));
    await page.getByText('This item is no longer available.', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  }, 90000);

test.skipIf(!process.env.T3_ROOT)('the emitted village follows the local operator without replaying an agent action', async t => {
    const { page, errors } = await mountSquad(t);
    const signal = (kind: string | null) => page.evaluate(({ scope, kind }) => window.mount(window.client, {
      ...window.props(scope),
      ...(kind === 'focused' || kind === 'composing' ? { operatorPresence: kind }
        : kind && { operatorActivity: { kind } }),
    }), { scope, kind });
    await signal('composing');
    const operator = page.locator('.td-town-operator');
    await operator.waitFor();
    assert.match(await operator.textContent() ?? '', /composing · Lead/);
    for (const [kind, label] of [
      ['sent', /sent a message/], ['pr', /reviewing a pull request/],
      ['terminal', /at the terminal/], ['approved', /approved a request/], ['focused', /here/],
    ] as const) {
      await signal(kind);
      await operator.filter({ hasText: label }).waitFor();
      assert.match(await operator.textContent() ?? '', /· Lead/);
    }
    await signal(null);
    await operator.waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate(() => window.opened), []);
    assert.deepEqual(errors, []);
  }, 90000);

test.skipIf(!process.env.T3_ROOT)('the village walk reaches a real doorstep without graph coverage and opens its file and owning request', async t => {
    const { page, errors } = await mountSquad(t);
    await page.evaluate(() => {
      const child = window.resident(2);
      child.checkout = { id: 'child', name: 'Child', digest: 'b'.repeat(64), branch: 'main' };
      child.files = [{ id: 'edit', kind: 'file_change', checkoutId: 'child', status: 'completed',
        at: '2026-12-12T00:00:00Z', path: 'src/shore.ts' }];
      const invoke = window.client.invoke;
      window.client.invoke = async (...args) => {
        const result = await invoke(...args);
        if (result.ok) {
          const threads = 'threads' in result.value ? result.value.threads : [];
          const [lead] = threads;
          if (!lead) throw new Error('The roster has no thread to copy');
          threads.push({ ...lead, threadId: 'grandchild', actors: [child], requests: [] });
        }
        return result;
      };
      const open: OpenDestination = async destination => {
        window.opened.push(destination);
        return { status: 'completed' };
      };
      return window.mount(window.client, {
        scope: { environmentId: 'env', projectId: 'project' },
        actions: { openSource: open, openRuntimeRequest: open },
      });
    });
    const start = page.getByRole('button', { name: 'Walk Bramblewick' });
    await start.click();
    const street = page.getByRole('group', { name: 'Walk Bramblewick' });
    await street.waitFor();
    await street.getByRole('button', { name: 'Overlook' }).click();
    await page.keyboard.press('ArrowRight');
    assert.equal(await street.getByRole('combobox', { name: 'Village footpath' }).inputValue(), 'workshop');
    await page.keyboard.down('ArrowUp');
    const door = street.getByRole('region', { name: 'Doorstep' });
    await door.getByText('src/shore.ts').waitFor();
    await page.keyboard.up('ArrowUp');
    assert.deepEqual(await page.evaluate(() => window.opened), []);
    await door.getByRole('button', { name: 'Open source' }).click();
    await door.getByRole('button', { name: 'Show requests' }).click();
    await attention(page).getByRole('button', { name: 'Open request' }).click();
    assert.deepEqual(await page.evaluate(() => window.opened), [
      { kind: 'workspace', environmentId: 'env', projectId: 'project', threadId: 'grandchild',
        checkoutDigest: 'b'.repeat(64), path: 'src/shore.ts' },
      { kind: 'runtime-request', environmentId: 'env', projectId: 'project', threadId: 'lead', requestId: 'root-approval' },
    ]);
    await page.keyboard.press('Escape');
    await street.getByRole('button', { name: 'Map overview' }).click();
    await street.waitFor({ state: 'detached' });
    assert.ok(await start.evaluate(button => button === document.activeElement));
    assert.deepEqual(errors, []);
  }, 90000);
