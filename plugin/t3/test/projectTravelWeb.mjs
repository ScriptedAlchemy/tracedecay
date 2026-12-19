import { pluginPageLink, validatePluginPageSearch } from '~/components/plugins/pluginPageNavigation';
import { bindProjectNavigation } from '~/components/plugins/useProjectNavigation';

window.tourPageScope = ({ page, scope }) => {
  const link = pluginPageLink(page, scope);
  return link ? validatePluginPageSearch(link.search) : null;
};

// Reads of another project go through T3's own project navigation. It refuses a thread scope, a
// write, another release, a project it has not listed to this owner and any read after the owner
// changes. `rows` are the host's project rows when the owner was rendered.
window.tourProjectReads = ({ environmentId, entry, rows, isCurrent, invoke }) => {
  const { controller, mount } = bindProjectNavigation({
    environmentId, entry, isCurrent,
    readProjects: () => rows,
    readPages: () => [entry],
    projectReads: {
      isCurrent,
      bind: (scope, lifetime) => (identity, operation, input, options) => lifetime.isActive()
        ? invoke(identity, operation, input, { ...options, scope })
        : Promise.resolve({ ok: false, code: 'cancelled', retryable: false }),
    },
    // The tour opens pages through its own shell. These reads never navigate.
    navigate: async () => ({ status: 'refused', reason: 'unavailable' }),
    subscribeChanges: () => () => {},
  });
  mount();
  // Disclose the current destinations to this owner, as rendering its project list does.
  controller.getSnapshot();
  return controller.readProject;
};
