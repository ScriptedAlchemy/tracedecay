import { join } from 'node:path';
import { hostFixture } from './openPanel.mjs';

// The host state modules that T3's project navigation reads. The fixture supplies their inputs.
const services = new Set([
  '~/connection/runtime', '~/state/entities', '~/state/server', '~/state/threads', '~/state/session',
  '@t3tools/client-runtime/state/runtime',
]);

/**
 * Builds a page with T3's own project navigation code. Only the host state it reads comes from
 * projectNavigationWeb.mjs. Each extra entry runs after that fixture.
 */
export function navigationHost(...preEntry) {
  return async ({ web, require, root }) => {
    const fixture = await hostFixture(root, 'projectNavigationWeb.mjs');
    const { pluginReact } = await import(require.resolve('@rsbuild/plugin-react'));
    const { pluginQueryImports } = await import(join(web, 'rsbuild/assets.ts'));
    return {
      plugins: [pluginReact(), pluginQueryImports()],
      resolve: { alias: { '~': join(web, 'src') }, dedupe: ['react', 'react-dom'] },
      source: { preEntry: [fixture, ...preEntry] },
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
  };
}
