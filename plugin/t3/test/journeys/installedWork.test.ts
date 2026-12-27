import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { rs, test } from '@rstest/core';
import type { Page } from '@playwright/test';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { readSquad } from '../../src/schema.ts';
import { fixtureHost, serverImports } from '../fixtureHost.mjs';
import { openPanel } from '../openPanel.mjs';
import { navigationHost } from '../projectNavigationHost.mjs';
import { recordedRun } from '../recordedWork.mjs';

type Events = unknown[];
type RunOptions = { driver?: string; ordinal?: number };
// The JavaScript helper infers its optional end times as `null`.
type Recorded = {
  begin(): Events;
  end(status: string, when: number): Events;
  command(input: string, start: number, end?: number): Events;
  edit(fileName: string, diffStr: string, start: number, end?: number): Events;
  read(path: string, start: number, end?: number): Events;
  search(pattern: string, results: object[], start: number, end: number): Events;
  think(start: number): Events;
  delegate(id: string, title: string, start: number, options?: { childThreadId?: string; end?: number }): Events;
  ask(requestId: string, start: number): Events;
};
const record = (threadId: string, options?: RunOptions) => recordedRun(threadId, options) as Recorded;
type Vector = {
  y: number; toArray(): number[]; distanceTo(other: Vector): number; clone(): Vector; setY(y: number): Vector;
  project(camera: Camera): Vector;
};
type Camera = { isPerspectiveCamera?: boolean; position: Vector };
type Part = {
  name: string; visible: boolean; position: Vector; children: Part[];
  userData: { threadId?: string; visit?: { path: string } };
};
type Renderer = { domElement: { isConnected: boolean } };
type Scene = {
  isScene?: boolean;
  onAfterRender(this: Scene, renderer: Renderer, world: unknown, camera: Camera): void;
  traverse(visit: (part: Part) => void): void;
  getObjectsByProperty(name: string, value: string): unknown[];
};
type Walker = {
  props: string[]; clipboard: boolean; file: string; at: number[]; distance: number; head: [number, number, number];
};
type Scope = { environmentId: string; projectId: string; threadId: string };
type Invocation = { threadId?: string; read?: string } | undefined;
// Types for the page globals the browser callbacks use.
declare const window: Window & {
  __THREE_DEVTOOLS__: EventTarget;
  workers(): Record<string, Walker>;
  signs(): number;
  steps: number[][];
  workInvoke(operationId: string, version: string, input: unknown, scope: Scope, deadlineMs?: number): Promise<unknown>;
  tourProjectReads(options: object): unknown;
  mount(client: unknown, props: unknown): Promise<void>;
};

// Real: the installed web remote and its WebGL world, T3's runtime, event sink, project worker and storage, the native
// engine and Git. The events carry the shapes of recorded threads. T3's page shell is reduced to its project list.
const evidence = process.env.TRACEDECAY_TOUR_EVIDENCE;
// Requires an installed TraceDecay distribution and T3_ROOT.
const skip = !(process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE && process.env.T3_ROOT);
const edited = 'src/parcel.ts';
const before = 'export function weigh(kilos: number) {\n  return kilos;\n}\n\nexport function price(kilos: number) {\n  return weigh(kilos) * 2;\n}\n';
const after = before.replace('  return kilos;', '  return Math.ceil(kilos);');
const diff = (path: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,3 +1,3 @@\n export function weigh(kilos: number) {\n-  return kilos;\n+  return Math.ceil(kilos);\n }\n`;
const files = ['asks', 'checks', 'commands', 'edits', 'fails', 'leads', 'looks', 'packs', 'parcel', 'reads', 'searches', 'shared', 'stops', 'tests', 'thinks'];
// Three threads whose latest edit is in one file.
const crowd = ['crowda', 'crowdb', 'crowdc'];
const pathOf = (name: string) => `src/${name}.ts`;
// A second delegate of the panel's own thread. It joins `parcel` at the same declaration while the player is inside.
const packs = record('packs');

function threads(root: string) {
  const settled = (threadId: string, options?: RunOptions) => {
    const run = record(threadId, options);
    return { run, start: [...run.begin(), ...run.edit(join(root, pathOf(threadId)), diff(pathOf(threadId)), 1, 2)] };
  };
  const { run: tests, start: t } = settled('tests'), { run: commands, start: c } = settled('commands');
  const { run: checks, start: h } = settled('checks');
  const { run: thinks, start: k } = settled('thinks'), { run: asks, start: a } = settled('asks');
  const { run: fails, start: f } = settled('fails'), { run: stops, start: s } = settled('stops');
  const { run: leads, start: l } = settled('leads'), { run: searches, start: g } = settled('searches', { driver: 'opencode' });
  const reads = record('reads'), edits = record('edits', { driver: 'codex' }), parcel = record('parcel');
  const { run: looks, start: o } = settled('looks');
  const [testing, thinking, checking] = crowd.map(threadId => {
    const run = record(threadId);
    return { run, start: [...run.begin(), ...run.edit(join(root, pathOf('shared')), diff(pathOf('shared')), 1, 2)] };
  });
  assert.ok(testing && thinking && checking);
  const events = {
    crowda: [...testing.start, ...testing.run.command('pnpm test shared', 3)],
    crowdb: [...thinking.start, ...thinking.run.think(3)],
    crowdc: [...checking.start, ...checking.run.command('git status --short', 3)],
    looks: [...o, ...looks.command(`cd ${root} && rg kilos src`, 3)],
    tests: [...t, ...tests.delegate('task-parcel', 'Agent parcel', 0, { childThreadId: 'parcel', end: 5 }),
      ...tests.delegate('task-packs', 'Agent packs', 0, { childThreadId: 'packs' }), ...tests.command(`cd ${root} && pnpm test parcel 2>&1 | tail -20`, 3)],
    checks: [...h, ...checks.command(`cd ${root} && pnpm test parcel 2>&1 | tail -20`, 3)],
    commands: [...c, ...commands.command(`cd ${root} && git status --short`, 3)],
    thinks: [...k, ...thinks.think(3)],
    asks: [...a, ...asks.ask('release', 3)],
    fails: [...f, ...fails.end('failed', 4)],
    stops: [...s, ...stops.end('interrupted', 4)],
    leads: [...l, ...leads.delegate('review-a', 'Review a', 3), ...leads.delegate('review-b', 'Review b', 3)],
    searches: [...g, ...searches.search('kilos', ['reads', 'edits', 'parcel'].map((name, i) =>
      ({ fileName: join(root, pathOf(name)), line: i + 1, preview: 'kilos' })), 3, 4)],
    reads: [...reads.begin(), ...reads.read(join(root, pathOf('reads')), 1)],
    edits: [...edits.begin(), ...edits.edit(pathOf('edits'), diff(pathOf('edits')), 1)],
    packs: [...packs.begin(), ...packs.edit(join(root, pathOf('packs')), diff(pathOf('packs')), 1, 2)],
    parcel: [...parcel.begin(), ...parcel.edit(join(root, edited), diff(edited), 1, 2), ...parcel.end('completed', 5)],
  };
  return { events, thinks };
}
const expected: Record<string, [prop: string, ...lines: string[]]> = {
  parcel: ['work-finished', 'Completed', 'Last edit in weigh'],
  checks: ['work-testing', 'Running tests', 'Last edit was here'],
  commands: ['work-command', 'Running a command', 'Last edit was here'],
  looks: ['work-searching', 'Searching files', 'Last edit was here'],
  thinks: ['work-thinking', 'Thinking', 'Last edit was here'], asks: ['work-asking', 'Waiting for you'],
  fails: ['work-failed', 'Failed'], stops: ['work-interrupted', 'Interrupted'], leads: ['work-delegating', 'Waiting for 2 agents'],
  searches: ['work-working', 'Working', '3 files matched'], reads: ['work-reading', 'Reading reads.ts'], edits: ['work-editing', 'Editing edits.ts'],
};

// T3 admits one plugin host per process. Set TOUCH=1 for the phone view.
const width = process.env.TOUCH ? 460 : 1280;
const playerTitle = 'Agent tests running the complete integration suite for the current checkout';
// The panel's own thread, `tests`, is the player. Every other thread is a resident.
test.skipIf(skip)(`each recorded activity plays at its thread’s last known file at ${width} px`, { timeout: 420_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-work-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  for (const name of files) {
    await mkdir(dirname(join(root, pathOf(name))), { recursive: true });
    await writeFile(join(root, pathOf(name)), name === 'parcel' ? after : before);
  }
  for (const args of [['init', '-q', '-b', 'main', '--template='], ['add', '.'],
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'start']])
    execFileSync('git', args, { cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });

  const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
  assert.ok(store);
  const { environment } = JSON.parse(await readFile(join(store, 'selection.json'), 'utf8'));
  const { release } = JSON.parse(environment.T3CODE_FEATURE_PLUGINS).plugins.find((row: { release: { pluginId: string } }) => row.release.pluginId === 'tracedecay/workspace');
  const { pluginId, releaseId, hostApiVersion } = release, identity = { pluginId, releaseId, hostApiVersion };
  const projectId = 'work', host = await fixtureHost(t, projectId, release), { environmentId } = host;
  const { events: work, thinks } = threads(root);
  await host.run(Effect.gen(function* () {
    yield* host.createProjectAt(projectId, root);
    const sink = yield* host.Sink.EventSinkV2;
    for (const [threadId, events] of Object.entries(work))
      yield* sink.write({ events: [host.threadCreated({ projectId, threadId }, { title: threadId === 'tests' ? playerTitle : 'Agent ' + threadId,
        // T3 lets a panel read the edits of its own thread and of the work it delegated.
        ...(['parcel', 'packs'].includes(threadId) && { createdBy: 'agent', creationSource: 'mcp', forkedFrom: { type: 'node', nodeId: 'task-' + threadId },
          lineage: { parentThreadId: 'tests', relationshipToParent: 'subagent', rootThreadId: 'tests' } }) }), ...events] });
  }), host.infrastructure);

  const page: Page = await openPanel(t, { remote: dirname(join(store, '..', 'public', release.artifacts.web.entry)),
    configureHost: navigationHost(join(import.meta.dirname, '../projectTravelWeb.mjs')), pageOptions: { viewport: { width, height: width === 460 ? 900 : 800 } } });
  page.setDefaultTimeout(40_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  if (evidence) await mkdir(evidence, { recursive: true });
  const { load } = serverImports(), { ProjectStoreV2 } = await load('orchestration-v2/ProjectStore');
  await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime, sink = yield* host.Sink.EventSinkV2, projects = yield* ProjectStoreV2;
    // The host's services come from T3's untyped modules.
    const execute = Effect.runPromiseWith(yield* Effect.context<unknown>());
    let reads = 0;
    // Answered reads of the edits that `packs` made.
    let proofs = 0;
    let receivedApproval = false;
    yield* Effect.promise(async () => {
      await page.exposeFunction('workInvoke', async (
        operationId: string, operationVersion: string, input: Invocation, scope: Scope, deadlineMs?: number,
      ) => {
        const reply = await execute(runtime.invoke({ ...identity,
          generation: runtime.catalog[0].generation, scope, operationId, operationVersion, input, requestId: 'work-' + ++reads, deadlineMs: deadlineMs ?? 30_000,
        }, host.principal).pipe(Effect.map(({ value }) => ({ ok: true, value })),
          Effect.catch((error: { code?: string; retryable?: unknown }) => Effect.succeed({ ok: false, code: error.code ?? 'unavailable', retryable: !!error.retryable }))))
          .catch(() => ({ ok: false, code: 'unavailable', retryable: false }));
        if (input?.threadId === 'packs' && input.read === 'lineage') proofs++;
        if (operationId === readSquad.localId && reply && typeof reply === 'object' && 'value' in reply && !receivedApproval) {
          const roster = Schema.decodeUnknownSync(readSquad.output)(reply.value);
          receivedApproval = roster.threads.some(row => row.threadId === 'thinks' &&
            row.requests.some(request => request.owner.requestId === 'check-weight'));
        }
        return reply;
      });
      await rs.waitFor(async () => {
        const { outcome } = await execute(host.readRoster());
        assert.equal((outcome as { threads?: unknown[] }).threads?.length, Object.keys(work).length);
      }, { timeout: 60_000 });
      const rows = (await execute(projects.listShells() as Effect.Effect<{ id: string; workspaceRoot: string; createdAt: unknown }[]>)).map(row => ({ environmentId, id: row.id, title: row.id, archivedAt: null,
        isScratch: false, workspaceRoot: row.workspaceRoot, createdAt: row.createdAt }));
      await page.evaluate(({ identity, scope, rows }) => {
        let scene: Scene | undefined, lens: Camera | undefined;
        window.__THREE_DEVTOOLS__ = new EventTarget();
        window.__THREE_DEVTOOLS__.addEventListener('observe', event => {
          const { detail } = event as CustomEvent<Scene>;
          if (!detail.isScene) return;
          const drawn = detail.onAfterRender;
          detail.onAfterRender = function (renderer, world, camera) {
            drawn.call(this, renderer, world, camera);
            if (camera.isPerspectiveCamera && renderer.domElement.isConnected) { scene = detail; lens = camera; }
          };
        });
        /** The props and position that the last frame drew for each thread. */
        window.workers = () => {
          const found: Record<string, Walker> = {};
          scene?.traverse(part => {
            const { threadId, visit } = part.userData;
            if (threadId && visit && part.visible) found[threadId] = { props: part.children.filter(child => child.name.startsWith('work-')).map(child => child.name),
              clipboard: part.children.some(child => child.name === 'task' && child.visible), file: visit.path, at: part.position.toArray(),
              distance: part.position.distanceTo(lens!.position),
              head: part.position.clone().setY(part.position.y + .8).project(lens!).toArray() as Walker['head'] };
          });
          return found;
        };
        window.signs = () => scene?.getObjectsByProperty('name', 'search-sign').length ?? 0;
        const invoke = (
          _plugin: unknown, operation: { localId: string; version: string }, input: unknown, options: { scope: Scope; deadlineMs?: number },
        ) => window.workInvoke(operation.localId, operation.version, input, options.scope, options.deadlineMs);
        const readProject = window.tourProjectReads({ environmentId: scope.environmentId, rows, isCurrent: () => true, invoke,
          entry: { id: identity.pluginId + '/squad', pluginId: identity.pluginId, releaseId: identity.releaseId, instanceId: 'work' } });
        const listed = Object.freeze(rows.map((row: { id: string; title: string }) => ({ projectId: row.id, label: row.title })));
        return window.mount({ availability: () => ({ available: true }), commandAvailability: () => ({ available: false }), invoke }, { scope, actions: {},
          projectNavigation: Object.freeze({ readProject, getSnapshot: () => listed, subscribe: () => () => {},
            openProject: async () => ({ status: 'refused', reason: 'unavailable' }) }) });
      }, { identity, rows, scope: { environmentId, projectId, threadId: 'tests' } });

      const walk = page.getByRole('group', { name: 'Walk Bramblewick' });
      await walk.waitFor();
      // The first survey and the world both load before the street controls appear.
      await walk.getByText('Find file', { exact: true }).waitFor({ timeout: 120_000 });
      // The walk is disabled until its coast stands. Presses before that are dropped.
      await page.locator('.td-walk:not([aria-disabled="true"])').waitFor({ timeout: 120_000 });
      const visit = async (path: string) => {
        const find = walk.getByRole('textbox', { name: 'Project file path' });
        if (!await find.isVisible()) await walk.getByText('Find file', { exact: true }).click();
        await find.fill(path);
        await walk.getByRole('button', { name: 'Walk to file' }).click();
        await page.waitForFunction(path => {
          const key = document.querySelector<HTMLElement>('.td-walk[data-zone="Gate"]:not([data-follow="walking"])')?.dataset.road;
          return key?.startsWith('["path"') && JSON.parse(key)[2] === path;
        }, path, { timeout: 120_000 });
      };
      const checkNavigation = async () => {
        const player = walk.locator('[data-character="traveller"]');
        // Labels are placed with the next drawn frame, which can take seconds on a busy machine.
        await player.waitFor().catch(cause => { throw new Error(`missing player at ${width}px`, { cause }); });
        const { buttons, labels } = await walk.evaluate(root => {
          const boxes = (selector: string) => [...root.querySelectorAll<HTMLElement>(selector)].filter(node => node.checkVisibility())
            .map(node => ({ name: node.innerText, ...node.getBoundingClientRect().toJSON() }));
          return { buttons: boxes('.td-walk-sign button, .td-symbol-open, .td-walk-enter, .td-walk-dock button'),
            labels: boxes('[data-character]') };
        });
        assert.ok((await player.getAttribute('aria-label'))?.includes(playerTitle));
        const lines = await player.locator('[data-character-name]').evaluate(name =>
          name.getBoundingClientRect().height / parseFloat(getComputedStyle(name).lineHeight));
        assert.ok(lines > 0 && lines <= 2.1, `player name takes ${lines} lines at ${width}px`);
        assert.ok(buttons.some(button => button.name === 'Return to square'));
        for (const label of labels) for (const button of buttons)
          assert.ok(label.right <= button.left || button.right <= label.left || label.bottom <= button.top || button.bottom <= label.top,
            `“${label.name}” covers “${button.name}” at ${width}px`);
      };
      const apart = (a: number[] = [], b: number[] = []) => Math.hypot(...a.map((n, i) => n - b[i]!));
      for (const [thread, [prop, ...lines]] of Object.entries(expected)) {
        await visit(pathOf(thread));
        const label = walk.locator('[data-character][title*="Agent ' + thread + '"]');
        for (const line of lines) await label.getByText(line, { exact: true }).waitFor({ state: 'attached' }).catch(async error => {
          throw new Error(`${thread}: no “${line}” in “${await label.innerText().catch(() => 'no label')}”`, { cause: error });
        });
        const worker = await page.waitForFunction(id => (window.workers()[id]?.distance ?? Infinity) < 12 && window.workers()[id], thread)
          .then(handle => handle.jsonValue() as Promise<Walker>);
        assert.equal(worker.file, pathOf(thread));
        if (prop === 'work-working') assert.equal(worker.clipboard, true);
        else assert.deepEqual(worker.props, [prop], thread);
        await page.waitForTimeout(500);
        await checkNavigation();
        if (evidence) await page.screenshot({ path: join(evidence, `${width}-${thread}.png`) });
      }
      assert.equal(await page.evaluate(() => window.signs()), 3, 'one sign at each matched door, and the searcher at its own');

      // Three threads and the player share one door. Every body has its own place and every label can be read.
      await visit(pathOf('shared'));
      await page.waitForFunction(ids => ids.every(id => window.workers()[id]), crowd);
      await page.waitForTimeout(500);
      await checkNavigation();
      const places = await page.evaluate(ids => ids.map(id => window.workers()[id]!.at), crowd);
      for (const [i, a] of places.entries()) for (const b of places.slice(i + 1)) assert.ok(apart(a, b) > .8, 'two threads stand in one place');
      // New words can make a label taller. The next drawn frame moves the others out of its way.
      const { labelled, card } = await rs.waitFor(async () => {
        const labels = await walk.locator('[data-character]:visible').evaluateAll((all: HTMLElement[]) => all.map(label => {
          const { left, right, top, bottom } = label.getBoundingClientRect();
          return { name: label.innerText, left, right, top, bottom };
        }));
        const card = await walk.locator('.td-coast-card').evaluate(panel => panel.getBoundingClientRect().toJSON());
        for (const { name, left, right, top, bottom } of labels)
          assert.ok(right <= card.left || card.right <= left || bottom <= card.top || card.bottom <= top, `“${name}” covers the file card`);
        for (const [i, a] of labels.entries()) for (const b of labels.slice(i + 1))
          assert.ok(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top, `“${a.name}” covers “${b.name}”`);
        const labelled = (id: string) => labels.some(({ name }) => name.includes('Agent ' + id));
        assert.ok(labelled('tests') && crowd.filter(labelled).length >= 2, 'the player and two threads are in view');
        return { labelled, card };
      }, { timeout: 20_000 });
      // The end of the line can stand below the edge of a wide view, or behind the card on a phone.
      const heads = await page.evaluate(ids => {
        const { left, top, width, height } = document.querySelector('canvas')!.getBoundingClientRect();
        return ids.map(id => { const [x, y, z] = window.workers()[id]!.head; return { x, y, z, px: left + (x + 1) / 2 * width, py: top + (1 - y) / 2 * height }; });
      }, crowd);
      for (const [i, id] of crowd.entries()) if (!labelled(id)) {
        const { x, y, z, px, py } = heads[i]!, behind = px > card.left - 60 && px < card.right + 60 && py > card.top && py < card.bottom + 60;
        assert.ok(behind || Math.abs(x) > .9 || Math.abs(y) > .9 || Math.abs(z) >= 1, `${id} is in view at ${px}, ${py} without a label`);
        console.log(`${id} stands ${behind ? 'behind the card' : 'outside the view'}`);
      }
      if (evidence) await page.screenshot({ path: join(evidence, `${width}-shared.png`) });

      // The proven edit puts its author at that declaration's bench and at no other.
      await visit(edited);
      const gate = await walk.getAttribute('data-road');
      await walk.getByRole('button', { name: 'Enter building', exact: true }).click();
      const room = (name: string) => page.locator('.td-symbols').getByRole('button', { name: new RegExp('^' + name + '\\b') }).first();
      await room('weigh').click();
      await walk.getByRole('status').filter({ hasText: 'last edited weigh' }).waitFor();
      await page.waitForFunction(() => window.workers().parcel);
      await page.waitForTimeout(700);
      if (evidence) await page.screenshot({ path: join(evidence, `${width}-bench-weigh.png`) });

      // Another editor of the same declaration arrives while the player stays inside. Its turn still runs, so T3 proves nothing yet.
      const inside = (id: string) => page.evaluate(id => window.workers()[id]?.at, id);
      const enters = async (id: string) => {
        await walk.getByRole('status').filter({ hasText: `${id} last edited weigh` }).waitFor();
        await page.waitForFunction(id => window.workers()[id], id);
        return inside(id);
      };
      const spot = await inside('parcel');
      const stays = async (id: string, at: number[] | undefined, when: string) => assert.ok(apart(await inside(id), at) < .001, `${id} moved when ${when}`);
      const operation = walk.locator('.td-operation-text');
      const selected = await operation.innerText();
      const source = walk.getByRole('button', { name: 'Open operation source' });
      await source.click();
      const excerpt = walk.locator('.td-source-excerpt');
      const text = await excerpt.textContent();
      assert.ok(text?.trim() && after.includes(text));
      await execute(sink.write({ events: [...thinks.ask('check-weight', 6), ...packs.edit(join(root, edited), diff(edited), 6, 7)] }));
      await rs.waitFor(() => assert.ok(proofs > 0), { timeout: 60_000 });
      assert.equal(await inside('packs'), undefined, 'an edit of a running turn is not proven');
      await execute(sink.write({ events: packs.end('completed', 8) }));
      await rs.waitFor(() => assert.ok(receivedApproval), { timeout: 60_000 });
      assert.equal(await excerpt.textContent(), text);
      await page.keyboard.press('Escape');
      assert.equal(await operation.innerText(), selected);
      assert.ok(await source.evaluate(node => node === document.activeElement));
      const second = await enters('packs');
      assert.ok(apart(second, spot) > .01, 'two editors stand in one place');
      await stays('parcel', spot, 'the second editor came');
      if (evidence) await page.screenshot({ path: join(evidence, `${width}-bench-two.png`) });

      // It goes to another file and comes back on foot. Nobody else moves, and it finds its own place again.
      const away = record('packs', { ordinal: 2 }), back = record('packs', { ordinal: 3 });
      await execute(sink.write({ events: [...away.begin(), ...away.edit(join(root, pathOf('packs')), diff(pathOf('packs')), 10, 11), ...away.end('completed', 12)] }));
      await page.waitForFunction(() => !window.workers().packs && window.workers().parcel);
      await stays('parcel', spot, 'the second editor left');
      await execute(sink.write({ events: [...back.begin(), ...back.edit(join(root, edited), diff(edited), 15, 16), ...back.end('completed', 17)] }));
      assert.ok(apart(await enters('packs'), second) < .001, 'the second editor lost its place');
      await stays('parcel', spot, 'the second editor returned');

      // The new request must still belong to the thinking thread after leaving the workshop.
      await page.locator('.td-symbols').getByRole('button', { name: 'Street', exact: true }).click();
      assert.equal(await walk.getAttribute('data-road'), gate);
      await page.getByRole('button', { name: 'Requests', exact: true }).click();
      const attention = page.getByRole('region', { name: 'Attention' });
      const request = attention.getByRole('listitem').filter({ hasText: 'check-weight' });
      await request.getByText('thinks', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Close details', exact: true }).click();
      assert.equal(await walk.getAttribute('data-road'), gate);

      // The file gets other bytes. Both edits still hold, so both are proven again for the building that is open now.
      await writeFile(join(root, edited), after + '\n// Weighed by hand.\n');
      await walk.getByRole('button', { name: 'Enter building', exact: true }).click();
      await room('weigh').click();
      for (const id of ['parcel', 'packs']) await enters(id);

      // A live change arrives through T3's own store. The thread walks to its next file and is seen on the way.
      await page.locator('.td-symbols').getByRole('button', { name: 'Street', exact: true }).click();
      const next = record('edits', { driver: 'codex' });
      next.begin(); next.edit(pathOf('edits'), '', 1);
      await page.evaluate(() => {
        const seen: number[][] = window.steps = [];
        const watch = () => {
          const at = window.workers().edits?.at;
          if (at && at.join() !== seen.at(-1)?.join()) seen.push(at);
          requestAnimationFrame(watch);
        };
        watch();
      });
      await execute(sink.write({ events: next.edit(pathOf('leads'), diff(pathOf('leads')), 20) }));
      const steps = await page.waitForFunction(path => window.workers().edits?.file === path &&
        window.workers().edits?.props.includes('work-editing') && window.steps.length > 2 && window.steps, pathOf('leads'), { timeout: 90_000 })
        .then(handle => handle.jsonValue() as Promise<number[][]>);
      const doors = [steps[0], steps.at(-1)];
      assert.ok(steps.some(at => doors.every(door => apart(at, door) > 1)), 'it passes through the street between its two files');
      assert.deepEqual(errors, []);
    });
  }), host.selected ?? undefined);
});
