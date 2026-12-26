import { useAtomValue } from '@effect/atom-react';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider, useLocation } from '@tanstack/react-router';
import { sessionGrantsScope } from '@t3tools/contracts';
import { onSurface } from './hostSurface.mjs';
import { FeatureClientProvider } from '@t3tools/plugin-api/feature-client';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import { AsyncResult, Atom } from 'effect/reactivity';
import { createElement as h, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { pluginPageLink, validatePluginPageSearch } from '~/components/plugins/pluginPageNavigation';
import { initializeFederatedFeaturePlugins } from '~/federation/featurePlugins';
import { loadHostRemote } from '~/federation/host';
import { AppAtomRegistryProvider, appAtomRegistry } from '~/rpc/atomRegistry';

// Only host state inputs are supplied here. The installed remote, release
// registry, project admission hook and router all run their production code.
const projects = Atom.make([]);
const session = Atom.make(AsyncResult.initial());
const transport = Atom.make(AsyncResult.initial());
const connection = Atom.make(Option.none());
const config = Atom.make(null);
const capability = Atom.make(true);
export const readProjects = () => appAtomRegistry.get(projects);
export const readProject = ref => readProjects().find(project =>
  project.environmentId === ref.environmentId && project.id === ref.projectId) ?? null;
export const subscribeProjects = listener => appAtomRegistry.subscribe(projects, listener);
export const useProject = ref => useAtomValue(projects, rows => ref && rows.find(project =>
  project.environmentId === ref.environmentId && project.id === ref.projectId) || null);
export const readEnvironmentScope = (_, scope) => {
  const current = AsyncResult.getOrElse(appAtomRegistry.get(session), () => null);
  return current !== null && sessionGrantsScope(current, scope);
};
export const useEnvironmentScope = (_, scope) => useAtomValue(session, value => {
  const current = AsyncResult.getOrElse(value, () => null);
  return current !== null && sessionGrantsScope(current, scope);
});
export const readPreparedConnection = () => Option.getOrNull(appAtomRegistry.get(connection));
export const usePreparedConnection = () => useAtomValue(connection);
export const environmentSession = {
  sessionStateAtom: () => session,
  transportSessionAtom: () => transport,
  preparedConnectionValueAtom: () => connection,
};
export const serverEnvironment = { configValueAtom: () => config };
// Runtime-request navigation is exercised by the existing installed host bridge,
// not by this fixture's project route. Its imported command is never invoked.
export const connectionAtomRuntime = null;
export const environmentThreadDetails = {};
export const createEnvironmentRpcCommand = () => ({
  run() { throw new Error('The project-navigation fixture cannot issue a runtime command'); },
});

window.startProjectNavigation = async ({ client, scope, child, release, catalog, destinations, grants }) => {
  const { useProjectNavigation } = await import('~/components/plugins/useProjectNavigation');
  // The host owns these stores independently of any plugin mount. Hold the
  // fixture's inputs across remote loading and page unmount/remount as well.
  const releaseState = [projects, session, transport, connection, config, capability]
    .map(atom => appAtomRegistry.mount(atom));
  appAtomRegistry.set(projects, destinations);
  appAtomRegistry.set(session, AsyncResult.success({ authenticated: true, permissions: grants }));
  appAtomRegistry.set(connection, Option.some({ environmentId: scope.environmentId }));
  const configuration = { environment: { environmentId: scope.environmentId }, featurePlugins: catalog };
  appAtomRegistry.set(config, configuration);
  appAtomRegistry.set(transport, AsyncResult.success(Option.some({ initialConfig: Effect.succeed(configuration) })));
  const installation = await initializeFederatedFeaturePlugins(undefined,
    { format: 1, plugins: [{ enabled: true, release }] },
    () => loadHostRemote({ entry: '/remote/mf-manifest.json', expose: './ui' }));
  const entry = installation.registry.getSnapshot().pages.find(page => page.id === 'tracedecay/workspace/squad');
  if (!entry) throw new Error('The installed release did not register the project page');
  let route;
  let router;
  function ProjectRoute() {
    const { resultKey, ...scope } = route.useSearch();
    const href = useLocation({ select: location => location.href });
    const enabled = useAtomValue(capability);
    const { projectNavigation } = useProjectNavigation({ entry: enabled ? entry : undefined, scope,
      originIsCurrent: () => router.latestLocation.href === href });
    return h(FeatureClientProvider, { client }, h(Suspense, null, h(onSurface(entry.Component), {
      scope, ...(resultKey && { resultKey }), ...(projectNavigation && { projectNavigation }),
      actions: {
        openRuntimeRequest: owner => window.openExactApproval(owner, router.state.location.search),
        openSource: location => window.openOwningFile(location, router.state.location.search),
      },
    })));
  }
  const rootRoute = createRootRoute({ component: Outlet });
  route = createRoute({ getParentRoute: () => rootRoute, path: '/extensions/$',
    validateSearch: validatePluginPageSearch, component: ProjectRoute });
  router = createRouter({ routeTree: rootRoute.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ['/'] }), disableGlobalCatchBoundary: true });
  const outlet = document.createElement('div');
  outlet.style.cssText = 'display:flex;flex:1;min-width:0;min-height:0';
  document.getElementById('root').append(outlet);
  const view = createRoot(outlet);
  const render = () => view.render(h(AppAtomRegistryProvider, null, h(RouterProvider, { router })));
  window.showWorld = async () => { render(); await router.navigate(pluginPageLink(entry, scope)); };
  window.showSavedDecision = async resultKey => { render(); await router.navigate(pluginPageLink(entry, child, resultKey)); };
  window.unmount = () => view.render(null);
  window.projectRoute = () => router.state.location.search;
  window.projectNavigationCapability = enabled => appAtomRegistry.set(capability, enabled);
  window.disposeProjectNavigation = () => {
    view.unmount();
    installation.dispose();
    for (const release of releaseState) release();
  };
  await window.showWorld();
};
