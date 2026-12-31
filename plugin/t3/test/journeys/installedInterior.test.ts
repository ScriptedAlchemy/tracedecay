import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { rs, test } from '@rstest/core';
import { pathToFileURL } from 'node:url';
import type { FeatureOperationDeclaration, PluginOperationInput, PluginOperationResult } from '@t3tools/contracts';
import type { FeaturePluginIdentity } from '@t3tools/plugin-api/feature';
import type { FeatureReadScope, FeatureScope } from '@t3tools/plugin-api/feature-client';
import type { FeaturePluginRelease } from '@t3tools/plugin-api/feature-release';
import type { threadPlaces, threadSurvey } from '../../src/schema.ts';
import * as Effect from 'effect/Effect';
import { createRecorder } from '../../../../dashboard/scripts/bramblewick-record/recorder.ts';
import { readPlace, type Program } from '../../../../dashboard/src/workspaces/agents/squad/village/program.ts';
import { indexRecording } from '../../../../dashboard/src/workspaces/agents/squad/village/recording.ts';
import { nativeAddon } from '../engineResources.mjs';
import { hostCode } from '../hostCodeFixture.mjs';
import { openPanel } from '../openPanel.mjs';
import { villageFrames } from '../villageFrames.mjs';

type ProgramFile = Program['files'][number];
type Definition = ProgramFile['definitions'][number];
type Survey = typeof threadSurvey.output.Type;
type SurveyInput = typeof threadSurvey.input.Type;
type PlacesPage = Extract<typeof threadPlaces.output.Type, { state: 'page' }>;
type PlacesRead = { input: Parameters<typeof readPlace>[1]; value: typeof threadPlaces.output.Type };
type Options = { scope: FeatureReadScope; deadlineMs?: number | undefined };
type Principal = Awaited<ReturnType<typeof hostCode>>['host']['principal'];
type Runtime = {
  catalog: readonly (FeaturePluginIdentity & { generation: string; available: boolean })[];
  invoke: (request: Omit<PluginOperationInput, 'input' | 'scope'> & { scope: FeatureReadScope; input: unknown },
    principal: Principal) => Effect.Effect<PluginOperationResult, unknown>;
};
type ReadFeature = (plugin: FeaturePluginIdentity, operationId: string, operationVersion: string, input: unknown, options: Options) =>
  Promise<{ ok: boolean; value: unknown }>;
type Actor = {
  matrixWorld: { toArray: () => number[]; elements: number[] };
  updateWorldMatrix: (parents: boolean, children: boolean) => void;
};
type Scene = {
  isScene: boolean;
  getObjectByName: (name: string) => Actor | undefined;
  traverse: (visit: (part: { name: string; userData: { kind: string } }) => void) => void;
  onAfterRender: (renderer: { domElement: HTMLCanvasElement }, world: Scene, camera: { isPerspectiveCamera: boolean }) => void;
};

declare const window: Window & {
  __THREE_DEVTOOLS__: EventTarget;
  drawnWalker?: { actor: Actor; canvas: HTMLCanvasElement; pose: number[] };
  mountedMachines: { benches: string[]; exits: string[] };
  readFeature: ReadFeature;
  mount: (client: {
    availability: () => { available: boolean };
    commandAvailability: () => { available: boolean };
    invoke: (plugin: FeaturePluginIdentity, op: Pick<FeatureOperationDeclaration, 'localId' | 'version'>, input: unknown, options: Options) => ReturnType<ReadFeature>;
  }, props: { scope: FeatureScope; actions: object }) => Promise<void>;
};

const tally = `import { fold } from './bump.mjs';
export function measure(amount) { return fold(amount); }
export class Ledger {
  constructor(total) { this.total = total; }
  get balance() { return this.total; }
  set balance(total) { this.total = total; }
  entries(values) { return values.map(item => measure(item)); }
}
export async function settle(host, ticket, probes, ids) {
  const invocation = probes.begin(host, ids.entry);
  if (!ticket.ready) {
    probes.observe(invocation, ids.fail, { outcome: 'throw' });
    throw new Error('closed');
  }
  const value = await ticket.ready;
  probes.observe(invocation, ids.wait, { state: ticket, async: ticket.ready, outcome: 'resolve' });
  return measure(value);
}
export function quote(total) {
  const entry = new Ledger(total);
  return entry.entries([total]);
}
`;
const bump = `export function fold(amount) { return amount * 2; }
import { basename } from 'node:path';
export function label(path) { return basename(path); }
`;
const panel = `import { useEffect, useState } from 'react';
export function useCount(start) {
  const [count, setCount] = useState(start);
  useEffect(() => setCount(start), [start]);
  return count;
}
export function report(start) { return useCount(start); }
`;
// One building per language: the room to open, and a station with its exact source.
const languageRooms = [
  ['queue.rs', 'Queue.drain', 'branch · L21', 'open(&source)?'],
  ['jobs.py', 'Store.load', 'loop · L18', 'for row in handle'],
  ['pool.go', 'Pool.Run', 'call · L18', 'defer cancel()'],
  ['panel.jsx', 'useCount', 'call · L4', 'useEffect(() => setCount(start), [start])'],
] as const;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

// Run only the disposable module written by this test. The hosted inspector
// itself never evaluates the code. The recording verifier consumes its program.
async function record(program: Program, root: string, output: string) {
  const entry = program.files.find(f => f.path === 'tally.mjs')!.definitions.find(d => d.name === 'settle')!;
  const operations = entry.blocks.flatMap(b => b.operations);
  const wait = operations.find(op => op.kind === 'await')!;
  const fail = operations.find(op => op.kind === 'throw')!;
  assert.equal(wait.text, 'await ticket.ready');
  const plan = {
    readSource: (path: string) => readFileSync(join(root, path)),
    probes: [wait, fail].map(op => ({ definition: entry.id, operation: op.id })),
  };
  const recorder = createRecorder(program, plan);
  const { settle }: {
    settle: (owner: object, state: { ready: Promise<number> }, recorder: ReturnType<typeof createRecorder>,
      ids: { entry: string; wait: string; fail: string }) => Promise<number>;
  } = await import(pathToFileURL(join(root, 'tally.mjs')).href);
  const host = {}, ticket = { ready: Promise.resolve(9) };
  const run = (owner: object, state: { ready: Promise<number> }) => settle(owner, state, recorder, { entry: entry.id, wait: wait.id, fail: fail.id });
  assert.deepEqual(await Promise.all([run(host, ticket), run(host, ticket), run({}, { ready: Promise.resolve(5) })]),
    [18, 18, 10]);
  await recorder.write(output);
  const transcript = JSON.parse(await readFile(output, 'utf8'));
  const { recording: { events }, probes } = indexRecording(transcript, program);
  assert.equal(new Set(events.map(e => e.invocation)).size, 3);
  for (const key of ['host', 'state', 'asyncId'] as const) {
    assert.ok(events[0]![key]);
    assert.equal(events[0]![key], events[1]![key]);
    assert.notEqual(events[0]![key], events[2]![key]);
  }
  assert.ok(probes.get(entry.id)!.has(fail.id));
  assert.ok(events.every(e => e.operation === wait.id && e.outcome === 'resolve'));
  assert.throws(() => indexRecording({ ...transcript, revision: 'other' }, program), /revision/);
  return transcript;
}

test.skipIf(Boolean((!process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE || !process.env.T3_ROOT) &&
    'Requires an installed TraceDecay distribution and T3_ROOT.'))('installed rooms follow calls, replay local probes and reject changed sources', async t => {
  const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
  assert.ok(store);
  const { environment } = JSON.parse(await readFile(join(store, 'selection.json'), 'utf8'));
  const { plugins }: { plugins: { enabled: boolean; release: FeaturePluginRelease }[] } = JSON.parse(environment.T3CODE_FEATURE_PLUGINS);
  const selected = plugins.find(row => row.enabled && row.release.pluginId === 'tracedecay/workspace');
  assert.ok(selected);
  const { release } = selected;
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-interior-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
  git('init', '-q', '-b', 'main', '--template=');
  await writeFile(join(root, 'tally.mjs'), tally);
  const twin = 'twins/tally.mjs';
  await mkdir(join(root, 'twins'));
  await writeFile(join(root, twin), 'export function opposite(amount) { return -amount; }');
  await writeFile(join(root, 'bump.mjs'), bump);
  await writeFile(join(root, 'notes.blah'), 'Inventory notes');
  await writeFile(join(root, 'broken.ts'), 'export const broken = ;');
  const eofFiles = [['incomplete-lf.ts', '\n'], ['incomplete-crlf.ts', '\r\n']] as const;
  for (const [path, newline] of eofFiles)
    await writeFile(join(root, path), ['export function incomplete() {', '  return 1;', ''].join(newline));
  await writeFile(join(root, 'census.py'), 'class Census:\n    def enroll(self):\n        return 1\n');
  await writeFile(join(root, 'census.lua'), 'function enroll()\n  return 1\nend\n');
  await mkdir(join(root, 'languages'));
  for (const [name] of languageRooms) await writeFile(join(root, 'languages', name),
    name === 'panel.jsx' ? panel : await readFile(join(import.meta.dirname, '../interiors', name)));
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Inventory');
  const revision = git('rev-parse', 'HEAD');
  const { host, scope, scratch } = await hostCode(t, root, false, release);
  const remote = dirname(join(store, '..', 'public', release.artifacts.web!.entry));
  const page = await openPanel(t, { remote, pageOptions: {
    viewport: { width: 1280, height: 880 },
    ...(process.env.TD_MAP_VIDEO && { recordVideo: { dir: process.env.TD_MAP_VIDEO } }),
  } });
  const errors: string[] = [];
  const models = new Set();
  const requested = new Set();
  const modelName = (url: string) => new URL(url).pathname.match(/\/([^/]+)\.glb(?:\.|$)/)?.[1];
  page.on('request', request => {
    const name = modelName(request.url());
    if (name) requested.add(name);
  });
  page.on('response', response => {
    const name = modelName(response.url());
    if (name && response.ok()) models.add(name);
  });
  page.on('pageerror', error => errors.push(error.message));
  await host.run(Effect.gen(function* () {
    const runtime = yield* (host.Runtime.FeatureRuntime as Effect.Effect<Runtime>);
    const { pluginId, releaseId, hostApiVersion, generation, available } = runtime.catalog[0]!;
    assert.equal(available, true);
    assert.equal(releaseId, release.releaseId);
    const identity = { pluginId, releaseId, hostApiVersion };
    const execute = Effect.runPromiseWith(yield* Effect.context());
    const places: PlacesRead[] = [];
    const reads: Promise<PluginOperationResult>[] = [];
    let surveyRoot: (() => Promise<PluginOperationResult>) | undefined;
    let id = 0;
    yield* Effect.promise(async () => {
      const readFeature: ReadFeature = async (plugin, operationId, operationVersion, input, options) => {
        assert.deepEqual(plugin, identity);
        const invoke = () => execute(runtime.invoke({ ...identity, generation, operationId, operationVersion,
          scope: options.scope, input, requestId: 'room-' + ++id,
          ...(options.deadlineMs !== undefined && { deadlineMs: options.deadlineMs }) }, host.principal));
        if (operationId === 'checkout-map' && !(input as SurveyInput).directory && !(input as SurveyInput).branches) surveyRoot = invoke;
        const pending = invoke();
        reads.push(pending);
        const { value } = await pending;
        if (operationId === 'checkout-places') {
          assert.deepEqual(options.scope, scope);
          places.push({ input: input as PlacesRead['input'], value: value as PlacesRead['value'] });
        }
        return { ok: true, value };
      };
      await page.exposeFunction('readFeature', readFeature);
      await page.evaluate(() => {
        window.__THREE_DEVTOOLS__ = new EventTarget();
        window.__THREE_DEVTOOLS__.addEventListener('observe', event => {
          const scene = (event as CustomEvent<Scene>).detail;
          if (!scene.isScene) return;
          const after = scene.onAfterRender;
          scene.onAfterRender = function (renderer, world, camera) {
            after.call(this, renderer, world, camera);
            const actor = scene.getObjectByName('actor');
            if (!actor || !camera.isPerspectiveCamera) return;
            window.drawnWalker = { actor, canvas: renderer.domElement, pose: actor.matrixWorld.toArray() };
            const mounted = (name: string) => {
              const kinds: string[] = [];
              scene.traverse(part => { if (part.name === name) kinds.push(part.userData.kind); });
              return kinds.sort();
            };
            window.mountedMachines = { benches: mounted('function-operation'), exits: mounted('function-exit') };
          };
        });
      });
      await page.evaluate(scope => window.mount({
        availability: () => ({ available: true }),
        commandAvailability: () => ({ available: true }),
        invoke: (plugin, op, input, { scope, deadlineMs }) =>
          window.readFeature(plugin, op.localId, op.version, input, { scope, deadlineMs }),
      }, { scope, actions: {} }), scope);

      const street = page.getByRole('group', { name: 'Walk Bramblewick' });
      const button = (name: string | RegExp) => street.getByRole('button', { name, exact: typeof name === 'string' });
      function received(path: string) {
        const read = places.filter((row): row is PlacesRead & { value: PlacesPage } => row.input.path === path && row.value.state === 'page');
        const pages = read.filter(row => row.value.generation === read.at(-1)!.value.generation);
        return readPlace(async query => pages.find(p => p.value.offset === ((query as { offset?: number }).offset ?? 0))!.value,
          pages[0]!.input, new AbortController().signal);
      }
      const room = street.getByRole('region', { name: 'Symbol directory' });
      const operationCode = room.locator('.td-operation-text');
      const frame = villageFrames(t, page, false);
      function checkModels(...expected: string[]) {
        // Count even failed requests. A fallback to a detached cutaway would
        // otherwise go unnoticed if the obsolete asset returned a 404.
        assert.deepEqual(requested, new Set(expected));
        assert.deepEqual(models, new Set(expected));
      }
      async function ready(kind: string, state = 'ready') {
        await room.and(page.locator(`[data-interior="${kind}"][data-model="${state}"]`)).waitFor();
      }
      async function enter(path: string) {
        const roads = street.getByRole('combobox', { name: 'Village footpath' });
        await roads.selectOption({ label: path });
        await button('Go to gate').click();
        await street.getByText('Checking connections…').waitFor({ state: 'detached' });
        await button('Enter building').waitFor();
        const [kind, , address] = JSON.parse((await street.getAttribute('data-road'))!);
        assert.deepEqual([kind, address], ['path', path]);
        const pose = await walkerAtGate();
        if (path === 'tally.mjs') await frame('tally-gate', 'street');
        await street.focus();
        await page.keyboard.press('Enter');
        await room.getByRole('region', { name: 'Indexed symbols' }).waitFor();
        const header = room.locator('header');
        await header.getByText(path, { exact: true }).waitFor();
        await header.getByText(revision.slice(0, 12), { exact: true }).waitFor();
        await ready('file');
        return pose;
      }
      // The walker stands in rooms and at gates of the same scene, and a slow
      // renderer keeps its last frame on screen meanwhile. Read the figure only
      // once this gate's street is presented and nothing has moved it since.
      async function walkerAtGate() {
        const gate = await street.getAttribute('data-road');
        let pose: number[] | undefined, last: number[] | undefined;
        await rs.waitFor(async () => {
          last = pose;
          pose = await page.evaluate(gate => {
            const { actor, canvas, pose } = window.drawnWalker ?? {};
            if (!canvas?.isConnected || canvas.dataset.scene !== 'street' || canvas.dataset.gate !== gate) return;
            actor!.updateWorldMatrix(true, false);
            return actor!.matrixWorld.elements.every((value, i) => value === pose![i]) ? pose : undefined;
          }, gate);
          assert.ok(pose && last);
          assert.deepEqual(pose, last);
        }, { interval: 200, timeout: 8000 });
        return pose;
      }
      const mountedMachines = () => page.evaluate(() => window.mountedMachines);
      async function parcels() {
        const { value } = await surveyRoot!();
        // Files stand on lots. A folder is entered at a row of its own.
        const lots = (value as Survey).entries.map(({ path, folder, parcel, entrance }) => [path, folder ? entrance!.row : parcel]);
        assert.ok(lots.length > 1 && lots.every(([, place]) => Number.isSafeInteger(place)));
        return lots;
      }
      try {
        const start = page.getByRole('button', { name: 'Walk Bramblewick' });
        await street.or(start).first().waitFor();
        if (!await street.count()) await start.click();
        // At the square there is no physical address. The live checkout
        // offers search only and must never fall back to a local index.
        await street.getByRole('option', { name: 'tally.mjs', exact: true }).waitFor({ state: 'attached' });
        await button('Symbols').click();
        await room.getByLabel('Search this checkout').waitFor();
        assert.equal(await room.getByLabel('Open local index').count(), 0);
        assert.equal(await room.getAttribute('data-interior'), null);
        assert.equal(await room.getAttribute('data-model'), null);
        await page.locator('.td-town-viewport canvas[data-scene="street"]:not([data-gate]):not([data-building])').waitFor();
        await button('Street').click();

        const doorstep = await enter('tally.mjs');
        await frame('tally-studies', 'file');
        const directorySearch = street.getByLabel('Search definitions');
        await directorySearch.fill('Ledger.entries');
        await button(/^Ledger.entries tally/).waitFor();
        assert.equal(await button(/^measure tally/).count(), 0);
        await directorySearch.clear();
        checkModels('streets');

        // The only additional asset is the workshop. Its load may lag the
        // source controls, which must remain usable at the same address.
        const workshop = Promise.withResolvers<void>();
        await page.route(/\/workshop\.glb/, async route => {
          await workshop.promise;
          await route.fallback();
        }, { times: 1 });
        try {
          await button(/^measure tally/).click();
          await ready('function', 'loading');
          await button('call · L2').click();
          await street.getByText('Binding · resolved').waitFor();
          assert.equal(models.has('workshop'), false);
        } finally {
          workshop.resolve();
        }
        await ready('function');
        await frame('tally-workshop', 'function');
        checkModels('streets', 'workshop');
        await button('Follow fold').click();
        await street.getByText('bump.mjs · L1–1').waitFor();
        // A source link to another file does not put that file's machine
        // behind tally's door. Keep its text readable without a 3D target.
        await ready('function', 'unavailable');
        assert.equal(await street.locator('.td-workshop-floor').count(), 0);
        await frame('tally-external-reference', 'street');
        await button('return · L1').click();
        await street.getByText('bump.mjs::fold', { exact: true }).waitFor();
        assert.equal(await operationCode.innerText(), 'return amount * 2;');
        await button('Back').click();
        await ready('function');
        await frame('tally-resumed', 'function');
        assert.equal(await button('call · L2').getAttribute('aria-pressed'), 'true');
        assert.equal(await operationCode.innerText(), 'fold(amount)');
        await street.getByText('Static structure · Possible paths', { exact: true }).waitFor();
        await button('Step closer ↑').click();
        const canvas = page.locator('.td-town-viewport canvas');
        const parcel = await canvas.evaluate(node => ({ ...(node as HTMLCanvasElement).dataset }));
        await button('Open operation source').click();
        assert.equal(await room.locator('.td-source-excerpt').textContent(), tally.split('\n')[1] + '\n');
        assert.equal(places.at(-1)!.input.digest, digest(tally));
        assert.deepEqual(await canvas.evaluate(node => ({ ...(node as HTMLCanvasElement).dataset })), parcel);
        assert.ok(await room.evaluate(node => node === document.activeElement));
        await page.keyboard.press('Escape');
        await button('call · L2').waitFor();
        assert.equal(await button('call · L2').getAttribute('aria-pressed'), 'true');
        assert.ok(await button('Open operation source').evaluate(node => node === document.activeElement));
        assert.deepEqual(await canvas.evaluate(node => ({ ...(node as HTMLCanvasElement).dataset })), parcel);
        assert.equal(await street.getByLabel('Open local index').count(), 0);
        const upload = street.getByLabel('Open recording');
        assert.equal(await upload.count(), 1);

        const directory = await received('tally.mjs');
        const { program } = directory;
        assert.equal(program.revision, revision);
        assert.equal(program.dirty, false);
        assert.equal(directory.files.get('tally.mjs')!.digest, digest(tally));
        assert.equal(directory.files.get('bump.mjs')!.digest, digest(bump));
        const declarations = directory.files.get('tally.mjs')!.definitions;
        for (const kind of ['constructor', 'getter', 'setter', 'callback']) assert.ok(declarations.some(d => d.kind === kind));
        assert.equal(declarations.find(d => d.kind === 'callback')!.owner, 'Ledger.entries');
        const call = declarations.find(d => d.name === 'measure')!.blocks.flatMap(b => b.operations).find(o => o.kind === 'call')!;
        assert.equal(directory.definitions.get(call.target!)!.file.path, 'bump.mjs');
        const external = directory.files.get('bump.mjs')!.definitions.find(d => d.name === 'label')!
          .blocks.flatMap(b => b.operations).find(op => op.kind === 'call')!;
        assert.equal(external.externalModule, 'node:path');
        assert.equal(external.binding, 'unresolved');
        assert.equal(external.target, undefined);
        console.log(JSON.stringify({ releaseId, revision, analyzer: program.analyzer, models: [...models] }));
        const localIndex = join(scratch, 'program.json');
        execFileSync(process.execPath, [join(import.meta.dirname, '../../../../dashboard/scripts/bramblewick-index/index.mjs'),
          root, localIndex, '--addon', nativeAddon]);
        const run = join(scratch, 'run.json');
        const recording = await record(JSON.parse(await readFile(localIndex, 'utf8')), root, run);
        const { events } = indexRecording(recording, program).recording;
        await upload.setInputFiles({ name: 'quiet.json', mimeType: 'application/json',
          buffer: Buffer.from(JSON.stringify({ ...recording, events: [] })) });
        await street.getByText('Local recording · 0 events · 2 manual probes').waitFor();
        assert.ok(await street.getByText(/No events were recorded/).isVisible());
        assert.equal(await button('Next event').count(), 0);
        assert.equal(await operationCode.innerText(), 'fold(amount)');
        await upload.setInputFiles(run);
        await street.getByText('Local recording · 3 events · 2 manual probes').waitFor();
        assert.deepEqual(places.at(-1)!.input, { ...places[0]!.input, digest: digest(tally) });
        const checked = places.length;
        for (const event of events) {
          await button('Next event').click();
          await street.getByText('Recorded execution', { exact: true }).waitFor();
          await street.getByText(event.host + ' · ' + event.invocation + ' · ' + Number(event.at.toFixed(2)) +
            ' ms resolve · State ' + event.state + ' · Async ' + event.asyncId, { exact: true }).waitFor();
          assert.equal(await button('await · L15 · Observed').getAttribute('aria-pressed'), 'true');
          assert.equal(await operationCode.innerText(), 'await ticket.ready');
        }
        assert.equal(await button('Next event').isDisabled(), true);
        await street.getByText('1 probe without an event in this invocation so far').click();
        await street.getByText(/Missing events do not establish/).waitFor();
        await button('Inspect throw · L13').click();
        assert.equal(await operationCode.innerText(), "throw new Error('closed');");
        await street.getByText('Static structure · Possible paths').waitFor();
        await button('Back').click();
        await street.getByText(/host-2 · invocation-3/).waitFor();
        await button('Previous event').click();
        await street.getByText(/host-1 · invocation-2/).waitFor();
        await button('Back').click();
        assert.equal(await button('call · L2').getAttribute('aria-pressed'), 'true');
        assert.equal(await operationCode.innerText(), 'fold(amount)');
        assert.equal(places.length - checked, events.length + 1);
        await upload.setInputFiles({ name: 'other.json', mimeType: 'application/json',
          buffer: Buffer.from(JSON.stringify({ ...recording, revision: 'other' })) });
        await street.getByText(/Recording rejected/).waitFor();
        assert.equal(await button('Next event').count(), 0);
        assert.equal(places.length - checked, events.length + 1);
        console.log(JSON.stringify({ invocations: events.map(({ host, invocation, state, asyncId }) =>
          ({ host, invocation, state, asyncId })), playbackReads: places.length - checked }));

        await button('Back').click();
        await street.getByText('Coverage and boundaries').click();
        await street.getByText(/JavaScript and TypeScript syntax with names bound/).waitFor();
        await street.locator('.td-place-file details details').filter({ hasText: 'broken.ts' }).locator('summary').click();
        await street.getByText(/TraceDecay · L1/).waitFor();
        await button('Open diagnostic source').click();
        assert.equal(await room.locator('.td-source-excerpt').textContent(), 'export const broken = ;');
        assert.equal(places.at(-1)!.input.path, 'broken.ts');
        await button('Back').click();
        await button(/^Ledger.entries tally/).click();
        await button('call · L7').click();
        await street.getByText('Binding · unresolved').waitFor();
        assert.equal(await street.locator('[data-follow]').count(), 0);
        await button('Back').click();
        const search = street.getByLabel('Search definitions');
        await search.fill('quote');
        await button(/^quote tally/).click();
        await button('call · L21').click();
        await street.getByText('Binding · candidate · Overrides not enumerated').waitFor();
        await button('Inspect candidate entries').click();
        await street.getByText('tally.mjs::Ledger::entries').waitFor();
        await button('Back').click();
        assert.equal(await operationCode.innerText(), 'entry.entries([total])');
        await button('Back').click();
        await search.fill('Ledger.constructor');
        await button(/^Ledger.constructor tally/).click();
        await button('input · L4').click();
        assert.equal(await operationCode.innerText(), 'total');
        await button('read · L4').last().click();
        assert.equal(await operationCode.innerText(), 'total');
        await street.getByText('Reference · local').waitFor();
        await button('write · L4').click();
        assert.equal(await operationCode.innerText(), 'this.total = total');
        await street.getByText('Reference · member').waitFor();
        await button('Back').click();
        await search.fill('settle');
        await button(/^settle tally/).click();
        await button('branch · L11').click();
        await button(/^false → block/).click();
        await button('await · L15').click();
        assert.equal(await operationCode.innerText(), 'await ticket.ready');
        await button('Back').click();
        await street.getByLabel('Search this checkout').fill('fold');
        await button('Find').click();
        const hit = button(/^fold bump/);
        await hit.waitFor();
        await upload.setInputFiles(run);
        await button('Next event').waitFor();
        await writeFile(join(root, 'bump.mjs'), bump.replace('* 2', '* 3'));
        await button('Next event').click();
        await street.getByText(/Could not recheck this checkout/).waitFor();
        assert.equal(await upload.count(), 0);
        assert.equal(await button('Next event').count(), 0);
        assert.equal(places.at(-1)!.input.path, 'tally.mjs');
        assert.equal(places.at(-1)!.input.digest, digest(tally));
        assert.equal(places.at(-1)!.value.state, 'page');
        assert.notEqual((places.at(-1)!.value as PlacesPage).generation, (places[0]!.value as PlacesPage).generation);
        await hit.click();
        await street.getByText(/checkout changed/).waitFor();
        assert.equal(places.at(-1)!.input.digest, digest(bump));
        assert.equal(places.at(-1)!.value.state, 'stale');
        assert.equal(await street.getByLabel('Block').count(), 0);
        await button('Find').click();
        await hit.click();
        await button('return · L1').click();
        assert.equal(await operationCode.innerText(), 'return amount * 3;');
        const edited = await received('bump.mjs');
        assert.equal(edited.program.revision, revision);
        assert.equal(edited.program.dirty, true);
        assert.equal(edited.files.get('bump.mjs')!.digest, digest(bump.replace('* 2', '* 3')));
        assert.equal(edited.files.get('tally.mjs')!.digest, digest(tally));
        assert.throws(() => indexRecording(recording, edited.program), /digest/);
        await upload.setInputFiles(run);
        await street.getByText(/Recording rejected/).waitFor();
        assert.equal(await button('Next event').count(), 0);
        await button('Street').click();
        assert.equal(await street.evaluate(w => w === document.activeElement && (w as HTMLElement).dataset.zone === 'Gate'), true);
        await street.getByRole('status').getByText('tally.mjs', { exact: true }).waitFor();
        await frame('tally-return', 'street');
        const gate = await street.getAttribute('data-road');
        await page.keyboard.press('Enter');
        await ready('file');
        const beforeRefresh = places.length;
        await button('Refresh file').click();
        await button(/^measure tally/).click();
        await ready('function');
        assert.ok(places.length > beforeRefresh);
        assert.deepEqual(places.at(-1)!.input, places[0]!.input);
        assert.notEqual((places.at(-1)!.value as PlacesPage).generation, (places[0]!.value as PlacesPage).generation);
        await button('call · L2').click();
        assert.equal(await operationCode.innerText(), 'fold(amount)');
        await frame('tally-call-bench', 'function');
        assert.deepEqual(await mountedMachines(), { benches: ['call', 'read', 'return'], exits: ['return'] });
        assert.equal(await button('branch · L2').count(), 0);
        const lots = await parcels();
        const before = await received('tally.mjs');
        await button('Back').click();

        // Give one function a guard and a second callee, on its own line.
        const guarded = tally.replace('import { fold }', 'import { fold, label }')
          .replace('{ return fold(amount); }', '{ if (amount < 0) return label(amount); return fold(amount); }');
        await writeFile(join(root, 'tally.mjs'), guarded);
        await button('Refresh file').click();
        await button(/^measure tally/).waitFor();
        await ready('file');
        await frame('tally-reindexed', 'file');
        await button(/^measure tally/).click();
        await ready('function');
        await button('branch · L2').click();
        assert.equal(await operationCode.innerText(), 'amount < 0');
        await frame('tally-guard-bench', 'function');
        assert.deepEqual(await mountedMachines(), { benches: ['branch', 'operation'], exits: ['false', 'true'] });
        await button(/^true → block/).click();
        await button('call · L2').click();
        assert.equal(await operationCode.innerText(), 'label(amount)');
        await street.getByText('Binding · resolved').waitFor();
        await button('Follow label').waitFor();
        const after = await received('tally.mjs');
        const [plainFile, guardedFile] = [before.files.get('tally.mjs')!, after.files.get('tally.mjs')!];
        const plain = plainFile.definitions.find(d => d.name === 'measure')!;
        const changed = guardedFile.definitions.find(d => d.name === 'measure')!;
        assert.equal(guardedFile.digest, digest(guarded));
        // The lexical address survives the edit. Only the digest names these exact bytes.
        assert.equal(changed.id, plain.id);
        await street.getByText('Source address', { exact: true }).click();
        await street.getByText('Declaration ' + plain.id, { exact: true }).waitFor();
        await street.getByText('File digest ' + digest(guarded), { exact: true }).waitFor();
        const calls = (definition: Definition) => definition.blocks.flatMap(b => b.operations).filter(op => op.kind === 'call')
          .map(op => after.definitions.get(op.target!)!.definition.name).sort();
        assert.deepEqual([calls(plain), calls(changed)], [['fold'], ['fold', 'label']]);
        const others = (file: ProgramFile) => file.definitions.filter(d => d.name !== 'measure');
        assert.ok(others(plainFile).length > 5);
        assert.deepEqual(others(guardedFile), others(plainFile));
        assert.deepEqual(after.files.get('bump.mjs'), before.files.get('bump.mjs'));
        assert.deepEqual(await parcels(), lots);
        console.log(JSON.stringify({ reindexed: changed.id, unrelatedRooms: others(guardedFile).length, parcels: lots }));
        await button('Street').click();
        assert.equal(await street.getAttribute('data-road'), gate);
        assert.ok(await street.evaluate(node => node === document.activeElement));
        assert.deepEqual(await walkerAtGate(), doorstep);
        await button('Return to square').click();
        await enter('census.py');
        await button(/^Census.enroll census/).click();
        await street.getByText('census.py · L2–3').waitFor();
        await button('return · L3').click();
        assert.equal(await operationCode.innerText(), 'return 1');
        await button('Street').click();
        await button('Return to square').click();
        await enter('census.lua');
        await button(/^enroll census/).click();
        await street.getByText(/Declaration only/).waitFor();
        assert.equal(await street.getByLabel('Block').count(), 0);
        await button('Street').click();
        await button('Return to square').click();
        await enter('notes.blah');
        await street.getByText(/unsupported · 0 declarations/).waitFor();
        assert.equal(await street.getByLabel('Block').count(), 0);
        await button('Street').click();
        await button('Return to square').click();
        await enter('broken.ts');
        await street.getByText(/failed · 0 declarations/).waitFor();
        assert.equal(await street.getByLabel('Block').count(), 0);
        await button('Street').click();
        for (const [path, newline] of eofFiles) {
          await button('Return to square').click();
          await enter(path);
          await street.getByText('Coverage and boundaries').click();
          const partial = street.locator('.td-place-file details details').filter({ hasText: path });
          await partial.locator('summary').click();
          const diagnostic = partial.locator('div').filter({ hasText: path });
          await diagnostic.getByText(/TraceDecay · L3/).waitFor();
          await diagnostic.getByRole('button', { name: 'Open diagnostic source' }).click();
          await room.getByText('End of file · L3', { exact: true }).waitFor();
          await room.getByText('Verified line 2', { exact: true }).waitFor();
          assert.equal(await room.locator('.td-source-excerpt').textContent(), '  return 1;' + newline);
          assert.equal(await room.getByRole('button', { name: 'Next lines' }).count(), 0);
          await button('Back').click();
          assert.ok(await diagnostic.getByRole('button', { name: 'Open diagnostic source' })
            .evaluate(node => node === document.activeElement));
          await button('Street').click();
        }
        async function find(path: string) {
          // The drawer closes behind each trip.
          const field = street.getByLabel('Project file path');
          if (!await field.isVisible()) await street.getByText('Find file', { exact: true }).click();
          await field.fill(path);
          await button('Walk to file').click();
          await street.getByRole('status').getByText(path, { exact: true }).waitFor();
          await button('Enter building').click();
          await ready('file');
        }
        for (const [name, room, station, source] of languageRooms) {
          const path = 'languages/' + name;
          await find(path);
          // A frame keeper holds one address, so each building gets its own.
          const capture = villageFrames(t, page, false);
          await capture(name + '-file', 'file');
          // A floor holds six rooms, so find the function by name.
          await street.getByLabel('Search definitions').fill(room);
          await button(new RegExp('^' + room.replace('.', '\\.') + ' ')).click();
          await ready('function');
          const { definitions } = (await received(path)).files.get(path)!;
          const drawn = definitions.find(row => room === [row.owner, row.name].filter(Boolean).join('.'));
          const block = drawn!.blocks.findIndex(({ operations }) => operations.some(op => op.text === source));
          await street.getByLabel('Block').selectOption(String(block));
          await button(station).last().click();
          assert.equal(await operationCode.innerText(), source);
          await capture(name + '-station', 'function');
          await button('Street').click();
        }
        await find(twin);
        await street.getByLabel('Search definitions').clear();
        await room.locator('header').getByText(twin, { exact: true }).waitFor();
        assert.equal(await button(/^measure tally/).count(), 0);
        await button(/^opposite twins/).click();
        await button('return · L1').click();
        assert.equal(await operationCode.innerText(), 'return -amount;');
        await button('Back').click();
        await rm(join(root, twin));
        await button('Refresh file').click();
        await room.getByRole('alert').filter({ hasText: /no longer in the checkout/ }).waitFor();
        assert.equal(places.at(-1)!.value.state, 'unavailable');
        assert.equal(await room.getAttribute('data-interior'), null);
        assert.equal(await room.getByRole('region', { name: 'Indexed symbols' }).count(), 0);
        const coverage = new Map<string, ProgramFile>();
        for (const { input, value } of places) {
          if (value.state === 'page' && value.offset === 0 && !coverage.has(input.path)) {
            const { files } = await received(input.path);
            coverage.set(input.path, files.get(input.path)!);
          }
        }
        const paths = git('ls-files', '-z').split('\0').filter(Boolean);
        console.log(JSON.stringify({ tracked: paths.length, opened: [...coverage.values()].map(file => ({
          path: file.path, status: file.status, symbols: file.definitions.length,
          machinery: file.definitions.filter(def => def.blocks.some(block => block.operations.length)).length,
          limitation: file.limitations[0],
        })), missing: paths.filter(path => !coverage.has(path)) }));
        await page.close();
        await Promise.all(reads);
        checkModels('streets', 'workshop');
        assert.deepEqual(errors, []);
      } catch (error) {
        if (!page.isClosed()) console.error(await page.locator('body').innerText(), errors,
          places.map(({ input, value }) => [input, value.state]));
        throw error;
      }
    });
  }));
});
