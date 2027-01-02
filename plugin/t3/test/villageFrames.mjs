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

// A wall or a water plane can also fill the frame and move with the camera.
// Sample two separate signs in the WebGL image with the DOM hidden. The
// selected bench must show ivory lettering on a dark, high-contrast plaque.
// These bands cover both camera steps at the installed phone and desktop sizes.
function workshopSigns({ data, width, height }) {
  const phone = width <= 750;
  const center = width / 2 - (phone ? 0 : Math.min(width * .16, 204));
  function band(y, halfWidth, halfHeight) {
    let letters = 0, dark = 0, edges = 0, count = 0;
    for (let row = Math.floor((y - halfHeight) * height); row < (y + halfHeight) * height; row++) {
      for (let x = Math.floor(center - halfWidth * height); x < center + halfWidth * height; x++) {
        const i = 4 * (row * width + x);
        const r = data[i], g = data[i + 1], b = data[i + 2];
        if (r > 181 && g > .83 * r && b > .62 * r && r >= g && g > b) letters++;
        if (r + g + b < 292) dark++;
        if (Math.abs(g - data[i - 3]) > 56) edges++;
        count++;
      }
    }
    return { letters, dark, edges, count };
  }
  const title = band(phone ? .17 : .264, .08, .018);
  const label = band(phone ? .395 : .62, phone ? .055 : .09, phone ? .009 : .015);
  assert.ok(title.letters >= 8, 'Function title is obscured');
  assert.ok(label.letters >= 8 && label.edges >= 12 && label.dark > label.count * .2,
    'Selected workbench label is obscured');
}

/** Counts the frames that the world draws. Call it before the world mounts.
 * @param {import('@playwright/test').Page} page */
export const countDraws = page => page.evaluate(() => {
  window.draws = 0;
  window.__THREE_DEVTOOLS__ ??= new EventTarget();
  window.__THREE_DEVTOOLS__.addEventListener('observe', ({ detail: scene }) => {
    if (!scene.isScene) return;
    const after = scene.onAfterRender;
    scene.onAfterRender = function (...drawn) {
      after.apply(this, drawn);
      if (drawn[2].isPerspectiveCamera) window.draws++;
    };
  });
});

/**
 * Resolves with what `shown` answers once it answers, which a few drawn frames must bring.
 * A software renderer on a busy machine draws for 2 to 8 seconds per frame, so no number of seconds fits.
 * @template Value, Argument
 * @param {import('@playwright/test').Page} page
 * @param {(argument: Argument) => Value | undefined | false} shown Runs in the page.
 * @param {Argument} argument
 * @returns {Promise<Value>}
 */
export const drawn = (page, shown, argument) => page.evaluate(([source, argument]) => new Promise((resolve, reject) => {
  const shown = (0, eval)('(' + source + ')');
  const first = window.draws;
  let last = first, idle = 0;
  requestAnimationFrame(function look() {
    const value = shown(argument);
    if (value) return resolve(value);
    idle = window.draws === last ? idle + 1 : 0;
    last = window.draws;
    if (last - first > 6) return reject(new Error('Six drawn frames did not show it'));
    // A page that waits for its renderer still gets about fifty animation frames a second.
    if (idle > 3000) return reject(new Error('The world stopped drawing'));
    requestAnimationFrame(look);
  });
}), [String(shown), argument]);

export function villageFrames(t, page, touch) {
  // Use the same Playwright installation as openPanel, including its assertion deadlines.
  const host = createRequire(resolve(process.env.T3_ROOT, 'apps/web/package.json'));
  const { expect } = host('playwright/test');
  const canvas = page.locator('.td-town-viewport canvas');
  const mode = touch ? 'touch' : 'keyboard';
  const walk = page.locator('.td-walk[data-zone="Gate"]');
  let previous, surface, gate, building;
  return async (name, scene, returningTo) => {
    // Model readiness precedes the next WebGL draw. Exclude the DOM controls
    // so changing labels or scrolling the symbol list cannot pass a camera check.
    await canvas.and(page.locator(`[data-scene="${scene}"][data-gate][data-building]`)).waitFor();
    // The first capture binds this trip to the actual parcel on the current
    // road. A replacement canvas or a detached building cannot satisfy it.
    surface ??= await canvas.elementHandle();
    gate ??= await walk.getAttribute('data-road');
    assert.ok(gate);
    assert.equal(await walk.getAttribute('data-road'), gate, 'The player changed roads');
    const clip = await canvas.boundingBox();
    assert.ok(clip, 'The game canvas must be on screen');
    let frame;
    await expect(async () => {
      const address = await surface.evaluate(node => {
        if (!node.isConnected || node.getContext('webgl2')?.isContextLost() !== false) return;
        return { gate: node.dataset.gate, building: node.dataset.building, scene: node.dataset.scene };
      });
      assert.ok(address?.building, 'Expected the original canvas and a drawn street building');
      assert.equal(address.gate, gate, 'The rendered street must match this gate');
      building ??= address.building;
      assert.deepEqual(address, { gate, building, scene }, 'The rendered room must stay at this gate');
      const image = PNG.sync.read(await page.screenshot({
        clip,
        style: '.td-town-viewport .td-walk { opacity: 0 !important; }',
      }));
      if (scene === 'function') workshopSigns(image);
      const pixels = new Uint32Array(image.data.buffer, image.data.byteOffset, image.width * image.height);
      assert.ok(pixels.some(color => color !== pixels[0]), `${name} rendered a solid color`);
      if (previous) {
        const change = difference(previous, image);
        // A camera step changes the room at large. A cursor or a single animated
        // detail cannot qualify, and reversing the step must restore the framing.
        assert.ok(change > 0.05, `${name} changed only ${change * 100}% of the scene`);
        if (returningTo) assert.ok(difference(returningTo, image) < 0.01, 'Step back must restore the prior view');
        console.log(`${mode} ${name} changed ${(change * 100).toFixed(1)}% of the scene`);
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
