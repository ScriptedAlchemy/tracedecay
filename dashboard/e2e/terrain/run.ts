/**
 * Draws Bramblewick's real terrain in Chromium and checks the pixels.
 *
 * `pnpm exec tsx e2e/terrain/run.ts`
 *
 * jsdom has no GPU, so the unit tests cannot see a resize that leaves an old
 * buffer, a remount that draws another coast, or a map whose pixels are not the
 * ground its pointer picks. The report and screenshots go to TERRAIN_OUT.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createRsbuild } from '@rsbuild/core';
import type { Terrain } from './page.ts';

const out = path.resolve(process.env['TERRAIN_OUT'] ?? 'test-results/terrain');
const dist = mkdtempSync(path.join(tmpdir(), 'bramblewick-terrain-'));
mkdirSync(out, { recursive: true });

const wide = { width: 1280, height: 800 }, narrow = { width: 420, height: 760 };
// Two streets of the second avenue, one near the top of its hill and one at its foot.
const hill = { x: 50, y: 11, z: 330, width: 110 };
// The mouth of the creek between the harbor band and the project's first band.
const creek = 186;
const coast = { x: -95, y: .9, z: creek, width: 60 };

const report: Record<string, unknown> = {};
type Ground = ReturnType<Terrain['ground']>;
type Shore = ReturnType<Terrain['shore']>;

function checkGround(name: string, ground: Ground) {
  report[name] = ground;
  assert.ok(ground.covered > ground.samples / 2, `${name}: the map shows ground (${ground.covered} of ${ground.samples})`);
  // A ray through a silhouette can fall on either side of it.
  assert.ok(ground.mismatched <= ground.samples * .01, `${name}: ${ground.mismatched} of ${ground.samples} pixels are not the ground the pointer picks`);
  const standing = ground.doors.filter(door => door.gap !== null && door.gap < .4);
  assert.ok(ground.doors.length > 0, `${name}: doors are in view`);
  assert.ok(standing.length >= ground.doors.length * .75, `${name}: only ${standing.length} of ${ground.doors.length} doors stand on the drawn ground`);
  return standing;
}
function checkShore(name: string, shore: Shore) {
  report[name] = shore;
  assert.equal(shore.holes, 0, `${name}: holes in the coast`);
  assert.equal(shore.seabed, 0, `${name}: seabed without water`);
  assert.ok(shore.mismatched <= shore.samples * .01, `${name}: ${shore.mismatched} of ${shore.samples} pixels differ from the terrain`);
  assert.ok(shore.water > 1000 && shore.land > 1000, `${name}: both sides of the beach are in view`);
  const rows = new Set(shore.edge.map(([z]) => z));
  for (let z = creek - 10; z < creek + 10; z++) assert.ok(rows.has(z), `${name}: the beach is broken at ${z}`);
}
function sameShore(name: string, a: Shore, b: Shore, tolerance: number) {
  const other = new Map(b.edge);
  let shared = 0;
  for (const [z, x] of a.edge) {
    if (!other.has(z) || Math.abs(z - creek) > 10) continue;
    shared++;
    // At another resolution a row of pixels can fall on the next metre of a slanting beach.
    const rows = tolerance > 1 ? [z - 1, z, z + 1] : [z];
    const gap = Math.min(...rows.map(row => Math.abs((other.get(row) ?? Infinity) - x)));
    assert.ok(gap < tolerance, `${name}: the beach at ${z} moved by ${gap}`);
  }
  assert.ok(shared >= 18, `${name}: only ${shared} metres of beach to compare`);
}
function near(name: string, a: readonly number[], b: readonly number[], tolerance: number) {
  assert.ok(Math.hypot(...a.map((n, i) => n - b[i]!)) < tolerance, `${name}: ${a.join(', ')} is not ${b.join(', ')}`);
}

const rsbuild = await createRsbuild({
  config: {
    logLevel: 'warn',
    source: { entry: { index: './e2e/terrain/page.ts' } },
    html: { template: './e2e/terrain/index.html' },
    tools: {
      rspack: {
        module: {
          rules: [{ test: /\.glb\.gz$/, type: 'asset/resource', generator: { filename: 'static/assets/[name].[contenthash:10].bin' } }],
        },
      },
    },
    output: { distPath: { root: dist }, cleanDistPath: true },
    server: { host: '127.0.0.1' },
  },
});
await rsbuild.build();
const { port, server } = await rsbuild.preview();
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ viewport: wide, reducedMotion: 'reduce' });
  page.setDefaultTimeout(200_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForFunction(() => !!window.terrain);

  const settle = () => page.evaluate(() => window.terrain.settle());
  const look = async (view: typeof hill) => {
    await page.evaluate(next => window.terrain.restore(next), view);
    await settle();
  };
  const resize = async (size: typeof wide) => {
    await page.setViewportSize(size);
    await settle();
  };
  const ground = () => page.evaluate(() => window.terrain.ground());
  const shore = () => page.evaluate(z => window.terrain.shore(z, 12), creek);
  const buffer = () => page.evaluate(() => window.terrain.buffer());
  const viewpoint = () => page.evaluate(() => window.terrain.viewpoint());
  const difference = (name: string) => page.evaluate(kept => window.terrain.difference(kept), name);
  const shot = (name: string) => page.screenshot({ path: path.join(out, name + '.png') });

  report['graphics'] = await page.evaluate(() => window.terrain.mount(false));
  assert.match((report['graphics'] as { version: string }).version, /WebGL 2/);
  await settle();

  // The map and the ground agree, at both shapes of the panel.
  await look(hill);
  await page.evaluate(() => window.terrain.keep('hill'));
  await shot('hill-wide');
  const colors = await page.evaluate(() => window.terrain.colors());
  assert.ok(colors > 40, `the hill has ${colors} colours`);
  const wideDoors = checkGround('hill-wide', await ground());
  assert.ok(wideDoors.length >= 3, 'three doors in the wide view');
  assert.ok(wideDoors.some(door => door.rise > 0), 'a door on the hill');
  const wideBuffer = await buffer();
  assert.equal(wideBuffer.view, 'map');
  assert.equal(wideBuffer.span, 110);

  await resize(narrow);
  await shot('hill-narrow');
  const narrowBuffer = await buffer();
  assert.equal(narrowBuffer.span, 52);
  assert.ok(Math.abs(narrowBuffer.width / narrowBuffer.height - narrow.width / narrow.height) < .01, 'the buffer has the shape of the panel');
  const narrowDoors = checkGround('hill-narrow', await ground());
  for (const door of narrowDoors) {
    const before = wideDoors.find(({ label }) => label === door.label);
    if (before) near(door.label + ' after a resize', door.drawn!, before.drawn!, .5);
  }

  await resize(wide);
  assert.deepEqual(await buffer(), wideBuffer);
  assert.deepEqual(await viewpoint(), hill);
  report['resize-difference'] = await difference('hill');
  assert.ok((report['resize-difference'] as number) < .01, `resizing back changed ${report['resize-difference']} of the picture`);

  // Point at a door on the hill. The map goes to the ground that was drawn there.
  const door = wideDoors.filter(({ rise }) => rise > 0)
    .sort((a, b) => Math.hypot(a.css.x - 640, a.css.y - 400) - Math.hypot(b.css.x - 640, b.css.y - 400))[0]!;
  await page.mouse.move(door.css.x, door.css.y);
  for (let i = 0; i < 9; i++) await page.mouse.wheel(0, -120);
  await settle();
  await shot('hill-door');
  assert.equal((await buffer()).span, 6);
  const under = await page.evaluate(point => window.terrain.under(point), door.css);
  assert.ok(under, 'the door is still under the pointer');
  near('the door under the pointer', under, door.drawn!, .5);
  await look(hill);
  await page.mouse.click(door.css.x, door.css.y);
  await settle();
  const { x, y, z } = await viewpoint();
  near('the ground a click picks', [x, y - .9, z], door.drawn!, .5);

  // The coast has one unbroken beach, whatever the shape of the panel.
  await look(coast);
  await page.evaluate(() => window.terrain.keep('coast'));
  await shot('coast-wide');
  const wideShore = await shore();
  checkShore('coast-wide', wideShore);
  await resize(narrow);
  await shot('coast-narrow');
  const narrowShore = await shore();
  checkShore('coast-narrow', narrowShore);
  sameShore('a narrow panel', wideShore, narrowShore, 2);
  await resize(wide);

  // Travel to the far end of the land and back.
  await look({ ...hill, z: 520 });
  await look(coast);
  sameShore('a trip away', wideShore, await shore(), .05);
  report['return-difference'] = await difference('coast');
  assert.ok((report['return-difference'] as number) < .01, `a trip away changed ${report['return-difference']} of the coast`);

  // A new canvas and context, with the survey in another order.
  const closed = await page.evaluate(() => window.terrain.close());
  assert.deepEqual(closed, { lost: true, canvases: 0 });
  await page.evaluate(() => window.terrain.mount(true));
  await settle();
  await look(coast);
  await shot('coast-remounted');
  const remounted = await shore();
  checkShore('coast-remounted', remounted);
  sameShore('a new mount', wideShore, remounted, .05);
  await look(hill);
  await shot('hill-remounted');
  const doors = new Map(checkGround('hill-remounted', await ground()).map(door => [door.label, door.drawn!]));
  assert.equal(doors.size, wideDoors.length);
  for (const { label, drawn } of wideDoors) near(label + ' after a new mount', doors.get(label)!, drawn!, .01);
  report['remount-difference'] = await difference('hill');
  assert.ok((report['remount-difference'] as number) < .02, `a new mount changed ${report['remount-difference']} of the picture`);
  assert.deepEqual(await page.evaluate(() => window.terrain.close()), { lost: true, canvases: 0 });
  assert.deepEqual(errors, []);
  console.log('Bramblewick terrain: every check passed.');
} finally {
  writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  await browser.close();
  await server.close();
  rmSync(dist, { recursive: true, force: true });
}
