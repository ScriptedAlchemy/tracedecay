import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { openPanel } from '../openPanel.mjs';
import { installPresencePage, presenceRemote, presenceScope } from '../operatorPresenceFixture.mjs';

const catchingUp = 'Showing saved activity while T3 catches up…';
const skip = !process.env.T3_ROOT && 'Set T3_ROOT for the host panel.';

declare const window: Window & typeof globalThis & {
  presenceState: string;
  addPresenceColumn: (scope: typeof presenceScope) => void;
  presenceShow: () => Promise<void>;
  presenceEvidence: (state: string, sameRevision?: boolean) => void;
};

async function open(t: TestContext) {
  const remote = await presenceRemote();
  assert.ok(remote, 'Build the web remote or set T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE / TRACEDECAY_WEB_DIST.');
  const page = await openPanel(t, { remote, presence: true, presenceOnly: true });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 1360, height: 1060 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(scope => window.addPresenceColumn(scope), presenceScope);
  await installPresencePage(page);
  const shot = async (name: string) => {
    if (!process.env.TD_PANEL_SHOTS) return;
    await page.locator('canvas[data-level]').waitFor();
    await page.waitForTimeout(1500);
    await page.screenshot({ path: join(process.env.TD_PANEL_SHOTS, name + '.png') });
  };
  const residents = page.getByRole('button', { name: 'Residents', exact: true });
  return { page, errors, shot, count: (value: string) => residents.getByText(value, { exact: true }).waitFor() };
}

test.skipIf(Boolean(skip))('a newly opened panel shows saved residents as stale until T3 has caught up', async t => {
  const { page, errors, shot, count } = await open(t);
  await page.evaluate(() => { window.presenceState = 'saved'; return window.presenceShow(); });
  await page.getByText(catchingUp).waitFor();
  await page.getByText('Showing stale observations').waitFor();
  await count('31+');
  assert.equal(await page.locator('.td-town-operator').count(), 0, 'saved activity cannot place the operator');
  await shot('new-panel-saved');

  await page.evaluate(() => window.presenceEvidence('complete', true));
  await page.getByText(catchingUp).waitFor({ state: 'hidden' });
  await count('32');
  assert.equal(await page.getByText('Showing stale observations').count(), 0);
  await shot('new-panel-current');
  assert.deepEqual(errors, []);
}, 90_000);

test.skipIf(Boolean(skip))('an open panel drops an archived resident at once and keeps the operator for a minute', async t => {
  const { page, errors, shot, count } = await open(t);
  await page.evaluate(() => window.presenceShow());
  await count('32');
  await page.getByRole('textbox', { name: presenceScope.projectId }).click();
  const operator = page.getByText('You’re here · Orchard resident 31', { exact: true });
  await operator.waitFor();
  await shot('open-panel-current');

  await page.evaluate(() => window.presenceEvidence('saved', true));
  await count('31+');
  await page.getByText('Partial observations').waitFor();
  assert.equal(await page.getByText('Showing stale observations').count(), 0);
  assert.equal(await operator.count(), 1, 'a refresh keeps the operator');
  await shot('open-panel-saved');

  // The worker can finish without a new revision. The partial roster must still give way to the current one.
  await page.evaluate(() => window.presenceEvidence('unchanged', true));
  await count('32');

  await page.evaluate(() => window.presenceEvidence('saved'));
  await count('31+');
  await page.evaluate(() => {
    const now = performance.now.bind(performance);
    performance.now = () => now() + 61_000;
    window.presenceEvidence('saved');
  });
  await page.getByText('Showing stale observations').waitFor();
  await operator.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
}, 90_000);
