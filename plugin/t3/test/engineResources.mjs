import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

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
