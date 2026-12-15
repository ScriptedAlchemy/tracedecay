import assert from 'node:assert/strict';
import { villageFrames } from './villageFrames.mjs';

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

export async function walkVillage(t, page, { target, touch, advance, checkSource, requestId }) {
  const activate = villageControls(page, touch);
  const choose = locator => touch ? locator.tap() : locator.click();
  const button = (name, parent = page) => parent.getByRole('button', { name, exact: true });
  const walk = page.locator('.td-walk');
  const sign = walk.locator('.td-walk-sign strong');
  const footpath = walk.getByLabel('Village footpath');
  const zone = name => page.locator('.td-walk[data-zone="' + name + '"]');
  const parts = target.path.split('/');
  const folders = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
  let checkout;

  // Each street address names its kind, checkout and repository path.
  async function address() {
    const [kind, checkoutId, path] = JSON.parse(await sign.getAttribute('title'));
    assert.equal(kind, 'path');
    checkout ??= checkoutId;
    assert.equal(checkoutId, checkout);
    return path;
  }

  async function directory(path) {
    await zone(square).waitFor();
    await footpath.getByRole('option', { name: 'Guild hall · ' + (path || 'Project root'), exact: true })
      .waitFor({ state: 'attached' });
  }

  async function take(path) {
    await zone(square).waitFor();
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

  async function hold(key, until, midway) {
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
      if (midway) {
        await zone('Approach').waitFor({ timeout: 35000 });
        await midway();
      }
      await zone(until).waitFor({ timeout: 35000 });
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
  await directory('');
  const world = await page.locator('.td-town canvas').elementHandle();
  assert.ok(world);
  await button('Agents', walk).waitFor();
  for (const [i, folder] of folders.entries()) {
    await take(folder);
    await hold('ArrowUp', 'Gate', i === 0 ? advance : undefined);
    console.log('Walked to folder gate with one held input', folder);
    assert.equal(await address(), folder);
    await choose(button('Enter folder', walk));
    await directory(folder);
  }
  await take(target.path);
  await hold('ArrowUp', 'Gate', folders.length ? undefined : advance);
  assert.equal(await address(), target.path);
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
  await ready('file');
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
  await room.getByRole('region', { name: 'Indexed symbols' }).waitFor();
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
  if (touch) await choose(button('Map overview', walk));
  else {
    await walk.focus();
    await page.keyboard.press('m');
  }
  await page.locator('.td-town canvas[data-view="map"]').waitFor();
  if (touch) await choose(start);
  else await page.keyboard.press('m');
  await page.locator('.td-town canvas[data-view="walk"]').waitFor();
  assert.ok(await surface.evaluate(node => node === document.querySelector('.td-town canvas')));
  await surface.dispose();
  assert.equal(await address(), target.path);
  assert.equal(await walk.getAttribute('data-zone'), 'Gate');
  assert.ok(await walk.evaluate(node => node === document.activeElement));

  // Walk back out through each folder to its gate on the parent street.
  for (const folder of folders.toReversed()) {
    await hold('ArrowDown', square);
    await take('hall');
    await hold('ArrowUp', 'Gate');
    await choose(button('Parent folder', walk));
    await directory(folder.split('/').slice(0, -1).join('/'));
    await take(folder);
    await hold('ArrowUp', 'Gate');
    assert.equal(await address(), folder);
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
