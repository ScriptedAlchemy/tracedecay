import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope, ORCHESTRATION_V2_WS_METHODS, WS_METHODS } from '@t3tools/contracts';
import { withVillageHost } from './installedVillageHost.mjs';
import { hostFixture, openPanel } from './openPanel.mjs';
import { ownProcessTest } from './ownProcess.mjs';
import { checkGraphReads } from './projectTravelWorld.mjs';
import { villageControls, walkVillage } from './walkVillage.mjs';

const villageTest = (name, run) => ownProcessTest(import.meta.filename, name, {}, run);

async function configureHost({ web, require, root }) {
  const { pluginReact } = await import(require.resolve('@rsbuild/plugin-react'));
  const { pluginQueryImports } = await import(join(web, 'rsbuild/assets.ts'));
  const fixture = await hostFixture(root, 'installedVillageWeb.mjs');
  const services = new Set([
    '~/connection/runtime', '~/state/entities', '~/state/server', '~/state/threads', '~/state/session',
    '~/threadPopoutStore', '@t3tools/client-runtime/state/runtime',
  ]);
  return {
    plugins: [pluginReact(), pluginQueryImports()],
    resolve: {
      // T3's own build resolves these unexported files the same way.
      alias: {
        '~': join(web, 'src'),
        '@pierre/words/core$': join(web, 'node_modules/@pierre/words/dist/core.js'),
        '@pierre/words/wasm$': join(web, 'node_modules/@pierre/words/dist/words.wasm.mjs'),
      },
      dedupe: ['react', 'react-dom'],
    },
    source: { preEntry: [fixture] },
    output: { minify: false },
    performance: { printFileSize: false },
    tools: {
      rspack(config, { rspack }) {
        config.resolve.modules = ['node_modules', join(web, 'node_modules')];
        config.plugins.push(new rspack.NormalModuleReplacementPlugin(/^(~|@t3tools)\//, resource => {
          if (resource.context === join(web, 'src/components/plugins') && services.has(resource.request))
            resource.request = fixture;
        }));
      },
    },
  };
}

const projectRows = ({ scope: { environmentId, projectId }, workspaceRoot, otherRoot }) => [
  { environmentId, id: projectId, workspaceRoot }, { environmentId, id: 'other', workspaceRoot: otherRoot },
];

function styleSourceDialog(page) {
  return page.addStyleTag({ content: `
    [role="dialog"][data-operator-activity="file"] { position: fixed; inset: 10%; display: flex; flex-direction: column; z-index: 100; background: white }
    .file-preview-virtualizer { flex: 1; overflow: auto; min-height: 0 } .contents { display: contents }
  ` });
}

// T3 confirms focus on the following frame. Leaving before that confirmation
// cancels the navigation even though the row already matches :focus.
async function confirmRequest(page, before) {
  await page.waitForFunction(index => window.requestResults.length > index, before);
  assert.deepEqual(await page.evaluate(index => window.requestResults.slice(index), before),
    [{ status: 'completed' }]);
}

// Keeps every presence state that reaches the page, including one replaced before the next frame.
function recordPresence(page) {
  return page.evaluate(() => {
    const selector = '.td-town-operator, [data-character="traveller"]';
    const stateOf = text => text?.includes('You’re composing') ? 'composing' : text?.includes('You’re here') ? 'here' : null;
    const read = node => stateOf(node.matches('[data-character]') ? node.title : node.textContent);
    const history = [];
    const note = state => { if (history.at(-1) !== state) history.push(state); };
    const current = () => {
      const states = [...document.querySelectorAll(selector)].map(read);
      note(states.includes('composing') ? 'composing' : states.includes('here') ? 'here' : null);
    };
    const observe = records => {
      for (const { type, target, oldValue, addedNodes, removedNodes } of records) {
        const element = target instanceof Element ? target : target.parentElement;
        if (type === 'attributes' ? element.matches(selector) : element?.closest(selector)) {
          for (const text of [oldValue, ...[...removedNodes, ...addedNodes].map(node => node.textContent)])
            if (stateOf(text)) note(stateOf(text));
        }
        for (const node of addedNodes) {
          if (!(node instanceof Element)) continue;
          for (const marker of [node, ...node.querySelectorAll(selector)])
            if (marker.matches(selector) && read(marker)) note(read(marker));
        }
      }
      if (records.length) current();
    };
    const observer = new MutationObserver(observe);
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, characterDataOldValue: true,
      attributes: true, attributeOldValue: true, attributeFilter: ['title'] });
    current();
    window.presenceHistory = () => history.slice();
    window.finishPresence = () => {
      observe(observer.takeRecords());
      observer.disconnect();
      return history;
    };
  });
}

/** After a withdrawal, presence may only return as focused until the user types again. */
async function typeAfterFocusedReturn(page, change) {
  // Stop at the actual keydown so a late render between Playwright calls cannot escape the check.
  await page.evaluate(() => {
    window.presenceBeforeKey = new Promise(resolve => {
      window.addEventListener('keydown', () => resolve(window.finishPresence()), { capture: true, once: true });
    });
  });
  await page.keyboard.type('e');
  const history = await page.evaluate(() => window.presenceBeforeKey);
  assert.equal(history.at(-1), 'here', change);
  const withdrawn = history.indexOf(null);
  assert.notEqual(withdrawn, -1, change);
  const returned = history.slice(withdrawn).filter(state => state !== null);
  assert.deepEqual([...new Set(returned)], ['here'], change + ': ' + history.join(' → '));
}

// Scrolls to the text and checks that no other control or panel edge covers it.
async function assertReadable(text) {
  await text.scrollIntoViewIfNeeded();
  assert.equal(await text.evaluate(node => {
    const { left, top, width, height } = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  }), true, await text.textContent());
}

async function openThreadPanel(t, host, readSource, readOperation) {
  const { target, scope, release, entry, workspaceRoot, permissions } = host;
  const { pluginId, releaseId, hostApiVersion } = release;
  const identity = { pluginId, releaseId, hostApiVersion };
  const touch = process.env.TOUCH === '1';
  const remote = dirname(join(host.destination, 'public', release.artifacts.web.entry));
  const page = await openPanel(t, { remote, configureHost, pageOptions: {
    viewport: { width: touch ? 390 : 1300, height: 900 }, hasTouch: touch, reducedMotion: 'reduce',
  } });
  const errors = [];
  const reads = [];
  page.on('pageerror', error => { errors.push(error.message); console.error(error); });
  await styleSourceDialog(page);
  await page.exposeFunction('villageRpc', async (tag, input) => {
    if (tag === ORCHESTRATION_V2_WS_METHODS.getThreadProjection) {
      assert.equal(input.threadId, scope.threadId);
      return host.readProjection();
    }
    assert.equal(tag, WS_METHODS.projectsReadFile);
    assert.equal(input.relativePath, target.path);
    assert.equal(input.includeSourceIdentity, true);
    return readSource(input, page);
  });
  await page.exposeFunction('villageRead', async (received, id, input, requestedScope) => {
    try {
      assert.deepEqual(received, identity);
      const operation = release.operations.find(row => row.localId === id);
      assert.deepEqual(requestedScope, operation.scope === 'project'
        ? { type: 'project', environmentId: scope.environmentId, projectId: scope.projectId } : scope);
      const read = readOperation ? readOperation(id, input, page) : host.read(id, input);
      reads.push(read);
      return { ok: true, value: await read };
    } catch (error) {
      errors.push(error.message);
      console.error('Read failed', id, error);
      throw error;
    }
  });
  await page.evaluate(options => {
    const graphics = window.villageGraphics = { renderer: null, events: [] };
    for (const type of ['webglcontextcreationerror', 'webglcontextlost', 'webglcontextrestored']) {
      document.addEventListener(type, event => {
        const canvas = event.target;
        if (!(canvas instanceof HTMLCanvasElement) || !canvas.matches('.td-town-viewport canvas')) return;
        const walk = canvas.closest('.td-town')?.querySelector('.td-walk');
        graphics.events.push({
          type, status: event.statusMessage, view: canvas.dataset.view, scene: canvas.dataset.scene,
          zone: walk?.dataset.zone, road: walk?.dataset.road,
        });
      }, { capture: true, passive: true });
    }
    return window.startVillage(options);
  }, {
    scope, workspaceRoot, permissions, projection: await host.readProjection(),
    entry, projects: projectRows(host),
  });
  return { page, touch, errors, reads };
}

villageTest('adjacent installed panels follow their own thread as the project roster changes', async t => {
  await withVillageHost(t, async host => {
    const { scope, destination, release } = host;
    const neighbour = { ...scope, threadId: 'neighbour' };
    const remote = dirname(join(destination, 'public', release.artifacts.web.entry));
    const page = await openPanel(t, { remote, presence: true, pageOptions: {
      viewport: { width: 2400, height: 960 }, reducedMotion: 'reduce',
    } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addStyleTag({ content: '#root { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }' });
    await page.exposeFunction('readRoster', (input, requested) => {
      assert.deepEqual(requested, { type: 'project', environmentId: scope.environmentId, projectId: scope.projectId });
      return host.read('squad', input);
    });
    // Supply the host signal even before this panel's actor is observed. The remote
    // must independently withhold the marker until its project roster catches up.
    await page.evaluate(scopes => {
      const listeners = new Set();
      const activity = { subscribe(refresh) {
        listeners.add(refresh);
        return () => listeners.delete(refresh);
      } };
      window.refreshRoster = () => { for (const refresh of listeners) refresh(); };
      // T3 replaces the client whenever a permission or the connection changes.
      const createClient = ({ read, connected }) => ({
        commandAvailability: () => ({ available: false }),
        async invoke(_identity, operation, input, options) {
          if (!connected) return { ok: false, code: 'unavailable', retryable: false };
          if (!read || operation.localId !== 'squad') return { ok: false, code: 'forbidden', retryable: false };
          return { ok: true, value: await window.readRoster(input, options.scope) };
        },
      });
      for (const scope of scopes) {
        window.addPresenceColumn(scope);
        document.querySelector('[data-chat-column] input').setAttribute('aria-label', scope.threadId);
      }
      const actions = { openResource: () => ({ status: 'unavailable' }) };
      const access = { read: true, operate: true, connected: true };
      let connection = 0;
      window.setAccess = change => {
        if ('connected' in change && change.connected !== access.connected) connection++;
        Object.assign(access, change);
        return window.mountPresence(createClient({ ...access }),
          scopes.map(scope => ({ scope, activity, actions, connection })),
          access.read && access.operate && access.connected ? 'library' : null);
      };
      return window.setAccess({});
    }, [scope, neighbour]);
    const panels = page.locator('.td-town');
    const lead = panels.first();
    const next = panels.nth(1);
    // The first frame compiles the graphics programs of two worlds. Without a GPU that takes about 14 s.
    for (const panel of [lead, next]) await panel.locator('canvas[data-level]').waitFor({ timeout: 60_000 });
    const editor = owner => page.getByRole('textbox', { name: owner.threadId, exact: true });
    const marker = page.locator('.td-town-operator');
    const expectOwner = async (panel, label) => {
      await panel.locator('.td-town-operator').filter({ hasText: label }).waitFor();
      assert.equal(await marker.count(), 1);
    };
    await editor(scope).pressSequentially('abc');
    await expectOwner(lead, 'composing · Lead');
    await editor(neighbour).focus();
    await marker.waitFor({ state: 'detached' });
    await lead.locator('canvas[data-level]:not([data-operator])').waitFor();
    assert.equal(await next.locator('canvas[data-operator]').count(), 0);

    await host.addNeighbour(neighbour.threadId, 'Archivist');
    await page.evaluate(() => window.refreshRoster());
    await expectOwner(next, 'here · Archivist');
    await host.renameNeighbour(neighbour.threadId, 'Curator');
    await page.evaluate(() => window.refreshRoster());
    await expectOwner(next, 'here · Curator');
    assert.equal(await editor(neighbour).evaluate(node => node === document.activeElement), true);
    await page.keyboard.type('xyz');
    await expectOwner(next, 'composing · Curator');
    await editor(scope).focus();
    await expectOwner(lead, 'here · Lead');
    await next.locator('canvas[data-level]:not([data-operator])').waitFor();

    // Keep the lead's editor focused while T3 withdraws and restores access to both panels.
    const denied = page.getByText('Project evidence is unavailable for this project.');
    for (const change of ['operate', 'read', 'connected']) {
      await page.keyboard.type('abc');
      await expectOwner(lead, 'composing · Lead');
      const mounted = await page.locator('.td-project-world').elementHandles();
      assert.equal(mounted.length, 2);
      await recordPresence(page);
      await page.evaluate(name => window.setAccess({ [name]: false }), change);
      await marker.waitFor({ state: 'detached' });
      // Without the read permission or a connection, both panels also lose the roster.
      if (change === 'operate') assert.equal(await denied.count(), 0);
      else await denied.nth(1).waitFor();
      await page.keyboard.type('d');
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await marker.count(), 0, change);
      if (change === 'connected') {
        // The roster can return before the editor is allowed to publish presence again.
        await page.evaluate(() => window.setAccess({ connected: true, operate: false }));
        for (const panel of [lead, next]) await panel.locator('canvas[data-level]').waitFor({ timeout: 60_000 });
        await denied.first().waitFor({ state: 'detached' });
        assert.equal(await marker.count(), 0);
        const history = await page.evaluate(() => window.presenceHistory());
        assert.deepEqual(history.slice(history.indexOf(null)), [null], 'Presence returned before operate permission');
        await page.evaluate(() => window.setAccess({ operate: true }));
      } else {
        await page.evaluate(name => window.setAccess({ [name]: true }), change);
      }
      await expectOwner(lead, 'here · Lead');
      for (const panel of mounted)
        assert.equal(await panel.evaluate(node => node.isConnected), change !== 'connected', change);
      await denied.first().waitFor({ state: 'detached' });
      assert.equal(await editor(scope).evaluate(node => node === document.activeElement), true);
      await typeAfterFocusedReturn(page, change);
      await expectOwner(lead, 'composing · Lead');
    }

    // Archive the focused thread. Its editor keeps focus, but neither panel may show an operator.
    await editor(neighbour).focus();
    await expectOwner(next, 'here · Curator');
    const residents = page.getByRole('button', { name: 'Residents', exact: true });
    const expectResidents = async count => {
      // Partial coverage adds a plus sign.
      for (const index of [0, 1]) await residents.nth(index).getByText(new RegExp('^' + count + '\\+?$')).waitFor();
    };
    await expectResidents(3);
    await host.archiveNeighbour(neighbour.threadId);
    await page.evaluate(() => window.refreshRoster());
    await expectResidents(2);
    await marker.waitFor({ state: 'detached' });
    for (const panel of [lead, next]) await panel.locator('canvas[data-level]:not([data-operator])').waitFor();
    await page.keyboard.type('z');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await marker.count(), 0);
    assert.equal(await editor(neighbour).evaluate(node => node === document.activeElement), true);
    await editor(scope).focus();
    await expectOwner(lead, 'here · Lead');
    assert.deepEqual(errors, []);
  });
});

villageTest('installed village enters a file and method, verifies source and restores request focus in the fixture host', async t => {
  for (const name of ['T3CODE_FEATURE_PLUGINS', 'T3CODE_PLUGIN_ARTIFACT_STORE', 'T3CODE_PLUGIN_ARTIFACT_LOCK',
    'T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE'])
    assert.equal(process.env[name], undefined);
  await withVillageHost(t, async host => {
    const { target, request, scope, workspaceRoot, permissions } = host;
    let checkout = workspaceRoot;
    let linkedSource;
    const rosters = [];
    let graphIdentity;
    const graphs = [];
    let refreshed = false;
    const { page, touch, errors, reads } = await openThreadPanel(t, host, async input => {
      assert.equal(input.cwd, checkout);
      const file = await host.readFileAt(input);
      if (input.cwd === host.otherRoot) linkedSource = file.sourceIdentity;
      return file;
    }, async (id, input, panel) => {
      const reread = id === 'checkout-graph' && rosters.length > 1 && !refreshed;
      if (reread)
        assert.ok(await panel.locator('.td-walk').evaluate(walk => walk.contains(document.activeElement)));
      const value = await host.read(id, input);
      if (id === 'checkout-graph') {
        assert.ok(input.checkoutId);
        graphIdentity ??= input.checkoutId;
        assert.equal(input.checkoutId, graphIdentity);
        graphs.push({ input, result: { ok: true, value } });
        console.log('Native graph', input.paths, value.state, value.edges.length + ' edges', input.checkoutId);
        if (reread) refreshed = true;
      }
      if (id === 'squad' && value.state === 'ready') rosters.push(value);
      return value;
    });
    const panelUrl = page.url();
    const { path, line, checkoutDigest, sha256 } = target;
    const expected = { kind: 'workspace', ...scope, path, line, checkoutDigest, sha256 };
    const advance = async () => {
      assert.equal(await host.requestStatus(), undefined);
      assert.ok(rosters[0].threads[0].operations.some(item => item.kind === 'file_search' && item.status === 'running'));
      await host.advance();
      const events = await page.evaluate(owner => window.updateOwner(owner), await host.readProjection());
      console.log('Activity after search', events);
      assert.ok(events.some(([kind, status]) => kind === 'file_change' && status === 'running'));
      await t.waitFor(() => assert.ok(refreshed), { timeout: 10000 });
      const [{ requests, actors, operations }] = rosters.at(-1).threads;
      const reviewer = actors.find(actor => actor.name === 'Reviewer');
      const tester = actors.find(actor => actor.name === 'Tester');
      const lead = actors.find(actor => actor.link === 'root');
      assert.equal(reviewer.parentId, tester.id);
      assert.equal(tester.parentId, lead.id);
      const pending = requests.find(item => item.owner.requestId === request.requestId);
      assert.deepEqual(pending.implicated, { actorId: reviewer.id, precision: 'ancestor' });
      assert.deepEqual(pending.owner, { ...scope, requestId: request.requestId });
      assert.ok(operations.some(item => item.actorId === tester.id && item.kind === 'test' && item.status === 'running'));
      assert.ok(operations.some(item => item.actorId === lead.id && item.kind === 'file_change' && item.status === 'running'));
      console.log('Nested request', pending);
    };
    let sourceOwner;
    const checkSource = async definition => {
      const dialog = page.getByRole('dialog');
      const highlight = dialog.locator('[data-file-link-reveal]');
      await highlight.waitFor();
      assert.equal(await highlight.getAttribute('data-line'), String(line));
      const file = join(workspaceRoot, path);
      const source = await readFile(file, 'utf8');
      assert.equal(await highlight.textContent(), source.split('\n')[line - 1]);
      await page.waitForFunction(() => window.sources.length === 1);
      assert.deepEqual(await page.evaluate(() => window.sources), [{ location: expected, result: { status: 'completed' } }]);
      assert.equal(await dialog.getAttribute('data-operator-path'), path);
      assert.equal(await dialog.getAttribute('data-operator-owner-project-id'), scope.projectId);
      sourceOwner = await dialog.getAttribute('data-operator-owner-thread-key');
      assert.ok(sourceOwner);
      const reading = page.locator('.td-walk [data-character="traveller"][title^="You’re reading a file · "]');
      await reading.waitFor({ state: 'attached' });
      assert.ok((await reading.getAttribute('title')).endsWith(' · ' + scope.threadId));
      const close = async () => {
        if (touch) await dialog.getByRole('button', { name: 'Close', exact: true }).tap();
        else {
          await page.locator('[role="dialog"]:focus-within').waitFor();
          await page.keyboard.press('Escape');
        }
        await dialog.waitFor({ state: 'detached' });
      };
      await close();
      await reading.waitFor({ state: 'detached' });
      console.log('Revealed', expected);

      // Exercise the host presence hook with trusted input on a scoped fixture editor.
      await page.evaluate(({ owner, project }) => {
        const column = document.createElement('div');
        Object.assign(column.dataset, { chatColumn: '', chatThreadKey: owner, chatProjectId: project, chatComposerForm: '' });
        const editor = document.createElement('textarea');
        editor.dataset.testid = 'composer-editor';
        column.append(editor);
        document.body.append(column);
      }, { owner: sourceOwner, project: scope.projectId });
      const editor = page.getByTestId('composer-editor');
      const traveller = page.locator('.td-walk [data-character="traveller"]');
      const here = traveller.and(page.locator('[title^="You’re here · "]'));
      const typing = traveller.and(page.locator('[title^="✎ You’re composing · "]'));
      await editor.focus();
      await here.waitFor({ state: 'attached' });
      await page.keyboard.type('x');
      await typing.waitFor({ state: 'attached' });
      await here.waitFor({ state: 'attached' });
      // Withdraw only the operate permission here. Losing the roster or the connection ends the walk,
      // so the adjacent panel test covers those.
      await page.keyboard.type('abc');
      await typing.waitFor({ state: 'attached' });
      await recordPresence(page);
      await page.evaluate(scopes => window.setPermissions(scopes),
        permissions.filter(scope => scope !== AuthOrchestrationOperateScope));
      await typing.waitFor({ state: 'detached' });
      await page.keyboard.type('d');
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await here.count() + await typing.count(), 0);
      assert.equal(await editor.evaluate(node => node === document.activeElement), true);
      await page.evaluate(scopes => window.setPermissions(scopes), permissions);
      await here.waitFor({ state: 'attached' });
      await typeAfterFocusedReturn(page, 'operate');
      await typing.waitFor({ state: 'attached' });
      await here.waitFor({ state: 'attached' });
      await editor.evaluate(node => { node.parentElement.dataset.chatProjectId = 'other'; });
      await here.waitFor({ state: 'detached' });
      await page.keyboard.type('y');
      assert.equal(await typing.count(), 0);
      assert.equal(await here.count(), 0);
      await editor.evaluate(node => node.parentElement.remove());
      console.log('Verified file activity, trusted composing, idle focus and withdrawal in a different project');

      const choose = locator => touch ? locator.tap() : locator.click();
      await page.evaluate(scope => window.setPermissions([scope]), AuthOrchestrationReadScope);
      await choose(definition);
      await page.getByText('T3 denied access to this file.').waitFor();
      assert.equal(await dialog.count(), 0);
      await page.evaluate(scopes => window.setPermissions(scopes), permissions);
      checkout = host.otherRoot;
      await page.evaluate(root => window.moveProject(root), checkout);
      await choose(definition);
      await page.getByText(/The source changed since inspection/).waitFor();
      assert.ok(linkedSource, 'The host must read the matching file in the linked checkout');
      assert.equal(linkedSource.sha256, target.sha256);
      assert.equal(linkedSource.checkoutDigest, createHash('sha256').update(host.otherRoot).digest('hex'));
      assert.notEqual(linkedSource.checkoutDigest, target.checkoutDigest);
      assert.equal(await dialog.count(), 0);
      // Dropping a stale line never drops the checkout binding.
      const current = page.getByRole('button', { name: 'Open current file without a line', exact: true });
      await choose(current);
      await page.waitForFunction(() => window.sources.length === 4);
      assert.equal(await dialog.count(), 0);
      checkout = workspaceRoot;
      await page.evaluate(root => window.moveProject(root), checkout);
      await choose(page.getByRole('button', { name: 'Inspect', exact: true }));
      await definition.waitFor();
      await writeFile(file, '// changed after inspection\n' + source);
      await choose(definition);
      await current.waitFor();
      assert.equal(await dialog.count(), 0);
      await choose(current);
      await dialog.locator('diffs-container').getByText('// changed after inspection').waitFor();
      await page.waitForFunction(() => window.sources.length === 6);
      assert.equal(await highlight.count(), 0);
      await close();
      await page.evaluate(() => window.replaceSession());
      await choose(current);
      await page.getByText('This file is unavailable in the current conversation.').waitFor();
      assert.equal(await dialog.count(), 0);
      const actions = await page.evaluate(() => window.sources.slice(1));
      assert.deepEqual(actions, [
        { location: expected, result: { status: 'refused', reason: 'permission-denied' } },
        { location: expected, result: { status: 'refused', reason: 'source-changed' } },
        { location: { kind: 'workspace', ...scope, path, checkoutDigest }, result: { status: 'refused', reason: 'source-changed' } },
        { location: expected, result: { status: 'refused', reason: 'source-changed' } },
        { location: { kind: 'workspace', ...scope, path, checkoutDigest }, result: { status: 'completed' } },
        { location: { kind: 'workspace', ...scope, path, checkoutDigest }, result: { status: 'refused', reason: 'inactive' } },
      ]);
      console.log('Subsequent source outcomes', actions.map(action => action.result));
    };
    const backToPanel = async () => {
      assert.equal(page.url(), panelUrl + '#conversation');
      assert.equal(await page.locator('.td-project-world').count(), 0);
      await page.goBack();
      await page.waitForURL(panelUrl);
      await page.locator('[data-chat-thread-key]').waitFor({ state: 'detached' });
    };
    try {
      await walkVillage(t, page, { target, touch, advance, checkSource, requestId: request.requestId });
      const row = page.locator('[data-runtime-request-id]:focus');
      await row.waitFor();
      assert.equal(await page.locator('[data-runtime-request-id]').count(), 2);
      assert.equal(await page.locator('[data-chat-thread-key]').getAttribute('data-chat-thread-key'), sourceOwner);
      await row.getByText('Check the library changes').waitFor();
      assert.equal(await row.getByRole('button').count(), 0);
      assert.equal(await row.getAttribute('data-runtime-request-id'), request.requestId);
      assert.equal(await host.requestStatus(), 'pending');
      assert.deepEqual(await page.evaluate(() => window.destinations), [request]);
      await confirmRequest(page, 0);
      console.log('Walk and pending request', JSON.stringify({ request }));
      await backToPanel();
      const card = page.locator('li.td-squad-request').filter({ has: page.getByText(request.requestId, { exact: true }) });
      const reopen = card.getByRole('button', { name: 'Open request' });
      await reopen.and(page.locator(':focus')).waitFor();
      assert.deepEqual(await page.evaluate(() => window.destinations), [request]);
      assert.equal(await host.requestStatus(), 'pending');
      if (touch) await reopen.tap();
      else await page.keyboard.press('Enter');
      await row.waitFor();
      assert.equal(await row.getAttribute('data-runtime-request-id'), request.requestId);
      await confirmRequest(page, 1);
      await host.expire();
      await page.evaluate(owner => window.updateOwner(owner), await host.readProjection());
      await page.getByText('Check the library changes').waitFor({ state: 'detached' });
      await page.getByText('Check the build').waitFor();
      await backToPanel();
      await page.getByRole('heading', { name: 'Attention' }).and(page.locator(':focus')).waitFor();
      await page.getByText('Check the build', { exact: true }).waitFor();
      assert.equal(await card.count(), 0);
      assert.deepEqual(await page.evaluate(() => window.destinations), [request, request]);
      assert.equal(await host.requestStatus(), 'expired');
      console.log('Returned to the exact Open request control while pending, to Attention after expiry');
      await page.close();
      await Promise.all(reads);
      // Streets load one directory at a time. A street holding a single file has no link between its own doors.
      checkGraphReads({ id: scope.projectId, head: target.revision, ...host.planted }, graphs);
      assert.deepEqual(errors, []);
    } catch (error) {
      if (!page.isClosed()) console.error('%o', await page.evaluate(() => ({ body: document.body.innerText.slice(0, 1500),
        focus: document.activeElement?.outerHTML.slice(0, 150),
        sources: window.sources, destinations: window.destinations, graphics: window.villageGraphics })));
      throw error;
    }
  });
});

villageTest('Map refuses a late method read and opens a fresh inspection in the moved thread', async t => {
  await withVillageHost(t, async host => {
    const { scope, target, workspaceRoot, otherRoot } = host;
    const { path, sha256, checkoutDigest } = target;
    const linked = createHash('sha256').update(otherRoot).digest('hex');
    assert.notEqual(linked, checkoutDigest);
    const checkouts = [];
    let surveyed = false;
    const { page, touch, errors, reads } = await openThreadPanel(t, host, async (input, panel) => {
      assert.equal(input.cwd, checkouts.length ? otherRoot : workspaceRoot);
      const file = await host.readFileAt(input);
      checkouts.push(input.cwd);
      assert.equal(file.sourceIdentity.sha256, sha256);
      if (checkouts.length === 1) {
        const moved = await host.moveToLinkedWorktree();
        await panel.evaluate(owner => window.updateOwner(owner), moved);
      } else {
        assert.equal(file.sourceIdentity.checkoutDigest, linked);
      }
      return file;
    }, async (id, input) => {
      const result = await host.read(id, input);
      if (id === 'checkout-map') surveyed = true;
      return result;
    });
    const choose = control => touch ? control.tap() : control.press('Enter');
    const button = name => page.getByRole('button', { name, exact: true });
    const dialog = page.getByRole('dialog');
    const location = { kind: 'workspace', ...scope, path, line: 2, sha256, checkoutDigest };
    const stale = { location, result: { status: 'refused', reason: 'scope-mismatch' } };
    try {
      const overview = button('Map overview');
      await overview.or(button('Walk Bramblewick')).first().waitFor();
      // Let the initial directory read finish in its own checkout. The move
      // below deliberately interrupts the method read while it is in flight.
      await t.waitFor(() => assert.ok(surveyed), { timeout: 30000 });
      if (await overview.isVisible()) await choose(overview);
      await page.locator('.td-town[data-ready=true] canvas').dispatchEvent('webglcontextlost');
      await page.getByText(/3D is unavailable/).waitFor();
      await page.getByRole('region', { name: 'Squad map' }).waitFor();
      await button('Retry village').waitFor();
      await choose(page.locator('.td-world-tools > summary'));
      const impact = page.locator('.td-impact').filter({ has: page.getByText('Code impact and decisions', { exact: true }) });
      if (!await impact.evaluate(node => node.open)) await choose(impact.locator(':scope > summary'));
      await impact.getByLabel('Repository path').fill(path);
      const writer = button('Open ' + path + '::Writer::run at line 2');
      const mismatch = page.getByText('T3 could not verify the inspected checkout.');
      const inspect = async () => {
        await choose(button('Inspect'));
        await mismatch.waitFor({ state: 'hidden' });
        await button('Open ' + path + '::Reader::run at line 6').waitFor();
        assert.equal(await impact.getByLabel('Symbol (optional)').inputValue(), '');
        await choose(writer);
      };
      await inspect();
      await mismatch.waitFor();
      assert.deepEqual(await page.evaluate(() => window.sources), [stale]);
      assert.equal(await dialog.count(), 0);
      await choose(writer);
      await page.waitForFunction(() => window.sources.length === 2);
      // The first inspection lost its owner during the read. On retry the new
      // owner is stable, but the source identity still names the old checkout.
      await page.getByText(/The source changed since inspection/).waitFor();
      assert.deepEqual(await page.evaluate(() => window.sources), [
        stale, { location, result: { status: 'refused', reason: 'source-changed' } },
      ]);
      assert.equal(await dialog.count(), 0);
      assert.deepEqual(checkouts, [workspaceRoot, otherRoot]);
      await inspect();
      await page.waitForFunction(() => window.sources.length === 3);
      assert.deepEqual(await page.evaluate(() => window.sources.at(-1)), {
        location: { ...location, checkoutDigest: linked }, result: { status: 'completed' },
      });
      const highlight = dialog.locator('[data-file-link-reveal]');
      await highlight.waitFor();
      assert.equal(await highlight.getAttribute('data-line'), '2');
      assert.equal(await highlight.textContent(), (await readFile(join(otherRoot, path), 'utf8')).split('\n')[1]);
      assert.ok(checkouts.length > 2);
      await Promise.all(reads);
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  });
});

async function withProjectPage(t, run) {
  await withVillageHost(t, async host => {
    const { scope, workspaceRoot, permissions, release, entry } = host;
    const { environmentId, projectId, threadId } = scope;
    const { pluginId, releaseId, hostApiVersion } = release;
    const identity = { pluginId, releaseId, hostApiVersion };
    const remote = dirname(join(host.destination, 'public', release.artifacts.web.entry));
    const touch = process.env.TOUCH === '1';
    const page = await openPanel(t, { remote, configureHost, pageOptions: {
      viewport: { width: touch ? 390 : 1100, height: 840 }, hasTouch: touch, reducedMotion: 'reduce',
    } });
    const errors = [];
    const lookups = [];
    let moveDuringRead = false;
    page.on('pageerror', error => { errors.push(error.message); console.error(error); });
    await page.exposeFunction('villageRpc', async (tag, input) => {
      if (tag === WS_METHODS.projectsReadFile) {
        assert.equal(input.cwd, workspaceRoot);
        assert.equal(input.relativePath, host.target.path);
        assert.equal(input.includeSourceIdentity, true);
        const file = await host.readFileAt(input);
        if (moveDuringRead) {
          moveDuringRead = false;
          await host.moveToLinkedWorktree();
        }
        return file;
      }
      if (tag === ORCHESTRATION_V2_WS_METHODS.getThreadProjection) {
        assert.equal(input.threadId, threadId);
        return host.readProjection();
      }
      assert.equal(tag, ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata);
      assert.deepEqual(input.threadIds, [threadId]);
      lookups.push(input.threadIds);
      return host.membership(input.threadIds);
    });
    await page.exposeFunction('villageRead', async (received, id, input, requested) => {
      assert.deepEqual(received, identity);
      assert.ok([projectId, 'other'].includes(requested.projectId));
      assert.deepEqual(requested, { type: 'project', environmentId, projectId: requested.projectId });
      return { ok: true, value: await host.read(id, input, requested.projectId) };
    });
    await host.advance();
    const start = async () => page.evaluate(options => window.startVillage(options), {
      scope, workspaceRoot, permissions, entry, projection: await host.readProjection(), projectRelease: release,
      projects: projectRows(host),
    });
    const button = name => page.getByRole('button', { name, exact: true });
    const activate = villageControls(page, touch);
    try {
      await start();
      await button('Requests').waitFor();
      const origin = page.url();
      const search = new URLSearchParams(new URL(origin).hash.split('?')[1]);
      assert.deepEqual(Object.fromEntries(search), { environmentId, projectId });
      await run({ page, host, activate, button, origin, start, lookups, moveOwner: () => { moveDuringRead = true; } });
      assert.deepEqual(errors, []);
    } catch (error) {
      console.error(await page.evaluate(() => ({ results: window.requestResults, url: location.href, body: document.body.innerText.slice(0, 1400),
        focus: document.activeElement?.outerHTML.slice(0, 170) })), lookups);
      throw error;
    } finally {
      await page.close();
    }
  });
}

villageTest('the installed project page restores the resident and zoom when the source owner moves', async t => {
  await withProjectPage(t, async ({ page, host, activate, button, origin, moveOwner }) => {
    const lead = page.locator('.td-town-label').filter({ hasText: 'Lead' });
    const map = page.locator('.td-town canvas[data-view="map"][data-span]');
    // Selecting a resident also narrows the view. Wait for that frame before measuring the zoom.
    const moveCloser = async control => {
      const initial = Number(await map.getAttribute('data-span'));
      assert.ok(initial > 0);
      await activate(control);
      await page.waitForFunction(before => {
        const span = Number(document.querySelector('.td-town canvas[data-view="map"]')?.dataset.span);
        return span > 0 && span < before;
      }, initial);
      const span = await map.getAttribute('data-span');
      assert.ok(Number(span) > 0 && Number(span) < initial);
      return span;
    };
    // Labels follow the first frame of a world that is still being built.
    const opened = Date.now();
    await lead.waitFor({ timeout: 35000 });
    console.log('Waited for the first labels', Date.now() - opened, 'ms');
    await moveCloser(lead);
    const inspect = button('Inspect current file');
    await inspect.waitFor();
    await styleSourceDialog(page);
    const file = join(host.workspaceRoot, host.target.path);
    const moved = file + '.renamed';
    await rename(file, moved);
    await activate(inspect);
    await page.getByText(/could not open this file .*unavailable/).waitFor();
    assert.equal(page.url(), origin);
    assert.equal(await page.getByRole('dialog').count(), 0);
    await rename(moved, file);
    const span = await moveCloser(button('Zoom in'));
    const zoomed = async () => {
      await map.and(page.locator(`[data-span="${span}"]`)).waitFor();
      assert.equal(await lead.getAttribute('aria-pressed'), 'true');
    };
    await zoomed();
    await activate(inspect);
    const dialog = page.getByRole('dialog');
    await dialog.locator('diffs-container').getByText('export class Reader {', { exact: true }).waitFor();
    assert.equal(await dialog.getAttribute('data-operator-path'), host.target.path);
    // T3 mounts a project-owned dialog over the current route. Closing it must
    // restore focus without visiting the thread or replacing the page.
    assert.equal(page.url(), origin);
    await activate(dialog.getByRole('button', { name: 'Close', exact: true }));
    await dialog.waitFor({ state: 'detached' });
    assert.equal(page.url(), origin);
    await inspect.and(page.locator(':focus')).waitFor();
    await zoomed();
    moveOwner();
    await activate(inspect);
    await page.getByText('T3 could not open this file (scope-mismatch).', { exact: true }).waitFor();
    assert.equal((await host.readProjection()).thread.worktreePath, host.otherRoot);
    assert.equal(page.url(), origin);
    // The periodic roster refresh can remove the old checkout's button before this assertion.
    if (await inspect.count()) await inspect.and(page.locator(':focus')).waitFor();
    await zoomed();
    assert.equal(await page.getByRole('dialog').count(), 0);
    // The thread moves before the project roster catches up. It is read every five seconds. Stale observations disable Replay.
    const refreshing = Date.now();
    await page.locator('.td-town-caption').getByText('other · main', { exact: true }).waitFor({ timeout: 20000 });
    console.log('Waited for the moved roster', Date.now() - refreshing, 'ms');
    assert.equal(await inspect.count(), 0, 'the old file is no longer bound to the selected checkout');
    await activate(button('Replay').and(page.locator(':enabled')));
    await button('Back to live').waitFor();
    console.log('A renamed file stayed unavailable. An owner move returned to the same zoom, resident and file button.');
  });
});

villageTest('the installed project page returns from a lead-owned request to its nested worker only once', async t => {
  await withProjectPage(t, async ({ page, host, activate, button, origin, start, lookups }) => {
    const { scope: { environmentId, projectId, threadId }, request } = host;
    const card = page.locator('li.td-squad-request').filter({ has: page.getByText(request.requestId, { exact: true }) });
    const open = card.getByRole('button', { name: 'Open request' });
    const selected = page.getByRole('region', { name: 'Selected agent' }).getByText('Reviewer', { exact: true });
    const row = page.locator('[data-runtime-request-id]:focus');
    const select = async () => {
      await activate(button('Requests'));
      await activate(card.getByRole('button', { name: /Reviewer/ }));
      await selected.waitFor();
    };
    const visit = async () => {
      const before = await page.evaluate(() => window.requestResults.length);
      await activate(open);
      await row.waitFor();
      assert.equal(await row.getAttribute('data-runtime-request-id'), request.requestId);
      await row.getByText('Check the library changes').waitFor();
      assert.equal(await page.locator('[data-runtime-request-id]').count(), 2);
      assert.ok(page.url().endsWith('/' + environmentId + '/' + threadId));
      await confirmRequest(page, before);
      assert.equal(await host.requestStatus(), 'pending');
    };
    const back = async () => {
      await page.goBack();
      await page.waitForURL(origin);
      await row.waitFor({ state: 'detached' });
    };
    await select();
    await visit();
    await back();
    await open.and(page.locator(':focus')).waitFor();
    await selected.waitFor();
    const count = lookups.length;
    assert.ok(count > 0);
    await page.reload();
    await start();
    await selected.waitFor();
    assert.equal(page.url(), origin);
    assert.equal(await open.and(page.locator(':focus')).count(), 0);
    assert.equal(lookups.length, count);
    assert.equal(await host.requestStatus(), 'pending');
    console.log('Returned from the exact lead approval to Reviewer. Reload preserved selection without requesting navigation.');
    await visit();
    const other = () => page.evaluate(() => window.showProject('other'));
    const original = () => page.evaluate(id => window.showProject(id), projectId);
    await other();
    await button('Requests').waitFor();
    assert.equal(await selected.count(), 0);
    assert.equal(await card.count(), 0);
    await original();
    await open.and(page.locator(':focus')).waitFor();
    await selected.waitFor();
    await other();
    await button('Requests').waitFor();
    await original();
    await selected.waitFor();
    assert.equal(await open.and(page.locator(':focus')).count(), 0);
    console.log('A second project inherited no request. Only the first return to the original project took focus.');

    for (const state of ['disconnected', 'revoked']) {
      await visit();
      await page.evaluate(state => {
        if (state === 'disconnected') window.connection = null;
        else window.permissions = [];
      }, state);
      await back();
      await page.getByText('Project evidence is unavailable for this project.').waitFor();
      assert.equal(await selected.count(), 0);
      assert.equal(await card.count(), 0);
      await page.reload();
      await start();
      await button('Requests').waitFor();
      assert.equal(await selected.count(), 0);
      assert.equal(await open.and(page.locator(':focus')).count(), 0);
      await select();
      console.log('Cleared selection and focus on return after access was', state);
    }
    await visit();
    await host.expire();
    await back();
    await page.getByRole('heading', { name: 'Attention' }).and(page.locator(':focus')).waitFor();
    await selected.waitFor();
    assert.equal(await card.count(), 0);
    await page.getByText('Check the build', { exact: true }).waitFor();
    assert.equal(await host.requestStatus(), 'expired');
    console.log('After expiry the reviewer stayed selected, Attention took focus and the other approval stayed pending.');
  });
});

villageTest('installed village walks to a linked checkout and a local branch on the same survey', async t => {
  await withVillageHost(t, async host => {
    execFileSync('git', ['branch', 'archive/read'], {
      cwd: host.workspaceRoot,
      env: { PATH: process.env.PATH, HOME: host.workspaceRoot, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
    const { page, touch, errors, reads } = await openThreadPanel(t, host, () => assert.fail('Unexpected source visit'));
    const activate = villageControls(page, touch);
    const button = name => page.getByRole('button', { name, exact: true });
    const walk = page.locator('.td-walk');
    const picker = walk.getByLabel('Village footpath');
    const card = walk.getByRole('region', { name: 'Checkout landing' });
    const canvas = page.locator('.td-town canvas');
    const capture = async name => {
      if (process.env.TD_MAP_SHOTS)
        await page.screenshot({ path: join(process.env.TD_MAP_SHOTS, touch ? 'touch' : 'keyboard', name + '.png') });
    };
    try {
      await walk.or(button('Walk Bramblewick')).first().waitFor();
      if (!await walk.count()) await activate(button('Walk Bramblewick'));
      const current = picker.getByRole('option', { name: /^Current checkout · main/ });
      await current.waitFor({ state: 'attached' });
      const root = await current.getAttribute('value');
      const linked = await picker.getByRole('option', { name: /^Linked worktree · Detached · other/ }).getAttribute('value');
      const checkout = path => createHash('sha256').update(JSON.stringify([host.scope.environmentId, path])).digest('hex');
      assert.deepEqual(JSON.parse(root), ['checkout', checkout(host.workspaceRoot)]);
      assert.deepEqual(JSON.parse(linked), ['checkout', checkout(host.otherRoot)]);
      // The walk ignores its buttons while the coast is opening.
      await page.locator('.td-walk:not([aria-disabled="true"])').waitFor();
      await activate(button('Local branches'));
      const local = await picker.getByRole('option', { name: 'Local branch · archive/read' }).getAttribute('value');
      assert.equal(await current.getAttribute('value'), root);
      assert.deepEqual(JSON.parse(local), ['branch', JSON.parse(root)[1], 'archive/read']);
      for (const [id, title] of [[linked, 'Linked worktree · Detached'], [local, 'Local branch · archive/read']]) {
        await picker.selectOption(id);
        await activate(button('Walk to gate'));
        await card.getByText(title, { exact: true }).waitFor({ timeout: 35000 });
        assert.equal(await walk.locator('.td-walk-sign strong').getAttribute('title'), id);
        if (id === linked) {
          await card.getByText(/T3 does not offer this worktree/).waitFor();
          assert.deepEqual(await card.getByRole('button').allTextContents(), ['Check again']);
          await page.waitForFunction(id => document.querySelector('.td-town canvas')?.dataset.gate === id, id);
          const building = await canvas.getAttribute('data-building');
          assert.ok(building);
          await capture('checkout-gate');
          await activate(button('Map overview'));
          await page.locator('.td-town canvas[data-view="map"]').waitFor();
          assert.equal(await canvas.getAttribute('data-gate'), id);
          assert.equal(await canvas.getAttribute('data-building'), building);
          const tag = button('Walk to Linked worktree · Detached · other');
          assert.equal(await tag.locator('small').textContent(), 'other');
          assert.ok(await tag.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
          await capture('checkout-overview');
          await activate(button('Walk Bramblewick'));
          await page.locator('.td-town canvas[data-view="walk"]').waitFor();
          await card.waitFor();
          assert.equal(await canvas.getAttribute('data-gate'), id);
          assert.equal(await canvas.getAttribute('data-building'), building);
        } else {
          assert.equal(await card.getByRole('button').count(), 0);
        }
        await activate(button('Return to square'));
        assert.equal(await current.getAttribute('value'), root);
      }
      await Promise.all(reads);
      assert.deepEqual(errors, []);
    } catch (error) {
      if (!page.isClosed()) console.error(await page.evaluate(() => ({
        body: document.body.innerText.slice(0, 1500), graphics: window.villageGraphics,
      })));
      throw error;
    } finally {
      await page.close();
    }
  });
});

villageTest('installed harbor follows native layers and linked issues back to the same boat', async t => {
  const linkedAt = '2026-12-11T08:00:00Z';
  const stack = {
    kind: 'native', id: 'mill-stack', number: 6, url: 'https://github.com/crew/mill/stacks/6', base: 'trunk',
    layers: [7, 13, 11, 3, 17].map(number => ({
      number, headBranch: 'layer-' + number, state: number === 7 ? 'closed' : 'open',
    })),
  };
  const pull = (repository, number, source = 'manual') => ({
    host: 'github.com', repository, number, source, linkedAt,
    url: 'https://github.com/' + repository + '/pull/' + number,
    stack: repository === 'crew/mill' ? stack : null,
    snapshot: {
      title: repository + ' change ' + number, state: repository === 'crew/mill' && number === 7 ? 'closed' : 'open',
      isDraft: false, headBranch: 'layer-' + number, baseBranch: number === 3 ? 'layer-11' : 'trunk',
      updatedAt: null, syncedAt: linkedAt,
    },
  });
  const links = {
    pullRequests: [pull('crew/mill', 7), pull('crew/yard', 7), pull('crew/mill', 13, 'stack-dismissed'),
      pull('crew/yard', 11), pull('crew/mill', 3, 'stack')],
    issues: ['crew/mill', 'crew/yard'].map(scope => ({
      tracker: 'github', host: 'github.com', projectId: 'library', scope, key: '9', displayKey: '#9',
      title: scope + ' repairs', linkedAt, source: 'manual', url: 'https://github.com/' + scope + '/issues/9',
    })),
  };
  await withVillageHost(t, async host => {
    const calls = [];
    const { page, touch, errors, reads } = await openThreadPanel(t, host, () => assert.fail('Unexpected source read'),
      (id, input) => { calls.push(id); return host.read(id, input); });
    const activate = villageControls(page, touch);
    const button = name => page.getByRole('button', { name, exact: true });
    const walk = page.locator('.td-walk');
    const caption = page.locator('.td-town-destination');
    const label = 'PR #7 · github.com/crew/mill';
    const boat = button(label);
    const picker = walk.getByLabel('Bring pull request to berth');
    const focus = control => control.and(page.locator(':focus')).waitFor();
    const capture = async name => {
      if (process.env.TD_MAP_SHOTS)
        await page.screenshot({ path: join(process.env.TD_MAP_SHOTS, touch ? 'touch' : 'keyboard', name + '.png') });
    };
    try {
      await walk.or(button('Walk Bramblewick')).first().waitFor();
      if (!await walk.count()) await activate(button('Walk Bramblewick'));
      // The walk ignores Enter while the coast is opening, even if Harbor already has focus.
      await page.locator('.td-walk:not([aria-disabled="true"])').waitFor();
      await activate(button('Harbor'));
      await picker.waitFor();
      assert.equal(await picker.locator('option').count(), 4);
      assert.equal(await boat.count(), 0);
      const option = picker.getByRole('option', { name: label, exact: true });
      const selected = await option.getAttribute('value');
      assert.ok(selected);
      assert.notEqual(await picker.inputValue(), selected);
      if (touch) await picker.selectOption({ label });
      else {
        const steps = await option.evaluate(item => item.index - item.closest('select').selectedIndex);
        assert.ok(steps > 0);
        await picker.press('ArrowDown');
        const opened = await picker.evaluate(select => select.matches(':open'));
        for (let i = opened ? 0 : 1; i < steps; i++) await page.keyboard.press('ArrowDown');
        if (opened) await page.keyboard.press('Enter');
      }
      assert.equal(await picker.inputValue(), selected);
      await boat.waitFor();
      await page.locator('.td-town canvas[data-view="walk"]').waitFor();
      await capture('harbor');
      await activate(boat);
      await page.locator('.td-town canvas[data-view="map"]').waitFor();
      await focus(caption.getByRole('heading', { name: 'github.com/crew/mill · PR #7' }));
      assert.match(await caption.textContent(), /PR branch layer-7 → trunk/);
      assert.match(await caption.textContent(), /Thread branch · main/);
      assert.equal(await caption.locator('time').first().getAttribute('datetime'), linkedAt);
      const layers = caption.getByRole('group', { name: 'Stack layers' });
      assert.deepEqual(await layers.getByRole('button').allTextContents(), ['1 · PR #7', '4 · PR #3']);
      assert.deepEqual(await layers.locator('span').allTextContents(),
        ['Layer 2 dismissed in this thread', 'Layer 3 not linked in this thread', 'Layer 5 not linked in this thread']);
      for (const gap of await layers.locator('span').all()) await assertReadable(gap);
      await capture('harbor-stack');
      const upper = button('4 · PR #3');
      await activate(upper);
      assert.match(await caption.textContent(), /PR branch layer-3 → Base unavailable/);
      assert.doesNotMatch(await caption.textContent(), /layer-1[137]/);
      await activate(caption.locator('summary'));
      const issue = button('Issue #9 · github.com/crew/yard');
      await activate(issue);
      await focus(button('Back to PR #3 · github.com/crew/mill'));
      assert.match(await caption.textContent(), /crew\/yard repairs/);
      await capture('harbor-issue');
      if (touch) await activate(button('Back to PR #3 · github.com/crew/mill'));
      else await page.keyboard.press('Escape');
      await focus(issue);
      await activate(button('Back to PR #7 · github.com/crew/mill'));
      await focus(upper);
      if (touch) await activate(button('Walk Bramblewick'));
      else await page.keyboard.press('m');
      await focus(boat);
      assert.equal(await picker.inputValue(), selected);
      await Promise.all(reads);
      assert.ok(calls.includes('squad'));
      assert.equal(calls.some(id => id === 'open-issues' || id === 'boat-checks'), false);
      assert.deepEqual(errors, []);
      t.diagnostic(JSON.stringify({ touch, selected, calls }));
    } catch (error) {
      if (!page.isClosed()) console.error(await page.evaluate(() => ({
        body: document.body.innerText.slice(0, 2400), focus: document.activeElement?.outerHTML.slice(0, 200),
      })));
      throw error;
    }
  }, links);
});

villageTest('installed harbor counts the links that a crowded thread could not send', async t => {
  const linkedAt = '2026-12-11T08:00:00Z';
  const links = {
    pullRequests: [{ host: 'github.com', repository: 'crew/mill', number: 7, source: 'manual', linkedAt,
      url: 'https://github.com/crew/mill/pull/7', stack: null, snapshot: null }],
    issues: Array.from({ length: 80 }, (_, i) => ({
      tracker: 'github', host: 'github.com', projectId: 'library', scope: 'crew/mill', key: String(i + 100),
      displayKey: '#' + (i + 100), title: '🔎'.repeat(270), linkedAt, source: 'manual',
      url: 'https://github.com/crew/mill/issues/' + (i + 100),
    })),
  };
  await withVillageHost(t, async host => {
    const { page, touch, errors, reads } = await openThreadPanel(t, host, () => assert.fail('Unexpected source read'));
    const activate = villageControls(page, touch);
    const button = name => page.getByRole('button', { name, exact: true });
    const walk = page.locator('.td-walk');
    try {
      await walk.or(button('Walk Bramblewick')).first().waitFor();
      if (!await walk.count()) await activate(button('Walk Bramblewick'));
      // The walk ignores Enter while the coast is opening, even if Harbor already has focus.
      await page.locator('.td-walk:not([aria-disabled="true"])').waitFor();
      await activate(button('Harbor'));
      await walk.getByRole('region', { name: 'Harbor pull requests' })
        .getByText('Some linked pull requests may be missing', { exact: true }).waitFor();
      await activate(button('PR #7'));
      await page.locator('.td-town canvas[data-view="map"]').waitFor();
      await activate(button('Explore'));
      const explore = page.getByRole('region', { name: 'Explore', exact: true });
      const count = explore.getByText(/linked PR in loaded threads/);
      await assertReadable(count);
      const inventory = await count.textContent();
      const omitted = /^1 linked PR in loaded threads · Some links may be missing · (\d+) links omitted from these threads$/.exec(inventory);
      assert.ok(omitted, inventory);
      const loaded = await explore.getByLabel('Visit issue or pull request').locator('option:not([disabled])').count();
      assert.ok(loaded > 1);
      assert.equal(loaded + Number(omitted[1]), links.pullRequests.length + links.issues.length);
      if (process.env.TD_MAP_SHOTS)
        await page.screenshot({ path: join(process.env.TD_MAP_SHOTS, touch ? 'touch' : 'keyboard', 'harbor-omitted.png') });
      await Promise.all(reads);
      assert.deepEqual(errors, []);
    } catch (error) {
      if (!page.isClosed()) console.error(await page.evaluate(() => document.body.innerText.slice(0, 2400)));
      throw error;
    }
  }, links);
});
