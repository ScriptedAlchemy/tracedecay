import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { producerShares } from '../federation.shared.config.ts';

test('the Effect prefix reaches Federation without resolving a directory as a package export', () => {
  const shared = producerShares(['effect', 'effect/']);
  assert.equal(shared.effect.shareKey, 'effect');
  assert.equal(shared[fileURLToPath(import.meta.resolve('effect'))], shared.effect);
  assert.equal(shared['effect/'].shareKey, 'effect/');
  for (const key of ['effect', 'effect/']) {
    assert.equal(shared[key].import, false);
    assert.equal(shared[key].singleton, true);
    assert.equal(shared[key].strictVersion, true);
  }
});

test('the manifest can look up each concrete singleton and its resolved file', () => {
  const shared = producerShares(['effect', 'effect/']);
  for (const key of ['effect/SchemaTransformation', 'effect/package.json']) {
    assert.equal(shared[key].shareKey, key);
    assert.equal(shared[key].requiredVersion, shared['effect/'].requiredVersion);
    assert.equal(shared[key].singleton, true);
    assert.equal(shared[key].strictVersion, true);
    assert.equal(shared[key].import, false);
    assert.equal(shared[fileURLToPath(import.meta.resolve(key))], shared[key]);
  }
  assert.equal(shared['effect/pipe'], undefined);
  assert.equal(producerShares(['effect'])['effect/SchemaTransformation'], undefined);
});
