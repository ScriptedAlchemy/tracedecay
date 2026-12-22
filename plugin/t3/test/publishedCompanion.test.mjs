// Rehearse a companion opened by `release-candidate.mjs verify-hosted`. The T3
// CLI installs those exact bytes from a loopback HTTPS origin, because T3 needs
// a directory of files and GitHub serves one archive.
import { test } from 'node:test';
import { pinnedFirstInstall, pinnedFirstRefusals, pinnedRefusals, pinnedUpgrade } from './pinnedInstall.mjs';

if (process.env.TD_PREVIOUS_DISTRIBUTION) {
  test('the companion refuses redirects, wrong pins and a disabled selection', { timeout: 240_000 }, pinnedRefusals);
  test('the companion upgrades the previous release, restarts offline and rolls back', { timeout: 240_000 }, pinnedUpgrade);
} else {
  test('a first companion that fails verification leaves nothing selected', { timeout: 240_000 }, pinnedFirstRefusals);
  test('a first companion recovers an interrupted install and restarts offline', { timeout: 240_000 }, pinnedFirstInstall);
}
