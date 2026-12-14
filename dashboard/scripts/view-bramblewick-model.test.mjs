import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { PNG } from 'pngjs';

const run = promisify(execFile);
const cli = join(import.meta.dirname, 'view-bramblewick-model.mjs');
const builders = resolve(import.meta.dirname, '../src/workspaces/agents/squad/village/models.ts');

async function render(...args) {
  const { stdout } = await run(process.execPath, [cli, ...args, '--size', '320']);
  return JSON.parse(stdout);
}

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bramblewick-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function checkPixels(path, columns) {
  const { width, height, data } = PNG.sync.read(await readFile(path));
  assert.equal(width, 320);
  assert.equal(height, 320);
  const tile = width / columns;
  for (let top = 0; top < height; top += tile) {
    for (let left = 0; left < width; left += tile) {
      let warm = 0;
      for (let y = top + 24; y < top + tile; y++) {
        for (let x = left; x < left + tile; x++) {
          const i = 4 * (y * width + x);
          if (data[i] > data[i + 2] + 15) warm++;
        }
      }
      assert.ok(warm > 100, `missing mill at ${left},${top} in ${path}`);
    }
  }
}

test('render the real mill, inspect the sheet, orbit offline and isolate its lamp', async (t) => {
  const dir = await scratch(t);
  const args = ['mill', '--stage', '2', '--seed', '42', '--verified'];
  const mill = await render(...args, '--out', join(dir, 'mill'));
  assert.deepEqual(mill.blankViews, []);
  assert.ok(mill.named.includes('proof-lamp'));
  await checkPixels(mill.preview, 1);
  await checkPixels(mill.views, 2);

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: process.platform === 'darwin' ? ['--use-angle=metal'] : [] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  await page.goto(pathToFileURL(mill.viewer).href);
  await page.evaluate(async () => { await window.viewer; });
  assert.match(await page.title(), /mill/);
  const frame = () => page.locator('canvas').evaluate(canvas => canvas.toDataURL());
  const first = await frame();
  await page.getByRole('button', { name: 'Back' }).click();
  const back = await frame();
  assert.ok(first !== back);
  const canvas = await page.locator('canvas').boundingBox();
  await page.mouse.move(canvas.x + 100, canvas.y + 100);
  await page.mouse.down();
  await page.mouse.move(canvas.x + 200, canvas.y + 140);
  await page.mouse.up();
  const rotated = await frame();
  assert.ok(back !== rotated);
  await page.mouse.wheel(0, -100);
  await page.waitForFunction(old => document.querySelector('canvas').toDataURL() !== old, rotated);
  await page.evaluate(async () => { (await window.viewer).close(); });
  await page.waitForFunction(() => document.querySelector('canvas').getContext('webgl2').isContextLost());
  await browser.close();

  const lamp = await render(...args, '--part', 'proof-lamp', '--out', join(dir, 'lamp'));
  assert.ok(lamp.triangles > 0 && lamp.triangles < mill.triangles);
  await assert.rejects(render(...args, '--part', 'missing'), /matched 0 objects/);
  await assert.rejects(render(...args, '--out', dir), /EEXIST/);
});

test('isolate a nested mesh by ID and recompile local fixture edits', async (t) => {
  const dir = await scratch(t);
  const fixture = join(dir, 'tower.ts');
  const source = `
    import { box, group } from ${JSON.stringify(builders)};
    export default function build(root: any) {
      const tower = group(root, 8, 2, 0);
      tower.scale.setScalar(2);
      box(tower, '#984c2b', 0, 0.5, 0, 2, 1, 1).name = 'pier';
      box(tower, '#984c2b', 0, 5, 0, 1, 1, 1).name = 'pier';
    }`;
  await writeFile(fixture, source);
  await assert.rejects(render(fixture, '--part', 'pier'), /matched 2 objects/);
  const first = await render(fixture, '--part', '0/0', '--out', join(dir, 'first'));
  assert.deepEqual(first.dimensions, [4, 2, 2]);
  assert.equal(first.triangles, 44);
  await writeFile(fixture, source.replace('setScalar(2)', 'setScalar(3)'));
  const next = await render(fixture, '--part', '0/0', '--out', join(dir, 'next'));
  assert.deepEqual(next.dimensions, [6, 3, 3]);
});

test('reject invalid inputs and geometry with no visible pixels', async (t) => {
  const dir = await scratch(t);
  const fixture = join(dir, 'empty.js');
  await assert.rejects(render('mill', '--stage', '4'), /--stage must be/);
  await writeFile(fixture, 'export default function build() {}');
  await assert.rejects(render(fixture), /no finite, visible geometry/);
  await writeFile(fixture, `
    import { box } from ${JSON.stringify(builders)};
    export default function build(root) {
      const mesh = box(root, '#984c2b', 0, 0, 0, 2, 1, 1);
      mesh.material.transparent = true;
      mesh.material.opacity = 0;
    }`);
  await assert.rejects(render(fixture), /No visible pixels/);
});

test('discover models by category and inspect unbatched, hidden and repeated parts', async (t) => {
  const dir = await scratch(t);
  const models = await render('--list', '--json');
  assert.equal(new Set(models.map(m => m.id)).size, models.length);
  for (const id of ['mill', 'landmark-library', 'bridge', 'rabbit', 'boat-repair', 'stations', 'parcel', 'spring-workshop', 'spring-traveller', 'spring-bridge']) {
    assert.ok(models.some(m => m.id === id && m.category && m.title), id);
  }
  const harbor = await render('--list', '--search', 'harbor', '--json');
  assert.ok(harbor.length > 1 && harbor.every(m => m.category === 'Harbor'));
  const parts = await render('rabbit', '--parts', '--json');
  assert.ok(parts.some(p => p.name === 'signal' && !p.visible));
  const ears = parts.filter(p => p.name === 'ear');
  assert.equal(ears.length, 2);
  const mesh = parts.find(p => p.id.startsWith(ears[1].id + '/') && !p.name && p.geometry);
  assert.ok(mesh.label.includes('ears / ear'));
  const one = await render('rabbit', '--part', mesh.id, '--out', join(dir, 'ear'));
  assert.ok(one.triangles > 0 && one.dimensions.every(n => n > 0));
  const filtered = await render('boat', '--parts', '--search', 'chimney', '--json');
  assert.ok(filtered.length > 1 && filtered.every(p => p.label.includes('chimney')));
});

test('browse a local gallery, filter by part, pick a mesh and return to the full model', async (t) => {
  const dir = await scratch(t);
  const result = await render('--all', '--search', 'mill', '--out', join(dir, 'gallery'));
  const entries = JSON.parse(await readFile(result.manifest, 'utf8'));
  assert.equal(entries.length, result.count);
  assert.ok(entries.length >= 2);
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: process.platform === 'darwin' ? ['--use-angle=metal'] : [] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  page.setDefaultTimeout(6000);
  await page.goto(pathToFileURL(result.index).href);
  await page.getByRole('searchbox').fill('wheel');
  assert.equal(await page.getByRole('link').count(), 1);
  await page.getByRole('link').click();
  const select = page.getByLabel('Inspect part');
  await select.waitFor();
  const parts = JSON.parse(await readFile(entries.find(m => m.id === 'mill').manifest, 'utf8')).parts;
  const wheel = parts.find(p => p.name === 'wheel');
  await select.selectOption(wheel.id);
  assert.match(await page.title(), /wheel/);
  await page.getByRole('button', { name: 'Front', exact: true }).click();
  await page.locator('canvas').dblclick();
  assert.ok((await select.inputValue()).startsWith(wheel.id + '/'));
  await page.getByRole('button', { name: 'Parent' }).click();
  assert.equal(await select.inputValue(), wheel.id);
  await page.getByRole('button', { name: 'Whole model' }).click();
  assert.equal(await select.inputValue(), '');
});
