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
