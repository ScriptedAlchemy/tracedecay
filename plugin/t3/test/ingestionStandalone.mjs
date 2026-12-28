import { rs } from '@rstest/core';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { text as readText } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { lspClient } from './lspClient.mjs';

const cli = process.env.TD_INGESTION_CLI;
const providers = ['codex', 'claude'];
const session = provider => ({ provider, sessionId: provider + '-session' });

function rows(file, sql) {
  // The scheduler takes short write locks on the same file.
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

// `automation` replaces the default configuration, which refuses paid generation.
export async function standalone(t, { root, repo, env, phase, time, automation: generation }) {
  const entry = await realpath(cli);
  const file = join(dirname(entry), '../../package.json');
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(manifest.name, '@tracedecay/standalone');
  // The npm package is a launcher. Its platform package holds the engine.
  const platform = manifest.tracedecayStandalone ? manifest
    : createRequire(file)(`${manifest.name}-${process.platform}-${process.arch}-gnu/package.json`);
  assert.equal(platform.version, manifest.version);
  assert.ok(platform.tracedecayStandalone.addonSha256);
  const history = join(root, 'history.sqlite');
  const store = join(root, 'jobs.sqlite');
  const config = join(root, 'config.json');
  const scope = [repo, '--history', history];
  const children = new Set();
  const profiles = [];
  const start = (args, extra = {}) => {
    const options = { ...env, ...extra };
    if (process.env.TD_INGESTION_PROBE === '1' && !extra.TD_CRASH_AT) {
      options.NODE_OPTIONS = '--import=' + new URL('./ingestionProbe.mjs', import.meta.url).href;
      options.TD_INGESTION_SAMPLE = join(root, 'profile-' + profiles.length);
      profiles.push({ name: args.find(arg => arg.startsWith('--') && arg !== '--history'), file: options.TD_INGESTION_SAMPLE });
    }
    // Hosts stop a hook after five seconds. A crash probe ends only at its own COMMIT, or with the test.
    const child = spawn(cli, args, {
      cwd: repo, env: options, signal: t.signal,
      timeout: args.includes('--hook') && !extra.TD_CRASH_AT ? 5000 : undefined,
    });
    children.add(child);
    child.stderr.setEncoding('utf8');
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.done = once(child, 'close').then(([code, signal]) => {
      children.delete(child);
      return { code, signal, stderr };
    });
    return child;
  };
  t.onTestFinished(async () => {
    for (const child of children) child.kill('SIGKILL');
    await Promise.all([...children].map(child => child.done));
  });
  const invoke = async (args, input, status = 0) => {
    const child = start(args);
    child.stdin.end(JSON.stringify(input));
    const stdout = await readText(child.stdout);
    const { code, signal, stderr } = await child.done;
    assert.equal(code, status, JSON.stringify({ args, signal, stderr, stdout }));
    return stdout && JSON.parse(stdout);
  };
  const conversation = (provider, operation) =>
    invoke([...scope, '--conversation'], { ...session(provider), operation });
  const frame = (item, cwd) => ({
    hook_event_name: 'Stop', cwd, session_id: session(item.provider).sessionId,
    [item.provider === 'codex' ? 'turn_id' : 'prompt_id']: item.id, last_assistant_message: item.text,
  });
  const hook = (item, status, cwd = repo) =>
    invoke([cwd, '--history', history, '--hook', item.provider], frame(item, cwd), status);
  const automation = request => [...scope, '--automation', JSON.stringify(request), '--automation-store', store,
    '--automation-config', config, '--automation-output', join(root, 'jobs')];
  const inventory = await invoke(['--list-operations']);
  for (const flag of ['--hook', '--conversation', '--automation', '--mcp', '--lsp', '--dashboard', '--source'])
    assert.ok(inventory.operations.some(entry => entry.flag === flag), flag);
  if (!phase) {
    for (const provider of providers) assert.equal((await conversation(provider, 'capture-grant')).cursor, 0);
  }
  if (generation || !phase) {
    await writeFile(config, JSON.stringify({ version: 1, ...(generation?.config ?? {
      settings: { enabled: true, backend: null, paidGeneration: 'refused' }, jobs: [], summaryConsent: [],
    }) }));
  }
  if (phase) {
    for (const provider of providers) {
      const { cursor } = await conversation(provider, 'capture-status');
      const { entry } = await invoke(automation({ operation: 'observe-source', ...session(provider), newestSourceId: cursor }));
      assert.equal(entry.state, 'pending');
    }
  }
  const schedule = () => {
    const child = start([...automation({ operation: 'tick' }), '--automation-every-ms', '1000',
      ...(generation ? ['--automation-provider', generation.config.settings.backend] : [])]);
    // Keep the pipe empty. A long run could otherwise block the scheduler on its own output.
    child.printed = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { child.printed = (child.printed + chunk).slice(-400); });
    return child;
  };
  let scheduler;
  const servers = await time('standalone-start', async () => {
    scheduler = schedule();
    const mcp = start([...scope, '--mcp']);
    const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
    let id = 0;
    const rpc = async (method, params) => {
      mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
      const reply = JSON.parse((await lines.next()).value);
      assert.equal(reply.id, id);
      assert.equal(reply.error, undefined);
      return reply.result;
    };
    await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'ingestion', version: '1' } });
    mcp.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const tool = async (name, args) => {
      const result = await rpc('tools/call', { name: 'tracedecay_' + name, arguments: args });
      assert.equal(result.isError, false, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const server = start([repo, '--lsp']);
    const lsp = lspClient(server.stdin, server.stdout);
    const ready = await lsp.request('initialize', { rootUri: pathToFileURL(repo).href, capabilities: {} });
    assert.ok(ready.result.capabilities);
    lsp.notify('initialized', {});
    const dashboard = start([...scope, '--dashboard']);
    const [announcement] = await Promise.race([
      once(createInterface({ input: dashboard.stdout }), 'line'),
      dashboard.done.then(({ code }) => assert.fail('Dashboard exited before serving, status ' + code)),
    ]);
    const { origin, hash } = new URL(JSON.parse(announcement).url);
    const source = (symbol, authorized) => fetch(origin + '/api/source', {
      method: 'POST', body: JSON.stringify({ symbol }), signal: t.signal,
      headers: { origin, 'content-type': 'application/json', authorization: authorized ? 'Bearer ' + hash.slice(1) : '' },
    });
    assert.equal((await source({}, false)).status, 403);
    return { mcp, rpc, tool, server, lsp, dashboard, source };
  });
  const { mcp, tool, server, lsp, dashboard, source } = servers;
  const roles = new Map([[mcp.pid, 'mcp'], [server.pid, 'lsp'], [dashboard.pid, 'dashboard'], [scheduler.pid, 'scheduler']]);
  const receipts = new Map();
  const verifyScheduler = () => Promise.race([
    scheduler.done.then(exit => assert.fail('Scheduler exited before convergence ' + JSON.stringify(exit))),
    rs.waitFor(() => {
      const [lease] = rows(store, `SELECT owner, expiresAtMs,
        (SELECT count(*) FROM summary_owner) AS owners,
        (SELECT count(*) FROM summary_queue WHERE failureCode='consent-withdrawn') AS parked
        FROM automation_lease`);
      assert.ok(lease.owner.startsWith('standalone:' + scheduler.pid + ':'));
      assert.ok(lease.expiresAtMs > Date.now());
      assert.equal(lease.owners, 1);
      assert.equal(lease.parked, phase && !generation ? providers.length : 0);
    }, { timeout: 45_000 }),
  ]);
  // `recent` limits the exact reads. Every row is still counted.
  const validate = async (items, recent = items) => {
    const stored = rows(history, 'SELECT runId, revision, record FROM tracedecay_exchanges');
    assert.equal(stored.length, items.length);
    for (const item of recent) {
      const row = stored.find(row => row.runId === 'Stop:id:' + item.id);
      assert.ok(row);
      assert.equal(JSON.parse(row.record).messages[0].text, item.text);
      if (receipts.has(item.id)) assert.equal(row.revision, receipts.get(item.id));
      const receipt = await tool('history', { ...session(item.provider), operation: 'expand',
        runId: row.runId, revision: row.revision, budget: 8000 });
      assert.equal(receipt.sources[0].text, item.text);
      assert.equal(receipt.sources[0].ref.revision, row.revision);
    }
    for (const provider of providers) {
      const expected = items.filter(item => item.provider === provider);
      assert.equal((await conversation(provider, 'capture-status')).cursor, expected.length);
      const last = expected.at(-1);
      const recall = await tool('history', { ...session(provider), operation: 'recall', target: 'messages', query: last.id });
      assert.deepEqual(recall.hits.map(hit => hit.id), ['Stop:id:' + last.id]);
    }
  };
  return {
    files: { history, jobs: store },
    roles,
    capture: provider => conversation(provider, 'capture-status'),
    revision: id => receipts.get(id),
    jobs: sql => rows(store, sql),
    leaseOwner: () => rows(store, 'SELECT owner FROM automation_lease')[0].owner,
    // An acknowledged event sent again must be refused.
    async replay(item) {
      const before = await conversation(item.provider, 'capture-status');
      const { state } = await hook(item, 1);
      assert.deepEqual(await conversation(item.provider, 'capture-status'), before);
      return state;
    },
    // A second scheduler on the same store must stop, and the first must keep the lease.
    async contend() {
      const rival = schedule();
      const timer = setTimeout(() => rival.kill('SIGKILL'), 10_000);
      const { code, stderr } = await rival.done;
      clearTimeout(timer);
      await verifyScheduler();
      return { code, refusal: (rival.printed + stderr).trim() };
    },
    // Kill the scheduler. Its successor waits for the lease to expire.
    async replaceScheduler() {
      const killed = performance.now();
      roles.delete(scheduler.pid);
      scheduler.kill('SIGKILL');
      assert.equal((await scheduler.done).signal, 'SIGKILL');
      const [{ expiresAtMs }] = rows(store, 'SELECT expiresAtMs FROM automation_lease');
      await new Promise(done => setTimeout(done, Math.max(0, expiresAtMs - Date.now()) + 50));
      scheduler = schedule();
      roles.set(scheduler.pid, 'scheduler');
      await verifyScheduler();
      return performance.now() - killed;
    },
    verifyScheduler,
    async ingest(items, width) {
      const queued = performance.now();
      const queueMs = [];
      for (let i = 0; i < items.length; i += width) {
        await Promise.all(items.slice(i, i + width).map(async item => {
          queueMs.push(performance.now() - queued);
          const reply = await hook(item);
          assert.equal(reply.runId, 'Stop:id:' + item.id);
          assert.equal(reply.sources[0].revision, reply.revision);
          assert.equal(reply.cursor, Math.floor(item.index / 2) + 1);
          receipts.set(item.id, reply.revision);
        }));
      }
      return queueMs;
    },
    validate,
    async query({ symbol, text, digest }) {
      const check = answer => {
        assert.equal(answer.digest, digest);
        assert.equal(answer.text, text);
      };
      await Promise.all([
        time('cli', async () => check(await invoke([repo, '--source', JSON.stringify({ symbol })]))),
        time('mcp', async () => check(await tool('code_source', { symbol }))).then(() =>
          time('search', async () => {
            const result = await tool('project_code', { operation: 'search', text: symbol.name });
            assert.ok(result.nodes.some(row => row.name === symbol.name));
            assert.ok(result.sourceDigests.some(row => row.path === symbol.filePath && row.digest === digest));
          })),
        time('lsp', async () => {
          const reply = await lsp.request('workspace/symbol', { query: symbol.name });
          assert.ok(reply.result.some(row => row.name === symbol.name &&
            row.location.uri === pathToFileURL(join(repo, symbol.filePath)).href));
        }),
        time('dashboard', async () => {
          const response = await source(symbol, true);
          assert.equal(response.status, 200);
          check(await response.json());
        }),
      ]);
    },
    async recover(item, total) {
      const { provider } = item;
      assert.equal((await hook(item, 1, join(root, 'linked'))).state, 'denied');
      const before = await conversation(provider, 'capture-status');
      for (const when of ['before', 'after']) {
        const child = start([...scope, '--hook', provider], {
          NODE_OPTIONS: '--import=' + new URL('./ingestionCrash.mjs', import.meta.url).href,
          TD_CRASH_AT: when,
        });
        child.stdin.end(JSON.stringify(frame(item, repo)));
        assert.equal(await readText(child.stdout), '');
        assert.equal((await child.done).signal, 'SIGKILL');
        const after = await conversation(provider, 'capture-status');
        assert.deepEqual(after, { ...before, cursor: before.cursor + Number(when === 'after') });
      }
      assert.equal((await hook(item, 1)).state, 'stale');
      await validate([...total, item]);
      for (const name of providers) {
        await conversation(name, 'capture-revoke');
        const records = [...total, item].filter(event => event.provider === name);
        assert.equal((await hook({ ...records[0], id: 'revoked' }, 1)).state, 'denied');
        assert.equal((await conversation(name, 'erase')).erased, records.length);
      }
      const [{ sequence }] = rows(history, 'SELECT MAX(sequence) AS sequence FROM tracedecay_invalidations');
      await rs.waitFor(() => assert.equal(rows(store, 'SELECT drained FROM summary_owner')[0].drained, sequence),
        { timeout: 5000 });
      assert.deepEqual(rows(history, 'SELECT record FROM tracedecay_exchanges WHERE record IS NOT NULL'), []);
      assert.equal((await readFile(history)).includes('IngestionMarker'), false);
      assert.deepEqual(rows(store, 'SELECT billing FROM summary_receipts'), []);
      assert.equal(rows(store, 'SELECT provider FROM summary_queue WHERE newestSourceId=0').length, providers.length);
      const erased = await servers.rpc('tools/call', { name: 'tracedecay_history', arguments: {
        ...session(provider), operation: 'recall', target: 'messages', query: item.id,
      } });
      assert.equal(erased.isError, true);
      assert.equal(JSON.parse(erased.content[0].text).reason, 'unavailable');
    },
    async close() {
      mcp.stdin.end();
      assert.equal((await lsp.request('shutdown')).result, null);
      lsp.notify('exit');
      dashboard.kill('SIGTERM');
      scheduler.kill('SIGTERM');
      assert.equal((await mcp.done).code, 0);
      assert.equal((await server.done).code, 0);
      for (const child of [dashboard, scheduler]) assert.equal((await child.done).code, 143);
      return Promise.all(profiles.map(async ({ name, file }) => ({
        name, ...JSON.parse(await readFile(file, 'utf8')),
      })));
    },
  };
}
