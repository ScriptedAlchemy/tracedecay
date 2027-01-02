import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import { openPanel } from '../openPanel.mjs';
import { installPresencePage, presenceRemote, type presenceRoster, presenceScope } from '../operatorPresenceFixture.mjs';

const catchingUp = 'Showing saved activity while T3 catches up…';
const skip = !process.env.T3_ROOT && 'Set T3_ROOT for the host panel.';

declare const window: Window & typeof globalThis & {
  presenceState: string;
  addPresenceColumn: (scope: typeof presenceScope) => void;
  presenceShow: () => Promise<void>;
  presenceEvidence: (state: string, sameRevision?: boolean) => void;
  presenceRoster: ReturnType<typeof presenceRoster>;
  mountPresence: (client: object, panels: object[], generation: string, hidden: boolean) => Promise<void>;
  rosterReads: { knownRevision?: number }[];
  rosterCancelled: number;
  answerRoster: () => void;
  rosterActivity: () => void;
  renderRoster: () => Promise<void>;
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

test.skipIf(Boolean(skip))('a host render with a new activity object keeps the roster read that is under way', async t => {
  const { page, errors, count } = await open(t);
  await page.evaluate(scope => {
    const listeners = new Set<() => void>();
    window.rosterReads = [];
    window.rosterCancelled = 0;
    window.rosterActivity = () => { for (const listener of listeners) listener(); };
    const client = {
      commandAvailability: () => ({ available: false }),
      invoke(_identity: object, operation: { localId: string }, input: object, { signal }: { signal: AbortSignal }) {
        if (operation.localId !== 'roster') return Promise.resolve({ ok: false, code: 'forbidden', retryable: false });
        window.rosterReads.push(input);
        return new Promise(resolve => {
          signal.addEventListener('abort', () => {
            window.rosterCancelled++;
            resolve({ ok: false, code: 'cancelled', retryable: false });
          });
          window.answerRoster = () => resolve({ ok: true, value: {
            revision: 1, state: 'ready', next: null, threads: window.presenceRoster.actors } });
        });
      },
    };
    // T3 wraps the same activity and actions again on every render of its panel.
    window.renderRoster = () => window.mountPresence(client, [{ scope,
      activity: { subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      } },
      actions: { openRuntimeRequest: async () => ({ status: 'refused', reason: 'unavailable' }) },
    }], 'reconnect', false);
    return window.renderRoster();
  }, presenceScope);
  const reads = (length: number) => page.waitForFunction(length => window.rosterReads.length === length, length);
  await reads(1);
  await page.evaluate(() => window.answerRoster());
  await count('32');

  await page.evaluate(() => window.rosterActivity());
  await reads(2);
  await page.evaluate(async () => {
    for (let render = 0; render < 5; render++) await window.renderRoster();
    // Longer than the wait between an event and its read.
    await new Promise(resolve => setTimeout(resolve, 500));
  });
  assert.deepEqual(await page.evaluate(() => [window.rosterReads.length, window.rosterCancelled]), [2, 0]);

  await page.evaluate(() => {
    window.answerRoster();
    window.rosterActivity();
  });
  await reads(3);
  assert.equal(await page.evaluate(() => window.rosterReads[2]!.knownRevision), 1, 'the reader still knows its revision');
  assert.deepEqual(errors, []);
}, 90_000);
