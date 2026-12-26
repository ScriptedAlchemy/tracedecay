import { createElement } from 'react';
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
