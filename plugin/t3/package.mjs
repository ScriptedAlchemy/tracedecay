import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodeFeaturePluginSelection } from '@t3tools/plugin-api/feature-release';
import { featureResourceDirectory } from '@t3tools/plugin-api/feature-resources';
import { distributionTarget, writeCompanion } from './distribution.mjs';

// Produce a separate distribution. Never replace the operator's installed selection.
export async function packageRelease(t3, output, { dist = join(import.meta.dirname, 'dist') } = {}) {
  const stage = await import(pathToFileURL(resolve(t3, 'scripts/lib/plugin-artifact-staging.ts')));
  const { release, target } = await distributionTarget(dist);
  const { platform, architecture } = target;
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
    for (const name of ['LICENSE', 'NOTICE', 'LICENSE-APACHE-2.0']) {
      const root = name === 'LICENSE-APACHE-2.0' ? import.meta.dirname : resolve(import.meta.dirname, '../..');
      await cp(join(root, name), join(files, 'web', name));
    }
    const prepared = await stage.preparePluginArtifacts({ release: plugins[0].release,
      files, store, targets, platforms: [platform], architectures: [architecture] });
    const environment = {
      T3CODE_PLUGIN_ARTIFACT_STORE: store,
      T3CODE_PLUGIN_ARTIFACT_LOCK: JSON.stringify(prepared.lock),
      T3CODE_FEATURE_PLUGINS: JSON.stringify({ format: 1, plugins: [{ enabled: true, release: prepared.release }] }),
    };
    await mkdir(output);
    await stage.stageInstalledPluginWebArtifacts(join(output, 'public'), environment, platform, architecture);
    await stage.stageInstalledPluginStore(join(output, 'plugin-artifacts'), environment, platform, architecture);
    const companion = await writeCompanion(output, [{ ...target, release: prepared.release,
      inventorySha256: prepared.lock.plugins[0].inventorySha256 }]);
    return { ...prepared, target, companion };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [t3, output] = process.argv.slice(2);
  if (!t3 || !output) throw new Error('Usage: node plugin/t3/package.mjs <t3-root> <new-directory>');
  const { release, lock, target, companion } = await packageRelease(t3, resolve(output));
  console.log(JSON.stringify({ destination: resolve(output), web: release.artifacts.web.entry, lock, target,
    manifest: companion.manifest, sha256: companion.sha256 }));
}
