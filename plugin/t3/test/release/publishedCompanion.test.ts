// Rehearse a companion opened by `release-candidate.ts verify-packages`. The
// T3 CLI installs those exact bytes from a loopback HTTPS origin, laid out as an
// npm file CDN serves them.
import { test } from '@rstest/core';
import { pinnedFirstInstall, pinnedFirstRefusals, pinnedRefusals, pinnedUpgrade } from '../pinnedInstall.mjs';

if (process.env.TD_PREVIOUS_DISTRIBUTION) {
  test('the companion refuses redirects, wrong pins and a disabled selection', { timeout: 0 }, pinnedRefusals);
  test('the companion upgrades the previous release, restarts offline and rolls back', { timeout: 0 }, pinnedUpgrade);
} else {
  test('a first companion that fails verification leaves nothing selected', { timeout: 0 }, pinnedFirstRefusals);
  test('a first companion recovers an interrupted install and restarts offline', { timeout: 0 }, pinnedFirstInstall);
}
