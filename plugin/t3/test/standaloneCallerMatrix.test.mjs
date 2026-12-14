import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { installStandalone, runCli } from './standalonePortable.test.mjs';

const repoRoot = resolve(import.meta.dirname, '../../..');
const defaultBinary = join(repoRoot, 'bazel-bin/crates/tracedecay-cli/tracedecay');
const binary = process.env.TRACEDECAY_BIN || process.env.TD_BIN || (existsSync(defaultBinary) ? defaultBinary : null);
const addon = join(repoRoot, 'bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node');
const lspChecker = join(repoRoot, 'scripts/check-packaged-lsp-bridge.py');
const hermesChecker = join(repoRoot, 'scripts/hermes_plugin_unit_check.py');
const resourceDir = process.env.TD_CALLER_MATRIX_RESOURCE_DIR;
const enginePath = resourceDir ? join(resourceDir, 'engine.mjs') : process.env.TD_PORTABLE_ENGINE;
const addonGz = resourceDir ? join(resourceDir, 'engine.node.gz') : process.env.TD_PORTABLE_ADDON_GZ;

const source = `pub fn target() -> i32 { 42 }
pub fn caller() -> i32 { target() }

#[cfg(test)]
mod tests {
    #[test]
    fn reaches_target() {
        assert_eq!(super::caller(), 42);
    }
}
`;

const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));

function runSync(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 180_000, ...options });
  assert.ifError(result.error);
  return result;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  const force = setTimeout(() => child.kill('SIGKILL'), 5000);
  try {
    child.kill('SIGTERM');
    await exited;
  } finally {
    clearTimeout(force);
  }
}

class JsonRpcClient {
  constructor(command, args, env, cwd) {
    this.child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.buffer = '';
    this.nextId = 0;
    this.pending = new Map();
    this.stderr = '';
    this.child.stdout.on('data', chunk => this.onData(chunk));
    this.child.stderr.on('data', chunk => { this.stderr += chunk.toString(); });
    this.child.on('exit', () => {
      for (const { reject } of this.pending.values()) reject(new Error('MCP process exited'));
      this.pending.clear();
    });
  }

  onData(chunk) {
    this.buffer += chunk.toString();
    let newline;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      if (!message.id || !this.pending.has(message.id)) continue;
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
      else pending.resolve(message.result);
    }
  }

  request(method, params = {}, timeoutMs = 60_000) {
    const id = ++this.nextId;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timed out waiting for ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolvePromise(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async initialize() {
    const result = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'standalone-caller-matrix', version: '1' },
    });
    this.notify('notifications/initialized');
    return result;
  }

  async listTools() {
    return this.request('tools/list', {});
  }

  async call(name, argumentsValue = {}) {
    return this.request('tools/call', { name, arguments: argumentsValue });
  }

  async close() {
    await stopChild(this.child);
  }
}

const matrixRoot = mkdtempSync(join(tmpdir(), 'td-caller-matrix-'));
const home = join(matrixRoot, 'home');
const project = join(matrixRoot, 'matrix-project');
const socket = join(matrixRoot, 'daemon.sock');
mkdirSync(home, { recursive: true });
mkdirSync(project, { recursive: true });
writeFileSync(join(project, 'lib.rs'), source);

const gitEnv = {
  PATH: process.env.PATH,
  HOME: home,
  TMPDIR: matrixRoot,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};
runSync('git', ['init', '-q', '-b', 'main'], { cwd: project, env: gitEnv });
runSync('git', ['add', 'lib.rs'], { cwd: project, env: gitEnv });
runSync('git', ['-c', 'user.name=Caller Matrix', '-c', 'user.email=matrix@example.invalid', 'commit', '-qm', 'fixture'], { cwd: project, env: gitEnv });

const daemonEnv = {
  ...gitEnv,
  SystemRoot: process.env.SystemRoot,
  TRACEDECAY_DATA_DIR: join(home, '.tracedecay'),
  TRACEDECAY_DAEMON_SOCKET: socket,
};

let daemon;

test.before(async () => {
  if (!binary) return;
  daemon = spawn(binary, ['daemon', 'run', '--socket', socket], {
    cwd: matrixRoot,
    env: daemonEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  daemon.stdout.resume();
  daemon.stderr.resume();
  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (daemon.exitCode !== null) throw new Error(`daemon exited with ${daemon.exitCode}`);
    const status = spawnSync(binary, ['daemon', 'status'], { env: daemonEnv, timeout: 5_000 });
    if (status.status === 0) {
      ready = true;
      break;
    }
    await sleep(200);
  }
  assert.ok(ready, 'Fixture daemon did not become ready.');
  const initialized = runSync(binary, ['init', project, '--wait'], { env: daemonEnv });
  assert.equal(initialized.status, 0, initialized.stderr || initialized.stdout);
});

test.after(async () => {
  try {
    await stopChild(daemon);
  } finally {
    rmSync(matrixRoot, { recursive: true, force: true });
  }
});

test('portable standalone CLI returns callers and reaching tests without a daemon', {
  skip: !addonGz && !existsSync(addon),
  timeout: 120_000,
}, async () => {
  const installation = await installStandalone(matrixRoot, { enginePath, addonGz });
  const history = join(matrixRoot, 'standalone.sqlite');
  const report = runCli(installation, matrixRoot, 'impact', [
    project, 'lib.rs', 'target', '--history', history,
  ]);
  assert.equal(report.analysis.state, 'ready');
  assert.deepEqual(report.analysis.callers.map(row => [row.name, row.line]), [['caller', 2]]);
  assert.deepEqual(report.analysis.tests.map(row => row.name), ['reaches_target']);
});

test('native CLI discovery keeps first calls and hides internal routes from listing', {
  skip: !binary,
}, () => {
  const version = runSync(binary, ['--version'], { env: daemonEnv });
  assert.match(version.stdout, /tracedecay 1\./);

  const listing = runSync(binary, ['tool'], { env: daemonEnv });
  assert.equal(listing.status, 0, listing.stderr);
  for (const name of ['search', 'callers', 'impact', 'context', 'grep', 'test_map', 'find_exact_symbol', 'source_body']) {
    assert.match(listing.stdout, new RegExp(`^\\s+${name}\\s`, 'm'), name);
  }
  for (const name of ['admin_sync', 'admin_cli', 'admin_project', 'hook_runtime']) {
    assert.doesNotMatch(listing.stdout, new RegExp(`^\\s+${name}\\s`, 'm'), name);
  }

  const servers = runSync(binary, ['lsp', 'servers', '--json'], { cwd: project, env: daemonEnv });
  assert.equal(servers.status, 0, servers.stderr);
  assert.doesNotThrow(() => JSON.parse(servers.stdout));

  const status = runSync(binary, ['status', '--json'], { cwd: project, env: daemonEnv });
  assert.equal(status.status, 0, status.stderr || status.stdout);
  const statusJson = JSON.parse(status.stdout);
  assert.ok(statusJson.code_index_freshness || statusJson.graph_statistics || statusJson.project_root);

  const projects = runSync(binary, ['projects', 'list', '--json'], { cwd: project, env: daemonEnv });
  assert.equal(projects.status, 0, projects.stderr || projects.stdout);
  assert.match(projects.stdout, new RegExp(project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('MCP default discovery exposes first calls and binds every internal route', {
  skip: !binary,
}, async () => {
  const client = new JsonRpcClient(binary, ['serve', '--path', project], daemonEnv, project);
  try {
    const initialize = await client.initialize();
    assert.equal(initialize.protocolVersion, '2025-06-18');
    const listed = await client.listTools();
    const names = listed.tools.map(tool => tool.name);
    for (const name of [
      'tracedecay_search', 'tracedecay_callers', 'tracedecay_impact', 'tracedecay_context',
      'tracedecay_grep', 'tracedecay_test_map', 'tracedecay_find_exact_symbol', 'tracedecay_source_body',
    ]) assert.ok(names.includes(name), name);
    for (const name of [
      'tracedecay_admin_sync', 'tracedecay_admin_cli', 'tracedecay_admin_project', 'tracedecay_hook_runtime',
    ]) assert.ok(!names.includes(name), name);

    const search = await client.call('tracedecay_search', { query: 'target', limit: 3 });
    assert.notEqual(search.isError, true, JSON.stringify(search));
    assert.match(search.content.map(block => block.text).join('\n'), /target/);

    const sync = await client.call('tracedecay_admin_sync', {});
    assert.notEqual(sync.isError, true, JSON.stringify(sync));
    assert.match(sync.content.map(block => block.text).join('\n'), /queued|status/);

    const cli = await client.call('tracedecay_admin_cli', { action: 'registry_list', limit: 10 });
    assert.notEqual(cli.isError, true, JSON.stringify(cli));
    assert.match(cli.content.map(block => block.text).join('\n'), /matrix-project/);

    const adminProject = await client.call('tracedecay_admin_project', { action: 'counter_get' });
    assert.notEqual(adminProject.isError, true, JSON.stringify(adminProject));
    assert.match(adminProject.content.map(block => block.text).join('\n'), /counter/);

    const receipt = await client.call('tracedecay_hook_runtime', {
      action: 'hermes_receipt',
      event: {
        agent: 'hermes',
        event: 'turnCompleted',
        route: { session_id: 'caller-matrix-hermes' },
        receipt: { status: 'success', transcript_watermark: 'caller-matrix-watermark' },
      },
    });
    assert.notEqual(receipt.isError, true, JSON.stringify(receipt));
    assert.match(receipt.content.map(block => block.text).join('\n'), /recorded/);

    const ingest = await client.call('tracedecay_hook_runtime', {
      action: 'ingest_transcript',
      provider: 'hermes',
      session_id: 'caller-matrix-ingest',
      user_scope: false,
      messages: [{ id: 'caller-matrix-message', role: 'user', content: 'Caller matrix ingestion note' }],
    });
    assert.notEqual(ingest.isError, true, JSON.stringify(ingest));
    assert.match(
      ingest.content.map(block => block.text).join('\n'),
      /accepted|committed|ingest|recorded/i,
    );
  } finally {
    await client.close();
  }
});

test('compact discovery omits broad tools but exact known-name calls still promote them', {
  skip: !binary,
}, async () => {
  const client = new JsonRpcClient(binary, ['serve', '--path', project, '--catalog-profile', 'compact'], daemonEnv, project);
  try {
    await client.initialize();
    const listed = await client.listTools();
    assert.ok(listed.tools.length <= 12);
    assert.ok(!listed.tools.some(tool => tool.name === 'tracedecay_search'));
    const search = await client.call('tracedecay_search', { query: 'caller', limit: 3 });
    assert.notEqual(search.isError, true, JSON.stringify(search));
    assert.match(search.content.map(block => block.text).join('\n'), /caller/);
    const promoted = await client.listTools();
    assert.ok(promoted.tools.some(tool => tool.name === 'tracedecay_search'));
  } finally {
    await client.close();
  }
});

test('full MCP discovery retains the same route names with expanded schemas', {
  skip: !binary,
}, async () => {
  const normal = new JsonRpcClient(binary, ['serve', '--path', project], daemonEnv, project);
  const full = new JsonRpcClient(binary, ['serve', '--path', project, '--full-tool-list'], daemonEnv, project);
  try {
    await normal.initialize();
    await full.initialize();
    const normalList = await normal.listTools();
    const fullList = await full.listTools();
    const names = page => page.tools.map(tool => tool.name).sort();
    assert.deepEqual(names(fullList), names(normalList));
    assert.ok(Buffer.byteLength(JSON.stringify(fullList)) > Buffer.byteLength(JSON.stringify(normalList)));
  } finally {
    await normal.close();
    await full.close();
  }
});

test('hidden internal routes remain callable through the exact CLI tool payload form', {
  skip: !binary,
}, () => {
  const cases = [
    ['admin_sync', '{}', /queued|status/],
    ['admin_cli', JSON.stringify({ action: 'registry_list', limit: 10 }), /matrix-project/],
    ['admin_project', JSON.stringify({ action: 'counter_get' }), /counter/],
    ['hook_runtime', JSON.stringify({
      action: 'hermes_receipt',
      event: { agent: 'hermes', event: 'turnCompleted', route: { session_id: 'cli-matrix' },
        receipt: { status: 'success', transcript_watermark: 'cli-watermark' } },
    }), /recorded/],
  ];
  for (const [name, args, expected] of cases) {
    const result = runSync(binary, ['tool', name, '--args', args, '--project', project, '--json'], { env: daemonEnv });
    assert.equal(result.status, 0, `${name}: ${result.stderr || result.stdout}`);
    assert.match(result.stdout, expected, name);
  }
});

test('external hook binaries accept Codex context and Hermes receipts with fail-open malformed input', {
  skip: !binary,
}, () => {
  const codex = runSync(binary, ['hook-codex-session-start'], {
    cwd: project,
    env: daemonEnv,
    input: JSON.stringify({ session_id: 'matrix-codex', cwd: project, hook_event_name: 'SessionStart', source: 'startup' }),
  });
  assert.equal(codex.status, 0, codex.stderr);
  const codexOutput = JSON.parse(codex.stdout);
  assert.equal(codexOutput.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(codexOutput.hookSpecificOutput.additionalContext, /TraceDecay/);

  const hermes = runSync(binary, ['hook-hermes-terminal-receipt'], {
    cwd: project,
    env: daemonEnv,
    input: JSON.stringify({
      agent: 'hermes', event: 'turnCompleted', cwd: project,
      route: { session_id: 'matrix-hermes-hook' },
      receipt: { status: 'success', duration_ms: 7, transcript_watermark: 'hook-watermark' },
    }),
  });
  assert.equal(hermes.status, 0, hermes.stderr);
  assert.doesNotThrow(() => JSON.parse(hermes.stdout || '{}'));

  const malformed = runSync(binary, ['hook-hermes-terminal-receipt'], {
    cwd: project, env: daemonEnv, input: '{not json',
  });
  assert.equal(malformed.status, 0);
  assert.equal(malformed.stdout, '');
});

test('packaged LSP bridge completes the framed initialize handshake', {
  skip: !binary,
}, () => {
  const work = join(matrixRoot, 'lsp');
  mkdirSync(work, { recursive: true });
  const python = process.env.TD_PYTHON || 'python3';
  const result = runSync(python, [lspChecker, binary, work], {
    cwd: repoRoot,
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: matrixRoot, SystemRoot: process.env.SystemRoot },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /completed initialize handshake/);
});

test('generated Hermes plugin retains exact actions, validation and registration modes', {
  skip: !binary,
  timeout: 180_000,
}, () => {
  const python = process.env.TD_HERMES_PYTHON || process.env.TD_PYTHON || 'python3';
  const result = runSync(python, [hermesChecker], {
    cwd: repoRoot,
    env: { ...gitEnv, TRACEDECAY_BIN: binary },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /hermes plugin unit checks: all \d+ passed/);
});

test('a fresh wait observes an unannounced save before the next exact symbol read', {
  skip: !binary,
  timeout: 60_000,
}, () => {
  const tool = (name, input) => {
    const result = runSync(binary, ['tool', name, '--project', project, '--json', '--args',
      JSON.stringify(input)], { cwd: project, env: daemonEnv, timeout: 25_000 });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.isError, false, result.stdout);
    return reply.structuredContent;
  };
  const exact = name => tool('find_exact_symbol', { name }).matches.map(row => [row.file, row.name, row.line]);
  const wait = () => {
    const { wait } = tool('status', { wait_for: { state: 'fresh', timeout_ms: 15_000 } });
    assert.equal(wait?.outcome, 'reached', JSON.stringify(wait));
  };
  wait();
  assert.deepEqual(exact('target'), [['lib.rs', 'target', 1]]);
  assert.deepEqual(exact('renamed_target'), []);
  writeFileSync(join(project, 'lib.rs'), source.replaceAll('target', 'renamed_target'));
  wait();
  assert.deepEqual(exact('renamed_target'), [['lib.rs', 'renamed_target', 1]]);
  assert.deepEqual(exact('target'), []);
});
