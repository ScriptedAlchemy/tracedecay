import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, test, type TestContext } from '@rstest/core';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import { unreadGap } from '../../src/projection.ts';
import { currentFixtureHost } from '../fixtureHost.mjs';
import { openPanel, openTools } from '../openPanel.mjs';

type Scope = { environmentId: string; projectId: string; threadId: string };
type ModelSelection = { instanceId: string; model: string; source?: string };
type DecisionInput = { path: string; digest: string; worktree: string; note: string; projectRevision: number };
type SummaryInput = { enabled: boolean; modelSelection: ModelSelection; includeTools?: boolean; multiStep?: boolean };
type ResumeInput = { action: string; target: object; continuation: object; confirmed?: boolean };
type ReadInput = {
  path?: string; locate?: string; directory?: string; filesOnly?: boolean; search?: string; branches?: boolean;
  offset?: number; knownRevision?: number; cursor?: object; step?: number; runId?: string;
};
type Save = {
  domain: string; command: string; version?: string; commandId: string; scope?: Scope;
  input: Partial<DecisionInput> & Partial<SummaryInput>;
};
type Read = { operation: string; scope: Scope; input: ReadInput };
type Summary = {
  state: string; modelSelection?: ModelSelection; includeTools?: boolean; multiStep?: boolean;
  paused?: { resuming: boolean; [field: string]: unknown };
  [field: string]: unknown;
};
type ReplayActor = {
  id: string; name: string; parentId: string | null; checkout: { id: string };
  files: { at: string; path: string; status: string; checkoutId: string | null }[];
  tools?: { id: string; [field: string]: unknown }[];
};
type FixtureClient<CommandInput> = {
  commandAvailability: () => { available: boolean };
  command?: (identity: unknown, domain: string, command: { localId: string; version: string }, input: CommandInput,
    options: { commandId: string; scope: Scope }) => Promise<object>;
  invoke: (identity: unknown, operation: { localId: string }, input: ReadInput,
    options: { scope: Scope; signal: AbortSignal }) => Promise<object>;
};
type FixtureProps = {
  scope: Scope;
  activity?: { subscribe: (refresh: () => void) => () => void };
  actions: {
    openSource?: (resource: { line?: number }) => Promise<{ status: string; reason?: string }>;
    openResource?: () => never;
  };
};

declare const window: Window & typeof globalThis & {
  mount: <CommandInput>(client: FixtureClient<CommandInput>, props: FixtureProps) => Promise<void>;
  saves: Save[];
  commands: { domain: string; command: string; commandId: string; input: ResumeInput }[];
  opened: object[];
  reads: Read[];
  sources: { scope: Scope; input: ReadInput }[];
  state: string;
  decisionHistory: string;
  decision: Omit<DecisionInput, 'projectRevision'> & { revision: number; threadId: string; authoredAt: string };
  workshop: PromiseWithResolvers<void> | undefined;
  holdImpact: boolean;
  firstRead: AbortSignal;
  finishRead: () => void;
  finishPage: () => void;
  rosterRevision: number | undefined;
  splitNext: boolean;
  providerReads: number;
  summary: Summary | undefined;
  stepInput: ReadInput;
  withdrawn: boolean;
  refresh: () => void;
  invalidate: () => void;
};

async function hasEngine(remote: string) {
  const selection = process.env.TRACEDECAY_INSTALLED_SELECTION;
  if (!selection) return JSON.parse(await readFile(join(remote, '../resources.json'), 'utf8')).length > 0;
  const installed: { environment: { T3CODE_FEATURE_PLUGINS: string } } = JSON.parse(await readFile(selection, 'utf8'));
  const { plugins }: { plugins: [{ release: {
    artifacts: { web: { entry: string } };
    projectWorkers: { resources?: { localId: string }[] }[];
  } }] } = JSON.parse(installed.environment.T3CODE_FEATURE_PLUGINS);
  const [{ release }] = plugins;
  assert.ok(join(remote, 'mf-manifest.json').endsWith(release.artifacts.web.entry));
  const resources = release.projectWorkers.flatMap(worker => worker.resources ?? []);
  assert.ok(resources.some(resource => resource.localId === 'addon'), 'installed canary requires the native addon');
  return true;
}

async function openWorkspace(t: TestContext, locale?: string) {
  const remote = process.env.TRACEDECAY_WEB_DIST ?? resolve(import.meta.dirname, '../../dist/web');
  const page = await openPanel(t, { remote, pageOptions: { reducedMotion: 'reduce', ...(locale !== undefined && { locale }) } });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  return { page, remote, errors };
}

test.skipIf(!process.env.T3_ROOT)('emitted workspace panel retries an uncertain decision with its original command and loses stale access', async t => {
    const { page, remote, errors } = await openWorkspace(t);
    await page.evaluate(async unread => {
      const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
      window.saves = [];
      window.opened = [];
      window.reads = [];
      window.state = 'ready';
      window.decisionHistory = 'initial';
      await window.mount({
        commandAvailability: () => ({ available: true }),
        async command(identity, domain, command, input: DecisionInput, options) {
          const { scope, commandId } = options;
          const replayed = window.saves.some(save => save.commandId === commandId);
          window.saves.push({ domain, command: command.localId, version: command.version, input, scope, commandId });
          if (input.note !== 'Second decision' && !replayed)
            return { ok: false, commandId, code: 'deadline', uncertain: true };
          window.decisionHistory = input.note === 'Keep this public' ? 'saved' : input.note === 'Second decision' ? 'removed' : 'other-worktree';
          window.decision = { path: input.path, digest: input.digest, worktree: input.worktree, note: input.note,
            revision: input.projectRevision + 1, threadId: scope.threadId, authoredAt: '2026-12-12T00:00:00Z' };
          return { ok: true, commandId, replayed, revision: window.saves.length, value: {
            decisionRevision: window.decision.revision,
          } };
        },
        async invoke(identity, operation, input, options) {
          window.reads.push({ operation: operation.localId, scope: options.scope, input });
          if (window.state === 'denied') return { ok: false, code: 'forbidden', retryable: false };
          if (operation.localId === 'checkout-graph')
            return { ok: false, code: 'unavailable', retryable: true };
          if (operation.localId === 'checkout-map') {
            // A survey refresh can restart the same lookup before the assertion.
            if (input.locate === 'src/lib.rs') {
              window.workshop ??= Promise.withResolvers<void>();
              await window.workshop.promise;
            }
            const observedAt = Date.parse('2026-12-12T00:00:00Z');
            const entries = input.directory || input.filesOnly || input.search ? [
              { path:'src/lib.rs', files:1, folder:false, changed:1, extension:'.rs' },
              ...(input.directory && !input.search ? [{ path:'src/other.rs', files:1, folder:false, changed:0, extension:'.rs' }] : []),
            ] :
              ['src','dashboard','tests','docs'].map((path,i)=>({path,files:[124,73,5,2][i],folder:true,changed:i===0?1:0,extension:['.rs','.tsx','.ts','.md'][i]}));
            const tips = ['main','feature','cleanup','old-work'].map((name,i)=>({
              name,checkoutId:'one'+(i||''),worktree:i===0?'Mill':name,current:!i,primary:!i,prunable:false,
              at:observedAt-Number([2,15,60,96][i])*86400000,ahead:i,behind:[0,5,28,171][i],
            }));
            return {ok:true,value:{checkoutId:'one',branch:'main',head:'fixture',baseline:'origin/main',observedAt,
              count:204,total:input.branches?tips.length:entries.length,partial:false,shallow:false,entries:input.branches?[]:entries.map((entry,ordinal)=>({...entry,ordinal})),
              tips,largest:[],changes:[{from:'old/lib.rs',to:'src/lib.rs'}]}};
          }
          if (operation.localId === 'open-issues') return { ok: true, value: {
            partial:true, observedAt:'2026-12-12T00:00:00Z', issues: [
              {id:'issue-2',kind:'issue',scope:'demo/mill',key:'#2',title:'Communal orchard',stateName:'Open'},
              {id:'issue-3',kind:'issue',scope:'demo/mill',key:'#3',title:'Greenhouse',stateName:'In progress'},
            ],
          } };
          if (operation.localId === 'boat-checks') return {ok:true, value:{
            state:'observed',headSha:'89abcde',observedAt:123,detailObservedAt:99,pullRequestState:'open',
            parts: ['detail','checks','activity'].map(part => ({part,state:'observed',observedAt:123})),
            activity: {commentsShown:0,commentCount:2,commentsTruncated:true,reviewThreadsTruncated:true,commitCount:0,commits:[]},
            counts:[{count:1,status:'failure'}],attention:[{name:'Bridge tests',status:'failure'}],approvals:1,incomplete:true,
          }};
          if (operation.localId === 'squad' && window.state === 'offline')
            return { ok: false, code: 'unavailable', retryable: true };
          if (operation.localId === 'squad' && window.state === 'retrying')
            return { ok: true, value: { revision: 1, state: 'retrying', next: null, threads: [] } };
          const rosterRevision = window.rosterRevision ?? 1;
          if (operation.localId === 'squad' && input.knownRevision === rosterRevision)
            return { ok: true, value: { revision: rosterRevision, state: 'unchanged', next: null, threads: [] } };
          if (operation.localId === 'squad') return { ok: true, value: {
            revision: rosterRevision, state: 'ready', next: null, threads: [{
              type: 'thread', threadId: 'thread', revision: 'opaque', watermark: 1, gaps: window.state === 'unread' ? [unread] : [], operations: [],
              compaction: { ...(rosterRevision > 1 && { provider: 'codex' }), status: 'interrupted', updatedAt: '2026-12-12T00:02:00.000Z' },
              requests: [{ kind: 'command', reason: 'Check the proposal', owner: { ...scope, requestId: 'proposal' },
                implicated: { actorId: JSON.stringify(['thread','thread']), precision: 'exact' }, response: { type: 'live' } }],
              actors: [{ id: JSON.stringify(['thread','thread']), name: 'Scout', provider: 'codex', status: 'running', parentId: null,
                link: 'root', startedAt: null, endedAt: null,
                checkout:{id:'one',name:'Mill',branch:'main'},
                files:[{id:'patch-1',checkoutId:'one',kind:'file_change',path:'src/lib.rs',status:'completed',at:'2026-12-12T00:00:00Z'}],
                work:[{id:'pr-1',kind:'pr',scope:'demo/mill',key:'#1',title:'Repair the bridge',
                  linkKey:{host:'github.com',repository:'demo/mill',number:1},
                  snapshot:{state:'open',draft:false,checks:'failing',review:null,updatedAt:'2026-09-01T00:00:00Z',syncedAt:'2026-12-12T00:00:00Z'}},
                  {id:'issue-3',kind:'issue',scope:'demo/mill',key:'#3',title:'Greenhouse'}] }],
            }],
          } };
          if (operation.localId !== 'impact') throw new Error('Unexpected read: ' + operation.localId);
          if (window.holdImpact) {
            window.holdImpact = false;
            window.firstRead = options.signal;
            await new Promise<void>(resolve => { window.finishRead = resolve; });
          }
          const entry = { path: 'src/lib.rs', name: 'caller', line: 2 };
          const history = window.decisionHistory;
          const changedCheckout = history === 'other-worktree';
          const source = changedCheckout ? 'other-worktree' : 'matching';
          const decisions = history === 'saved' || changedCheckout ? [{ ...window.decision, source }] : [];
          const projectRevision = history === 'initial' ? 5 : window.decision.revision + (history === 'removed' ? 1 : 0);
          return { ok: true, value: { decisions, more: false, projectRevision, analysis: {
            state: 'ready', path: input.path, selection: 'symbol', generation: 'sample', head: null,
            digest: 'a'.repeat(64), worktree: (changedCheckout ? 'c' : 'b').repeat(64), sourceDigest: 'sanitized', reused: false,
            omitted: 0, symbols: [], callers: [entry], tests: [], coverage: {
              state: 'partial', scope: 'supplied_files', relationSemantics: 'static_candidates',
              filesListed: 1, filesIndexed: 1, filesUnsupported: 0, filesPartial: 0,
              testAttributionLimited: false, testProviderState: 'ready', edgeAbstentions: 0, resultLimitReached: false,
            },
          } } };
        },
      }, {
        scope,
        activity: { subscribe(fn) { window.refresh = fn; return () => {}; } },
        actions: {
          async openSource(resource) {
            window.opened.push(resource);
            return resource.line ? { status: 'refused', reason: 'source-changed' } : { status: 'completed' };
          },
        },
      });
    }, unreadGap);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await button('Requests').waitFor();
    const tools = page.locator('details.td-world-tools');
    await tools.waitFor({ state: 'visible' });
    assert.equal(await tools.evaluate((element: HTMLDetailsElement) => element.open), false, 'the game opens with Tools collapsed');
    assert.equal(await button('Residents').getAttribute('aria-expanded'), 'false');
    assert.equal(await button('Requests').getAttribute('aria-expanded'), 'false');
    const town = page.locator('.td-town[data-ready=true]');
    await town.waitFor();
    await town.locator('canvas[data-scene="street"]').waitFor().catch(async error => {
      const frame = await page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>('.td-town canvas');
        if (!canvas) return { mounted: false };
        const gl = canvas.getContext('webgl2');
        const info = gl?.getExtension('WEBGL_debug_renderer_info');
        return {
          renderer: info && gl?.getParameter(info.UNMASKED_RENDERER_WEBGL),
          lost: gl?.isContextLost(), visibility: getComputedStyle(canvas).visibility,
          size: [canvas.width, canvas.height], ...canvas.dataset,
        };
      });
      console.log(JSON.stringify({ frame, errors }));
      throw error;
    });
    await button('Requests').click();
    const compaction = page.getByText(/Provider compaction interrupted/);
    assert.equal(await compaction.isVisible(), false, 'provider details stay inside Tools');
    assert.equal(await compaction.locator('time').getAttribute('datetime'), '2026-12-12T00:02:00.000Z');
    const visit = page.getByLabel('Visit issue or pull request');
    const explore = button('Explore');
    await explore.waitFor();
    assert.equal(await visit.isVisible(), false, 'exploration controls stay in their closed world menu');
    // A slow first render can span a background refresh. Exploration stays idle
    // until requested, and every subsequent roster read must reuse its revision.
    const seen = await page.evaluate(() => window.reads);
    assert.ok(seen.filter(r => r.operation === 'open-pull-requests').length <= 1, 'the harbor list is read once in five minutes');
    const initial = seen.filter(r => !['checkout-map', 'open-pull-requests'].includes(r.operation));
    assert.equal(initial[0]?.operation, 'squad');
    for (const read of initial.slice(1)) {
      assert.equal(read.operation, 'squad');
      assert.equal(read.input.knownRevision, 1);
    }
    assert.equal(await button('Watch').isDisabled(), true);
    await button('Replay').click();
    await page.locator('.td-town-playback').getByText('src/lib.rs').waitFor();
    assert.equal(await visit.count(), 0);
    assert.equal(await page.locator('.td-town').getByRole('button', { name: 'Open request' }).count(), 0);
    assert.equal(await button('Open request').count(), 0);
    assert.equal(await button('Requests').count(), 0);
    await button('Back to live').click();
    await button('Resume animation').click();
    await button('Watch').click();
    await page.getByText('Scout · Needs attention').waitFor();
    await page.keyboard.press('Tab');
    assert.equal(await button('Watch').getAttribute('aria-pressed'), 'false');
    await button('Pause animation').click();
    await explore.click();
    await button('Explore open issues').click();
    await page.locator('.td-town-caption').getByText(/No link in this squad/).waitFor();
    await explore.click();
    await page.getByText(/Partial list · 2 open · 1 linked here/).waitFor();
    await visit.selectOption('issue-2');
    await page.locator('.td-town-caption').getByText(/No link in this squad/).waitFor();
    await explore.click();
    await visit.selectOption('issue-3');
    await page.getByText('Open · In progress').waitFor();
    await explore.click();
    await button('✕ CI failed · #1').click();
    await page.getByText(/In disrepair · 102 days since update at sync/).waitFor();
    await button('Inspect checks').click();
    await page.getByText('Bridge tests · failure').waitFor();
    const checkReport = await page.locator('.td-town-checks').innerText();
    assert.match(checkReport, /PR head 89abcde/);
    assert.match(checkReport, /Check target unknown/);
    assert.match(checkReport, /Comments truncated/);
    assert.match(checkReport, /Review threads truncated/);
    const providerReads = await page.evaluate(()=>window.reads.filter(r=>!['squad','checkout-map','open-pull-requests'].includes(r.operation)));
    assert.deepEqual(providerReads[0]?.scope, {type:'project',environmentId:'env',projectId:'project'});
    assert.equal(providerReads[1]?.scope?.threadId,'thread');
    assert.deepEqual(providerReads[1]?.input,{host:'github.com',repository:'demo/mill',number:1});
    await page.locator('.td-town-caption').getByRole('button',{name:'Scout'}).click();
    await button('Inspect current file').click();
    assert.equal(await tools.evaluate((element: HTMLDetailsElement) => element.open), true, 'the explicit file inspection opens Tools');
    await page.getByText('src/lib.rs:2').waitFor();
    await page.getByLabel('Repository path').fill('src/lib.rs');
    await page.getByLabel('Symbol (optional)').fill('target');
    await page.getByRole('button', { name: 'Inspect', exact: true }).click();
    const caller = page.getByRole('button', { name: 'caller src/lib.rs:2' });
    await page.getByLabel('Decision for this file').fill('Keep this public');
    await caller.focus();
    assert.deepEqual(await page.evaluate(() => window.opened), []);
    await page.keyboard.press('Enter');
    const destination = { kind: 'workspace', environmentId: 'env', projectId: 'project',
      threadId: 'thread', checkoutDigest: 'b'.repeat(64), path: 'src/lib.rs' };
    const exact = { ...destination, line: 2, sha256: 'a'.repeat(64) };
    await page.getByText(/source changed since inspection/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.opened), [exact]);
    assert.equal(await button('Save decision').isDisabled(), true);
    assert.equal(await page.getByLabel('Decision for this file').inputValue(), 'Keep this public');
    assert.equal(await caller.count(), 0);
    await button('Open current file without a line').click();
    assert.deepEqual(await page.evaluate(() => window.opened), [exact, destination]);
    assert.equal(await caller.count(), 0);
    await button('Inspect').click();
    await caller.waitFor();
    assert.equal(await page.getByLabel('Decision for this file').inputValue(), 'Keep this public');
    await page.getByRole('button', { name: 'Save decision' }).click();
    await page.getByText(/Save status unknown/).waitFor();
    assert.equal(await page.getByLabel('Repository path').isDisabled(), true);
    await page.getByRole('button', { name: 'Retry same save' }).click();
    await page.getByText('Decision saved against this snapshot.').waitFor();
    assert.equal(await page.getByText('Keep this public', { exact: true }).count(), 1);
    const { reads, saves } = await page.evaluate(() => ({ reads: window.reads, saves: window.saves }));
    assert.equal(saves.length, 2);
    assert.deepEqual(saves[0], saves[1]);
    assert.ok(saves[0]?.commandId);
    assert.equal(saves[0]?.input?.projectRevision, 5);
    assert.equal(saves[0]?.scope?.threadId, 'thread');
    assert.equal(saves[0]?.command, 'remember');
    assert.equal(saves[0]?.version, '2');
    const impactReads = reads.filter(read => read.operation === 'impact');
    assert.deepEqual(impactReads.at(-1), impactReads.at(-2));
    assert.deepEqual(impactReads.at(-1)?.scope, saves[0]?.scope);
    assert.equal(await page.getByRole('button', { name: 'Open cited file' }).count(), 1);
    await tools.locator(':scope > summary').focus();
    await page.keyboard.press('Escape');
    assert.equal(await tools.evaluate((element: HTMLDetailsElement) => element.open), false, 'Escape returns from Tools to the world');
    if (await hasEngine(remote)) {
      const walk = page.locator('.td-walk');
      // The walk is disabled until its coast stands. Keys pressed before that are dropped.
      const zone = (name: string) => page.locator('.td-walk[data-zone="' + name + '"]:not([aria-disabled="true"])');
      const address = async (): Promise<string[]> =>
        JSON.parse(String(await walk.locator('.td-walk-sign strong').getAttribute('title')));
      const footpath = walk.getByLabel('Village footpath');
      async function walkTo(path: string) {
        await zone('Market square').waitFor();
        await footpath.selectOption(JSON.stringify(['path', 'one', path]));
        await button('Go to gate').click();
        await zone('Gate').waitFor();
        assert.deepEqual(await address(), ['path', 'one', path]);
      }
      await button('Visit workshop').click();
      await page.waitForFunction(() => !!window.workshop);
      await walk.getByText('Following src/lib.rs', { exact: true }).waitFor();
      assert.equal(await walk.getAttribute('data-zone'), 'Market square');
      assert.equal(await walk.getAttribute('data-follow'), 'finding');
      assert.equal(await button('Inspect file').count(), 0);
      assert.deepEqual(await page.evaluate(() => window.reads.find(r => r.input.locate)?.input),
        { directory: 'src', locate: 'src/lib.rs', branches: false, offset: 0 });
      await page.evaluate(() => {
        if (!window.workshop) throw new Error('No survey is waiting');
        window.workshop.resolve();
      });
      await zone('Gate').waitFor();
      assert.equal(await walk.getAttribute('data-follow'), 'arrived');
      assert.deepEqual(await address(), ['path', 'one', 'src/lib.rs']);
      assert.equal(await walk.locator('.td-walk-enter').textContent(), 'Inspect file');
      await page.waitForFunction(() => window.reads.some(r => r.operation === 'checkout-graph'));
      assert.deepEqual(await page.evaluate(() => window.reads.find(r => r.operation === 'checkout-graph')?.scope),
        { environmentId: 'env', projectId: 'project', threadId: 'thread' });
      assert.equal(await page.evaluate(()=>window.reads.find(r=>r.operation==='checkout-map')?.scope.threadId),'thread');
      // Map keeps the current address. Walk out through the hall to revisit it from the root.
      await button('Map overview').click();
      await page.locator('.td-town canvas[data-view="map"]').waitFor();
      await button('Walk Bramblewick').click();
      await zone('Gate').waitFor();
      assert.deepEqual(await address(), ['path', 'one', 'src/lib.rs']);
      await button('Return to square').click();
      await footpath.selectOption('hall');
      await button('Go to gate').click();
      await button('Parent folder').click();
      await footpath.getByRole('option', {name:'Guild hall · Project root'}).waitFor({state:'attached'});
      await walkTo('src');
      await button('Enter folder').click();
      await zone('Market square').waitFor();
      await footpath.getByRole('option', {name:'Guild hall · src'}).waitFor({state:'attached'});
      await walkTo('src/other.rs');
      await button('Return to square').click();
      await walkTo('src/lib.rs');
      const gate = await walk.getAttribute('data-road');
      for (const width of [375, 728]) {
        await page.setViewportSize({ width, height: 900 });
        // A staged frame can still have the previous viewport's drawing buffer.
        await page.waitForFunction(({ width, gate }) => {
          const canvas = document.querySelector<HTMLCanvasElement>('.td-town-viewport canvas');
          return canvas?.dataset.scene === 'street' && canvas.dataset.gate === gate &&
            canvas.clientWidth === width && canvas.width > 300 &&
            Math.abs(canvas.width - canvas.height * width / canvas.clientHeight) < 2;
        }, { width, gate });
        const bounds = await walk.evaluate(node => ({ content: node.scrollWidth, viewport: node.clientWidth }));
        assert.ok(bounds.content <= bounds.viewport, `Walk content ${bounds.content}px exceeds ${bounds.viewport}px`);
        // Scout is centered at this gate. Exercise the same button at the edges of the camera.
        const insets = await walk.locator('[data-character="traveller"]').evaluate(label => {
          const world = label.closest('.td-walk');
          if (!world) throw new Error('The resident is outside the walk');
          const street = world.getBoundingClientRect();
          const projection = label.style.getPropertyValue('--character-x');
          try {
            label.style.setProperty('--character-x', '2cqi');
            const left = label.getBoundingClientRect().left - street.left;
            label.style.setProperty('--character-x', '98cqi');
            return [left, street.right - label.getBoundingClientRect().right];
          } finally {
            label.style.setProperty('--character-x', projection);
          }
        });
        assert.deepEqual(insets, [0, 0], `Resident button should fit at both edges of a ${width}px street`);
        if(process.env.TD_MAP_SHOTS) await walk.screenshot({path:join(process.env.TD_MAP_SHOTS,'walk-'+width+'.png')});
      }
      // Return to a file door while an earlier inspection is still outstanding.
      await openTools(page);
      await page.getByLabel('Repository path').fill('src/other.rs');
      await page.evaluate(() => { window.holdImpact = true; });
      await button('Inspect').click();
      await page.waitForFunction(() => !!window.finishRead);
      await tools.locator(':scope > summary').click();
      const before = await page.evaluate(()=>window.reads.filter(r=>r.operation==='impact').length);
      await button('Inspect file').click();
      await page.getByLabel('Repository path').waitFor();
      assert.equal(await page.getByLabel('Repository path').inputValue(), 'src/lib.rs');
      assert.equal(await page.evaluate(() => window.firstRead.aborted), true);
      await page.evaluate(() => window.finishRead());
      await button('Open inspected file').waitFor();
      await page.waitForFunction(n => window.reads.filter(r=>r.operation==='impact').length > n, before);
      const fileRead = await page.evaluate(()=>window.reads.filter(r=>r.operation==='impact').at(-1));
      assert.equal(fileRead?.input.path,'src/lib.rs');
      assert.equal(fileRead?.scope.threadId,'thread');
      await tools.locator(':scope > summary').click();
      await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Inspect file');
      await walk.getByRole('button',{name:/^Visit Scout · /}).first().waitFor();
      await button('Map overview').click();
      await walk.waitFor({ state: 'detached' });
      await page.setViewportSize({width:460,height:840});
    } else {
      assert.equal(reads.some(read => read.operation === 'checkout-map'), false);
    }
    await openTools(page);
    await page.getByLabel('Repository path').fill('src/lib.rs');
    await button('Inspect').click();
    const decision = page.getByLabel('Decision for this file');
    await decision.fill('Second decision');
    await button('Save decision').click();
    await page.getByText(/This decision is unavailable in the current history/).waitFor();
    assert.equal(await page.getByText('Keep this public', { exact: true }).count(), 0);
    assert.equal(await page.getByText('Second decision', { exact: true }).count(), 0);
    await decision.fill('Decision from prior checkout');
    await button('Save decision').click();
    await page.getByText(/Save status unknown/).waitFor();
    await button('Retry same save').click();
    await page.getByText(/Inspect again to check the current history/).waitFor();
    assert.equal(await page.getByText('Decision from prior checkout', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Open cited file' }).count(), 0);
    await button('Requests').click();
    const openRequest = page.getByRole('button', { name: 'Open request' });
    const change = (state: string) => page.evaluate(state => { window.state = state; window.refresh(); }, state);
    assert.match(await compaction.textContent() ?? '', /Provider unconfirmed/);
    const refreshRoster = (state: string) => page.evaluate(state => {
      window.rosterRevision = (window.rosterRevision ?? 1) + 1;
      window.state = state;
      window.refresh();
    }, state);
    await refreshRoster('unread');
    await compaction.waitFor({ state: 'detached' });
    await refreshRoster('ready');
    await compaction.filter({ hasText: 'codex' }).waitFor();
    for (const state of ['retrying', 'offline']) {
      await openRequest.waitFor();
      await change(state);
      await page.getByText('Showing stale observations').waitFor();
      assert.equal(await compaction.count(), 0);
      assert.equal(await openRequest.count(), 0);
      assert.ok(await page.getByText('Check the proposal').isVisible());
      await change('ready');
      await openRequest.waitFor();
      await compaction.waitFor();
      assert.equal(await page.getByText('Showing stale observations').count(), 0);
    }
    await change('denied');
    await page.getByText(/Project evidence is unavailable/).waitFor();
    assert.equal(await compaction.count(), 0);
    assert.equal(await page.getByText('Scout', { exact: true }).count(), 0);
    assert.equal(await page.getByText('Check the proposal').count(), 0);
    assert.equal(await openRequest.count(), 0);
    assert.equal(await page.getByText('Keep this public', { exact: true }).count(), 0);
    assert.deepEqual(errors, []);
  }, 60000);

describe.skipIf(!process.env.T3_ROOT)('Bramblewick replays recorded work from canonical T3 storage', () => {
  async function recordedWork(t: TestContext) {
    const projectId = 'bramblewick-replay';
    const threadId = 'pump-repair';
    const runId = 'pump-repair-run';
    const rootNodeId = 'pump-repair-turn';
    const childNodeId = 'pump-repair-delegate';
    const { run, infrastructure, createProject, threadCreated, Sink, readRoster, environmentId, workspaceRoot } =
      await currentFixtureHost(t, projectId);
    const scope = { projectId, threadId, environmentId };
    const at = (minute: number) => DateTime.makeUnsafe('2026-12-12T08:0' + minute + ':00Z');
    const event = (type: string, payload: { id: string; [field: string]: unknown }, occurredAt: DateTime.Utc) => ({
      type, payload, occurredAt, threadId, id: type + ':' + payload.id,
    });
    const node = (id: string, parentNodeId: string | null, kind: string, status: string, finishedAt: DateTime.Utc) => event('node.updated', {
      id, threadId, runId, rootNodeId, parentNodeId, kind, status, countsForRun: true,
      providerThreadId: null, providerTurnId: null, nativeItemRef: null, runtimeRequestId: null,
      checkpointScopeId: null, startedAt: at(0), completedAt: finishedAt,
    }, finishedAt);
    const commandInput = "/bin/zsh -lc 'cargo test bramblewick_fixture_pump_pressure'";
    const commandOutput = 'fixture-only: pump pressure exceeded the limit';
    const commandTitle = 'fixture-only detail: pump check';
    const patchBody = 'fixture-only patch text';
    const records = [
      { id: 'pressure-edit', minute: 1, owner: rootNodeId, status: 'completed', type: 'file_change',
        fileName: 'src/pump.rs', changes: [{ operation: 'update', path: 'src/pump.rs' }], diffStr: patchBody },
      { id: 'read-worktree', minute: 2, owner: rootNodeId, status: 'completed', type: 'command_execution',
        input: 'git status --short # bramblewick-fixture', output: 'fixture-only: dirty pump', exitCode: 0 },
      { id: 'pressure-test', minute: 3, owner: childNodeId, status: 'failed', type: 'command_execution',
        input: commandInput, output: commandOutput, exitCode: 101, title: commandTitle },
      { id: 'failed-valve-edit', minute: 3, owner: childNodeId, status: 'failed', type: 'file_change',
        fileName: 'src/valve.rs', changes: [{ operation: 'update', path: 'src/valve.rs' }] },
      { id: 'correct-pressure', minute: 4, owner: childNodeId, status: 'completed', type: 'file_change',
        fileName: 'src/pump.rs', changes: [{ operation: 'update', path: 'src/pump.rs' }] },
    ];
    const seed = Effect.gen(function* () {
      const sink = yield* Sink.EventSinkV2;
      yield* createProject;
      yield* sink.write({ events: [
        threadCreated(scope, { title: 'Pump repair' }),
        event('run.created', {
          id: runId, threadId, ordinal: 1, providerInstanceId: 'codex',
          modelSelection: { instanceId: 'codex', model: 'default' },
          providerThreadId: null, userMessageId: 'pump-repair-request', rootNodeId,
          activeAttemptId: null, status: 'completed', requestedAt: at(0), startedAt: at(0),
          completedAt: at(5), checkpointId: null, contextHandoffId: null,
        }, at(5)),
        node(rootNodeId, null, 'root_turn', 'completed', at(5)),
        node(childNodeId, rootNodeId, 'subagent', 'completed', at(4)),
        event('subagent.updated', {
          id: childNodeId, threadId, runId, parentNodeId: rootNodeId, origin: 'provider_native',
          createdBy: 'agent', driver: 'codex', providerInstanceId: 'codex', providerThreadId: null,
          childThreadId: null, nativeTaskRef: null, prompt: 'Check the pressure limits.', title: 'Millwright',
          model: null, status: 'completed', result: null, startedAt: at(2), completedAt: at(4), updatedAt: at(4),
        }, at(4)),
        ...records.flatMap(({ minute, owner, ...item }, ordinal) => {
          const completedAt = at(minute);
          const nodeId = 'tool:' + item.id;
          return [
            node(nodeId, owner, 'tool_call', item.status, completedAt),
            event('turn-item.updated', {
              threadId, runId, nodeId, providerThreadId: null, providerTurnId: null,
              nativeItemRef: null, parentItemId: null, ordinal, title: null,
              startedAt: at(minute - 1), completedAt, updatedAt: completedAt, ...item,
            }, completedAt),
          ];
        }),
      ] });
    });
    await run(seed, infrastructure);
    const { outcome, first } = await run(Effect.gen(function* () {
      const end = performance.now() + 10000;
      let response = yield* readRoster();
      while (['busy', 'saved'].includes(response.outcome.status) && performance.now() < end) {
        yield* Effect.sleep('35 millis');
        response = yield* readRoster();
      }
      return response;
    }));
    assert.equal(outcome.status, 'complete');
    assert.equal(outcome.truncated, false);
    assert.equal(first.value.next, null);
    assert.equal(first.value.threads.length, 1);
    const worktreeRead = records[1];
    assert.ok(worktreeRead?.input && worktreeRead.output);
    const privateText = [commandInput, 'bramblewick_fixture_pump_pressure', commandOutput, commandTitle, patchBody,
      workspaceRoot, worktreeRead.input, worktreeRead.output];

    return { first, scope, at, privateText };
  }

  test('the emitted worker preserves attribution and terminal outcomes', async t => {
    const { first, at, privateText } = await recordedWork(t);
    const [thread] = first.value.threads;
    assert.ok(thread);
    const { actors, operations }: { actors: ReplayActor[]; operations: unknown[] } = thread;
    const root = actors.find(actor => actor.name === 'Pump repair');
    const child = actors.find(actor => actor.name === 'Millwright');
    assert.ok(root && child);
    assert.equal(child.parentId, root.id);
    assert.deepEqual(operations, []);
    assert.deepEqual(root.files.map(({ at, path, status, checkoutId }) => ({ at, path, status, checkoutId })), [
      { at: DateTime.formatIso(at(1)), path: 'src/pump.rs', status: 'completed', checkoutId: root.checkout.id },
    ]);
    assert.deepEqual(child.files.map(({ at, path, status, checkoutId }) => ({ at, path, status, checkoutId })), [
      { at: DateTime.formatIso(at(3)), path: 'src/valve.rs', status: 'failed', checkoutId: null },
      { at: DateTime.formatIso(at(4)), path: 'src/pump.rs', status: 'completed', checkoutId: null },
    ]);
    for (const hidden of privateText) assert.ok(!JSON.stringify(first).includes(hidden), 'Private fixture detail leaked');
    for (const [actor, expected] of [
      [root, { at: DateTime.formatIso(at(2)), kind: 'command', status: 'completed', checkoutId: root.checkout.id, exitCode: 0 }],
      [child, { at: DateTime.formatIso(at(3)), kind: 'test', status: 'failed', checkoutId: null, exitCode: 101 }],
    ] as const) {
      assert.equal(actor.tools?.length, 1, actor.name + ' should own one finished tool');
      const [finished] = actor.tools ?? [];
      assert.ok(finished);
      const { id, ...tool } = finished;
      assert.ok(id);
      assert.deepEqual(tool, expected);
    }
    assert.notEqual(root.tools?.[0]?.id, child.tools?.[0]?.id);
  }, 60000);

  test('the emitted Chromium panel can play, pause, seek and return to live', async t => {
    const { first, scope, at, privateText } = await recordedWork(t);
    const { page, errors } = await openWorkspace(t);
    await page.clock.install();
    await page.evaluate(async ({ scope, roster }) => {
      const { revision } = roster.value;
      await window.mount({
        commandAvailability: () => ({ available: false }),
        async invoke(identity, operation, input) {
          if (operation.localId !== 'squad') return { ok: false, code: 'unavailable', retryable: false };
          if (input.cursor) {
            await new Promise<void>(resolve => { window.finishPage = resolve; });
            return { ok: true, value: { ...roster.value, revision: revision + 1 } };
          }
          if (input.knownRevision === revision && window.splitNext) {
            const next = { revision: revision + 1, afterKey: 'lead' };
            return { ok: true, value: { revision: revision + 1, state: 'ready', next, threads: [] } };
          }
          return input.knownRevision === undefined ? roster
            : { ok: true, value: { revision: input.knownRevision, state: 'unchanged', next: null, threads: [] } };
        },
      }, { scope, actions: { openResource() { throw new Error('Unexpected resource open'); } } });
    }, { scope, roster: first });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const playback = page.locator('.td-town-playback');
    const moment = (minute: number) => playback.locator('time[datetime="' + DateTime.formatIso(at(minute)) + '"]');
    await button('Replay').click();
    await moment(1).waitFor();
    await playback.getByRole('listitem').filter({ hasText: /Pump repair.*completed.*src\/pump\.rs/ }).waitFor();

    await button('Play').click();
    await moment(2).waitFor();
    await button('Pause').click();
    await playback.getByRole('listitem').filter({ hasText: /Pump repair.*command.*completed/i }).waitFor();
    await page.evaluate(() => { window.splitNext = true; });
    await page.clock.fastForward(6000);
    const refreshing = page.getByText('Refreshing project evidence…');
    await refreshing.waitFor();
    assert.ok(await moment(2).isVisible());
    await page.evaluate(() => window.finishPage());
    await refreshing.waitFor({ state: 'hidden' });
    assert.ok(await moment(2).isVisible());

    await button('Play').click();
    await moment(3).waitFor();
    assert.equal(await playback.getByRole('listitem').count(), 2);
    await playback.getByRole('listitem').filter({ hasText: /Millwright.*test.*failed.*101/i }).waitFor();
    await playback.getByRole('listitem').filter({ hasText: /Millwright.*failed.*src\/valve\.rs/ }).waitFor();
    const visibleText = await page.locator('body').innerText();
    for (const hidden of privateText) assert.ok(!visibleText.includes(hidden), 'Private fixture detail is visible');
    await moment(4).waitFor();
    assert.match(await playback.getByRole('listitem').innerText(), /Millwright.*completed[\s\S]*src\/pump\.rs/);
    assert.doesNotMatch(await playback.innerText(), /test command|exit code|tests?\s+(?:passed|succeeded)|(?:passed|succeeded)\s+tests?/i);
    const slider = playback.getByRole('slider');
    await slider.press('Home');
    await moment(1).waitFor();
    await button('Next observation').click();
    await moment(2).waitFor();
    await button('Previous observation').click();
    await moment(1).waitFor();
    await button('Back to live').click();
    await button('Watch').waitFor();
    assert.equal(await playback.getByRole('slider').count(), 0);
    assert.deepEqual(errors, []);
  }, 60000);
});

test.skipIf(!process.env.T3_ROOT)('the emitted summary panel requests consent, retries one change and hides withdrawn evidence', async t => {
    const { page, errors } = await openWorkspace(t);
    await page.evaluate(async () => {
      const scope = { environmentId: 'env', projectId: 'project', threadId: 'conversation' };
      const listeners = new Set<() => void>();
      window.saves = [];
      window.providerReads = 0;
      window.sources = [];
      window.invalidate = () => listeners.forEach(fn => fn());
      window.summary = { state: 'disabled' };
      await window.mount({
        commandAvailability: () => ({ available: true }),
        async command(identity, domain, command, input: SummaryInput, { commandId, scope }) {
          window.saves.push({ domain, command: command.localId, commandId, input, scope });
          if (window.saves.length === 1) return { ok: false, uncertain: true, code: 'deadline', commandId };
          window.summary = input.enabled ? { state: 'empty', modelSelection: input.modelSelection,
            includeTools: input.includeTools ?? false, multiStep: input.multiStep ?? false } : { state: 'disabled' };
          return { ok: true, commandId, value: input };
        },
        async invoke(identity, operation, input, options) {
          switch (operation.localId) {
            case 'squad': return { ok: true, value: { revision: 1, state: 'ready', threads: [], next: null } };
            case 'generation-models':
              if (++window.providerReads === 1) throw new Error('offline');
              return { ok: true, value: [{ instanceId: 'fixture', model: 'simulated' }] };
            case 'thread-summary': return { ok: true, value: window.summary };
            case 'thread-summary-source':
              window.sources.push({ scope: options.scope, input });
              return { ok: true, value: window.withdrawn ? { state: 'stale' } : { state: 'ready', text: 'Original message' } };
            default: return { ok: false, code: 'unavailable' };
          }
        },
      }, { scope, actions: {}, activity: { subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } } });
    });
    await openTools(page);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const toggle = page.getByText('Thread summary', { exact: true });
    await toggle.click();
    await page.getByText(/provider may charge for each request/).waitFor();
    const includeTools = page.getByLabel('Include public tool results and code changes');
    assert.equal(await includeTools.isChecked(), false);
    assert.deepEqual(await page.evaluate(() => window.saves), []);
    await page.getByText(/Subscription limits or API charges/).waitFor();
    await button('Refresh providers').waitFor();
    assert.equal(await page.getByLabel('Run with').inputValue(), 'provider');
    await button('Enable summaries').click();
    assert.deepEqual(await page.evaluate(() => window.saves), [], 'offline discovery cannot enable a generator');
    await button('Refresh providers').click();
    await page.getByLabel('Provider instance').selectOption('fixture');
    await page.getByLabel('Model', { exact: true }).selectOption('simulated');
    await button('Enable summaries').click();
    await button('Retry the same change').click();
    await page.getByText(/No summary yet/).waitFor();
    const saves = await page.evaluate(() => window.saves);
    assert.equal(saves.length, 2);
    assert.deepEqual(saves[0], saves[1]);
    assert.equal(saves[0]?.domain, 'summary');
    assert.equal(saves[0]?.command, 'configure');
    assert.ok(saves[0]?.commandId);
    assert.deepEqual(saves[0]?.input,
      { enabled: true, multiStep: true, modelSelection: { instanceId: 'fixture', model: 'simulated', source: 'provider' } });
    await page.getByText(/Larger runs may use up to fifteen sequential model requests/).waitFor();
    await page.evaluate(() => {
      window.summary = { state: 'ready', includeTools: false, multiStep: true, summary: {
        ordinal: 1, revision: 'a'.repeat(64), modelSelection: window.saves[0]?.input?.modelSelection,
        coverage: { omittedMessages: 2, clippedMessages: 0, excludedMessages: 0, otherItems: 0 },
        statements: [{ text: 'Persist the decision.', sourceKeys: ['b'.repeat(64)] }],
        sources: [{ key: 'b'.repeat(64), role: 'user', ordinal: 2 }],
      } };
    });
    await button('Refresh summary').click();
    await page.getByText('Summary coverage is partial. 2 eligible messages omitted.', { exact: true }).waitFor();
    const citation = button('User message · item 2');
    await citation.click();
    await page.getByText('Original message').waitFor();
    assert.deepEqual(await page.evaluate(() => window.sources), [{
      scope: { environmentId: 'env', projectId: 'project', threadId: 'conversation' },
      input: { key: 'b'.repeat(64), revision: 'a'.repeat(64) },
    }]);
    await page.evaluate(() => window.invalidate());
    await page.getByText('Original message').waitFor({ state: 'detached' });
    await citation.waitFor({ state: 'detached' });
    await page.evaluate(() => { window.withdrawn = true; });
    await button('Refresh summary').click();
    await citation.click();
    await page.getByText(/Summary unavailable/).waitFor();
    assert.equal(await page.getByText('Persist the decision.').count(), 0);
    await button('Disable summaries').click();
    await button('Enable summaries').waitFor();
    assert.deepEqual(await page.evaluate(() => window.saves.at(-1)?.input), { enabled: false });
    await page.getByLabel('Run with').selectOption('generator');
    await page.getByLabel('Generator instance ID').fill('fixture');
    await page.getByLabel('Model name').fill('simulated');
    await includeTools.check();
    await button('Enable summaries').click();
    await page.getByText(/Automatic summaries use HTTP generator/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.saves.at(-1)?.input),
      { enabled: true, multiStep: true, includeTools: true, modelSelection: { instanceId: 'fixture', model: 'simulated' } });
    await page.getByText(/Summary evidence includes public tool results and code changes/).waitFor();
    await toggle.click();
    await button('Enable summaries').waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  }, 60000);

for (const [layout, width, locale, clock] of [['desktop', 1280, 'en-GB', '14:32'], ['phone', 390, 'en-US', '2:32 PM']] as const) {
  test.skipIf(!process.env.T3_ROOT)('the emitted summary panel explains each pause and continues the named turn on ' + layout, async t => {
      const { page, errors } = await openWorkspace(t, locale);
      await page.setViewportSize({ width, height: 900 });
      const today = await page.evaluate(async () => {
        window.commands = [];
        await window.mount({
          commandAvailability: () => ({ available: true }),
          async command(identity, domain, command, input: ResumeInput & { target: { runId?: string } }, { commandId }) {
            window.commands.push({ domain, command: command.localId, commandId, input });
            if (window.commands.length === 1) return { ok: false, uncertain: true, code: 'deadline', commandId };
            if (input.action === 'stop') return { ok: false, code: 'conflict', commandId };
            if (input.action === 'dismiss') {
              if (!window.summary?.modelSelection) throw new Error('No summary to dismiss');
              window.summary = { state: 'empty', modelSelection: window.summary.modelSelection };
              return { ok: true, commandId, value: { state: 'dismissed', runId: input.target.runId } };
            }
            if (!window.summary) throw new Error('No summary to resume');
            window.summary = { ...window.summary, paused: { ...window.summary.paused, resuming: true } };
            return { ok: true, commandId, value: { state: 'queued' } };
          },
          async invoke(identity, operation, input) {
            if (operation.localId === 'squad') return { ok: true, value: { revision: 1, state: 'ready', threads: [], next: null } };
            if (operation.localId === 'thread-summary') return { ok: true, value: window.summary ?? { state: 'disabled' } };
            if (operation.localId === 'thread-summary-history' && input.step === 0) {
              window.stepInput = input;
              return { ok: true, value: { state: 'saved-step', step: { index: 0, statements: [{ text: 'Verified finished step.', sourceKeys: ['b'.repeat(64)] }] } } };
            }
            return { ok: false, code: 'unavailable' };
          },
        }, { scope: { environmentId: 'env', projectId: 'project', threadId: 'conversation' }, actions: {}, activity: { subscribe: () => () => {} } });
        const now = new Date();
        now.setHours(14, 32, 0, 0);
        return now.toISOString();
      });
      await openTools(page);
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      await page.getByText('Thread summary', { exact: true }).click();
      const panel = page.locator('details.td-impact', { has: page.getByText('Thread summary', { exact: true }) });
      const id = (n: number) => 'b31a864c-7bca-48f8-b8c7-' + String(n).padStart(12, '0');
      const target = (ordinal: number, step = 0) => ({ runId: id(ordinal), ordinal, completedAt: today, stamp: 'b'.repeat(64), revision: 'c'.repeat(64), step });
      const dismissal = (ordinal: number, saved = 0, extra: { confirm?: boolean; completedAt?: string; checkout?: string } = {}) => ({ runId: id(ordinal), ordinal, completedAt: today, saved,
        confirm: saved > 0, revision: 'c'.repeat(64), collection: 10, ...extra });
      const continuation = { key: 'a'.repeat(64) };
      const modelSelection = { instanceId: 'work-account', model: 'example-reasoning-model-2026-12-01', source: 'provider' };
      const empty = { state: 'empty', multiStep: true, modelSelection, continuation };
      const saved = { state: 'ready', multiStep: true, continuation, completedAt: '2025-12-12T00:02:00.000Z', summary: {
        runId: id(1), ordinal: 1, revision: 'a'.repeat(64), modelSelection,
        coverage: { omittedMessages: 0, clippedMessages: 0, excludedMessages: 0, otherItems: 0 },
        statements: [{ text: 'Persist the decision.', sourceKeys: ['b'.repeat(64)] }],
        sources: [{ key: 'b'.repeat(64), role: 'user', ordinal: 2 }],
      } };
      const capture = async (name: string) => {
        const text = (await panel.innerText()).replace(/\s+/g, ' ');
        assert.doesNotMatch(text, /b31a864c|run ID|Other summaries are unchanged|Some runs in this thread/);
        assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth && node.clientWidth <= innerWidth), 'the summary fits the viewport');
        if (process.env.TD_PAUSE_SHOTS) {
          const path = process.env.TD_PAUSE_SHOTS + '/' + layout + '-' + name;
          const drawer = page.locator('.td-world-tools-content');
          await panel.evaluate(node => node.scrollIntoView({ block: 'start' }));
          await drawer.screenshot({ path: path + '.png' });
          const overflows = await panel.evaluate(node => {
            if (!node.parentElement) throw new Error('The summary panel has no parent');
            return node.clientHeight > node.parentElement.clientHeight;
          });
          if (overflows) {
            await panel.evaluate(node => node.scrollIntoView({ block: 'end' }));
            await drawer.screenshot({ path: path + '-bottom.png' });
          }
        }
        return text;
      };
      const show = async (name: string, value: Summary) => {
        await page.evaluate(value => { window.summary = value; }, value);
        await button('Refresh summary').click();
        await page.getByText('Checking this thread…').waitFor({ state: 'detached' });
        assert.deepEqual(errors, [], name);
        return capture(name);
      };
      const waiting = { resuming: false, runs: 1, savedSteps: 0, dropped: 0, nextCalls: 16, reason: 'waiting' };
      const waitingTurn = { ...empty, next: target(7), paused: waiting, dismissible: [dismissal(7)] };
      const more = { ...waiting, runs: 2, savedSteps: 2, nextCalls: 3 };
      const paid = dismissal(7, 2);
      const free = dismissal(2);
      const next = target(7, 2);
      const resume = button(`Continue turn 7 · ${clock}`);
      const advice = /disable summaries and then enable/;
      for (const [reason, cause] of [
        ['background-off', 'model use is off for TraceDecay or paused for all plugins. T3 did not send the request. To allow it, open T3 Settings → Labs → Zack → Plugin model use.'],
        ['daily-limit', 'TraceDecay reached its daily model call limit. T3 did not send the request. The count resets at midnight on the T3 server.'],
        ['not-started', 'T3 did not start the next request. TraceDecay has no record of sending it.'],
        ['thread-changed', 'this thread changed while T3 was starting the next request. T3 did not send it.'],
        ['model-unavailable', 'T3 could not use the selected model for the next step.'],
        ['stalled', 'A summary made no progress, and T3 recorded no reason.'],
        ['waiting', `Continue turn 7 · ${clock}`],
      ] as const) {
        const text = await show(reason, { ...waitingTurn, paused: { ...waiting, reason } });
        assert.ok(text.includes(cause), text);
        assert.match(text, /a run that completes or fails and leaves this thread quiet starts at most two summaries, newest first\. Stopping a run starts none\. Other runs wait until you continue them or another run completes\./i);
        assert.match(text, /This can use up to 15 model calls\. T3 can count an unsent request toward the daily limit\./);
        assert.doesNotMatch(text, /No summary yet|16 model calls|fifteen|more summaries/);
        assert.doesNotMatch(text, advice);
        assert.equal(await resume.count(), 1);
      }
      const kept = await show('daily-limit-with-saved-summary', { ...saved, next, dismissible: [free, paid],
        paused: { ...more, reason: 'daily-limit', runs: 8, savedSteps: 5, dropped: 2, nextCalls: 2 } });
      assert.ok(kept.includes(`Continue turn 7 · ${clock} This can use up to 1 model call.`), kept);
      assert.match(kept, /7 more summaries are waiting\./);
      assert.match(kept, /5 finished steps are saved and won’t be requested again\. 2 older runs were left out because at most 8 can wait\./);
      assert.match(kept, /Summary for turn 1 · .*2025.*Persist the decision\./);
      const newer = await show('background-off-after-unavailable', { ...waitingTurn, paused: { ...waiting, reason: 'background-off' },
        generationIssue: 'generator-unavailable', latestCompletedAt: today, latestRun: { runId: id(9), ordinal: 9, status: 'generation-failed' } });
      assert.ok(newer.includes(`Turn 9 · ${clock} has no summary`), newer);
      assert.doesNotMatch(newer, advice);
      await resume.click();
      await button('Retry the same change').waitFor();
      await capture('unconfirmed');
      await button('Retry the same change').click();
      await page.getByText(/T3 is working on one summary/).waitFor();
      assert.equal(await resume.isDisabled(), true);
      await page.getByText('Available when the current summary ends.').waitFor();
      await capture('resuming');
      const commands = await page.evaluate(() => window.commands);
      assert.equal(commands.length, 2);
      assert.deepEqual(commands[0], commands[1]);
      assert.deepEqual({ ...commands[0], commandId: '' }, { domain: 'summary', command: 'resume', commandId: '', input: { continuation, target: target(7), action: 'continue' } });
      const lastInput = () => page.evaluate(() => window.commands.at(-1)?.input);
      const commandCount = () => page.evaluate(() => window.commands.length);
      const held = { ...empty, next, paused: more, suspended: { runId: id(7), revision: 3, held: true }, dismissible: [free, paid] };
      const label = await show('held', held);
      assert.ok(label.includes(`Stopped the summary of turn 7 · ${clock}`), label);
      assert.match(label, /1 more summary is waiting/);
      assert.match(label, /Summaries use T3 provider/);
      assert.doesNotMatch(label, /quiet starts at most two|Automatic summaries use/);
      assert.equal(await button('Resume automatic summaries').count(), 0);
      await resume.click();
      await page.getByText(/T3 is working on one summary/).waitFor();
      assert.deepEqual(await lastInput(), { continuation, target: next, action: 'continue' });
      const zero = await show('publish-saved-answer', { ...waitingTurn, paused: { ...waiting, reason: 'stalled', savedSteps: 1, nextCalls: 0 } });
      assert.match(zero, /No model calls are needed/);
      assert.doesNotMatch(zero, /up to \d+ model calls/);
      const busy = await show('thread-busy', { ...saved, next, paused: { ...more, reason: 'thread-busy' }, dismissible: [free, paid] });
      assert.match(busy, /Summaries wait while this thread is working\./);
      assert.match(busy, /Available when the current run ends\./);
      assert.equal(await resume.isDisabled(), true);
      const working = await show('resuming-two-more', { ...saved, next, current: target(8), paused: { ...more, resuming: true } });
      assert.match(working, new RegExp(`T3 is working on turn 8 · ${clock}.*1 more summary is waiting`));
      assert.equal(await resume.isDisabled(), true);
      const last = await show('resuming-last', { ...saved, current: target(8), paused: { ...waiting, resuming: true, runs: 0 } });
      assert.doesNotMatch(last, /waiting|Continue turn/);
      await button('Stop summary').click();
      await page.getByText('This summary changed. Refresh before continuing.').waitFor();
      assert.deepEqual(await lastInput(), { continuation, target: target(8), action: 'stop' });
      await capture('stale-view');
      const checkout = 'branch feature/saved-summary-continuation in worktree /workspaces/development/linked-project-checkouts/summary-continuation';
      const beforeRead = await commandCount();
      const moved = await show('switched-checkout', { ...waitingTurn, next, paused: { ...waiting, reason: 'checkout-changed', checkout, savedSteps: 2 },
        dismissible: [{ ...paid, checkout }] });
      assert.ok(moved.includes(`Turn 7 · ${clock} belongs to ${checkout}. Switch back to continue.`), moved);
      assert.doesNotMatch(moved, /This summary changed|can't be found/);
      assert.equal(await resume.isDisabled(), true);
      await button('Read step 1').click();
      await page.getByText('Verified finished step.', { exact: true }).waitFor();
      assert.deepEqual(await page.evaluate(() => window.stepInput), { runId: id(7), step: 0 });
      assert.equal(await commandCount(), beforeRead);
      await capture('read-step');
      const fallback = 'the original branch or worktree';
      const older = await show('unknown-checkout', { ...waitingTurn, next: { ...target(7), completedAt: 'invalid' },
        paused: { ...waiting, reason: 'checkout-changed', checkout: fallback },
        dismissible: [dismissal(7, 0, { completedAt: 'invalid', checkout: fallback })] });
      assert.match(older, /Turn 7 belongs to the original branch or worktree\. Switch back to continue/);
      assert.equal(await panel.locator('code', { hasText: fallback }).count(), 0);
      const drained = await show('drained', { ...empty, paused: { ...waiting, runs: 0, dropped: 2 }, omittedSteps: 3, unlisted: 1 });
      assert.match(drained, /2 older runs were left out/);
      assert.match(drained, /1 older stopped run is no longer listed/);
      assert.match(drained, /left out include 3 finished steps/);

      const again = /Starting again sends the whole run to your model\. Your provider may charge for each call, and finished steps are not reused\./;
      const lost = /T3 won’t request a missing step again on its own\. If you request it again, the rest of the summary continues\./;
      const stoppedRuns: [reason: string, steps: number, cause: string, footer?: RegExp][] = [
        ['text-changed', 3, ' after 3 finished steps. The changed source text no longer fits the saved request size.', again],
        ['records-unreadable', 0, '. TraceDecay could not read its saved records.', again],
        ['restart-failed', 0, '. It did not finish after you started it again. The provider may have charged for requests T3 sent.', again],
        ['sources-changed', 2, ' after 2 finished steps. The sources changed before the summary could be saved.', again],
        ['answer-lost', 3, ' after 3 finished steps. The next step has no saved answer. You may already have been charged for it. Requesting it again may cost you a second time. Your finished steps are kept.', lost],
        ['answer-unusable', 1, ' after 1 finished step. The model answered the next step, but the answer could not be used. You may have been charged. Requesting it again may cost you a second time.', lost],
        ['no-verified-exchange', 0, '. No verified exchange was available for this run.'],
        ['sources-missing', 1, ' after 1 finished step. T3 could not return the source run. Its saved steps are kept.'],
        ['evidence-limit', 0, '. This run exceeded the evidence read limit.'],
        ['prompt-limit', 0, '. The run did not fit the summary size limits, so T3 sent no request for it.'],
        ['interrupted', 1, ' after 1 finished step. TraceDecay has no answer for its request.', again],
        ['no-publication', 1, ' after 1 finished step. It produced no usable summary.', again],
        ['generator-unavailable', 1, ' after 1 finished step. T3 could not use the selected model.', again],
      ];
      for (const [reason, steps, cause, footer] of stoppedRuns) {
        const choice = target(7, steps);
        const text = await show('stopped-' + reason, { ...saved, stopped: [{ runId: id(7), saved: steps, reason, calls: footer === lost ? 3 : 16 }],
          choices: [choice], dismissible: [dismissal(7, steps, { confirm: true })],
          latestRun: { runId: id(7), ordinal: 7, status: 'generation-failed' }, ...(reason === 'answer-lost' && { generationIssue: 'interrupted' }) });
        assert.ok(text.includes(`Turn 7 · ${clock} stopped` + cause), text);
        assert.doesNotMatch(text, /has no summary|no confirmed outcome for the latest|16 model calls/);
        assert.match(text, /Persist the decision\./);
        if (footer) assert.match(text, footer); else assert.doesNotMatch(text, /Starting again|Start again for turn|missing step/);
        assert.equal(text.includes('T3 can count an unsent request toward the daily limit.'), !!footer);
        if (footer === lost) assert.equal(text.match(/may cost you a second time/g)?.length, 1);
        if (!footer) continue;
        const action = footer === lost ? 'resend' : 'restart';
        const name = action === 'resend' ? `Request the missing step again for turn 7 · ${clock} (up to 2 model calls)` : `Start again for turn 7 · ${clock} (up to 15 model calls)`;
        assert.equal(await button(name).count(), 1);
        if (reason !== 'text-changed' && reason !== 'answer-lost') continue;
        const before = await commandCount();
        await button(name).click();
        await page.getByText(/T3 is working on one summary/).waitFor();
        assert.deepEqual(await lastInput(), { continuation, action, target: choice });
        assert.equal(await commandCount(), before + 1, 'one click sends one command');
      }
      const stopped = [{ runId: id(7), saved: 2, reason: 'answer-lost', calls: 2 }];
      const away = await show('stopped-on-another-branch', { ...empty, stopped, choices: [next],
        dismissible: [{ ...paid, checkout: 'branch feature/saved-summary' }] });
      assert.equal(away.match(/belongs to branch feature\/saved-summary/g)?.length, 1);
      assert.match(away, /may already have been charged.*may cost you a second time/);
      assert.doesNotMatch(away, /is waiting|can't be found|Request the missing step again/);
      assert.equal(await button('Read step 1').count(), 1);
      assert.equal(await button(`Dismiss turn 7 · ${clock}`).count(), 1);
      const restart = await show('restart-on-another-branch', { ...empty, choices: [next],
        stopped: [{ ...stopped[0], reason: 'sources-changed' }], dismissible: [{ ...paid, checkout: 'branch main' }] });
      assert.match(restart, /belongs to branch main\. Switch back to start again/);
      assert.doesNotMatch(restart, /Start again for turn|Switch back to continue/);
      const many = await show('stopped-more-than-listed', { ...saved, unlisted: 2, stopped, dismissible: [paid], choices: [next] });
      assert.match(many, /2 older stopped runs are no longer listed because at most 8 are shown\./);
      await show('stopped-while-resuming', { ...empty, paused: { ...waiting, runs: 0, resuming: true }, current: target(9),
        stopped: [...stopped, { runId: id(8), saved: 0, reason: 'records-unreadable', calls: 16 }], dismissible: [paid, dismissal(8)] });
      assert.equal(await page.getByRole('button', { name: /Start again for turn|Request the missing step/ }).count(), 0);
      const dismiss = button(`Dismiss turn 7 · ${clock}`);
      for (const [name, view] of [['paid', held], ['unclear', { ...empty, suspended: held.suspended, stopped, dismissible: [paid], choices: [next] }]] as const) {
        await show(name, view);
        const before = await commandCount();
        await dismiss.click();
        await page.getByText(/2 finished steps will no longer be available/).waitFor();
        assert.equal(await button('Keep summary').evaluate(node => document.activeElement === node), true);
        await capture('confirm-' + name);
        await button('Keep summary').click();
        assert.equal(await commandCount(), before);
      }
      await dismiss.click();
      await button('Dismiss summary').click();
      await page.getByText(`Dismissed the summary of turn 7 · ${clock}`).waitFor();
      assert.deepEqual(await lastInput(), { continuation, target: paid, action: 'dismiss', confirmed: true });
      await capture('dismissed');
      await show('unpaid', { ...waitingTurn, next: target(2), paused: { ...waiting, reason: 'not-started' }, dismissible: [free] });
      await button(`Dismiss turn 2 · ${clock}`).click();
      await page.getByText(/Dismissed the summary of turn 2/).waitFor();
      assert.deepEqual(await lastInput(), { continuation, target: free, action: 'dismiss', confirmed: false });
      await show('resume', { ...empty, suspended: { revision: 5, held: false } });
      await button('Resume automatic summaries').click();
      assert.deepEqual(await lastInput(), { continuation, action: 'automatic', target: { revision: 5 } });
      const large = await show('omitted-tool-results', { ...saved, includeTools: true, summary: { ...saved.summary,
        coverage: { omittedMessages: 12, clippedMessages: 0, excludedMessages: 0, otherItems: 0 } } });
      assert.match(large, /12 eligible messages and tool results omitted/);
      const skipped = await show('too-large', { ...empty, latestCompletedAt: today, latestRun: { runId: id(3), ordinal: 3, status: 'skipped', reason: 'prompt-limit' } });
      assert.match(skipped, /The run did not fit the summary size limits, so T3 sent no request for it\./);
      assert.match(await show('unavailable-unpaused', { ...empty, generationIssue: 'generator-unavailable', latestCompletedAt: today,
        latestRun: { runId: id(2), ordinal: 2, status: 'generation-failed' } }), advice);
      assert.deepEqual(errors, []);
    }, 60000);
}
