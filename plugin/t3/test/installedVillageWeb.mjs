import '~/i18n/initializeI18n';
import { createHashHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider, useLocation } from '@tanstack/react-router';
import { scopedThreadKey, scopeThreadRef } from '@t3tools/client-runtime/environment';
import { worldOf } from './hostSurface.mjs';
import { FeatureClientProvider } from '@t3tools/plugin-api/feature-client';
import { createActivityController } from '@t3tools/plugin-api/ui';
import { derivePluginActivity, resolveWorkspaceRuntimeRequest } from '@t3tools/client-runtime/state/plugin-activity';
import { derivePendingThreadRequests } from '@t3tools/client-runtime/state/thread-requests';
import {
  ORCHESTRATION_V2_WS_METHODS, AuthFilesystemReadScope, AuthOrchestrationOperateScope, AuthOrchestrationReadScope,
  OrchestrationV2ThreadProjectionJson, sessionGrantsScope,
} from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { AsyncResult, Atom } from 'effect/reactivity';
import { createElement as h, Fragment, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { TimelinePendingApprovalRow } from '~/components/chat/TimelinePendingApprovalRow';
import { TimelineRowCtx } from '~/components/chat/timelineRowContext';
import { pluginPageLink, validatePluginPageSearch } from '~/components/plugins/pluginPageNavigation';
import { useOperatorPresenceSnapshot } from '~/components/plugins/useOperatorPresence';
import { initializeFederatedFeaturePlugins } from '~/federation/featurePlugins';
import { loadHostRemote } from '~/federation/host';
import { I18nProvider } from '~/i18n/I18nProvider';
import { startI18n, whenLocaleReady } from '~/i18n/runtime';
import { startWorkspaceFocusIn } from '~/lib/workspaceFocus';
import { AppAtomRegistryProvider } from '~/rpc/atomRegistry';

export const connectionAtomRuntime = null;
export const createEnvironmentRpcCommand = (_, { tag }) => ({
  run: (_, { input }) => Effect.promise(() => window.villageRpc(tag, input)),
});
// Projects only change while no source is open, so nothing has to be notified.
export const readProjects = () => window.projects;
export const subscribeProjects = () => () => {};
export const readProject = ref => readProjects().find(project =>
  project.environmentId === ref.environmentId && project.id === ref.projectId) ?? null;
export const useProject = ref => ref && readProject(ref);
export const useThreadPopoutStore = { getState: () => ({ workingKey: null }) };
export const threadPopoutWindow = () => null;
export const isThreadPoppedOut = () => false;
export const revealThreadPopout = () => { throw new Error('Unexpected popout'); };
export const readPreparedConnection = () => window.connection;
export const usePreparedConnection = () => Option.fromNullishOr(window.connection);
export const serverEnvironment = { configValueAtom: () => window.config };
export const environmentSession = { transportSessionAtom: () => window.session };
export const readEnvironmentScope = (_, permission) =>
  sessionGrantsScope({ authenticated: true, permissions: window.permissions }, permission);
export const useEnvironmentScope = readEnvironmentScope;
// The walk opens an ordinary workspace file. No linked review is in scope.
export const readThreadShell = () => null;
export const useQuietThreadShell = readThreadShell;
export const useQuietThreadShellSelector = (_, select) => select(null);
export const useQuietThreadProjection = ref => ref && { projection: window.owner };
export const useThreadStatus = ref => ref ? 'live' : 'empty';
export const environmentThreadDetails = {
  quietThreadAtom: () => Atom.make({ projection: window.owner }),
  stateAtom: () => Atom.make({ status: 'live', data: Option.some(window.owner), error: Option.none() }),
  statusAtom: () => Atom.make('live'),
};

window.startVillage = async ({ scope, entry, workspaceRoot, permissions, projection, projects, projectRelease, listed }) => {
  const load = () => loadHostRemote({ entry: '/remote/mf-manifest.json', expose: './ui' });
  const decode = Schema.decodeUnknownSync(OrchestrationV2ThreadProjectionJson);
  const { environmentId, projectId, threadId } = scope;
  const { WorkspaceSourceDialog } = await import('~/components/plugins/WorkspaceSourceDialog');
  const threadRef = scopeThreadRef(environmentId, threadId);
  const config = { environment: { environmentId }, featurePlugins: [entry] };
  window.config = Atom.make(config);
  window.replaceSession = () => {
    window.session = Atom.make(AsyncResult.success(Option.some({ initialConfig: Effect.succeed(config) })));
  };
  window.replaceSession();
  window.projects = projects;
  window.moveProject = workspaceRoot => {
    window.projects = window.projects.map(project => project.id === projectId ? { ...project, workspaceRoot } : project);
  };
  window.owner = decode(projection);
  const activity = sequence => derivePluginActivity({ scope, sequence, projection: window.owner, status: 'live' });
  let sequence = 1;
  const feed = createActivityController(activity(sequence));
  window.permissions = permissions;
  window.sources = [];
  window.destinations = [];
  window.requestResults = [];
  const recordRequest = result => {
    window.requestResults.push(result);
    return result;
  };
  startI18n();
  await whenLocaleReady();
  startWorkspaceFocusIn(document);
  const outlet = document.createElement('div');
  outlet.style.display = 'contents';
  document.getElementById('root').append(outlet);
  const host = createRoot(outlet);
  const render = child => host.render(h(I18nProvider, null, h(AppAtomRegistryProvider, null, child)));
  const client = {
    commandAvailability: () => ({ available: false }),
    invoke: (identity, operation, input, options) =>
      window.villageRead(identity, operation.localId, input, options.scope),
  };
  const sourceDialog = () => h(WorkspaceSourceDialog, {
    threadRef, projectId, cwd: window.owner.thread.worktreePath ?? workspaceRoot,
  });
  function Conversation() {
    const { approvals } = derivePendingThreadRequests(window.owner);
    return h('section', { 'data-workspace-area': 'conversation' },
      h('div', { 'data-chat-thread-key': scopedThreadKey(threadRef) },
        h(TimelineRowCtx, { value: { respondingRequestIds: [], canOperateThread: false } },
          approvals.map(approval => h(TimelinePendingApprovalRow, { key: approval.requestId, approval })))),
      sourceDialog());
  }
  if (projectRelease) {
    const { usePluginPageRequestActions } = await import('~/components/plugins/usePluginPageRequestActions');
    const { createHostFeatureClient } = await import('~/federation/featureClient');
    const { createFeatureClientLifetime } = await import('~/federation/featureClientLifetime');
    const installation = await initializeFederatedFeaturePlugins(undefined,
      { format: 1, plugins: [{ enabled: true, release: projectRelease }] }, load);
    const page = installation.registry.getSnapshot().screenViews.find(item => item.id === 'tracedecay/workspace/bramblewick');
    const World = worldOf({ views: { bramblewick: page } });
    const root = createRootRoute({ component: Outlet });
    const project = createRoute({ getParentRoute: () => root, path: '/extensions/$',
      validateSearch: validatePluginPageSearch, component: Project });
    // A cached route can render the previous checkout while a loader refreshes.
    const conversation = createRoute({ getParentRoute: () => root, path: '/$environmentId/$threadId',
      beforeLoad: async ({ params }) => {
        window.owner = decode(await window.villageRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
          { threadId: params.threadId }));
      }, component: Conversation });
    // This page receives no project navigation, so T3 admits only its own project.
    const admitProject = () => ({ status: 'refused', reason: 'scope-mismatch' });
    const router = createRouter({ routeTree: root.addChildren([project, conversation]),
      history: createHashHistory(), disableGlobalCatchBoundary: true });
    function Project() {
      const scope = project.useSearch();
      const href = useLocation({ select: location => location.href });
      // T3 starts a new visit for each project shown and mounts the source dialog for that visit.
      const visit = useMemo(() => ({}), [scope.projectId]);
      const { actions: pageActions } = usePluginPageRequestActions(page, scope, href, visit, admitProject);
      const actions = pageActions && {
        ...pageActions,
        openRuntimeRequest: owner => pageActions.openRuntimeRequest(owner).then(recordRequest),
      };
      // Keep T3's read admission. Only the accepted RPC crosses the fixture bridge.
      const access = createHostFeatureClient({ ...scope, threadId: null }, window.connection, config,
        readEnvironmentScope(environmentId, AuthOrchestrationReadScope),
        readEnvironmentScope(environmentId, AuthFilesystemReadScope), createFeatureClientLifetime());
      const scoped = {
        ...client,
        invoke: (identity, operation, input, options) =>
          access.availability(identity, operation, options.scope).available
            ? client.invoke(identity, operation, input, options)
            : access.invoke(identity, operation, input, options),
      };
      return h(Fragment, null,
        h(FeatureClientProvider, { client: scoped }, h(World, { scope, actions })),
        h(WorkspaceSourceDialog, { host: visit }));
    }
    window.connection = { environmentId };
    window.showProject = id => router.navigate(pluginPageLink(page, { environmentId, projectId: id }));
    if (router.history.location.pathname === '/') await window.showProject(projectId);
    render(h(RouterProvider, { router }));
    return;
  }
  const { createWorkspaceSourceAction } = await import('~/components/plugins/workspaceSource');
  const { createRuntimeRequestFocusPort } = await import('~/components/plugins/workspaceFocusPort');
  const { focusRuntimeRequest, requestDestination, workspaceRuntimeRequestGeneration } =
    await import('~/components/plugins/workspaceRuntimeRequests');
  const focus = createRuntimeRequestFocusPort();
  const { uiPlugin } = await load();
  const World = worldOf(uiPlugin);
  const navigation = { current: null };
  const source = createWorkspaceSourceAction({
    environmentId, projectId, entry, parent: threadRef, view: window,
    allowed: target => target.threadId === threadId,
    hostIsCurrent: () => true, originIsCurrent: () => true,
    navigation: () => navigation,
    destination() {},
  });
  // T3 lists the projects that the world can name. A fixed list offers them without a way to travel.
  const listedProjects = listed && Object.freeze(listed);
  const state = {
    scope,
    ...(listedProjects && { projects: { getSnapshot: () => listedProjects, subscribe: () => () => {} } }),
    activity: feed.controller,
    actions: {
      async openSource(location) {
        const result = await source.openSource(location);
        window.sources.push({ location, result });
        return result;
      },
      async openRuntimeRequest({ projectId: owner, ...resource }) {
        const resolve = () => resolveWorkspaceRuntimeRequest({
          scope, resource, sourceThreadIds: [threadId], root: window.owner, owner: window.owner,
          rootStatus: 'live', ownerStatus: 'live',
        });
        const request = resolve();
        if (owner !== projectId || !request) return { status: 'refused', reason: 'unavailable' };
        window.destinations.push(resource);
        return recordRequest(await focusRuntimeRequest({
          target: threadRef, request, focus,
          destination: requestDestination({ ownThread: true, view: window, mainWindow: window, popout: null }),
          isAvailable: () => readEnvironmentScope(environmentId, AuthOrchestrationReadScope) && resolve() !== null,
          onUnavailable() { throw new Error('T3 could not focus the pending request'); },
          open() {
            history.pushState(null, '', '#conversation');
            renderRoute();
          },
        }));
      },
    },
  };
  // Match StagedScreenView's presence admission independently of file access.
  function Panel() {
    const enabled = readEnvironmentScope(environmentId, AuthOrchestrationReadScope) &&
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) &&
      feed.controller.getSnapshot().actors.length > 0;
    const signals = useOperatorPresenceSnapshot(window, threadRef, projectId,
      enabled ? workspaceRuntimeRequestGeneration(config, scope, entry) : null);
    return h(Fragment, null,
      h(FeatureClientProvider, { client }, h(World, {
        ...state, operatorActivity: signals.activity, operatorPresence: signals.value,
      })),
      sourceDialog());
  }
  // This two-view fixture uses browser history and T3 request focus without mounting the app router.
  function renderRoute() {
    if (location.hash !== '#conversation') return render(h(Panel));
    render(h(Conversation));
  }
  window.setPermissions = scopes => {
    window.permissions = scopes;
    renderRoute();
  };
  window.updateOwner = value => {
    window.owner = decode(value);
    feed.publish(activity(++sequence));
    renderRoute();
    return feed.controller.getSnapshot().entries.map(entry => [entry.kind, entry.status]);
  };
  window.addEventListener('popstate', renderRoute);
  renderRoute();
};
