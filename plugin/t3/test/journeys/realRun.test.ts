// The one test of a real TraceDecay run. It installs the packaged companion in a real `t3 serve` over a real Git
// project, lets a scripted agent edit a file through T3's provider path, and looks at the result in T3's own web app.
// It may use only the T3 command line, the agent's tools and the browser. It must not import `fixtureHost`,
// `openPanel` or `EventSink`, nor read or write T3's or TraceDecay's storage. real-run.sh builds what it needs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { rs, test } from '@rstest/core';
import { loadedEngines, shipped } from '../realRun/engine.mjs';
import { digestOf, prepareServer } from '../realRun/server.mjs';
import { agentTools } from '../realRun/tools.mjs';
import { watchResidents } from '../sceneResidents.mjs';

type Resident = { file: string; distance: number };
declare const window: Window & { residents(): Record<string, Resident> };
type Row = { name: string; path: string; line: number };
type Impact = { analysis: { state: string; selection: string; digest: string; callers: Row[]; tests: Row[] } };
type Decisions = { decisions: { note: string; threadId: string; digest: string; source: string }[] };

const need = (name: string) => {
  const value = process.env[name];
  assert.ok(value, `Set ${name}. real-run.sh builds and sets everything this test needs.`);
  return value;
};
const edited = 'app/index.ts';
const audit = 'export function audit() { return read(); }';
/** How long T3 or the world may take to reach a state on a busy machine. Nothing here sleeps instead. */
const patience = { timeout: 90_000, interval: 250 };

test('an agent’s edit in a running T3 reaches the code tools, a saved decision and its resident in the world', async t => {
  assert.equal(process.platform, 'linux', 'This test reads /proc to find the engine that T3 loaded.');
  const t3 = need('T3_ROOT'), companion = need('TD_CANDIDATE_DISTRIBUTION'), sha256 = need('TD_CANDIDATE_SHA256');
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'td-real-')));
  t.onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const server = await prepareServer({ folder, t3, companion, sha256 });
  const { chromium } = createRequire(join(t3, 'apps/web/package.json'))('playwright') as typeof import('@playwright/test');
  // With this set, screenshots stay there, and after a failure T3's log too.
  const evidence = process.env.TD_REAL_RUN_EVIDENCE;
  if (evidence) await mkdir(evidence, { recursive: true });
  let page: Page | undefined;
  const began = performance.now();
  const reached = (stage: string) => console.log(`${((performance.now() - began) / 1000).toFixed(1)} s  ${stage}`);
  try {
    const environmentId = await server.start();
    const projectId = await server.addProject();
    reached('T3 serves the project');

    // The agent edits the file in T3's checkout, and its turn goes on.
    const threadId = await server.startThread('Add the audit caller, then hold');
    await rs.waitFor(async () => assert.ok((await readFile(join(server.repository, edited), 'utf8')).includes(audit)), patience);
    assert.ok(!(await server.git('show', 'HEAD:' + edited)).includes('audit'), 'the edit is not committed');
    reached('the agent edited the file');
    const tools = await rs.waitFor(() => agentTools(server.session), patience);
    // T3 serves the thread before a slow plugin has started, and offers its tools once it has.
    await rs.waitFor(async () => assert.ok(await tools.find('impact'), await readFile(server.log, 'utf8')), patience);

    // The engine has read the edit. The old caller is committed and the new one is not.
    const impact = async () => (await tools.call('impact', { path: 'src/consumer.ts', symbol: 'src/consumer.ts::read' }) as Impact).analysis;
    const ready = await rs.waitFor(async () => {
      const analysis = await impact();
      assert.equal(analysis.state, 'ready');
      return analysis;
    }, patience);
    assert.equal(ready.selection, 'symbol');
    assert.equal(ready.digest, await digestOf(join(server.repository, 'src/consumer.ts')));
    const rows = (found: Row[]) => found.toSorted((a, b) => a.line - b.line).map(({ path, name, line }) => `${path} ${name} ${line}`);
    assert.deepEqual(rows(ready.callers), [`${edited} check 2`, `${edited} audit 3`]);
    assert.deepEqual(rows(ready.tests), ['test/reach.test.ts reaches 2']);
    const decisions = async () => (await tools.call('decision-search', { path: edited }) as Decisions).decisions;
    assert.deepEqual(await decisions(), []);
    reached('the agent read both callers');

    // T3 names a thread while its first turn runs, as it does for every real one. That says nothing about where it works.
    await tools.host('t3_thread_update', { action: 'rename', title: 'Audit caller' });

    // T3's own web app, in a browser that draws in software.
    const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
    t.onTestFinished(() => browser.close());
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(patience.timeout);
    const errors: string[] = [], loaded = new Set<string>();
    page.on('pageerror', error => errors.push(error.message));
    page.on('response', response => { if (response.ok()) loaded.add(new URL(response.url()).pathname); });
    await page.addInitScript(watchResidents);
    await page.goto(`${server.url}/pair#token=${await server.pairingCode()}`);
    // T3 reloads after pairing and then opens a new draft. Before that it would leave the thread's link again.
    await page.waitForURL(address => address.pathname.startsWith('/draft/'));
    await page.goto(`${server.url}/${environmentId}/${threadId}`);
    const button = (name: string, parent: Pick<Page, 'getByRole'> = page!) => parent.getByRole('button', { name, exact: true });
    // T3 lists the world among the thread's own surfaces.
    await button('Bramblewick').click();
    await page.locator('.td-town[data-ready=true] canvas').waitFor();
    assert.match(await page.locator('.td-town canvas').evaluate((canvas: HTMLCanvasElement) => {
      const gl = canvas.getContext('webgl2')!;
      return String(gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info')!.UNMASKED_RENDERER_WEBGL));
    }), /SwiftShader/);
    reached('the browser draws the world');

    const shot = async (name: string) => { if (evidence) await page!.screenshot({ path: join(evidence, name + '.png') }); };
    await shot('docked');

    // The code tools beside the thread show the same callers, and open the test that reaches them in T3's own viewer.
    const drawer = page.locator('details.td-world-tools'), code = page.locator('.td-impact');
    const field = code.getByLabel('Repository path'), dialog = page.getByRole('dialog');
    const toggle = async (open: boolean) => {
      if (await drawer.evaluate((node: HTMLDetailsElement) => node.open) !== open) await drawer.locator(':scope > summary').click();
      if (open && !await field.isVisible()) await code.getByText('Code impact and decisions', { exact: true }).click();
    };
    const inspect = async (path: string, symbol: string) => {
      await toggle(true);
      await field.fill(path);
      await code.getByLabel('Symbol (optional)').fill(`${path}::${symbol}`);
      await button('Inspect', code).click();
    };
    // Whatever has focus gets the key. A surface that just opened can still be waiting for it.
    const escape = async (surface: Locator) => {
      await surface.locator(':focus').waitFor({ state: 'attached' });
      await page!.keyboard.press('Escape');
    };
    const shown = async (path: string, text: string) => {
      await dialog.locator('diffs-container').getByText(text, { exact: true }).waitFor();
      assert.equal(await dialog.getAttribute('data-operator-path'), path);
      assert.equal(await dialog.getAttribute('data-operator-owner-project-id'), projectId);
      assert.equal(await dialog.getAttribute('data-operator-owner-thread-key'), `${environmentId}:${threadId}`);
      await escape(dialog);
      await dialog.waitFor({ state: 'detached' });
    };
    await inspect('src/consumer.ts', 'read');
    await button(`check ${edited}:2`, code).waitFor();
    await button(`audit ${edited}:3`, code).waitFor();
    await button('reaches test/reach.test.ts:2', code).click();
    await shown('test/reach.test.ts', 'export function reaches() { check(); }');

    // A decision about the edited file, saved in the browser and found again by the agent.
    await inspect(edited, 'audit');
    const note = `Keep audit synchronous. ${randomUUID()}`;
    await code.getByLabel('Decision for this file').fill(note);
    await button('Save decision', code).click();
    await code.getByText('Decision saved against this snapshot.', { exact: true }).waitFor();
    const saved = { note, threadId, digest: await digestOf(join(server.repository, edited)), source: 'matching' };
    const recalled = async () => (await decisions()).map(({ note, threadId, digest, source }) => ({ note, threadId, digest, source }));
    assert.deepEqual(await recalled(), [saved]);
    await page.keyboard.press('ControlOrMeta+k');
    await dialog.getByRole('combobox').or(dialog.getByRole('textbox')).first().fill(note);
    await page.getByRole('option', { name: `${note} · ${edited}` }).first().click();
    const card = page.getByRole('region', { name: 'Saved decision' });
    await card.getByText(note, { exact: true }).waitFor();
    await button('Open cited file', card).click();
    await shown(edited, audit);
    await shot('decision');
    await button('Close', card).click();
    reached('the decision is found again');
    await toggle(false);

    // The agent is among the residents, and its current file is the one it edited.
    const walk = page.locator('.td-walk'), map = button('Map overview');
    await map.or(button('Walk Bramblewick')).first().waitFor();
    if (await map.count()) await map.click();
    await button('Agents').click();
    await page.locator(`[data-resident-id='${JSON.stringify(['thread', threadId])}']`).click();
    const resident = page.getByRole('region', { name: 'Selected agent' });
    await resident.waitFor();
    await shot('resident');
    // The first Escape returns to the roster, the second closes it.
    const world = page.locator('.td-squad');
    await escape(world);
    await resident.waitFor({ state: 'detached' });
    await escape(world);
    await field.waitFor({ state: 'hidden' });
    await button('Inspect current file').click();
    await field.waitFor();
    assert.equal(await field.inputValue(), edited);
    await button('Open inspected file', code).click();
    await shown(edited, audit);
    await toggle(false);

    // In the world it stands at that file's gate, and not at another one.
    await button('Walk Bramblewick').click();
    await page.locator('.td-walk:not([aria-disabled="true"])').waitFor();
    // A first visitor reads the one line about moving, and puts it away.
    const hello = page.getByRole('note').getByRole('button', { name: 'Got it' });
    await hello.waitFor({ timeout: 5_000 }).then(() => hello.click(), () => {});
    const visit = async (path: string) => {
      const find = walk.getByRole('textbox', { name: 'Project file path' });
      // Beside a chat the walk keeps its search in the menu. A person opens that first, and it stays open.
      const search = walk.getByText('Find file', { exact: true });
      const more = walk.getByRole('button', { name: 'More', exact: true });
      if (await more.isVisible() && await more.getAttribute('aria-expanded') !== 'true') await more.click();
      if (!await find.isVisible()) await search.click();
      await find.fill(path);
      await walk.getByRole('button', { name: 'Walk to file' }).click();
      await page!.waitForFunction(path => {
        const key = document.querySelector<HTMLElement>('.td-walk[data-zone="Gate"]:not([data-follow="walking"])')?.dataset.road;
        return key?.startsWith('["path"') && JSON.parse(key)[2] === path;
      }, path);
    };
    const near = 12;
    await visit(edited);
    const here = await page.waitForFunction(([id, near]) => {
      const agent = window.residents()[id];
      return agent && agent.distance < near && agent;
    }, [threadId, near] as const).then(handle => handle.jsonValue() as Promise<Resident>);
    assert.equal(here.file, edited);
    await shot('gate');
    reached('the resident stands at its file');

    // Its edit has completed, so it also works at that declaration's bench. Its turn still runs.
    await button('Enter building', walk).click();
    await page.locator('.td-symbols').getByRole('button', { name: /^audit\b/ }).first().click();
    await walk.getByRole('status').filter({ hasText: 'last edited audit · L3–3' }).waitFor();
    await page.waitForFunction(id => window.residents()[id], threadId);
    await shot('bench');
    reached('the resident stands at its bench');
    await button('Street', page.locator('.td-symbols')).click();
    await visit('src/library.ts');
    await page.waitForFunction(([id, near]) => (window.residents()[id]?.distance ?? Infinity) > near, [threadId, near] as const);

    // Another thread edits the same file. What was inspected and decided before no longer speaks for it.
    await inspect(edited, 'audit');
    const cited = button('Open cited file', code);
    await cited.waitFor();
    const second = await server.startThread('Explain the audit caller');
    await rs.waitFor(async () => assert.notEqual(await digestOf(join(server.repository, edited)), saved.digest), patience);
    await cited.click();
    await code.getByText(/source changed since inspection/).waitFor();
    assert.equal(await dialog.count(), 0);
    await button('Inspect', code).click();
    await code.getByText(/^Source changed ·/).waitFor();
    assert.deepEqual(await recalled(), [{ ...saved, source: 'changed' }]);
    reached('the decision knows that its file changed');

    // The second thread is not the one on show. Its agent still stands at the file it edited, and a later turn of it
    // takes the agent on to the next file.
    await toggle(false);
    const stands = (threadId: string, file: string) => page!.waitForFunction(([id, file]) =>
      window.residents()[id]?.file === file, [threadId, file] as const);
    await visit(edited);
    await stands(second, edited);
    await server.send(second, 'Explain the reader');
    await visit('src/library.ts');
    await stands(second, 'src/library.ts');
    reached('the second agent follows its own edits');

    // A third agent may not edit before a person agrees. That outranks everything else it does.
    const asker = await server.startThread('Ask, then explain the consumer');
    const needs = walk.getByRole('button', { name: /^Needs you: Ask, then explain/ });
    await needs.waitFor();
    assert.equal(await needs.getAttribute('aria-description'), 'Wants to edit consumer.ts');
    await needs.click();
    await world.locator('.td-town-caption').getByText('Needs you · Wants to edit consumer.ts').waitFor();
    await shot('needs-you');
    await button('Agents').click();
    const row = page.locator(`[data-resident-id='${JSON.stringify(['thread', asker])}']`);
    assert.match(await row.innerText(), /Needs you$/);
    await escape(world);
    await button('Show requests', world).click();
    const request = world.getByRole('region', { name: 'Needs you' }).getByRole('listitem');
    assert.deepEqual((await request.innerText()).split('\n').map(line => line.trim()).filter(Boolean),
      ['Ask, then explain the consumer', 'Wants to edit consumer.ts', 'src/consumer.ts', 'Open request']);
    await shot('request');
    reached('the stopped agent needs you');

    // The one button opens the request in T3. Once it is answered, the agent works again and stands at its file.
    await button('Open request', request).click();
    await page.getByRole('button', { name: /^(Approve|Allow)( once)?$/ }).first().click();
    await rs.waitFor(async () => assert.match(await readFile(join(server.repository, 'src/consumer.ts'), 'utf8'), /only caller/), patience);
    await needs.waitFor({ state: 'detached' });
    reached('the answered agent goes on');

    // All of this came from the release that was installed.
    const release = await shipped(companion);
    assert.ok(loaded.has(`/federation/installed/${release.inventory}/web/mf-manifest.json`), [...loaded].join('\n'));
    await rs.waitFor(async () => {
      await impact();
      assert.deepEqual(await loadedEngines(folder), [release.engine]);
    }, patience);
    assert.deepEqual(errors, []);
  } catch (error) {
    if (evidence) {
      await copyFile(server.log, join(evidence, 'server.log')).catch(() => {});
      await page?.screenshot({ path: join(evidence, 'failed.png') }).catch(() => {});
    }
    throw error;
  } finally {
    await server.stop();
  }
}, 300_000);
