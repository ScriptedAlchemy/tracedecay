import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { featureSdk } from './sdk.mjs';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { decodeFeaturePluginSelection } from '@t3tools/plugin-api/feature-release';
import { featureResourceDirectory } from '@t3tools/plugin-api/feature-resources';
import { identity } from './src/schema.ts';
import { distributionTarget, publish, stageSelection, targetKey, writeCompanion } from './distribution.mjs';

// Produce a separate distribution. Never replace the operator's installed selection.
export async function packageRelease(t3, output, { dist = join(import.meta.dirname, 'dist'), expectedTarget } = {}) {
  const stage = await import((await featureSdk(t3)).staging);
  const targets = { node: 'node/mf-manifest.json', web: 'web/mf-manifest.json',
    resources: 'resources/' + featureResourceDirectory(identity.pluginId, identity.releaseId) };
  const scratch = await mkdtemp(join(tmpdir(), 'tracedecay-artifacts-'));
  try {
    const store = join(scratch, 'store');
    const files = join(scratch, 'files');
    for (const directory of ['node', 'web', targets.resources]) {
      await cp(join(dist, directory), join(files, directory), {
        recursive: true, filter: path => !path.endsWith('mf-stats.json'),
      }).catch(error => {
        if (directory === targets.resources && error.code === 'ENOENT')
          throw new Error('Missing native resources. Rebuild with --engine before packaging.', { cause: error });
        throw error;
      });
    }
    const { release, target } = await distributionTarget(dist, files);
    if (expectedTarget !== undefined && targetKey(target) !== expectedTarget)
      throw new Error(`Expected ${expectedTarget}, but the build targets ${targetKey(target)}.`);
    const { platform, architecture } = target;
    const { plugins } = decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release }] });
    if (canonicalArtifactJson(plugins[0].release) !== canonicalArtifactJson(release))
      throw new Error('The T3 packaging API does not preserve the release descriptor. Use a compatible T3 checkout.');
    for (const name of ['LICENSE', 'NOTICE', 'LICENSE-APACHE-2.0']) {
      const root = name === 'LICENSE-APACHE-2.0' ? import.meta.dirname : resolve(import.meta.dirname, '../..');
      await cp(join(root, name), join(files, 'web', name));
    }
    const prepared = await stage.preparePluginArtifacts({ release: plugins[0].release,
      files, store, targets, platforms: [platform], architectures: [architecture] });
    const variant = { ...target, release: prepared.release, inventorySha256: prepared.lock.plugins[0].inventorySha256 };
    const companion = await publish(output, async directory => {
      await stageSelection(stage, directory, store, variant);
      return writeCompanion(directory, [variant]);
    });
    return { ...prepared, target, companion };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    allowPositionals: true, options: { dist: { type: 'string' }, target: { type: 'string' } },
  });
  const [t3, output] = positionals;
  if (!t3 || !output || positionals.length !== 2)
    throw new Error('Usage: node plugin/t3/package.mjs <t3-root> <new-directory> [--dist <build>] [--target <target>]');
  const { release, lock, target, companion } = await packageRelease(t3, resolve(output),
    { dist: values.dist, expectedTarget: values.target });
  console.log(JSON.stringify({ destination: resolve(output), web: release.artifacts.web.entry, lock, target,
    manifest: companion.manifest, sha256: companion.sha256 }));
}
