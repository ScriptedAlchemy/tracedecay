import assert from 'node:assert/strict';

export async function walkVillage(page, { target, touch, advance, checkSource, requestId }) {
  const choose = locator => touch ? locator.tap() : locator.click();
  const button = (name, parent = page) => parent.getByRole('button', { name, exact: true });
  const walk = page.locator('.td-walk');
  const sign = walk.locator('.td-walk-sign strong');
  const zone = name => page.locator('.td-walk[data-zone="' + name + '"]');
  const folder = target.path.split('/')[0];

  async function activate(control, key = 'Tab') {
    if (touch) return control.tap();
    await control.waitFor();
    const limit = await page.locator('button, a, input, select, textarea, summary, [tabindex]').count();
    for (let tabs = 0; !await control.evaluate(node => node.matches(':focus')); tabs++) {
      assert.ok(tabs <= limit, `${control} unreachable by ${key}`);
      await page.keyboard.press(key);
    }
    await page.keyboard.press('Enter');
  }

  async function cross(onBridge) {
    assert.ok(await walk.evaluate(element => element.contains(document.activeElement)));
    let release;
    if (touch) {
      const box = await button('Walk forward', walk).boundingBox();
      const cdp = await page.context().newCDPSession(page);
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2, id: 1 };
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      release = async () => {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await cdp.detach();
      };
    } else {
      await page.keyboard.down('ArrowUp');
      release = () => page.keyboard.up('ArrowUp');
    }
    try {
      await zone('Bridge').waitFor({ timeout: 35000 });
      if (onBridge) await onBridge();
      await zone('Gate').waitFor({ timeout: 35000 });
      console.log('Crossed bridge and reached gate with one held input', await sign.getAttribute('title'));
    } finally {
      await release();
    }
  }

  await choose(button('Repository'));
  await choose(button('Walk'));
  await zone('Graph junction').waitFor();
  assert.equal(await sign.getAttribute('title'), folder);
  const requests = button('Requests', page.locator('.td-squad-hud-actions'));
  assert.equal(await requests.getAttribute('data-attention'), 'false');
  await cross(advance);
  assert.equal(await requests.getAttribute('data-attention'), 'true');
  assert.equal(await sign.getAttribute('title'), folder);
  await choose(button('Enter folder', walk));
  await zone('Graph junction').waitFor();
  assert.equal(await sign.getAttribute('title'), target.path);
  await cross();
  await choose(button('Inspect file', walk));

  const impact = page.locator('.td-impact');
  await impact.getByText('File SHA-256', { exact: false }).first().waitFor({ state: 'attached' });
  const symbol = impact.getByLabel('Symbol (optional)');
  await symbol.fill(target.qualifiedName);
  await choose(button('Inspect', impact));
  const definition = impact.locator('button.td-impact-entry').filter({ hasText: target.path + ':' + target.line });
  await definition.waitFor();
  assert.equal(await impact.locator('button.td-impact-entry').filter({ hasText: target.path + ':' }).count(), 1);
  await choose(definition);
  await checkSource(definition);

  const drawer = page.locator('.td-world-tools');
  if (touch) await drawer.locator(':scope > summary').tap();
  else {
    await drawer.locator(':focus').waitFor();
    await page.keyboard.press('Escape');
  }
  await walk.locator('.td-walk-enter:focus').waitFor();
  assert.equal(await walk.locator('.td-walk-enter').textContent(), 'Inspect file');
  assert.equal(await walk.getAttribute('data-zone'), 'Gate');
  assert.equal(await sign.getAttribute('title'), target.path);
  await choose(button('Return', walk));
  await zone('Gate').locator('.td-walk-sign strong[title="' + folder + '"]').waitFor();
  await choose(button('Map overview', walk));
  assert.equal(await page.locator('.td-estate-map button[data-plot][aria-pressed="true"]').getAttribute('title'), folder);
  const village = button('Village');
  await activate(village, 'Shift+Tab');
  await village.and(page.locator('[aria-pressed="true"]')).waitFor();
  await activate(requests);
  if (!touch) await page.getByRole('heading', { name: 'Attention' }).and(page.locator(':focus')).waitFor();
  const request = page.locator('li.td-squad-request').filter({ has: page.getByText(requestId, { exact: true }) });
  await request.getByRole('button', { name: /Reviewer/ }).waitFor();
  await activate(button('Open request', request));
}
