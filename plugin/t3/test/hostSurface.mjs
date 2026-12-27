import { createElement, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import * as T3 from '@t3tools/plugin-api/ui';

const { PluginHostProvider } = T3;
const mounted = new WeakMap();

/** Mounts a contribution as T3 does, inside the surface its hooks read. A host without the hooks gets the bare component. */
export function onSurface(Component) {
  if (!PluginHostProvider) return Component;
  if (!mounted.has(Component)) mounted.set(Component, props => {
    const { scope, projectNavigation, presentation, actions } = props;
    const surface = { scope, projectNavigation, presentation, actions: actions && {
      openSource: actions.openSource,
      openRuntimeRequest: actions.openRuntimeRequest ?? (async request => {
        const opened = actions.openResource(request);
        return opened.status === 'pending' ? opened.result : opened;
      }),
    } };
    return createElement(PluginHostProvider, { surface }, createElement(Component, props));
  });
  return mounted.get(Component);
}

export function createPanelRenderer(container) {
  const opening = [];
  const root = createRoot(container, {
    onUncaughtError(error) {
      for (const pending of opening.splice(0)) pending.reject(error);
      window.reportError(error);
    },
  });
  function Opened({ children }) {
    // React can combine several rapid reconnects into a single commit.
    useLayoutEffect(() => { for (const pending of opening.splice(0)) pending.resolve(); });
    return children;
  }
  return {
    render: panel => new Promise((resolve, reject) => {
      opening.push({ resolve, reject });
      root.render(createElement(Opened, null, panel));
    }),
    dispose: () => root.unmount(),
  };
}
