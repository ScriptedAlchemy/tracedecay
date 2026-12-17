import { pluginPageLink, validatePluginPageSearch } from '~/components/plugins/pluginPageNavigation';

window.tourPageScope = ({ page, scope }) => {
  const link = pluginPageLink(page, scope);
  return link ? validatePluginPageSearch(link.search) : null;
};
