import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

// A standalone CLI resolves from its own installation. Direct reader tests
// can instead use a separately built addon selected by the test runner.
export function checkoutAddon(root = resolve(import.meta.dirname, '../../..')) {
  return join(root, 'bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node');
}

export const nativeAddon = resolve(process.env.TRACEDECAY_ENGINE_ADDON ?? checkoutAddon());

export function engineResourceDirectory() {
  const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
  if (!store) return process.env.TD_CALLER_MATRIX_RESOURCE_DIR;

  const lock = JSON.parse(readFileSync(join(store, 'lock.json'), 'utf8'));
  const selected = lock.plugins.find(entry => entry.pluginId === 'tracedecay/workspace');
  assert.ok(selected, 'The installed store must include TraceDecay');
  const root = join(store, 'installed', selected.inventorySha256);
  const bytes = readFileSync(join(root, 'inventory.json'));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), selected.inventorySha256);
  const inventory = JSON.parse(bytes);
  assert.equal(inventory.pluginId, selected.pluginId);
  assert.equal(inventory.releaseId, selected.releaseId);
  return join(root, 'files', inventory.targets.resources);
}

// Tests that run outside T3 must supply the expanded file the host stages.
export async function stageFixtureAddon(resources, destination) {
  const bytes = await readFile(join(resources, 'engine.node.gz'));
  await writeFile(destination, gunzipSync(bytes, { maxOutputLength: 192 * 1024 * 1024 }),
    { flag: 'wx', mode: 0o400 });
}
