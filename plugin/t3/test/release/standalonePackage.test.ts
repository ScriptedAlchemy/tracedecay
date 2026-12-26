import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import type * as Scope from 'effect/Scope';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { runNpm } from '../../../../scripts/npm-registry-fixture.mjs';
import { loadedModules, moduleRecorder } from '../hookModules.mjs';
import { lspClient } from '../lspClient.mjs';
import { runCli } from '../standaloneFixture.mjs';

const packer = resolve(import.meta.dirname, '../../package-standalone.mjs');
const tarball = process.env.TD_STANDALONE_TARBALL;
const npmCli = process.env.TD_NPM_CLI ?? join(dirname(process.execPath), process.platform === 'win32'
  ? 'node_modules/npm/bin/npm-cli.js' : '../lib/node_modules/npm/bin/npm-cli.js');
const dashboardRequire = createRequire(new URL('../../../../dashboard/package.json', import.meta.url));
const run = promisify(execFile);
const target = { name: 'target', filePath: 'lib.rs' };
const declaration = 'pub fn target() {}\n';

type Command = [file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; encoding: 'utf8' }];
type Operation = { name: string; flag: string | null; usage: string; inputSchema: Record<string, unknown> };
type Graph = { nodes: { id: string; name: string }[]; sourceDigests: unknown[];
  coverage: { relationSemantics: string }; symbolGroups: [{ tests: string[] }, ...unknown[]] };
type Impact = { analysis: { digest: string; state: string; tests: { name: string }[]; callers: { name: string; line: number }[] };
  projectRevision: number; decisions: [{ note: string }, ...{ note: string }[]] };
type Survey = { head: string; entries: { path: string; changed: number }[] };
type Tool = { name: string; annotations: { readOnlyHint: boolean }; inputSchema: unknown };
type MapReader = {
  survey(input: object): Effect.Effect<{ head: string }, unknown>;
  worldPlaces(input: object): Effect.Effect<{ state: string; data: string }, unknown>;
  worldGraph(input: object): Effect.Effect<{ buildings: { path: string; functions: number }[] }, unknown>;
};
type ToolResult = { isError: boolean; content: [{ text: string }, ...unknown[]]; structuredContent: unknown };

function execError(error: unknown): error is Error & { code: number; stdout: string; stderr: string } {
  return error instanceof Error && 'code' in error && typeof error.code === 'number'
    && 'stdout' in error && typeof error.stdout === 'string' && 'stderr' in error && typeof error.stderr === 'string';
}


async function checkMcp(command: Command, repository: string, version: string, operations: Map<string, Operation>, digest: string) {
  const request = <Params>(id: string | undefined, method: string, params?: Params) => ({ jsonrpc: '2.0', id, method, params });
  const call = (id: string, name: string, args: object) => ({ ...request(id, 'tools/call'), id, params: { name, arguments: args } });
  // Match each advertised read to its CLI operation through the request id.
  const calls = [
    call('source', 'tracedecay_code_source', { symbol: target }),
    call('project-code', 'tracedecay_project_code', { operation: 'tests', symbol: target }),
    call('file-impact', 'tracedecay_file_impact', { path: target.filePath, symbol: target.name }),
    call('survey', 'tracedecay_survey', { directory: '', offset: 0, branches: false }),
  ];
  const messages = [
    request('init', 'initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'package-test', version: '1' },
    }),
    request(undefined, 'notifications/initialized'),
    request('list', 'tools/list'),
    ...calls,
    call('foreign', 'tracedecay_project_code', { operation: 'status', checkoutPath: dirname(repository) }),
    call('retired', 'tracedecay_impact', { symbol: target }),
  ];
  const session = run(...command);
  assert.ok(session.child.stdin);
  session.child.stdin.end(messages.map(message => JSON.stringify(message) + '\n').join(''));
  const { stdout } = await session;
  const replies: { id: string; result: unknown }[] = stdout.trimEnd().split('\n').map(line => JSON.parse(line));
  const ids = messages.filter(message => message.id !== undefined).map(message => message.id);
  assert.deepEqual(replies.map(reply => reply.id).sort(), ids.sort());
  const result = <Result>(id: string): Result => {
    const reply = replies.find(row => row.id === id);
    assert.ok(reply?.result, JSON.stringify(reply));
    return reply.result as Result;
  };
  assert.deepEqual(result<{ serverInfo: unknown }>('init').serverInfo, { name: 'TraceDecay', version });
  const { tools } = result<{ tools: Tool[] }>('list');
  assert.deepEqual(tools.map(tool => tool.name).sort(), calls.map(call => call.params.name).sort());
  for (const { id, params } of calls) {
    const tool = tools.find(tool => tool.name === params.name);
    const operation = operations.get(id);
    assert.ok(tool && operation);
    assert.equal(tool.annotations.readOnlyHint, true);
    const { $schema, ...input } = operation.inputSchema;
    assert.equal($schema, 'https://json-schema.org/draft/2020-12/schema');
    assert.deepEqual(tool.inputSchema, { type: 'object', ...input });
    const answer = result<ToolResult>(id);
    assert.equal(answer.isError, false, JSON.stringify(answer.structuredContent));
    assert.deepEqual(JSON.parse(answer.content[0].text), answer.structuredContent);
  }
  assert.partialDeepStrictEqual(result<ToolResult>('source').structuredContent, { checkoutPath: repository, text: declaration, digest });
  const graph = result<{ structuredContent: Graph }>('project-code').structuredContent;
  assert.equal(graph.coverage.relationSemantics, 'static-candidates');
  assert.deepEqual(graph.symbolGroups[0].tests.map(id => graph.nodes.find(row => row.id === id)?.name), ['reaches_target']);
  const impact = result<{ structuredContent: Impact }>('file-impact').structuredContent;
  assert.equal(impact.analysis.digest, digest);
  assert.deepEqual(impact.analysis.tests.map(row => row.name), ['reaches_target']);
  assert.deepEqual(impact.decisions, []);
  assert.deepEqual(result<{ structuredContent: Survey }>('survey').structuredContent.entries.map(row => [row.path, row.changed]), [['lib.rs', 1]]);
  for (const [id, reason] of [['foreign', 'invalid-input'], ['retired', 'unknown-tool']] as const) {
    assert.equal(result<ToolResult>(id).isError, true);
    assert.partialDeepStrictEqual(result<ToolResult>(id).structuredContent, { reason, checkoutPath: repository });
    assert.match(result<{ structuredContent: { recovery: string } }>(id).structuredContent.recovery, id === 'foreign' ? /input schema/ : /tracedecay_project_code/);
  }
}

async function checkLsp([file, args, options]: Command, repository: string, version: string) {
  const server = spawn(file, args, { ...options, stdio: 'pipe' });
  const closed = once(server, 'close');
  const client = lspClient(server.stdin, server.stdout);
  let stderr = '';
  server.stderr.on('data', chunk => { stderr += chunk; });
  try {
    const rootUri = pathToFileURL(repository).href;
    const init = await client.request('initialize', { rootUri, capabilities: {} });
    assert.deepEqual(init.result.serverInfo, { name: 'TraceDecay', version });
    assert.equal(init.result.capabilities.positionEncoding, 'utf-16');
    assert.equal(init.result.capabilities.definitionProvider, true);
    client.notify('initialized', {});
    const uri = pathToFileURL(join(repository, target.filePath)).href;
    const site = { textDocument: { uri }, position: { line: 1, character: 19 } };
    const definition = await client.request('textDocument/definition', site);
    assert.deepEqual(definition.result, [{ uri, range: {
      start: { line: 0, character: 0 }, end: { line: 0, character: declaration.trimEnd().length },
    } }]);
    const saved = await readFile(join(repository, target.filePath), 'utf8');
    const editor = '\n' + saved.replaceAll('target', 'editor_target');
    client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'rust', version: 1, text: saved } });
    client.notify('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: editor }] });
    const dirty = await client.request('textDocument/definition', { ...site, position: { line: 2, character: 19 } });
    assert.deepEqual(dirty.result, [{ uri, range: {
      start: { line: 1, character: 0 }, end: { line: 1, character: 'pub fn editor_target() {}'.length },
    } }]);
    assert.equal(await readFile(join(repository, target.filePath), 'utf8'), saved);
    client.notify('textDocument/didClose', { textDocument: { uri } });
    assert.deepEqual((await client.request('textDocument/definition', site)).result, definition.result);
    assert.equal((await client.request('shutdown')).result, null);
    client.notify('exit');
    assert.deepEqual(await closed, [0, null], stderr);
  } finally {
    if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
    await closed;
  }
}

test('standalone packer rejects an addon that differs from its pin', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'td-standalone-bad-addon-'));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const file = join(scratch, 'wrong.node');
  const stage = join(scratch, 'package');
  await writeFile(file, 'wrong bytes');
  await assert.rejects(run(process.execPath, [packer, stage, '--addon', file, '--addon-sha256', '0'.repeat(64)]),
    /prebuilt addon differs from the trusted SHA-256 pin/);
  await assert.rejects(readFile(join(stage, 'package.json')), { code: 'ENOENT' });
});

test.skipIf(!tarball)('the packed standalone CLI queries real code and reopens history in a clean npm install', { timeout: 120_000 }, async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-standalone-package-')));
  t.onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const consumer = join(scratch, 'consumer');
  const home = join(scratch, 'home');
  const repository = join(scratch, 'repository');
  await Promise.all([mkdir(consumer), mkdir(home), mkdir(repository)]);
  const env = {
    PATH: [dirname(process.execPath), process.platform === 'win32' ? process.env.PATH : '/usr/bin:/bin'].join(delimiter),
    SystemRoot: process.env.SystemRoot,
    HOME: home, USERPROFILE: home, CODEX_HOME: home, XDG_CONFIG_HOME: home,
    TMPDIR: scratch, TEMP: scratch, TMP: scratch,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    npm_config_cache: join(scratch, 'npm-cache'), npm_config_userconfig: join(home, 'npmrc'),
    npm_config_globalconfig: join(home, 'npmrc-global'), npm_config_update_notifier: 'false',
  };
  const workspace = { cwd: scratch, env, timeout: 60_000, encoding: 'utf8' } as const;
  const npm = (...args: string[]) => runNpm([npmCli, ...args, '--offline', '--ignore-scripts'], workspace);

  assert.ok(tarball);
  await npm('install', '--prefix', consumer, '--engine-strict', '--no-audit', '--no-fund', resolve(tarball));

  const modules = join(consumer, 'node_modules');
  const installed = join(modules, '@tracedecay/standalone');
  const manifestPath = join(installed, 'package.json');
  const manifest: { version: string; dependencies?: unknown; os: unknown; cpu: unknown;
    libc?: string; bin: { tracedecay: string }; tracedecayStandalone: { addonSha256: string;
      bundledPackages: { name: string; version: string; license: string }[] } } = JSON.parse(await readFile(manifestPath, 'utf8'));
  const release = JSON.parse(await readFile(new URL('../../../../.release-please-manifest.json', import.meta.url), 'utf8'));
  const workspaceManifest = JSON.parse(await readFile(new URL('../../../../package.json', import.meta.url), 'utf8'));
  for (const file of ['LICENSE', 'NOTICE', 'LICENSE-APACHE-2.0', 'TypeScript-ThirdPartyNotices.txt',
    'Effect-LICENSE', 'Effect-ThirdPartyNotices.md'])
    assert.ok((await readFile(join(installed, file))).length > 0, file);
  assert.equal(manifest.version, release['.']);
  assert.equal(manifest.dependencies, undefined);
  // Release archives, MCPBs and inventories trust these records.
  const addon = await readFile(join(installed, 'bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node'));
  assert.equal(manifest.tracedecayStandalone.addonSha256, createHash('sha256').update(addon).digest('hex'));
  // The application and the engine exchange Effect values, so one version must serve both.
  assert.deepEqual(manifest.tracedecayStandalone.bundledPackages.map(({ name, version, license }) => [name, version, license]), [
    ['effect', workspaceManifest.devDependencies.effect, 'MIT'],
    ['typescript', dashboardRequire('typescript-compiler/package.json').version, 'Apache-2.0'],
  ]);
  assert.deepEqual(manifest.os, [process.platform]);
  assert.deepEqual(manifest.cpu, [process.arch]);
  const platform = process.env.TD_STANDALONE_PLATFORM;
  if (platform) {
    const architectures: Partial<Record<NodeJS.Architecture, string>> = { arm64: 'aarch64', x64: 'x86_64' };
    const platforms: Partial<Record<NodeJS.Platform, string>> = { darwin: 'macos', linux: 'linux', win32: 'windows' };
    const releaseArch = architectures[process.arch];
    const releaseOs = platforms[process.platform];
    assert.equal(`${releaseArch}-${releaseOs}`, platform);
  }
  if (process.platform === 'linux') {
    const report = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
    const glibc = report.header.glibcVersionRuntime;
    assert.equal(manifest.libc, glibc ? 'glibc' : 'musl');
    if (platform) assert.equal(manifest.libc, 'glibc');
  }
  const cli = join(installed, manifest.bin.tracedecay);
  const npmBin = join(modules, '.bin/tracedecay');
  if (process.platform === 'win32') {
    assert.ok((await readFile(npmBin + '.cmd', 'utf8')).includes(manifest.bin.tracedecay.replaceAll('/', '\\')));
  } else {
    assert.equal(await realpath(npmBin), cli);
  }

  const launch = (...args: string[]): Command => process.platform === 'win32'
    ? [process.execPath, [cli, ...args], workspace] : [npmBin, args, workspace];
  const inventory = await run(...launch('--list-operations'));
  assert.ok(Buffer.byteLength(inventory.stdout) < 65_536);
  const document: { format: number; operations: Operation[]; options: { name: string; flag: string; appliesTo: string[] }[] } = JSON.parse(inventory.stdout);
  assert.equal(document.format, 1);
  const operations = new Map(document.operations.map(op => [op.name, op]));
  assert.equal(operations.size, document.operations.length);
  console.log(`CLI inventory (${Buffer.byteLength(inventory.stdout)} bytes) ${[...operations.keys()].join(', ')}`);
  const { stdout: help } = await run(...launch('--help'));
  for (const { name, flag, usage } of operations.values()) {
    assert.equal(flag, name === 'file-impact' ? null : '--' + name);
    assert.ok(help.includes(usage), usage);
  }
  for (const { flag } of document.options) assert.ok(help.includes(flag), flag);
  const deadline = document.options.find(option => option.name === 'deadline-ms');
  assert.ok(deadline);
  for (const name of ['mcp', 'lsp']) assert.ok(deadline.appliesTo.includes(name), name);
  const exercised = new Set<string>();
  const inventoryFlag = (name: string) => {
    const op = operations.get(name);
    assert.ok(op, `Missing operation ${name}`);
    exercised.add(name);
    return op.flag;
  };
  const flag = (name: string) => {
    const value = inventoryFlag(name);
    assert.ok(value, `Missing flag for ${name}`);
    return value;
  };

  const automation = ['--automation-store', join(home, 'automation.sqlite'),
    '--automation-config', join(home, 'config.json'), '--automation-output', join(home, 'out')];
  await assert.rejects(run(process.execPath, [cli, '--automation', '{}'], workspace),
    error => execError(error) && error.code === 2 && error.stdout === '' && /^Usage: /.test(error.stderr));
  await assert.rejects(run(process.execPath, [cli, '--automation', '{}', ...automation], workspace),
    error => execError(error) && error.code === 1 && JSON.parse(error.stdout).state === 'invalid-input');
  const status = await run(...launch(flag('automation'), '{"operation":"status"}', ...automation));
  assert.equal(JSON.parse(status.stdout).settings.enabled, false);

  const source = declaration + 'pub fn caller() { target(); }\n';
  await writeFile(join(repository, 'lib.rs'), source);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repository, env, encoding: 'utf8' });
  git('init', '-q', '-b', 'main', '--template=');
  git('add', 'lib.rs');
  git('-c', 'commit.gpgsign=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-qm', 'standalone package fixture');

  const read = <Answer>(label: string, ...args: string[]): Answer =>
    runCli({ cli, env, root: consumer }, scratch, label, [repository, ...args]) as Answer;
  const symbols = read<Graph>('symbols', flag('project-code'), JSON.stringify({ operation: 'symbols', filePath: 'lib.rs' }));
  assert.deepEqual(symbols.nodes.map(row => row.name), ['target', 'caller']);
  assert.deepEqual(symbols.sourceDigests, [{
    path: 'lib.rs', digest: createHash('sha256').update(source).digest('hex'), verified: true,
  }]);
  // A code question loads one JavaScript bundle. A file it loaded later could come from an update made while a server runs.
  const codeLog = join(scratch, 'code-modules.json');
  await run(process.execPath, ['--import', moduleRecorder, cli, repository, flag('project-code'), '{"operation":"status"}'],
    { ...workspace, env: { ...env, TD_MODULE_LOG: codeLog } });
  assert.deepEqual(loadedModules(codeLog, installed), ['bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node',
    'plugin/t3/application.mjs', 'plugin/t3/hook.mjs', 'plugin/t3/standalone.mjs']);
  const survey = read<Survey>('survey', flag('survey'), JSON.stringify({ directory: '', offset: 0, branches: false }));
  assert.equal(survey.head, git('rev-parse', 'HEAD').trim());
  assert.deepEqual(survey.entries.map(row => row.path), ['lib.rs']);

  // Rooms and buildings drawn from TypeScript load the compiler from its own file.
  const typed = join(scratch, 'typed');
  await mkdir(typed);
  await writeFile(join(typed, 'greet.ts'), 'export function greet(name: string) { return name; }\n');
  execFileSync('git', ['init', '-q', '-b', 'main', '--template='], { cwd: typed, env });
  const { openStandaloneQueries } = await import(/* webpackIgnore: true */ pathToFileURL(cli).href) as {
    openStandaloneQueries(options: { root: string }): Effect.Effect<MapReader, unknown, Scope.Scope> };
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const reader = yield* openStandaloneQueries({ root: typed });
    const { head } = yield* reader.survey({ directory: '', offset: 0, branches: false });
    const room = yield* reader.worldPlaces({ head, path: 'greet.ts' });
    assert.equal(room.state, 'page');
    assert.match(Buffer.from(room.data, 'base64').toString(), /"name":"greet"/);
    const { buildings } = yield* reader.worldGraph({ head, paths: ['greet.ts'] });
    assert.deepEqual(buildings.map(({ path, functions }) => [path, functions]), [['greet.ts', 1]]);
  })));

  const history = join(scratch, 'decisions.sqlite');
  const note = 'Keep the installed caller stable';
  assert.equal(inventoryFlag('file-impact'), null);
  const saved = read<Impact>('save', 'lib.rs', 'target', '--history', history, '--remember', note);
  assert.equal(saved.analysis.state, 'ready');
  assert.deepEqual(saved.analysis.callers.map(row => [row.name, row.line]), [['caller', 2]]);
  assert.equal(saved.projectRevision, 1);
  assert.equal(saved.decisions.length, 1);
  assert.equal(saved.decisions[0].note, note);
  const reopened = read<Impact>('reopen', 'lib.rs', 'target', '--history', history);
  assert.deepEqual(reopened.decisions, saved.decisions);
  const decisions = <Answer>(label: string, request: object) => read<Answer>(label, '--history', history, flag('decisions'), JSON.stringify(request));
  const recalled = decisions<{ decisions: { note: string; source: string }[] }>('recall', { operation: 'recall', query: 'installed caller' });
  assert.deepEqual(recalled.decisions.map(row => [row.note, row.source]), [[note, 'matching']]);
  assert.deepEqual(decisions('retract', { operation: 'retract', path: 'lib.rs', revision: 1 }),
    { path: 'lib.rs', revision: 1, retracted: true });
  assert.deepEqual(read<Impact>('retracted', 'lib.rs', 'target', '--history', history).decisions, []);
  assert.deepEqual(read('adopt','--history', history, flag('adopt-history')), { moved: 0, projectRevision: 1 });

  const catalog: { events: { identity: string; support: string; request: { session_id: string; turn_id: string } }[] } = JSON.parse(await readFile(new URL('../../../../tests/fixtures/packaged_host_events/codex.json', import.meta.url), 'utf8'));
  const stop = catalog.events.find(event => event.identity === 'stop' && event.support === 'native')?.request;
  assert.ok(stop);
  const capture = (operation: string) => runCli({ cli, env, root: consumer }, scratch, operation,
    [repository, '--history', join(scratch, 'capture.sqlite'), flag('conversation')],
    { input: JSON.stringify({ operation, provider: 'codex', sessionId: stop.session_id }) }) as { state: string; cursor: number };
  const grant = capture('capture-grant');
  assert.equal(grant.state, 'enabled');
  assert.deepEqual(capture('capture-status'), grant);
  const observed = runCli({ cli, env, root: consumer }, scratch, 'observe',
    [repository, '--history', join(scratch, 'capture.sqlite'), flag('hook'), 'codex'],
    { input: JSON.stringify({ ...stop, cwd: repository }) }) as { runId: string; sources: [{ role: string }, ...unknown[]] };
  assert.equal(observed.runId, 'Stop:id:' + stop.turn_id);
  assert.equal(observed.sources[0].role, 'assistant');
  assert.equal(capture('capture-status').cursor, 1);
  // A native delivery through the installed command loads the hook bundles alone.
  const moduleLog = join(scratch, 'hook-modules.json');
  const native = run(process.execPath, ['--import', moduleRecorder, cli, repository, flag('hook'), 'codex'], {
    ...workspace, env: { ...env, TRACEDECAY_HOOK_HISTORY: join(scratch, 'capture.sqlite'), TD_MODULE_LOG: moduleLog },
  });
  assert.ok(native.child.stdin);
  native.child.stdin.end(JSON.stringify({ ...stop, turn_id: stop.turn_id + '-native', cwd: repository }));
  assert.deepEqual(await native, { stdout: '', stderr: '' });
  assert.deepEqual(loadedModules(moduleLog, installed), ['plugin/t3/hook.mjs', 'plugin/t3/hookCapture.mjs', 'plugin/t3/standalone.mjs']);
  // Nor do the hook bundles hold the other commands' code: their usage text,
  // options and protocols appear only in the application bundle.
  const bundle = (name: string) => readFile(join(installed, 'plugin/t3', name), 'utf8');
  const hookBundle = await bundle('hook.mjs') + await bundle('hookCapture.mjs');
  const applicationBundle = await bundle('application.mjs');
  for (const marker of ['tracedecay --help | --list-operations', 'dashboard-map', 'automation-store', 'tools/list',
    'textDocument/didOpen', 'createReader']) {
    assert.ok(applicationBundle.includes(marker), marker);
    assert.ok(!hookBundle.includes(marker), `a hook bundle contains ${JSON.stringify(marker)}`);
  }
  assert.equal(capture('capture-status').cursor, 2);

  const changed = source + '#[test]\nfn reaches_target() { caller(); }\n';
  await writeFile(join(repository, 'lib.rs'), changed);
  const digest = createHash('sha256').update(changed).digest('hex');
  const exact = read('source', flag('source'), JSON.stringify({ symbol: target }));
  assert.partialDeepStrictEqual(exact, { state: 'source', text: declaration, digest, checkoutPath: repository });
  const window = { path: 'lib.rs', startLine: 3, endLine: 4 };
  const range = read('range', flag('source-range'), JSON.stringify(window));
  assert.partialDeepStrictEqual(range, { text: changed.slice(source.length), digest });
  const foreign = runCli({ cli, env, root: consumer }, scratch, 'foreign-range', [
    repository, flag('source-range'), JSON.stringify({ ...window, checkoutPath: scratch }),
  ], { status: 1 }) as { state: string };
  assert.equal(foreign.state, 'invalid-input');

  await assert.rejects(run(...launch(repository, flag('dashboard'))),
    error => execError(error) && error.code === 1 && JSON.parse(error.stdout).state === 'unavailable');
  const server = (name: string) => launch(repository, flag(name), '--deadline-ms', '30000');
  // Both child checks used the parent's installed fixture and ran before the inventory assertion.
  const failures: Error[] = [];
  for (const [name, check] of [
    ['MCP lists the shared schemas and reads only the selected checkout', () =>
      checkMcp(server('mcp'), repository, manifest.version, operations, digest)],
    ['LSP resolves saved and unsaved calls and restores disk state on close', () =>
      checkLsp(server('lsp'), repository, manifest.version)],
  ] as const) {
    try {
      await check();
    } catch (cause) {
      failures.push(new Error(name, { cause }));
    }
  }
  try {
    assert.deepEqual(exercised, new Set(operations.keys()));
  } catch (cause) {
    failures.push(new Error('The installed package exercises every advertised operation', { cause }));
  }
  if (failures.length) throw new AggregateError(failures, 'Standalone package checks failed');
});
