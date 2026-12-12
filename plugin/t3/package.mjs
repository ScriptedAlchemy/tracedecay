import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodeFeaturePluginSelection } from '@t3tools/plugin-api/feature-release';
import { featureResourceDirectory } from '@t3tools/plugin-api/feature-resources';
import { traceDecayRelease } from './src/release.ts';

// Produce a separate distribution. Never replace the operator's installed selection.
export async function packageRelease(t3, output) {
  const stage = await import(pathToFileURL(resolve(t3, 'scripts/lib/plugin-artifact-staging.ts')));
  const dist = join(import.meta.dirname, 'dist');
  const resources = JSON.parse(await readFile(join(dist, 'resources.json'), 'utf8'));
  if (!resources.length) throw new Error('Build the native release with --engine before packaging.');
  if (resources.some(entry => !entry.platforms.includes(process.platform)
    || !entry.architectures.includes(process.arch))) throw new Error('Build the addon for this target.');
  const release = traceDecayRelease('http://127.0.0.1:1/unavailable/mf-manifest.json',
    '/unavailable/mf-manifest.json', resources);
  const { plugins } = decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release }] });
  const targets = { node: 'node/mf-manifest.json', web: 'web/mf-manifest.json',
    resources: 'resources/' + featureResourceDirectory(release.pluginId, release.releaseId) };
  const scratch = await mkdtemp(join(tmpdir(), 'tracedecay-artifacts-'));
  try {
    const store = join(scratch, 'store');
    const files = join(scratch, 'files');
    for (const directory of ['node', 'web', targets.resources]) {
      await cp(join(dist, directory), join(files, directory), {
        recursive: true, filter: path => !path.endsWith('mf-stats.json'),
      });
    }
    const prepared = await stage.preparePluginArtifacts({ release: plugins[0].release,
      files, store, targets, platforms: [process.platform], architectures: [process.arch] });
    const environment = {
      T3CODE_PLUGIN_ARTIFACT_STORE: store,
      T3CODE_PLUGIN_ARTIFACT_LOCK: JSON.stringify(prepared.lock),
      T3CODE_FEATURE_PLUGINS: JSON.stringify({ format: 1, plugins: [{ enabled: true, release: prepared.release }] }),
    };
    await mkdir(output);
    await stage.stageInstalledPluginWebArtifacts(join(output, 'public'), environment, process.platform, process.arch);
    await stage.stageInstalledPluginStore(join(output, 'plugin-artifacts'), environment, process.platform, process.arch);
    return prepared;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [t3, output] = process.argv.slice(2);
  if (!t3 || !output) throw new Error('Usage: node plugin/t3/package.mjs <t3-root> <new-directory>');
  const { release, lock } = await packageRelease(t3, resolve(output));
  console.log(JSON.stringify({ destination: resolve(output), web: release.artifacts.web.entry, lock }));
}
