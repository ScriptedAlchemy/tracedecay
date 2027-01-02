import assert from 'node:assert/strict';
import { test, type TestContext } from '@rstest/core';
import { openPanel } from '../openPanel.mjs';
import { installPresencePage, presenceRemote, type presenceRoster, presenceScope } from '../operatorPresenceFixture.mjs';

// rosterRefresh.tla.ts says that a refused roster leaves no revision behind, and that a reply to a replaced reader
// changes nothing. Both are steps of the panel's refresh effect, which the model cannot import, so these tests hold
// the built panel to them.
declare const window: Window & typeof globalThis & {
  addPresenceColumn: (scope: typeof presenceScope) => void;
  presenceRoster: ReturnType<typeof presenceRoster>;
  mountPresence: (client: object, panels: object[], generation: string, hidden: boolean) => Promise<void>;
  reads: { knownRevision?: number }[];
  answer: (result: object) => void;
  notice: () => void;
  /** Mounts the panel, or gives the mounted one another client. */
  show: () => Promise<void>;
};
const panelTest = test.skipIf(!process.env.T3_ROOT);

async function open(t: TestContext) {
  const remote = await presenceRemote();
  assert.ok(remote, 'Build the web remote or set T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE / TRACEDECAY_WEB_DIST.');
  const page = await openPanel(t, { remote, presence: true, presenceOnly: true });
  await page.setViewportSize({ width: 1360, height: 1060 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(scope => window.addPresenceColumn(scope), presenceScope);
  await installPresencePage(page);
  await page.evaluate(scope => {
    const listeners = new Set<() => void>();
    window.reads = [];
    window.notice = () => { for (const listener of listeners) listener(); };
    const client = () => ({
      commandAvailability: () => ({ available: false }),
      invoke(_identity: object, operation: { localId: string }, input: object) {
        if (operation.localId !== 'roster') return Promise.resolve({ ok: false, code: 'forbidden', retryable: false });
        window.reads.push(input);
        return new Promise(resolve => { window.answer = resolve; });
      },
    });
    const panel = { scope, actions: { openResource: () => ({ status: 'unavailable' }) },
      activity: { subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); } } };
    window.show = () => window.mountPresence(client(), [panel], 'revision', false);
    return window.show();
  }, presenceScope);
  const known = async (length: number) => {
    await page.waitForFunction(length => window.reads.length === length, length);
    return page.evaluate(() => window.reads.at(-1)!.knownRevision);
  };
  const ready = () => page.evaluate(() => window.answer({ ok: true,
    value: { revision: 7, state: 'ready', next: null, threads: window.presenceRoster.actors } }));
  const residents = page.getByRole('button', { name: 'Residents', exact: true }).getByText('32', { exact: true });
  return { page, known, ready, residents };
}

panelTest('a panel that was refused asks for the whole roster again', { timeout: 90_000 }, async t => {
  const { page, known, ready, residents } = await open(t);
  assert.equal(await known(1), undefined);
  await ready();
  await residents.waitFor();
  await page.evaluate(() => window.notice());
  assert.equal(await known(2), 7, 'a panel that shows a roster names it');
  await page.evaluate(() => window.answer({ ok: false, code: 'forbidden', retryable: false }));
  await page.getByText('Project evidence is unavailable for this project.').waitFor();
  await page.evaluate(() => window.notice());
  // T3 would answer a known revision with `unchanged`, and the panel has nothing left to show for it.
  assert.equal(await known(3), undefined);
  await ready();
  await residents.waitFor();
});

panelTest('a late reply to a replaced reader changes nothing', { timeout: 90_000 }, async t => {
  const { page, known, ready, residents } = await open(t);
  await known(1);
  await page.evaluate(() => {
    const late = window.answer;
    return window.show().then(() => { window.notice = () => late({ ok: false, code: 'unavailable', retryable: false }); });
  });
  await known(2);
  await page.evaluate(() => window.notice());
  // The new reader still waits for its first reply, so nothing has failed yet.
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)));
  assert.equal(await page.getByText('Project evidence is temporarily unavailable. Retrying…').count(), 0);
  await ready();
  await residents.waitFor();
});
