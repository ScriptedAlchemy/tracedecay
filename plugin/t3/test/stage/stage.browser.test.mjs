// The built plugin on T3's real stage: its router, chat, right panel, menus, palette, dialogs and screen view host.
// T3's fake wire answers below them. No part of the plugin or of its host is replaced.
import { scopeThreadRef } from '@t3tools/client-runtime/environment';
import { ThreadId, ProjectId } from '@t3tools/contracts/baseSchemas';
import { ORCHESTRATION_V2_WS_METHODS } from '@t3tools/contracts/orchestrationV2';
import { PluginOperationError } from '@t3tools/contracts/plugins';
import { WS_METHODS } from '@t3tools/contracts/rpc';
import { toFeatureUiRelease } from '@t3tools/plugin-api/feature-release';
import { createComposerUiRegistry } from '@t3tools/plugin-api/ui-registry';
import * as Effect from 'effect/Effect';
import { expect, it, onTestFinished, rs } from '@rstest/core';
import { page } from '@rstest/browser';

import '~/index.css';
import '~/components/ChatView';
import { openCommandPalette } from '~/commandPaletteBus';
import { loadHostRemote } from '~/federation/host';
import { installUiComposition } from '~/federation/uiComposition';
import { startWorkspaceFocus } from '~/lib/workspaceFocus';
import { useRightPanelStore } from '~/rightPanelStore';
import { useUiStateStore } from '~/uiStateStore';
import { asLocator, pressKeys } from 't3-test/browserActions';
import { createTestFederationHost } from 't3-test/federationHost';
import {
  CODEX_PROVIDER, ENVIRONMENT_ID, PROJECT_ID, answerRpc, installFakeEnvironment, makeServerConfig, publishServerConfig,
  threadWithHistory, withRequest,
} from 't3-test/fakeEnvironment';
import { openApp } from 't3-test/openApp';
import { act } from 't3-test/render';

const release = __STAGE_RELEASE__;
const title = 'Bramblewick';
const other = { id: ProjectId.make('project-other'), title: 'Other project' };
const first = withRequest(threadWithHistory('first', 1));
const second = withRequest(threadWithHistory('second', 1));
const routeOf = thread => `/${ENVIRONMENT_ID}/${thread.id}`;
const key = thread => JSON.stringify(['thread', thread.id]);

const resident = thread => ({
  type: 'thread', threadId: thread.id, revision: 'r', watermark: 1, gaps: [], operations: [],
  actors: [{ id: key(thread), name: thread.title, provider: 'codex', status: 'waiting', parentId: null, link: 'root',
    startedAt: null, endedAt: null, files: [], work: [] }],
  requests: [{ owner: { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, threadId: thread.id, requestId: thread.runtimeRequests.at(-1).id },
    kind: 'command', reason: `Waits in ${thread.title}`, implicated: { actorId: key(thread), precision: 'exact' }, response: { type: 'live' } }],
});
const decision = { path: 'src/quay.ts', revision: 7, note: 'Build the quay before the pier.', threadId: 'author',
  digest: 'a'.repeat(64), worktree: 'b'.repeat(64), authoredAt: '2026-01-01T00:00:00Z', source: 'unavailable' };
// A search ranks its answers. Opening one reads exactly that revision.
const decisions = ({ query }) => ({ state: 'ready', projectRevision: 7, coverage: 'complete', more: false, scanned: 1, next: null,
  mode: query ? 'ranked' : 'list', decisions: [{ ...decision, ...(query && { scoreMillionths: 900_000, decay: 1 }) }] });

/** Every control under `root` that a user reads as a way into the world. */
const named = root => [...root.querySelectorAll('button, a, [role=menuitem], [role=option]')]
  .filter(element => element.checkVisibility() && element.textContent?.trim() === title);
const sidebar = () => document.querySelector('[data-sidebar="sidebar"]');
const chatIs = state => rs.waitFor(() =>
  expect(document.querySelector('[data-chat-column]')?.inert).toBe(state === 'covered'));
const button = (name, exact = true) => page.getByRole('button', { name, exact }).first();

it('keeps one canvas while the user docks, fills, switches threads, visits, returns, and opens a decision and requests', async () => {
  const stack = new AsyncDisposableStack();
  onTestFinished(() => stack.disposeAsync());
  await page.viewport(1440, 900);
  createTestFederationHost();
  const { uiPlugin } = await loadHostRemote({ entry: '/mf-manifest.json', expose: './ui' });
  const browser = toFeatureUiRelease(release);
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release: browser }] });
  registry.register(browser, { uiPlugin });
  stack.defer(installUiComposition(registry));
  const plugin = { pluginId: release.pluginId, releaseId: release.releaseId, hostApiVersion: release.hostApiVersion, generation: 'active',
    available: true, operations: release.operations, screens: release.screens };
  stack.use(installFakeEnvironment([first, second], { extraProjects: [other], featurePlugins: [plugin] }));
  stack.use(answerRpc(WS_METHODS.serverListPlugins, () => Effect.succeed({ registries: [], restartRequired: false,
    canRollback: { provider: false, feature: false }, overridden: { provider: false, feature: false },
    plugins: [{ pluginId: release.pluginId, kind: 'feature', title: 'TraceDecay', description: 'The built remote',
      installed: { releaseId: release.releaseId, enabled: true }, update: 'none', usedBy: [], hasSettings: false }] })));
  const reads = [];
  stack.use(answerRpc(WS_METHODS.pluginsInvoke, ({ requestId, operationId, scope, input }) => {
    reads.push({ operationId, scope, input });
    if (operationId === 'squad') return Effect.succeed({ requestId, value: { revision: 1, state: 'ready', next: null,
      threads: scope.projectId === PROJECT_ID ? [resident(first), resident(second)] : [] } });
    if (operationId === 'decision-search') return Effect.succeed({ requestId, value: decisions(input) });
    return Effect.fail(new PluginOperationError({ requestId, code: 'unavailable', retryable: false }));
  }));
  stack.use(answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, ({ threadIds }) =>
    Effect.succeed(Object.fromEntries(threadIds.map(id => [id, { title: id, projectId: PROJECT_ID }])))));
  const { environment } = makeServerConfig([CODEX_PROVIDER]);
  publishServerConfig({ environment: { ...environment, capabilities: { ...environment.capabilities, pluginCatalog: true } } });
  useUiStateStore.getState().setSidebarProjectScopeKeys([`${ENVIRONMENT_ID}:/workspace/render`]);
  stack.defer(() => useUiStateStore.getState().setSidebarProjectScopeKeys([]));
  const errors = [];
  const record = event => errors.push(event.message ?? String(event.reason));
  window.addEventListener('error', record);
  window.addEventListener('unhandledrejection', record);
  const app = stack.use(await openApp(routeOf(first), router => stack.defer(startWorkspaceFocus(router))));
  const open = thread => act(() => app.router.navigate({ href: routeOf(thread) }));

  // One entry in the sidebar, and it opens the world beside the chat.
  await rs.waitFor(() => expect(named(sidebar())).toHaveLength(1));
  await asLocator(named(sidebar())[0]).click();
  await rs.waitFor(() => expect(document.querySelector('.td-town[data-ready="true"] canvas')).not.toBeNull(), { timeout: 60_000 });
  await chatIs('beside');
  const world = document.querySelector('.td-project-world');
  const canvas = document.querySelector('.td-town canvas');
  let lost = 0;
  canvas.addEventListener('webglcontextlost', () => lost++);
  const oneScene = () => {
    expect([...document.querySelectorAll('.td-project-world')]).toEqual([world]);
    expect([...document.querySelectorAll('.td-town canvas')]).toEqual([canvas]);
    expect({ lost, context: canvas.getContext('webgl2').isContextLost(), errors }).toEqual({ lost: 0, context: false, errors: [] });
  };
  const tools = () => world.querySelector('details.td-world-tools');
  await rs.waitFor(() => expect(tools()).not.toBeNull());
  oneScene();
  const docked = world.getBoundingClientRect().width;

  await button('Full view').click();
  await chatIs('covered');
  await rs.waitFor(() => expect(world.getBoundingClientRect().width).toBeGreaterThan(docked));
  oneScene();

  // Another thread takes its place in hand, at the size that the user chose.
  const firstTools = tools();
  await open(second);
  await rs.waitFor(() => expect(tools()).not.toBe(firstTools));
  await chatIs('covered');
  oneScene();
  await button('Dock').click();
  await chatIs('beside');
  oneScene();

  // A visit keeps the chat beside the world and offers the way back.
  const picker = () => world.parentElement.parentElement.querySelector('.td-project-navigation-controls select');
  const controls = name => [...document.querySelectorAll('.td-project-navigation-controls button')].find(row => row.textContent === name);
  await rs.waitFor(() => expect(picker().options).toHaveLength(2));
  await asLocator(picker()).selectOption(other.id);
  await asLocator(controls('Visit project')).click();
  await rs.waitFor(() => expect(controls('Return')).toBeDefined());
  expect(picker().value).toBe(other.id);
  await chatIs('beside');
  oneScene();
  reads.length = 0;
  await asLocator(controls('Return')).click();
  await rs.waitFor(() => expect(controls('Return')).toBeUndefined());
  expect(picker().value).toBe(PROJECT_ID);
  await rs.waitFor(() => expect(reads.some(({ operationId, scope }) => operationId === 'squad' && scope.projectId === PROJECT_ID)).toBe(true));
  oneScene();

  // A decision found from the palette is a card in the same world.
  openCommandPalette({ query: 'quay' });
  await page.getByRole('option', { name: /src\/quay\.ts/ }).click();
  const card = page.getByRole('region', { name: 'Saved decision' });
  await expect.element(card.getByText(decision.note)).toBeVisible();
  oneScene();
  await card.getByRole('button', { name: 'Close' }).click();
  await expect.element(card).not.toBeAttached();
  oneScene();

  // Another thread's request opens over the world, and the chat answers its own.
  await asLocator([...world.querySelectorAll('button[aria-label="Requests"]')].find(row => row.checkVisibility())).click();
  const request = thread => page.getByRole('listitem').filter({ hasText: `Waits in ${thread.title}` }).getByRole('button', { name: 'Open request' });
  await request(first).click();
  const dialog = page.getByRole('dialog', { name: first.title });
  await expect.element(dialog).toBeVisible();
  await rs.waitFor(() => expect(document.activeElement?.getAttribute('data-runtime-request-id')).toBe(first.runtimeRequests.at(-1).id)).catch(error => {
    const path = [];
    for (let node = document.activeElement; node; node = node.parentElement) path.push(node.tagName + '.' + String(node.className).slice(0, 60) + [...node.attributes].filter(({ name }) => /^(data-|aria-label|role)/.test(name)).map(({ name, value }) => `[${name}=${value.slice(0, 40)}]`).join(''));
    const rows = [...document.querySelectorAll('[data-runtime-request-id]')].map(row => `${row.tagName} ${row.dataset.runtimeRequestId} ${row.getClientRects().length} tab=${row.getAttribute('tabindex')} inert=${!!row.closest('[inert]')} area=${row.closest('[data-workspace-area]')?.dataset.workspaceArea} viewer=${row.closest('[data-chat-thread-key]')?.dataset.chatThreadKey}`);
    throw new Error('FOCUS ' + JSON.stringify({ path, rows, dialog: document.querySelector('[role=dialog]')?.innerText.slice(0, 600) }, null, 1), { cause: error });
  });
  oneScene();
  await pressKeys('{Escape}');
  await expect.element(dialog).not.toBeAttached();
  await button('Full view').click();
  await chatIs('covered');
  await request(second).click();
  await chatIs('beside');
  await rs.waitFor(() => expect(document.activeElement?.getAttribute('data-runtime-request-id')).toBe(second.runtimeRequests.at(-1).id));
  oneScene();

  // Without a chat it fills the page, and the next chat docks it again.
  await act(() => app.router.navigate({ href: `/extensions/${release.pluginId}/bramblewick?environmentId=${ENVIRONMENT_ID}&projectId=${PROJECT_ID}` }));
  await rs.waitFor(() => expect(tools()).toBeNull());
  oneScene();
  await open(first);
  await rs.waitFor(() => expect(tools()).not.toBeNull());
  await chatIs('beside');
  oneScene();

  // T3 offers the world once in the panel's menu and once in the palette.
  await act(() => useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, ThreadId.make(first.id)), 'files'));
  await button('Add panel surface').click();
  await rs.waitFor(() => expect(named(document.querySelector('[role=menu]'))).toHaveLength(1));
  await pressKeys('{Escape}');
  openCommandPalette({ query: title });
  await rs.waitFor(() => expect(named(document.querySelector('[role=dialog]'))).toHaveLength(1));
});
