import assert from 'node:assert/strict';
import { join } from 'node:path';
import { drawn, villageFrames } from './villageFrames.mjs';

const square = 'Market square';

export function villageControls(page, touch) {
  return async (control, key = 'Tab') => {
    if (touch) return control.tap();
    await control.waitFor();
    const limit = await page.locator('button, a, input, select, textarea, summary, [tabindex]').count();
    for (let tabs = 0; !await control.evaluate(node => node.matches(':focus')); tabs++) {
      assert.ok(tabs <= limit, `${control} unreachable by ${key}`);
      await page.keyboard.press(key);
    }
    await page.keyboard.press('Enter');
  };
}

/** `answered` resolves when the host has answered every read of the checkout that the page made. */
export async function walkVillage(t, page, { target, touch, advance, checkSource, requestId, answered }) {
  const activate = villageControls(page, touch);
  const choose = locator => touch ? locator.tap() : locator.click();
  const button = (name, parent = page) => parent.getByRole('button', { name, exact: true });
  const walk = page.locator('.td-walk');
  const sign = walk.locator('.td-walk-sign strong');
  const footpath = walk.getByLabel('Village footpath');
  // The walk is disabled until its coast stands. Keys pressed before that are dropped.
  const zone = name => page.locator('.td-walk[data-zone="' + name + '"]:not([aria-disabled="true"])');
  const fallback = page.locator('.td-squad[data-display="fallback"] .td-squad-fallback');
  const importer = 'src/consumer.ts';
  const folder = 'src';
  let checkout;

  // Each street address names its kind, checkout and repository path.
  async function address() {
    const [kind, checkoutId, path] = JSON.parse(await sign.getAttribute('title'));
    assert.equal(kind, 'path');
    checkout ??= checkoutId;
    assert.equal(checkoutId, checkout);
    return path;
  }

  async function take(path, directory) {
    await zone(square).waitFor();
    // Civic roads appear while the directory survey is still pending.
    await footpath.getByRole('option', { name: 'Guild hall · ' + directory, exact: true }).waitFor({ state: 'attached' });
    const values = await footpath.locator('option').evaluateAll(options => options.map(option => option.value));
    const value = values.find(value => {
      if (value === path) return true;
      try {
        const [kind, , entry] = JSON.parse(value);
        return kind === 'path' && entry === path;
      } catch {
        return false;
      }
    });
    assert.ok(value, `${path} has a footpath from ${square}`);
    if (await footpath.inputValue() !== value) await footpath.selectOption(value);
    assert.equal(await footpath.inputValue(), value);
  }

  async function hold(key, until) {
    const waitForStreet = async destination => {
      await destination.or(fallback).waitFor({ timeout: 35000 });
      assert.ok(!await fallback.isVisible(), `Holding ${key} for ${destination}: 3D was replaced by the deployment map`);
    };
    assert.ok(await walk.evaluate(element => element.contains(document.activeElement)));
    let release;
    if (touch) {
      const box = await button(key === 'ArrowUp' ? 'Walk forward' : 'Walk back', walk).boundingBox();
      const cdp = await page.context().newCDPSession(page);
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2, id: 1 };
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      release = async () => {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await cdp.detach();
      };
    } else {
      await page.keyboard.down(key);
      release = () => page.keyboard.up(key);
    }
    try {
      await waitForStreet(typeof until === 'string' ? zone(until) : until);
    } finally {
      await release();
    }
  }

  const requests = button('Requests');
  const start = button('Walk Bramblewick');
  await walk.or(start).first().waitFor();
  if (!await walk.count()) {
    assert.equal(await requests.getAttribute('data-attention'), 'false');
    await choose(start);
  }
  await take(folder, 'Project root');
  const world = await page.locator('.td-town canvas').elementHandle();
  assert.ok(world);
  await button('Agents', walk).waitFor();
  const capture = async name => {
    if (process.env.TD_MAP_SHOTS)
      await page.screenshot({ path: join(process.env.TD_MAP_SHOTS, touch ? 'touch' : 'keyboard', name + '.png') });
  };
  await capture('00-square');
  await hold('ArrowUp', 'Gate');
  assert.equal(await address(), folder);
  await capture('00-folder-gate');
  // Nothing opens a folder. Step on under its gate to the files inside.
  assert.equal(await button('Enter folder', walk).count(), 0);
  await walk.getByRole('region', { name: 'Neighbourhood entrance' }).waitFor();
  for (let steps = 0; await address() !== importer; steps++) {
    assert.ok(steps < 12, importer + ' stands inside ' + folder);
    const from = await sign.getAttribute('title');
    await choose(button('Walk to next door', walk));
    await page.waitForFunction(from => {
      const stopped = document.querySelector('.td-walk[data-zone="Gate"]:not([data-follow="walking"])');
      return stopped && stopped.dataset.road !== from;
    }, from, { timeout: 35000 });
  }
  await button('Inspect file', walk).waitFor({ timeout: 35000 });
  // The thread in hand starts to edit another file, and the walker follows it there. The next step is the user's own.
  await advance();
  await page.waitForFunction(path => {
    const stopped = document.querySelector('.td-walk[data-zone="Gate"]:not([data-follow="walking"])');
    return stopped && JSON.parse(stopped.dataset.road)[2] === path;
  }, target.path, { timeout: 35000 });
  await hold('ArrowDown', square);
  await take(importer, folder);
  await hold('ArrowUp', 'Gate');
  assert.equal(await address(), importer);

  // Follow the same dependency from both ends. The arrow points at the
  // library even when we read the link from the library's doorstep.
  async function trace(outgoing) {
    const other = outgoing ? target.path : importer;
    const link = walk.locator('details').filter({ has: page.getByText(other + ' · Code link', { exact: true }) });
    const summary = link.locator('summary');
    await choose(summary);
    assert.equal((await summary.locator('strong').textContent()).trim(), outgoing ? 'Imports from' : 'Imported by');
    await link.getByText(/imports · /).first().waitFor();
    const pipe = button('Trace ' + (outgoing ? 'outgoing' : 'incoming') + ' pipe ' + importer + ' → ' + target.path, link);
    await choose(pipe);
    assert.equal(await pipe.getAttribute('aria-pressed'), 'true');
    await walk.getByText('Static pipe trace · ' + importer + ' → ' + target.path, { exact: false }).waitFor();
    await capture(outgoing ? '00a-importer' : '00b-imported');
    await choose(button('Show all pipes', walk));
    if (outgoing) await choose(button('Guide me to ' + other, link));
    else await choose(summary);
  }
  await trace(true);
  await hold('ArrowDown', walk.getByText(target.path, { exact: true }).and(sign));
  await hold('ArrowUp', 'Gate');
  assert.equal(await address(), target.path);
  await trace(false);
  await choose(button('Inspect file', walk));

  const drawer = page.locator('.td-world-tools');
  async function closeTools() {
    if (touch) await drawer.locator(':scope > summary').tap();
    else {
      await drawer.locator(':focus').waitFor();
      await page.keyboard.press('Escape');
    }
  }
  const impact = drawer.locator('.td-impact[open]');
  const snapshot = impact.getByText('File SHA-256', { exact: false }).first();
  await snapshot.waitFor({ state: 'attached' });
  await closeTools();
  await walk.locator('.td-walk-enter:focus').waitFor();
  assert.equal(await walk.locator('.td-walk-enter').textContent(), 'Inspect file');
  assert.equal(await walk.getAttribute('data-zone'), 'Gate');
  assert.equal(await address(), target.path);

  const frame = villageFrames(t, page, touch);
  await frame('01-gate', 'street');
  if (touch) await button('Enter building', walk).tap();
  else await walk.press('Enter');
  const room = walk.getByRole('region', { name: 'Symbol directory' });
  const ready = kind => room.and(page.locator(`[data-interior="${kind}"][data-model="ready"]`)).waitFor();
  async function checkAddress() {
    for (const text of [target.path, target.revision.slice(0, 12)]) {
      const label = room.locator('header').getByText(text, { exact: true });
      assert.ok(await label.evaluate(node => {
        const rect = node.getBoundingClientRect();
        return node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight &&
          document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === node;
      }), text + ' is visible in the room heading');
    }
  }
  // Opening the directory, reading the index and drawing the interior complete independently.
  await room.waitFor();
  await room.getByRole('region', { name: 'Indexed symbols' }).waitFor();
  await ready('file');
  await checkAddress();
  await frame('02-file', 'file');
  await choose(room.getByRole('button', { name: /^Reader[.]run / }));
  await ready('function');
  await room.getByText(target.qualifiedName, { exact: true }).waitFor();
  await room.getByText('Static structure · Possible paths', { exact: true }).waitFor();
  await checkAddress();
  const workshop = await frame('03-method', 'function');
  if (touch) await button('Step closer ↑', room).tap();
  else await room.press('ArrowUp');
  await frame('04-closer', 'function');
  if (touch) await button('Step back ↓', room).tap();
  else await room.press('ArrowDown');
  await frame('05-back', 'function', workshop);
  await choose(button('return · L' + target.line, room));
  await room.getByText('return "read";', { exact: true }).waitFor();
  await checkAddress();
  const inspect = button('Inspect impact', room);
  await choose(inspect);
  await snapshot.waitFor({ state: 'attached' });
  assert.equal(await impact.getByLabel('Symbol (optional)').inputValue(), target.qualifiedName);
  const definition = impact.locator('button.td-impact-entry').filter({ hasText: target.path + ':' + target.line });
  await definition.waitFor();
  assert.equal(await impact.locator('button.td-impact-entry').filter({ hasText: target.path + ':' }).count(), 1);
  await choose(definition);
  await checkSource(definition);

  await closeTools();
  await inspect.and(page.locator(':focus')).waitFor();
  await room.getByText('Reader · method', { exact: true }).waitFor();
  await checkAddress();
  await choose(button('Street', room));
  await room.waitFor({ state: 'detached' });
  assert.equal(await walk.getAttribute('data-zone'), 'Gate');
  assert.equal(await address(), target.path);
  await frame('06-return', 'street');

  const canvas = page.locator('.td-town canvas');
  const surface = await canvas.elementHandle();
  const original = await surface.evaluate(node => {
    if (node.dataset.scene) {
      const gl = node.getContext('webgl2');
      const info = gl?.getExtension('WEBGL_debug_renderer_info');
      window.villageGraphics.renderer = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : null;
    }
    return [node.dataset.gate, node.dataset.building];
  });
  const addressInScene = () => surface.evaluate(node => [node.dataset.gate, node.dataset.building]);
  assert.ok(original[0] && original[1]);
  if (touch) await choose(button('Map overview', walk));
  else {
    await walk.focus();
    await page.keyboard.press('m');
  }
  await page.locator('.td-town canvas[data-view="map"]').waitFor();
  assert.deepEqual(await addressInScene(), original, 'the overview retains the entered building');
  await capture('07-overview');
  if (touch) await choose(start);
  else await page.keyboard.press('m');
  await page.locator('.td-town canvas[data-view="walk"]').waitFor();
  assert.deepEqual(await addressInScene(), original, 'walking resumes at the same building');
  assert.ok(await surface.evaluate(node => node === document.querySelector('.td-town canvas')));
  await surface.dispose();
  assert.equal(await address(), target.path);
  assert.equal(await walk.getAttribute('data-zone'), 'Gate');
  assert.ok(await walk.evaluate(node => node === document.activeElement));

  await hold('ArrowDown', square);
  await take('hall', folder);
  await hold('ArrowUp', 'Gate');
  if (touch) await button('Enter building', walk).tap();
  const hall = touch ? walk.locator('[data-interior="civic"]') : walk;
  // Going up walks to the enclosing folder's gate. This project has no files at its root, which shares the first gate inside it.
  const parentGate = JSON.stringify(['path', checkout, 'app']);
  // Going up surveys the parent street with Git. T3 bounds those reads, so their time is not the walk's.
  await activate(button('Parent folder', hall));
  await answered();
  await page.waitForFunction(key => {
    const stopped = document.querySelector('.td-walk[data-zone="Gate"]:not([data-follow="walking"])');
    return stopped?.dataset.road === key;
  }, parentGate);
  await drawn(page, key => document.querySelector('.td-town canvas')?.dataset.gate === key, parentGate);
  assert.ok(await walk.evaluate(node => node === document.activeElement));
  await capture('08-folder-return');
  await hold('ArrowDown', square);
  await take(importer, 'app');
  await hold('ArrowUp', 'Gate');
  const fileGate = await sign.getAttribute('title');
  const bearing = () => walk.locator('.td-walk-compass > div').evaluate(node => node.style.transform);
  async function tapAfterLook(control) {
    const point = await walk.evaluate(node => {
      const { x, y, width, height } = node.getBoundingClientRect();
      // Names follow the people on the street, so one can hang wherever a thumb starts to look around.
      const street = (x, y) => {
        const hit = document.elementFromPoint(x, y);
        return hit?.matches('.td-walk') || hit?.closest('.td-walk [data-character]');
      };
      // The browser gives a touch beside a control to that control, so a whole thumb has to fit.
      const thumb = [-24, 0, 24];
      return [.35, .45, .55].map(part => ({ x: x + width * .36, y: y + height * part, id: 1 }))
        .find(at => thumb.every(dx => thumb.every(dy => street(at.x + dx, at.y + dy))));
    });
    assert.ok(point, 'the drag starts on the street or on a name over it');
    const before = await bearing();
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [
        { ...point, x: point.x + 70, y: point.y + 28 },
      ] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally {
      await cdp.detach();
    }
    assert.notEqual(await bearing(), before, 'the drag turns the view');
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.td-squad-drawer').count(), 0, 'the drag opens no agent');
    await control.tap();
  }
  if (touch) {
    const overlook = button('Overlook', walk);
    await overlook.tap();
    assert.equal(await overlook.getAttribute('aria-pressed'), 'true');
    await tapAfterLook(overlook);
    assert.equal(await overlook.getAttribute('aria-pressed'), 'false', 'one tap exits Overlook after a drag');
    const harbor = button('Harbor', walk);
    await tapAfterLook(harbor);
    assert.equal(await harbor.getAttribute('aria-pressed'), 'true', 'one tap enters Harbor after a drag');
    await harbor.tap();
    assert.equal(await harbor.getAttribute('aria-pressed'), 'false');
  }
  const free = button('Free walk', walk);
  if (touch) await free.tap();
  else await free.press('Enter');
  await zone('Free walk').waitFor();
  assert.equal(await button('Inspect file', walk).count(), 0);
  for (let step = 0; step < (touch ? 3 : 12); ++step) {
    if (touch) await button('Walk back', walk).tap();
    else await page.keyboard.press('ArrowDown');
  }
  await capture('09-free-approach');
  await hold('ArrowUp', 'Gate');
  assert.equal(await sign.getAttribute('title'), fileGate);
  await button('Inspect file', walk).waitFor();
  assert.ok(await walk.evaluate(node => node === document.activeElement));
  await capture('10-free-return');
  if (touch) {
    await tapAfterLook(button('Return to square', walk));
    await zone(square).waitFor();
    assert.equal(await footpath.inputValue(), fileGate);
  }
  await choose(button('Map overview', walk));
  await walk.waitFor({ state: 'detached' });
  await start.and(page.locator(':focus')).waitFor();
  assert.equal(await world.evaluate(canvas => canvas === document.querySelector('.td-town canvas')), true);
  assert.equal(await page.getByRole('region', { name: 'Squad map' }).count(), 0);
  await button('Residents').waitFor();
  assert.equal(await requests.getAttribute('data-attention'), 'true');
  await activate(requests, 'Shift+Tab');
  if (!touch) await page.getByRole('heading', { name: 'Attention' }).and(page.locator(':focus')).waitFor();
  const request = page.locator('li.td-squad-request').filter({ has: page.getByText(requestId, { exact: true }) });
  await request.getByRole('button', { name: /Reviewer/ }).waitFor();
  await activate(button('Open request', request));
}
