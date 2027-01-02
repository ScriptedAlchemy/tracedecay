import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { fileURLToPath } from 'node:url';
import { featureClientShareKeys, featureNodeShareKeys } from '@t3tools/plugin-api/feature-sharing';
import { producerShares } from '../../federation.shared.config.ts';

function lookup(shared: ReturnType<typeof producerShares>, key: string) {
  const config = shared[key];
  assert.ok(config, `${key} is not shared`);
  return config;
}

test('the Effect prefix reaches Federation without resolving a directory as a package export', () => {
  const shared = producerShares(['effect', 'effect/']);
  assert.equal(lookup(shared, 'effect').shareKey, 'effect');
  assert.equal(shared[fileURLToPath(import.meta.resolve('effect'))], shared.effect);
  assert.equal(lookup(shared, 'effect/').shareKey, 'effect/');
  for (const key of ['effect', 'effect/']) {
    assert.equal(lookup(shared, key).import, false);
    assert.equal(lookup(shared, key).singleton, true);
    assert.equal(lookup(shared, key).strictVersion, true);
  }
});

// The host shares only the contract root. A subpath that is not pointed at it bundles a second copy
// of its schemas and error classes, which the host does not recognize.
test.each([['Node', featureNodeShareKeys], ['web', featureClientShareKeys]] as const)(
  'the %s remote takes the contract module it imports from the host’s one contract share', (_, keys) => {
    const shared = producerShares(keys);
    const request = '@t3tools/contracts/projectCode';
    for (const key of ['@t3tools/contracts', request, fileURLToPath(import.meta.resolve(request))]) {
      assert.equal(lookup(shared, key).shareKey, '@t3tools/contracts');
      assert.equal(lookup(shared, key).import, false);
      assert.equal(lookup(shared, key).singleton, true);
    }
  });

test('the manifest can look up each concrete singleton and its resolved file', () => {
  const shared = producerShares(['effect', 'effect/']);
  for (const key of ['effect/SchemaTransformation', 'effect/package.json']) {
    assert.equal(lookup(shared, key).shareKey, key);
    assert.equal(lookup(shared, key).requiredVersion, lookup(shared, 'effect/').requiredVersion);
    assert.equal(lookup(shared, key).singleton, true);
    assert.equal(lookup(shared, key).strictVersion, true);
    assert.equal(lookup(shared, key).import, false);
    assert.equal(shared[fileURLToPath(import.meta.resolve(key))], shared[key]);
  }
  assert.equal(shared['effect/pipe'], undefined);
  assert.equal(producerShares(['effect'])['effect/SchemaTransformation'], undefined);
});
