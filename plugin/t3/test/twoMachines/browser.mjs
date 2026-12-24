// Visits the host's T3 web app from the client machine.
//   node browser.mjs <request as JSON>, with the pairing code on stdin.
// Writes screenshots and received.json, one row per response, to the given directory.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { gunzipSync } from 'node:zlib';
import { travel } from './travel.mjs';

const { url, directory, projectId, environmentId, threadId, harbor, first } = JSON.parse(process.argv[2]);
const code = (await text(process.stdin)).trim();
const { chromium } = createRequire(join(process.env.T3_ROOT, 'apps/web/package.json'))('playwright');
await mkdir(directory, { recursive: true });
const path = 'src/library.ts';
const method = path + '::Reader::run';
const note = 'Keep Reader.run synchronous for existing callers.';

const browser = await chromium.launch({ headless: true, args: ['--enable-gpu', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.setDefaultTimeout(20_000);
const received = [];
const bodies = [];
const errors = [];
const sockets = [];
function describe(row, bytes) {
  row.bytes = bytes.length;
  row.sha256 = createHash('sha256').update(bytes).digest('hex');
  if (bytes.length < 4) return;
  // The world's models arrive gzipped, and so would a native addon. Look inside.
  const packed = bytes.readUInt16BE(0) === 0x1f8b;
  row.starts = (packed ? gunzipSync(bytes) : bytes).subarray(0, 4).toString('hex');
}
page.on('pageerror', error => errors.push(error.message));
page.on('websocket', socket => sockets.push(new URL(socket.url()).pathname));
page.on('response', response => {
  const row = { url: response.url().replace(/token=[^&#]+/, 'token=(hidden)'), status: response.status(),
    type: response.headers()['content-type'] ?? null };
  received.push(row);
  bodies.push(response.body().then(bytes => describe(row, bytes), () => {}));
});
let shots = 0;
const shot = name => page.screenshot({ path: join(directory, `${String(++shots).padStart(2, '0')}-${name}.png`) });
const button = (name, parent = page) => parent.getByRole('button', { name, exact: true });
const steps = {};

try {
  await page.goto(`${url}/pair#token=${code}`);
  await page.waitForURL(address => !address.pathname.startsWith('/pair'));
  steps.paired = new URL(page.url()).pathname;

  // The project page is the world.
  const scope = new URLSearchParams({ environmentId, projectId });
  await page.goto(`${url}/extensions/tracedecay/workspace/squad?${scope}`);
  const walk = page.locator('.td-walk');
  await page.locator('.td-town[data-ready=true]').waitFor({ timeout: 60_000 });
  await walk.or(button('Walk Bramblewick')).first().waitFor();
  if (!await walk.count()) await button('Walk Bramblewick').click();
  await page.locator('.td-town canvas[data-view="walk"]').waitFor();
  await page.waitForTimeout(1500);
  steps.renderer = await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl2');
    const info = gl?.getExtension('WEBGL_debug_renderer_info');
    return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : null;
  });
  await shot('world');
  const stood = await walk.getAttribute('data-zone');
  await walk.focus();
  await page.keyboard.down('ArrowUp');
  await page.waitForFunction(zone => document.querySelector('.td-walk')?.dataset.zone !== zone, stood)
    .finally(() => page.keyboard.up('ArrowUp'));
  steps.world = { from: stood, to: await walk.getAttribute('data-zone') };
  await shot('world-walked');

  // Along the streets to the file, into its building and up to one method.
  const footpath = walk.getByLabel('Village footpath');
  await button('Return to square', walk).click();
  const folder = footpath.locator('option').filter({ hasText: /^src$/ }).first();
  await folder.waitFor({ state: 'attached' });
  await footpath.selectOption(await folder.getAttribute('value'));
  await button('Go to gate', walk).click();
  // The folder's files stand past its gate. No button is needed to go in.
  const sign = walk.locator('.td-walk-sign strong');
  if ((await sign.first().textContent()).trim() !== path) {
    await walk.getByRole('combobox', { name: 'Walk to another door' }).selectOption({ label: path }, { timeout: 40_000 });
    await sign.filter({ hasText: path }).first().waitFor({ timeout: 40_000 });
    await page.locator('.td-walk[data-zone="Gate"]').waitFor({ timeout: 40_000 });
  }
  await button('Enter building', walk).waitFor({ timeout: 40_000 });
  await shot('file-gate');
  await button('Enter building', walk).click();
  const room = walk.getByRole('region', { name: 'Symbol directory' });
  await room.getByRole('button', { name: /^Reader[.]run / }).click({ timeout: 40_000 });
  await room.getByText(method, { exact: true }).waitFor();
  await button('return · L6', room).click();
  await room.getByText('return "read";', { exact: true }).waitFor();
  steps.symbol = { room: method, line: 6, text: 'return "read";' };
  await shot('symbol-room');

  // The thread's own panel holds the code tools and its requests.
  await page.goto(`${url}/${environmentId}/${threadId}`);
  await page.locator('[data-runtime-request-id]').first().waitFor();
  const find = async text => {
    await page.keyboard.press('ControlOrMeta+k');
    const palette = page.getByRole('dialog').getByRole('combobox').or(page.getByRole('dialog').getByRole('textbox')).first();
    await palette.fill(text);
  };
  await find('TraceDecay Agents');
  await page.getByRole('option', { name: /TraceDecay Agents/ }).first().click();
  const tools = page.locator('.td-world-tools');
  await page.locator('.td-town[data-ready=true]').waitFor({ timeout: 60_000 });
  const impact = page.locator('.td-impact').filter({ has: page.getByText('Code impact and decisions', { exact: true }) });
  if (!await tools.evaluate(node => node.open)) await tools.locator(':scope > summary').click();
  if (!await impact.evaluate(node => node.open)) await impact.locator(':scope > summary').click();

  // The same method in the code tools, with its caller in another file.
  await impact.getByLabel('Repository path').fill(path);
  await impact.getByLabel('Symbol (optional)').fill(method);
  await button('Inspect', impact).click();
  const definition = impact.locator('button.td-impact-entry').filter({ hasText: path + ':6' });
  await definition.waitFor({ timeout: 60_000 });
  await impact.locator('button.td-impact-entry').filter({ hasText: 'src/consumer.ts:2' }).waitFor();
  await shot('symbol-impact');
  // T3 shows a source line only where it mounts its dialog. Record what the user gets here.
  await definition.click();
  const dialog = page.getByRole('dialog');
  const refusal = impact.getByText('This file is unavailable in the current conversation.');
  await dialog.or(refusal).first().waitFor();
  steps.sourceFromConversation = await dialog.count() ? 'opened' : 'refused: ' + await refusal.textContent();
  if (await dialog.count()) await page.keyboard.press('Escape');

  // A decision. The first visit saves it. Search finds it, and its page opens the cited file.
  if (first) {
    await impact.getByLabel('Decision for this file').fill(note);
    await button('Save decision', impact).click();
    await impact.getByText('Decision saved against this snapshot.', { exact: true }).waitFor();
  }
  await impact.getByText(note, { exact: true }).first().waitFor();
  await shot('decision-saved');
  const conversation = page.url();
  await find('Reader.run synchronous');
  await page.getByRole('option', { name: /src\/library\.ts · revision 1/ }).first().click();
  const saved = page.getByRole('region', { name: 'Saved decision' });
  await saved.getByText(note, { exact: true }).waitFor();
  await button('Open cited file', saved).click();
  await dialog.getByText('export class Reader').first().waitFor();
  steps.decision = { note, savedNow: !!first, page: new URL(page.url()).pathname, citedFile: 'opened' };
  await shot('decision-open');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await page.goto(conversation);
  await page.locator('.td-town[data-ready=true]').waitFor({ timeout: 60_000 });

  // A request, from the world to the conversation that owns it.
  await button('Requests').first().click();
  const card = page.locator('li.td-squad-request').filter({ hasText: threadId });
  await card.waitFor();
  await shot('request-card');
  await button('Open request', card).click();
  const row = page.locator('[data-runtime-request-id]:focus');
  await row.waitFor();
  steps.request = { id: await row.getAttribute('data-runtime-request-id'), text: (await row.innerText()).slice(0, 200) };
  assert.ok(page.url().includes(threadId));
  await shot('request-open');

  steps.travel = await travel({ page, url, environmentId, projectId, harbor, button, shot });
  assert.deepEqual(errors, []);
  // Every process of this browser, and the native addons any of them has open.
  const table = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n')
    .map(row => row.trim().split(/\s+/));
  const family = [String(process.pid)];
  for (const pid of family) family.push(...table.filter(([, parent]) => parent === pid).map(([child]) => child));
  // It exits 1 when a listed process has ended, such as the ps above.
  const { stdout } = spawnSync('/usr/sbin/lsof', ['-w', '-Fn', '-p', family.join(',')], { encoding: 'utf8', maxBuffer: 1 << 26 });
  const open = stdout.split('\n').filter(name => name.startsWith('n'));
  assert.ok(open.some(name => name.includes('chrome-headless-shell')), 'lsof did not list the browser');
  steps.client = { processes: family.length, openFiles: open.length,
    addons: open.filter(name => /\.node(\.gz)?$|tracedecay-engine/.test(name)) };
  assert.deepEqual(steps.client.addons, []);
} catch (error) {
  await shot('failed').catch(() => {});
  steps.failed = { message: String(error.message).slice(0, 1500), url: page.url().replace(/token=.*/, 'token=(hidden)'),
    body: (await page.locator('body').innerText().catch(() => '')).slice(0, 1500), errors };
} finally {
  await Promise.race([Promise.all(bodies), new Promise(resolve => setTimeout(resolve, 5000))]);
  // The browser drops a body when its page goes away. Ask for those plugin files once more.
  const whole = new Set(received.filter(row => row.sha256).map(row => row.url));
  for (const row of received.filter(row => row.status === 200 && row.url.includes('/federation/installed/'))) {
    if (whole.has(row.url)) continue;
    whole.add(row.url);
    describe(row, await (await page.request.get(row.url)).body());
    row.refetched = true;
  }
  await writeFile(join(directory, 'received.json'), JSON.stringify(received, null, 1));
  await browser.close();
}
console.log(JSON.stringify({ steps, sockets: [...new Set(sockets)] }));
process.exit(0);
