import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const dashboard = createRequire(new URL('../../../dashboard/package.json', import.meta.url));
const { PNG } = dashboard('pngjs');
const { default: pixelmatch } = dashboard('pixelmatch');

function difference(a, b) {
  assert.deepEqual([a.width, a.height], [b.width, b.height]);
  return pixelmatch(a.data, b.data, null, a.width, a.height) / (a.width * a.height);
}

export function villageFrames(t, page, touch) {
  // Use the same Playwright installation as openPanel, including its assertion deadlines.
  const host = createRequire(resolve(process.env.T3_ROOT, 'apps/web/package.json'));
  const { expect } = host('playwright/test');
  const canvas = page.locator('.td-town-viewport canvas');
  const mode = touch ? 'touch' : 'keyboard';
  let previous;
  return async (name, scene, returningTo) => {
    // Model readiness precedes the next WebGL draw. Exclude the DOM controls
    // so changing labels or scrolling the symbol list cannot pass a camera check.
    await canvas.and(page.locator(`[data-scene="${scene}"]`)).waitFor();
    assert.equal(await canvas.evaluate(node => node.getContext('webgl2')?.isContextLost()), false);
    const clip = await canvas.boundingBox();
    assert.ok(clip, 'The game canvas must be on screen');
    let frame;
    await expect(async () => {
      const image = PNG.sync.read(await page.screenshot({
        clip,
        style: '.td-town-viewport .td-walk { opacity: 0 !important; }',
      }));
      const pixels = new Uint32Array(image.data.buffer, image.data.byteOffset, image.width * image.height);
      assert.ok(pixels.some(color => color !== pixels[0]), `${name} rendered a solid color`);
      if (previous) {
        const change = difference(previous, image);
        // A camera step changes the room at large. A cursor or a single animated
        // detail cannot qualify, and reversing the step must restore the framing.
        assert.ok(change > 0.05, `${name} changed only ${change * 100}% of the scene`);
        if (returningTo) assert.ok(difference(returningTo, image) < 0.01, 'Step back must restore the prior view');
        t.diagnostic(`${mode} ${name} changed ${(change * 100).toFixed(1)}% of the scene`);
      }
      frame = image;
    }, `${mode} ${name} should paint the ${scene} view`).toPass({ timeout: 8000 }); // Match openPanel's action deadline.
    previous = frame;
    if (process.env.TD_MAP_SHOTS) {
      await page.screenshot({ path: join(process.env.TD_MAP_SHOTS, mode, name + '.png') });
    }
    return frame;
  };
}
