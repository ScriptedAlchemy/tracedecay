import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// T3's own browser project: its bundler settings, its fake wire and its real app. Only the test file and the remote
// that it loads come from here. Run by installedStage.test.ts.
const web = join(process.env.T3_ROOT, 'apps/web');
const { composerFederationProject } = await import(pathToFileURL(join(web, 'test/federationProjects.ts')).href);
const { rspack } = createRequire(join(web, 'package.json'))('@rsbuild/core');
const fixture = join(import.meta.dirname, 'stage.browser.test.mjs');

/** Serves the built remote at the site's root, where the test loads it. */
const remote = {
  name: 'tracedecay:remote',
  setup(api) {
    api.modifyRsbuildConfig(config => {
      config.server ??= {};
      config.server.publicDir = { name: resolve(process.env.TD_STAGE_REMOTE), copyOnBuild: false };
    });
    api.modifyRspackConfig(config => {
      // The test file stands outside T3, and its imports mean T3's packages and test helpers.
      config.resolve.modules = [join(web, 'node_modules'), 'node_modules'];
      config.resolve.alias = { ...config.resolve.alias, 't3-test': join(web, 'test') };
      config.plugins.push(new rspack.DefinePlugin({ __STAGE_RELEASE__: process.env.TD_STAGE_RELEASE }));
    });
  },
};

export default {
  root: web,
  projects: [{ ...composerFederationProject, name: 'tracedecay-stage', root: web, include: [fixture], testTimeout: 240_000,
    plugins: [...composerFederationProject.plugins, remote] }],
};
