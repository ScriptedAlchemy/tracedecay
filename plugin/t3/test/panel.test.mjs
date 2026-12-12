import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { featureClientShareKeys } from '@t3tools/plugin-api/feature-sharing';

async function browserHost(t, web, require) {
  const { createRsbuild } = await import(pathToFileURL(require.resolve('@rsbuild/core')));
  const root = await mkdtemp(join(tmpdir(), 'td-web-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await symlink(join(web, 'node_modules'), join(root, 'node_modules'), 'dir');
  const entry = join(root, 'host.mjs');
  await writeFile(entry, `
    import { createInstance } from '@module-federation/runtime';
    import { makeFeatureHostShares } from '@t3tools/plugin-api/feature-sharing';
    import { loadHostRemote } from ${JSON.stringify(join(web, 'src/federation/host.ts'))};
    import { FeatureClientProvider } from '@t3tools/plugin-api/feature-client';
    import { createElement } from 'react';
    import { createRoot } from 'react-dom/client';
    ${featureClientShareKeys.map((key, index) => `import * as m${index} from "${key}";`).join('\n')}
    createInstance({ name: 't3_web_host', remotes: [], shareStrategy: 'loaded-first',
      shared: makeFeatureHostShares({${featureClientShareKeys.map((key, index) => `"${key}":m${index}`).join(',')}}) });
    window.mount = async (client, props) => {
      const { uiPlugin } = await loadHostRemote({ entry: '/remote/mf-manifest.json', expose: './ui' });
      const { Component } = uiPlugin.contributions.find(item => item.kind === 'workspace.panel');
      const root = createRoot(document.getElementById('root'));
      root.render(createElement(FeatureClientProvider, { client }, createElement(Component, props)));
    };
  `);
  const builder = await createRsbuild({
    cwd: root,
    rsbuildConfig: { source: { entry: { host: entry } }, output: { assetPrefix: '/' } },
  });
  await builder.build();
  return join(root, 'dist');
}

test('emitted workspace panel retries an uncertain decision with its original command and loses stale access',
  { skip: !process.env.T3_ROOT, timeout: 60000 }, async t => {
    const web = resolve(process.env.T3_ROOT, 'apps/web');
    const require = createRequire(join(web, 'package.json'));
    const { chromium } = require('playwright');
    const host = await browserHost(t, web, require);
    const remote = resolve(import.meta.dirname, '../dist/web');
    const browser = await chromium.launch({
      headless: true,
      args: process.platform === 'darwin' ? ['--enable-gpu', '--use-angle=metal'] : ['--enable-unsafe-swiftshader'],
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 460, height: 840 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(8000);
    const origin = 'http://127.0.0.1:41273';
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      const isRemote = url.pathname.startsWith('/remote/');
      const root = isRemote ? remote : host;
      const path = resolve(root, url.pathname.slice(isRemote ? 8 : 1));
      return path.startsWith(root + sep) ? route.fulfill({ path }) : route.abort();
    });
    await page.goto(origin + '/host.html');
    await page.evaluate(async () => {
      const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
      window.saves = [];
      window.opened = [];
      window.reads = [];
      window.state = 'ready';
      await window.mount({
        commandAvailability: () => ({ available: true }),
        async command(identity, domain, command, input, options) {
          const { scope, commandId } = options;
          window.saves.push({ domain, command: command.localId, input, scope, commandId });
          if (window.saves.length === 1) return { ok: false, commandId, code: 'deadline', uncertain: true };
          return { ok: true, commandId, replayed: true, revision: 1, value: {
            ...input, revision: 6, threadId: scope.threadId, authoredAt: '2026-12-12T00:00:00Z',
          } };
        },
        async invoke(identity, operation, input, options) {
          window.reads.push({ operation: operation.localId, scope: options.scope, input });
          if (window.state === 'denied') return { ok: false, code: 'forbidden', retryable: false };
          if (operation.localId === 'checkout-map') {
            const observedAt = Date.parse('2026-12-12T00:00:00Z');
            const entries = input.directory || input.filesOnly || input.search ? [{ path:'src/lib.rs', files:1, folder:false, changed:1, extension:'.rs' }] :
              ['src','dashboard','tests','docs'].map((path,i)=>({path,files:[124,73,5,2][i],folder:true,changed:i===0?1:0,extension:['.rs','.tsx','.ts','.md'][i]}));
            const tips = ['main','feature','cleanup','old-work'].map((name,i)=>({
              name,checkoutId:'one'+(i||''),worktree:i===0?'Mill':name,current:!i,primary:!i,prunable:false,
              at:observedAt-[2,15,60,96][i]*86400000,ahead:i,behind:[0,5,28,171][i],
            }));
            return {ok:true,value:{checkoutId:'one',branch:'main',head:'fixture',baseline:'origin/main',observedAt,
              count:204,total:input.branches?tips.length:entries.length,partial:false,shallow:false,entries:input.branches?[]:entries,
              tips,largest:[],changes:[{from:'old/lib.rs',to:'src/lib.rs'}]}};
          }
          if (operation.localId === 'open-issues') return { ok: true, value: {
            partial:true, observedAt:'2026-12-12T00:00:00Z', issues: [
              {id:'issue-2',kind:'issue',scope:'demo/mill',key:'#2',title:'Communal orchard',stateName:'Open'},
              {id:'issue-3',kind:'issue',scope:'demo/mill',key:'#3',title:'Greenhouse',stateName:'In progress'},
            ],
          } };
          if (operation.localId === 'boat-checks') return {ok:true, value:{
            state:'observed',headSha:'89abcde',observedAt:123,pullRequestState:'open',
            counts:[{count:1,status:'failure'}],attention:[{name:'Bridge tests',status:'failure'}],approvals:1,incomplete:true,
          }};
          if (operation.localId === 'squad' && window.state === 'offline')
            return { ok: false, code: 'unavailable', retryable: true };
          if (operation.localId === 'squad' && window.state === 'retrying')
            return { ok: true, value: { revision: 1, state: 'retrying', next: null, threads: [] } };
          if (operation.localId === 'squad' && input.knownRevision === 1)
            return { ok: true, value: { revision: 1, state: 'unchanged', next: null, threads: [] } };
          if (operation.localId === 'squad') return { ok: true, value: {
            revision: 1, state: 'ready', next: null, threads: [{
              type: 'thread', threadId: 'thread', revision: 'opaque', watermark: 1, gaps: [], operations: [],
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
          const entry = { path: 'src/lib.rs', name: 'caller', line: 2 };
          return { ok: true, value: { decisions: [], more: false, projectRevision: 5, analysis: {
            state: 'ready', path: input.path, selection: 'symbol', generation: 'sample', head: null,
            digest: 'a'.repeat(64), worktree: 'b'.repeat(64), sourceDigest: 'sanitized', reused: false,
            omitted: 0, symbols: [], callers: [entry], tests: [], coverage: {
              state: 'partial', scope: 'supplied_files', relationSemantics: 'static_candidates',
              filesListed: 1, filesIndexed: 1, filesUnsupported: 0, filesWithheld: 0, filesPartial: 0,
              testAttributionLimited: false, testProviderState: 'ready', edgeAbstentions: 0, resultLimitReached: false,
            },
          } } };
        },
      }, {
        scope,
        activity: { subscribe(fn) { window.refresh = fn; return () => {}; } },
        actions: { openResource(resource) { window.opened.push(resource); return { status: 'completed' }; } },
      });
    });
    await page.getByText('Scout', { exact: true }).first().waitFor();
    const visit = page.getByLabel('Visit issue or pull request');
    const button = name => page.getByRole('button', { name, exact: true });
    await visit.waitFor();
    assert.deepEqual(await page.evaluate(() => window.reads.filter(r=>r.operation!=='checkout-map').map(r=>r.operation)), ['squad']);
    assert.equal(await button('Watch').isDisabled(), true);
    await button('Replay').click();
    await page.locator('.td-town-playback').getByText('src/lib.rs').waitFor();
    assert.equal(await visit.count(), 0);
    assert.equal(await page.locator('.td-town').getByRole('button', { name: 'Open request' }).count(), 0);
    assert.equal(await button('Open request').count(), 1);
    await button('Back to live').click();
    await button('Resume animation').click();
    await button('Watch').click();
    await page.getByText('Scout · Needs attention').waitFor();
    await page.keyboard.press('Tab');
    assert.equal(await button('Watch').getAttribute('aria-pressed'), 'false');
    await button('Pause animation').click();
    await button('Explore open issues').click();
    await page.getByText(/Partial list · 2 open · 1 linked here/).waitFor();
    await visit.selectOption('issue-2');
    await page.locator('.td-town-caption').getByText(/No link in this squad/).waitFor();
    await visit.selectOption('issue-3');
    await page.getByText('Open · In progress').waitFor();
    await button('✕ CI failed · #1').click();
    await page.getByText(/In disrepair · 102 days since update at sync/).waitFor();
    await button('Inspect checks').click();
    await page.getByText('Bridge tests · failure').waitFor();
    const providerReads = await page.evaluate(()=>window.reads.filter(r=>!['squad','checkout-map'].includes(r.operation)));
    assert.deepEqual(providerReads[0].scope, {type:'project',environmentId:'env',projectId:'project'});
    assert.equal(providerReads[1].scope.threadId,'thread');
    assert.deepEqual(providerReads[1].input,{host:'github.com',repository:'demo/mill',number:1});
    await page.locator('.td-town-caption').getByRole('button',{name:'Scout'}).click();
    await button('Inspect current file').click();
    await page.getByText('src/lib.rs:2').waitFor();
    await page.getByLabel('Repository path').fill('src/lib.rs');
    await page.getByLabel('Symbol (optional)').fill('target');
    await page.getByRole('button', { name: 'Inspect', exact: true }).click();
    await page.getByText('src/lib.rs:2').click();
    assert.deepEqual(await page.evaluate(() => window.opened), [{
      kind: 'file', environmentId: 'env', threadId: 'thread', path: 'src/lib.rs', line: 2,
    }]);
    await page.getByLabel('Decision for this file').fill('Keep this public');
    await page.getByRole('button', { name: 'Save decision' }).click();
    await page.getByText(/Save status unknown/).waitFor();
    assert.equal(await page.getByLabel('Repository path').isDisabled(), true);
    await page.getByRole('button', { name: 'Retry same save' }).click();
    await page.getByText('Decision saved against this snapshot.').waitFor();
    assert.equal(await page.getByText('Keep this public', { exact: true }).count(), 1);
    const { reads, saves } = await page.evaluate(() => ({ reads: window.reads, saves: window.saves }));
    assert.equal(saves.length, 2);
    assert.deepEqual(saves[0], saves[1]);
    assert.ok(saves[0].commandId);
    assert.equal(saves[0].input.projectRevision, 5);
    assert.equal(saves[0].scope.threadId, 'thread');
    assert.equal(saves[0].command, 'remember');
    assert.deepEqual(reads.find(read => read.operation === 'impact').scope, saves[0].scope);
    const resources = JSON.parse(await readFile(join(remote, '../resources.json'), 'utf8'));
    if (resources.length) {
      const estate=page.locator('.td-estate');
      await button('Visit workshop').click();
      await estate.locator('button[data-building="forge"][aria-pressed="true"]').waitFor();
      assert.equal(await estate.getByLabel('File path').inputValue(), 'src/lib.rs');
      await button('Visit Scout').click();
      await button('Repository').click();
      await estate.getByRole('button',{name:/src.*124/}).waitFor();
      assert.equal(await page.evaluate(()=>window.reads.find(r=>r.operation==='checkout-map').scope.threadId),'thread');
      for (const width of [375,728]) {
        await page.setViewportSize({width,height:900});
        await page.waitForFunction(()=>document.querySelector('.td-estate canvas')?.width > 300);
        assert.equal(await estate.evaluate(node=>node.scrollWidth<=node.clientWidth),true);
        if(process.env.TD_MAP_SHOTS) await estate.screenshot({path:join(process.env.TD_MAP_SHOTS,'folders-'+width+'.png')});
      }
      await button('File street').click();
      await estate.getByRole('button',{name:/lib.rs.*Forge.*Changed/}).waitFor();
      assert.equal(await page.evaluate(()=>window.reads.filter(r=>r.operation==='checkout-map').at(-1).input.filesOnly),true);
      await button('Folders').click();
      await estate.getByRole('button',{name:/src.*124/}).focus();
      await page.keyboard.press('=');
      await button('Enter folder').waitFor();
      await button('Zoom in').click();
      await estate.getByRole('button',{name:/lib.rs/}).click();
      const before = await page.evaluate(()=>window.reads.filter(r=>r.operation==='impact').length);
      await button('Inspect file').click();
      await page.waitForFunction(n => window.reads.filter(r=>r.operation==='impact').length > n, before);
      const fileRead = await page.evaluate(()=>window.reads.filter(r=>r.operation==='impact').at(-1));
      assert.equal(fileRead.input.path,'src/lib.rs');
      assert.equal(fileRead.scope.threadId,'thread');
      await estate.getByRole('button',{name:'Visit Scout'}).waitFor();
      await button('Branches').click();
      await estate.getByRole('button',{name:/old-work/}).click();
      await estate.getByText(/171 behind origin/).waitFor();
      if(process.env.TD_MAP_SHOTS) await estate.screenshot({path:join(process.env.TD_MAP_SHOTS,'branches.png')});
      await button('Village').click();
      await page.setViewportSize({width:460,height:840});
    } else {
      assert.equal(await button('Repository').count(), 0);
      assert.equal(reads.some(read => read.operation === 'checkout-map'), false);
    }
    const openRequest = page.getByRole('button', { name: 'Open request' });
    const change = state => page.evaluate(state => { window.state = state; window.refresh(); }, state);
    for (const state of ['retrying', 'offline']) {
      await openRequest.waitFor();
      await change(state);
      await page.getByText('Showing stale observations').waitFor();
      assert.equal(await openRequest.count(), 0);
      assert.ok(await page.getByText('Check the proposal').isVisible());
      await change('ready');
      await openRequest.waitFor();
      assert.equal(await page.getByText('Showing stale observations').count(), 0);
    }
    await change('denied');
    await page.getByText(/Project evidence is unavailable/).waitFor();
    assert.equal(await page.getByText('Scout', { exact: true }).count(), 0);
    assert.equal(await page.getByText('Check the proposal').count(), 0);
    assert.equal(await openRequest.count(), 0);
    assert.equal(await page.getByText('Keep this public', { exact: true }).count(), 0);
    assert.deepEqual(errors, []);
  });
