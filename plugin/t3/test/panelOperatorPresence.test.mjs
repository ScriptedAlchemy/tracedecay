import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { openPanel } from './openPanel.mjs';
import {
  harborScope, installPresencePage, presenceRemote, presenceScope,
} from './operatorPresenceFixture.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const dashboardRequire = createRequire(resolve(here, '../../../dashboard/package.json'));
const { PNG } = dashboardRequire('pngjs');

async function changedPixels(before, after) {
  const left = PNG.sync.read(before);
  const right = PNG.sync.read(after);
  assert.deepEqual([left.width, left.height], [right.width, right.height]);
  let changed = 0;
  for (let i = 0; i < left.data.length; i += 4) {
    if (Math.abs(left.data[i] - right.data[i]) +
        Math.abs(left.data[i + 1] - right.data[i + 1]) +
        Math.abs(left.data[i + 2] - right.data[i + 2]) > 40) changed += 1;
  }
  return changed;
}

test('the 32-resident consumer renders scoped presence through remount and rapid reconnect', {
  timeout: 120_000,
  skip: !process.env.T3_ROOT && 'Set T3_ROOT for the real renderer journey.',
}, async t => {
  const remote = await presenceRemote();
  assert.ok(remote, 'Build the web remote or set T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE / TRACEDECAY_WEB_DIST.');
  const page = await openPanel(t, { remote, presence: true, presenceOnly: true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 1360, height: 1060 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(scope => window.addPresenceColumn(scope), presenceScope);
  await page.evaluate(scope => window.addPresenceColumn(scope), harborScope);
  await installPresencePage(page);

  const marker = page.locator('.td-town-operator');
  const canvas = page.locator('canvas[data-level]');
  const composer = page.getByRole('textbox', { name: presenceScope.projectId });
  const harborComposer = page.getByRole('textbox', { name: harborScope.projectId });
  const canvasStyle = { animations: 'disabled', style: '.td-town-title { visibility: hidden !important; }' };
  await page.evaluate(() => window.presenceShow());
  await canvas.waitFor();
  await marker.waitFor({ state: 'detached' });
  const absent = await canvas.screenshot(canvasStyle);

  await composer.click();
  await marker.waitFor({ state: 'visible' });
  assert.match(await marker.textContent(), /You’re here · Orchard resident 31/);
  await composer.evaluate(editor => editor.dispatchEvent(new Event('input', { bubbles: true })));
  assert.match(await marker.textContent(), /You’re here · Orchard resident 31/);
  assert.equal(await marker.evaluate(element => element.tabIndex), -1);
  assert.equal(await marker.evaluate(element => getComputedStyle(element).pointerEvents), 'none');
  assert.equal(await composer.evaluate(element => element === document.activeElement), true,
    'the presence marker does not take focus from the active composer');

  // The marker commits ahead of the WebGL frame. Capture the frame that drew the operator.
  await canvas.and(page.locator('[data-operator="focused"]')).waitFor();
  const focused = await canvas.screenshot(canvasStyle);
  const focusChanges = await changedPixels(absent, focused);
  assert.ok(focusChanges > 40, 'focus must draw the operator traveller in the district canvas');
  t.diagnostic(`focus canvas changed ${focusChanges} pixels`);

  await composer.pressSequentially('abcdef', { delay: 8 });
  await page.getByText('You’re composing · Orchard resident 31', { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tracedecay.workspace.selection')), null);
  await canvas.and(page.locator('[data-operator="composing"]')).waitFor();
  const composing = await canvas.screenshot(canvasStyle);
  const composingChanges = await changedPixels(focused, composing);
  assert.ok(composingChanges > 15, 'composing must change the canvas traveller');
  t.diagnostic(`composing canvas changed ${composingChanges} pixels`);
  await page.waitForTimeout(1700);
  await page.getByText('You’re here · Orchard resident 31', { exact: true }).waitFor();

  for (const generation of ['reconnect-a', 'reconnect-b', 'reconnect-c']) {
    await page.evaluate(next => window.presenceShow(undefined, next), generation);
    await page.getByText('You’re here · Orchard resident 31', { exact: true }).waitFor();
    await composer.pressSequentially('x');
    await page.getByText('You’re composing · Orchard resident 31', { exact: false }).waitFor();
  }

  await page.evaluate(() => {
    for (let index = 0; index < 12; index += 1)
      void window.presenceShow(undefined, `rapid-${index}`);
  });
  await page.getByText('You’re here · Orchard resident 31', { exact: true }).waitFor();

  await page.evaluate(() => { document.getElementById('root').hidden = true; });
  await marker.waitFor({ state: 'detached' });
  await page.evaluate(() => { document.getElementById('root').hidden = false; });
  await page.getByText('You’re here · Orchard resident 31', { exact: true }).waitFor();
  await page.evaluate(() => window.unmount());
  await marker.waitFor({ state: 'detached' });
  await page.evaluate(() => window.presenceShow(undefined, 'remount'));
  await composer.click();
  await page.getByText('You’re here · Orchard resident 31', { exact: true }).waitFor();

  await harborComposer.click();
  await marker.waitFor({ state: 'detached' });
  await page.evaluate(scope => window.presenceShow([scope], 'harbor'), harborScope);
  await page.getByText('You’re here · Harbor resident', { exact: true }).waitFor();
  await harborComposer.pressSequentially('hello');
  await page.getByText('You’re composing · Harbor resident', { exact: false }).waitFor();
  await page.evaluate(scope => window.presenceShow([scope], 'withdrawn', true), harborScope);
  await marker.waitFor({ state: 'detached' });
  await page.evaluate(scope => window.presenceShow([scope], 'reconnected'), harborScope);
  await page.getByText('You’re here · Harbor resident', { exact: true }).waitFor();
  await page.evaluate(() => window.presenceShow());
  await marker.waitFor({ state: 'detached' });
  await composer.click();
  await page.getByText('You’re here · Orchard resident 31', { exact: true }).waitFor();

  const zoom = page.getByRole('button', { name: 'Zoom in' });
  await zoom.focus();
  await marker.waitFor({ state: 'detached' });
  await page.keyboard.press('Enter');
  await marker.waitFor({ state: 'detached' });
  assert.equal(await zoom.evaluate(element => element === document.activeElement), true);

  await composer.click();
  await page.getByText('You’re here · Orchard resident 31', { exact: true }).waitFor();
  await canvas.and(page.locator('[data-operator="focused"]')).waitFor();
  const drawing = await canvas.elementHandle();
  await page.evaluate(() => window.presenceEvidence('updating'));
  await page.getByText('Refreshing project evidence…').waitFor();
  assert.equal(await marker.count(), 1, 'a refresh keeps the operator');
  assert.equal(await page.getByText('Showing stale observations').count(), 0);
  assert.equal(await drawing.evaluate(node => node.isConnected && node.dataset.operator), 'focused',
    'a refresh keeps the drawn world');
  // The same update is still unfinished a minute later.
  await page.evaluate(() => {
    const now = performance.now.bind(performance);
    performance.now = () => now() + 61_000;
    window.presenceEvidence('updating');
  });
  await marker.waitFor({ state: 'detached' });
  await page.evaluate(() => window.presenceEvidence('complete'));
  await page.getByText('Refreshing project evidence…').waitFor({ state: 'hidden' });
  await composer.click();
  await page.getByText('You’re here · Orchard resident 31', { exact: true }).waitFor();

  await page.evaluate(() => window.presenceEvidence('stale'));
  await marker.waitFor({ state: 'detached' });
  await page.evaluate(() => window.presenceEvidence('missing'));
  await page.getByRole('button', { name: 'Residents', exact: true }).getByText('31', { exact: true }).waitFor();
  assert.equal(await marker.count(), 0);
  await page.evaluate(() => window.presenceEvidence('complete'));
  await composer.click();
  await page.getByText('You’re here · Orchard resident 31', { exact: true }).waitFor();

  await page.getByRole('button', { name: 'Replay', exact: true }).click();
  await marker.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Back to live' }).click();
  await composer.click();
  await page.getByText('You’re here · Orchard resident 31', { exact: true }).waitFor();

  await page.evaluate(() => window.presenceEvidence('denied'));
  await page.getByText('Project evidence is unavailable for this project.').waitFor();
  assert.equal(await marker.count(), 0);
  assert.deepEqual(errors, []);
});

test('two projects with the same thread ID keep inspection and zoom independent of composing', {
  timeout: 90_000,
  skip: !process.env.T3_ROOT && 'Set T3_ROOT for the host presence hook.',
}, async t => {
  const remote = await presenceRemote();
  assert.ok(remote);
  const page = await openPanel(t, { remote, presence: true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 2400, height: 960 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await installPresencePage(page);
  // Reserve both columns so opening Harbor leaves Orchard's camera at its original width.
  await page.addStyleTag({ content: '#root { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }' });
  await page.evaluate(scopes => {
    for (const scope of scopes) window.addPresenceColumn(scope);
    return window.presenceShow();
  }, [presenceScope, harborScope]);
  const panels = page.locator('.td-town[data-ready=true]');
  const orchard = panels.first();
  const harbor = panels.nth(1);
  await orchard.waitFor();
  await orchard.locator('canvas[data-level]').waitFor();
  const width = await orchard.evaluate(node => node.clientWidth);
  await page.evaluate(scopes => window.presenceShow(scopes), [presenceScope, harborScope]);
  await harbor.waitFor();
  await harbor.locator('canvas[data-level]').waitFor();
  assert.equal(await orchard.evaluate(node => node.clientWidth), width);
  await page.getByRole('button', { name: 'Residents', exact: true }).first().click();
  await page.getByRole('region', { name: 'Agent roster' })
    .getByRole('button', { name: /^Orchard resident 0,/ }).click();
  const selected = orchard.locator('.td-town-label[aria-pressed=true]');
  await selected.waitFor();
  const map = orchard.locator('canvas[data-view="map"][data-span]');
  const initialSpan = await map.getAttribute('data-span');
  const position = () => selected.evaluate(node => node.getBoundingClientRect().y);
  const initial = await position();
  await orchard.getByRole('button', { name: 'Zoom in' }).press('Enter');
  const zoomedSpan = await map.and(page.locator(`canvas:not([data-span="${initialSpan}"])`)).getAttribute('data-span');
  assert.ok(Number(zoomedSpan) > 0 && Number(zoomedSpan) < Number(initialSpan));
  await t.waitFor(async () => assert.ok(Math.abs(await position() - initial) > 5));
  const zoomed = await position();
  for (const [scope, panel, name] of [
    [presenceScope, orchard, 'Orchard resident 31'],
    [harborScope, harbor, 'Harbor resident'],
    [presenceScope, orchard, 'Orchard resident 31'],
  ]) {
    const editor = page.getByRole('textbox', { name: scope.projectId });
    await editor.pressSequentially('quick input');
    await panel.locator('.td-town-operator').filter({ hasText: 'composing · ' + name }).waitFor();
    assert.equal(await page.locator('.td-town-operator').count(), 1);
    assert.equal(await editor.evaluate(node => node === document.activeElement), true);
    assert.match(await selected.innerText(), /Orchard resident 0/);
    assert.equal(await map.getAttribute('data-span'), zoomedSpan);
    assert.ok(Math.abs(await position() - zoomed) < 1);
  }
  await page.evaluate(() => window.presenceEvidence('missing'));
  await page.locator('.td-town-operator').waitFor({ state: 'detached' });
  await page.evaluate(() => window.presenceEvidence('complete'));
  await orchard.locator('.td-town-operator').filter({ hasText: 'Orchard resident 31' }).waitFor();
  assert.equal(await harbor.locator('.td-town-operator').count(), 0);
  assert.match(await selected.innerText(), /Orchard resident 0/);
  assert.deepEqual(errors, []);
});

test('successful host actions remain visible while the composer is still active', {
  timeout: 90_000,
  skip: !process.env.T3_ROOT && 'Set T3_ROOT for the host presence hook.',
}, async t => {
  const remote = await presenceRemote();
  assert.ok(remote);
  const page = await openPanel(t, { remote, presence: true });
  await page.setViewportSize({ width: 1360, height: 1060 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await installPresencePage(page);
  await page.evaluate(scope => {
    window.addPresenceColumn(scope);
    return window.presenceShow();
  }, presenceScope);
  await page.locator('canvas[data-level]').waitFor();
  const composer = page.getByRole('textbox', { name: presenceScope.projectId });
  await composer.click();
  await page.getByText('You’re here · Orchard resident 31', { exact: true }).waitFor();

  const start = new Date('2026-12-21T00:00:00Z');
  await page.clock.install({ time: start });
  await page.clock.pauseAt(new Date(start.getTime() + 60_000));
  const marker = page.locator('.td-town-operator');
  for (const [kind, label] of [
    ['sent', 'You sent a message'],
    ['approved', 'You approved a request'],
  ]) {
    await composer.press('a');
    await t.waitFor(async () => assert.match(await marker.textContent(), /You’re composing/));
    await composer.evaluate((editor, kind) => {
      editor.closest('[data-chat-column]').dispatchEvent(new CustomEvent('t3:operator-action', {
        detail: { kind },
      }));
    }, kind);
    await t.waitFor(async () => assert.equal(await marker.textContent(), label + ' · Orchard resident 31'));
    // The action stays readable for two seconds, even when typing ends the host's signal sooner.
    await composer.press('a');
    await page.clock.runFor(1500);
    assert.equal(await marker.textContent(), label + ' · Orchard resident 31');
    await page.clock.runFor(600);
  }
  assert.equal(await composer.evaluate(editor => editor === document.activeElement), true);
});

test('an optional-free host integration leaves the consumer quiet without inventing a marker', {
  timeout: 90_000,
  skip: !process.env.T3_ROOT && 'Set T3_ROOT to the host checkout for the real renderer journey.',
}, async t => {
  const remote = await presenceRemote();
  assert.ok(remote, 'Build the web remote or set T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE / TRACEDECAY_WEB_DIST.');
  const page = await openPanel(t, { remote });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 1360, height: 1060 });
  await page.evaluate(scope => {
    const column = document.createElement('section');
    column.dataset.chatThreadKey = 'legacy-thread';
    column.dataset.chatProjectId = scope.projectId;
    column.innerHTML = '<form data-chat-composer-form><input data-testid="composer-editor" aria-label="' + scope.projectId + '"></form>';
    document.body.prepend(column);
  }, presenceScope);
  await installPresencePage(page);
  await page.evaluate(scope => window.presenceShowAbsent(scope), presenceScope);
  await page.locator('canvas[data-level]').waitFor();
  await page.getByRole('textbox', { name: presenceScope.projectId }).click();
  await page.getByRole('textbox', { name: presenceScope.projectId }).pressSequentially('typing');
  assert.equal(await page.locator('.td-town-operator').count(), 0);
  assert.deepEqual(errors, []);
});
