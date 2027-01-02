import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { PROVIDER_DISPLAY_NAMES } from '@t3tools/contracts';
import { providerName, providerNames } from '../../../../dashboard/src/workspaces/agents/squad/model.ts';

// Bramblewick shows a provider by the name T3 shows for it. The dashboard runs without T3, so it keeps its own
// copy of T3's names. This holds the copy to T3's table, whichever T3 the plugin is built against.
test('every provider T3 names has the same name in Bramblewick', () => {
  assert.deepEqual(providerNames, { ...PROVIDER_DISPLAY_NAMES });
  assert.equal(providerName('claudeAgent'), 'Claude');
  // A provider T3 does not name is shown by its identifier, as T3 shows it.
  assert.equal(providerName('someNewDriver'), 'someNewDriver');
});
