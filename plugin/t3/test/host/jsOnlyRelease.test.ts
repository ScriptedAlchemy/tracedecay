import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from '@rstest/core';
import { promisify } from 'node:util';
import { canonicalArtifactJson } from '@t3tools/plugin-api/artifacts';
import { featureResourceDirectory } from '@t3tools/plugin-api/feature-resources';
import { companionName, decodeRelease, hostTarget, publish, sha256, stageSelection } from '../../distribution.mjs';
import { featureSdk } from '../../sdk.mjs';

const run = promisify(execFile);

// package.mjs refuses a build without native resources. Assemble one through T3's
// artifact store, so its installer verifies and activates it like any companion.
async function packageJsOnly(root: string, t3: string) {
  const dist = join(root, 'js-dist');
  await run(process.execPath,
    [resolve(import.meta.dirname, '../../build.mjs'), t3, '--dist', dist], { maxBuffer: 16 * 1024 * 1024 });
  const release = decodeRelease(JSON.parse(await readFile(join(dist, 'release.json'), 'utf8')), 'The release descriptor changed.');
  assert.ok(release.projectWorkers?.every(worker => !worker.resources?.length), 'The build must carry no native engine.');
  const files = join(root, 'files');
  for (const target of ['node', 'web']) {
    await cp(join(dist, target), join(files, target), { recursive: true, filter: path => !path.endsWith('mf-stats.json') });
  }
  // T3 requires the directory in every inventory, even with nothing in it.
  const resources = 'resources/' + featureResourceDirectory(release.pluginId, release.releaseId);
  await mkdir(join(files, resources), { recursive: true });
  const host: ReturnType<typeof hostTarget> & { libc?: string } = hostTarget();
  const { platform, architecture } = host;
  const { libc } = host;
  const stage = await import((await featureSdk(t3)).staging.href);
  const store = join(root, 'store');
  const prepared = await stage.preparePluginArtifacts({ release, files, store,
    targets: { node: 'node/mf-manifest.json', web: 'web/mf-manifest.json', resources },
    platforms: [platform], architectures: [architecture] });
  const variant = { platform, architecture, ...(libc && { libc }), minNapi: 1, release: prepared.release,
    inventorySha256: prepared.lock.plugins[0].inventorySha256 };
  const manifest = Buffer.from(canonicalArtifactJson({ format: 1, pluginId: release.pluginId,
    releaseId: release.releaseId, variants: [variant] }));
  const directory = join(root, 'js-only');
  await publish(directory, async (output: string) => {
    await stageSelection(stage, output, store, variant);
    await writeFile(join(output, companionName), manifest, { flag: 'wx' });
  });
  return { directory, pin: sha256(manifest) };
}

test.skipIf(!process.env.T3_ROOT)('an installed release without the native engine reads saved decisions and summaries', { timeout: 180_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-js-only-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  assert.ok(process.env.T3_ROOT);
  const jsOnly = await packageJsOnly(root, process.env.T3_ROOT);
  const observed = join(root, 'observed.json');
  const { T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE: _store, TD_QUALIFY_SHA256: _pin, ...env } = process.env;
  // Each host start needs its own process and federation container.
  const phase = (name: string, { NODE_TEST_CONTEXT: _runner, ...environment }: NodeJS.ProcessEnv) => run(process.execPath,
    [join(import.meta.dirname, '../jsOnlyReleaseHost.mjs'), name, join(root, 'host'), observed],
    { env: environment, signal: t.signal, maxBuffer: 16 * 1024 * 1024 })
    .catch(error => assert.fail(`${name}: ${error.signal ?? error.code}\n${error.stderr}`));
  await phase('save', process.env);
  const installed = { ...env, TD_QUALIFY_SHA256: jsOnly.pin };
  await phase('read', { ...installed, T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE: join(jsOnly.directory, 'plugin-artifacts') });
  await rm(jsOnly.directory, { recursive: true });
  await phase('restart', installed);
});
