import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { appendFile, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { cpus, tmpdir, totalmem } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { promisify } from 'node:util';
import * as Effect from 'effect/Effect';
import { identity } from '../src/schema.ts';
import { recordPrompt, providerJournal, recoveryHost, turnInput } from './deliveryRecoveryFixture.mjs';
import { currentFixtureHost } from './fixtureHost.mjs';
import { installedTest } from './installedRestart.mjs';
import { cancelParity } from './portableParityCancellation.mjs';
import { parityStandalone } from './portableParityRuntime.mjs';
import { delta, distribution, machine, mcpSession, processSnapshot, runStandalone, sha256 } from './surfaceOverheadProbe.mjs';

// Opt-in measurement of the retained hosted reader, a retained standalone MCP session and
// one-shot standalone CLI processes over the same physical checkouts, bytes and requests.
// Each phase appends one JSON line to TD_SURFACE_REPORT. Correctness invariants are
// asserted after the line is written, so a failing run still leaves its evidence.
const report = process.env.TD_SURFACE_REPORT;
const trials = Number(process.env.TD_SURFACE_TRIALS ?? 5);
const idleMs = Number(process.env.TD_SURFACE_IDLE_MS ?? 5000);
const fixture = resolve(import.meta.dirname, '../../../crates/tracedecay-code-extraction/fixtures/typescript-monorepo');
const target = JSON.parse(process.env.TD_SURFACE_TARGET ?? 'null') ?? {
  path: 'apps/web/src/report.helpers.ts', symbol: 'buildReport',
  testPath: 'apps/web/test/report.helpers.test.ts', other: 'packages/shared/src/math.ts',
};
const projectId = 'surface-overhead';
const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
  ...args], { cwd, encoding: 'utf8', env: gitEnv, maxBuffer: 256 * 1024 * 1024 }).trim();
const requires = !report || !process.env.T3_ROOT ? 'Set TD_SURFACE_REPORT and T3_ROOT to measure the surfaces.' : false;
const append = row => appendFile(report, JSON.stringify(row) + '\n');
const checkouts = root => ({ main: join(root, 'main'), left: join(root, 'left'), right: join(root, 'right') });

// Remove volatile fields and replace node IDs with source addresses before comparing answers.
export function comparable(answer) {
  if (!answer?.index) return answer;
  const { index: { generation, indexedAt, ...index }, stats, nodes, edges, matches, selection,
    unresolvedReferences, symbolGroups, files, sourceDigests, ...rest } = answer;
  const strip = ({ id, ...node }) => node;
  const byId = new Map([...nodes, ...matches.map(row => row.symbol), ...selection.candidates].map(node => [node.id, node]));
  const address = id => {
    const node = byId.get(id);
    return node ? `${node.path}:${node.name}:${node.startLine}:${node.startColumn}` : 'unlisted';
  };
  const sorted = rows => rows.map(row => JSON.stringify(row)).sort();
  const addresses = ids => ids.map(address).sort();
  return {
    ...rest, index, stats: stats && { ...stats, lastUpdated: null },
    nodes: sorted(nodes.map(strip)), files: sorted(files), sourceDigests: sorted(sourceDigests),
    matches: sorted(matches.map(({ symbol, ...row }) => ({ ...row, symbol: strip(symbol) }))),
    selection: { state: selection.state, candidates: sorted(selection.candidates.map(strip)) },
    edges: sorted(edges.map(({ source, target, candidateTargets, ...edge }) =>
      ({ ...edge, source: address(source), target: address(target), candidateTargets: addresses(candidateTargets) }))),
    unresolvedReferences: sorted(unresolvedReferences.map(({ from, candidates, ...row }) =>
      ({ ...row, from: address(from), candidates: addresses(candidates) }))),
    symbolGroups: symbolGroups && sorted(symbolGroups.map(group => ({ symbol: address(group.symbol),
      callers: addresses(group.callers), tests: addresses(group.tests) }))),
  };
}
const differences = (left, right) => {
  const a = comparable(left) ?? {};
  const b = comparable(right) ?? {};
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter(key => JSON.stringify(a[key]) !== JSON.stringify(b[key])).sort();
};

// Score an answer against independently hashed bytes. A partial answer citing the
// pre-save digest, or a partial freshness answer at the pre-save generation, claims
// the old generation is current.
function classify(answer, { path, before, after, probe, generationBefore }) {
  if (answer.error) return 'error';
  const value = answer.value;
  if (!value || answer.isError) return 'refused';
  if (typeof value.state === 'string') {
    if (value.state === 'stale') return value.indexedDigest === before && value.currentDigest === after
      ? 'explicit-stale' : 'stale-digest-mismatch';
    if (value.state !== 'source') return value.state;
    return value.digest === after ? 'correct' : value.digest === before ? 'old-marked-current' : 'foreign-digest';
  }
  const { state, changedPaths, generation } = value.index;
  if (state === 'stale') return changedPaths.includes(path) ? 'explicit-stale' : 'stale-other-path';
  if (state === 'unindexed') return 'unknown';
  if (value.operation === 'freshness') {
    return generationBefore === undefined || generation > generationBefore ? 'current' : 'old-marked-current';
  }
  const row = value.sourceDigests.find(entry => entry.path === path);
  if (!row) return 'uncited';
  if (row.digest === before) return 'old-marked-current';
  if (row.digest !== after) return 'foreign-digest';
  if (!row.verified) return 'unverified';
  if (probe && value.operation === 'symbols' && !value.nodes.some(node => node.name === probe)) return 'digest-without-symbol';
  return 'correct';
}

async function prepareCheckouts(root) {
  let source = process.env.TD_SURFACE_REPOSITORY;
  if (!source) {
    source = join(root, 'source');
    await cp(fixture, source, { recursive: true });
    git(source, 'init', '-q', '-b', 'main', '--template=');
    git(source, 'add', '.');
    git(source, 'commit', '-qm', 'fixture');
  }
  const { main, left, right } = checkouts(root);
  git(root, 'clone', '--quiet', '--shared', source, main);
  // The cancellation probe replaces info/exclude with a FIFO; the clone template's copy is inert.
  await rm(join(main, '.git/info/exclude'), { force: true });
  git(main, 'worktree', 'add', '-q', '-b', 'surface-left', left);
  git(main, 'worktree', 'add', '-q', '-b', 'surface-right', right);
  const tree = git(main, 'ls-tree', '-r', '-l', 'HEAD').split('\n').filter(Boolean);
  return { source: process.env.TD_SURFACE_REPOSITORY ? source : 'typescript-monorepo fixture',
    head: git(main, 'rev-parse', 'HEAD'), trackedFiles: tree.length,
    trackedBytes: tree.reduce((sum, line) => sum + (Number(line.split(/\s+/)[3]) || 0), 0) };
}

async function installStandalone(scratch, installation, resources) {
  const tarball = process.env.TD_STANDALONE_TARBALL;
  if (!tarball) {
    const packaged = await parityStandalone(scratch, installation, resources);
    return { ...packaged, kind: 'package-standalone.mjs from the hosted addon bytes', addonSha256: packaged.pin };
  }
  const consumer = join(scratch, 'consumer');
  const home = join(scratch, 'standalone-home');
  await Promise.all([mkdir(consumer), mkdir(home)]);
  const env = { PATH: [dirname(process.execPath), '/usr/bin:/bin'].join(delimiter), HOME: home, CODEX_HOME: home,
    XDG_CONFIG_HOME: home, TMPDIR: scratch, NODE_NO_WARNINGS: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    npm_config_cache: join(scratch, 'npm-cache'), npm_config_update_notifier: 'false' };
  const npm = join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js');
  await promisify(execFile)(process.execPath, [npm, 'install', '--prefix', consumer, '--offline', '--ignore-scripts',
    '--no-audit', '--no-fund', resolve(tarball)], { env, cwd: scratch, timeout: 120_000 });
  const installed = join(consumer, 'node_modules/@tracedecay/standalone');
  const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
  return { kind: 'npm-installed release archive', root: installed, env, cli: join(installed, manifest.bin.tracedecay),
    version: manifest.version, archiveSha256: sha256(await readFile(tarball)),
    addonSha256: manifest.tracedecayStandalone.addonSha256 };
}

const measuredTest = installedTest(import.meta.filename);

measuredTest('hosted, retained standalone and one-shot standalone readers over the same checkouts and saved edits', {
  skip: requires, phases: 2, timeout: Number(process.env.TD_SURFACE_TIMEOUT_MS ?? 1_800_000),
}, async (t, { root, phase, previous }) => {
  root = await realpath(root);
  // The host and its worker processes, without the standalone processes this test starts.
  const standalonePids = new Set();
  const hostSnapshot = () => processSnapshot(process.pid, standalonePids);
  const paths = checkouts(root);
  const file = join(paths.main, target.path);
  const processStart = hostSnapshot();
  const repository = phase ? previous.repository : await prepareCheckouts(root);
  const original = await readFile(join(paths.left, target.path), 'utf8');
  const declarationLine = original.split('\n').findIndex(line =>
    new RegExp(`function\\s+${RegExp.escape(target.symbol)}\\b`).test(line)) + 1;
  assert.ok(declarationLine > 0, `${target.symbol} is not declared in ${target.path}`);
  const selector = { name: target.symbol, filePath: target.path };
  const queries = {
    search: { operation: 'search', text: target.symbol, limit: 20 },
    symbols: { operation: 'symbols', filePath: target.path },
    callers: { operation: 'callers', symbol: selector, limit: 50 },
    references: { operation: 'references', symbol: selector, limit: 50 },
    impact: { operation: 'impact', symbol: selector, limit: 50 },
    tests: { operation: 'tests', symbol: selector, limit: 50 },
    affected: { operation: 'affected', filePath: target.path, lineRanges: [{ start: declarationLine, end: declarationLine }], limit: 20 },
  };
  let restartProbe;
  if (phase) {
    // An offline save while no host runs. HEAD stays put.
    restartProbe = 'surfaceRestartProbe';
    await appendFile(file, `\nexport function ${restartProbe}() {\n  return 0;\n}\n`);
    assert.equal(git(paths.main, 'rev-parse', 'HEAD'), repository.head);
  }
  const hostStart = performance.now();
  const host = await currentFixtureHost(t, projectId, root);
  const hostImportMs = performance.now() - hostStart;
  const owners = Object.fromEntries(Object.entries(paths).map(([name, checkout]) =>
    [name, { checkout, scope: { environmentId: host.environmentId, projectId, threadId: 'surface-' + name } }]));
  if (!phase) {
    await host.run(Effect.gen(function* () {
      yield* host.createProjectAt(projectId, paths.main);
      yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated(owners.main.scope),
        ...['left', 'right'].map(name => host.threadCreated(owners[name].scope,
          { worktreePath: paths[name], branch: 'surface-' + name }))] });
    }), host.infrastructure);
  }
  const row = { phase, repository, target: { ...target, declarationLine }, trials, node: process.version,
    platform: `${process.platform}-${process.arch}`, cpus: cpus().length, cpuModel: cpus()[0]?.model ?? null,
    totalMemoryMiB: Math.round(totalmem() / 1048576), machineBefore: machine(),
    t3Revision: git(process.env.T3_ROOT, 'rev-parse', 'HEAD'), federationManifestSha256: process.env.TD_QUALIFY_SHA256 ?? null,
    installed: !!process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE, hostImportMs, processStart };
  const failures = [];
  let endedAt;
  const activationStart = performance.now();
  await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    row.activationMs = performance.now() - activationStart;
    const [active] = runtime.catalog;
    assert.equal(active?.available, true, 'TraceDecay failed to activate');
    const installation = yield* host.Runtime.InstalledFeatures;
    const release = installation?.selection.plugins[0].release;
    const resources = release?.projectWorkers[0].resources ?? host.resources;
    row.release = { pluginId: active.pluginId, releaseId: active.releaseId, generation: active.generation,
      hostedEffect: release?.effectVersion ?? null,
      hostedAddonSha256: resources.find(entry => entry.localId === 'addon').gzip.sha256 };
    const execute = Effect.runPromiseWith(yield* Effect.context());
    let requests = 0;
    const hostedEffect = (input, scope) => runtime.invoke({ pluginId: active.pluginId, releaseId: active.releaseId,
      hostApiVersion: active.hostApiVersion, generation: active.generation, operationId: 'code-query',
      operationVersion: '1', input, scope, requestId: `surface-${phase}-${++requests}`, deadlineMs: 30_000,
    }, host.principal).pipe(Effect.map(result => result.value));
    const hosted = async (input, who = owners.main) => {
      const before = hostSnapshot();
      const start = performance.now();
      try {
        const value = await execute(hostedEffect(input, who.scope));
        return { value, ms: performance.now() - start, usage: delta(before, hostSnapshot()) };
      } catch (error) {
        const ms = performance.now() - start;
        const { _tag, code, retryable, requestId } = error ?? {};
        return { error: JSON.stringify({ _tag, code, retryable, requestId, message: error?.message?.slice(0, 300) }), ms };
      }
    };

    yield* Effect.promise(() => (async () => {
      const scratch = join(root, `standalone-${phase}`);
      await mkdir(scratch);
      const standalone = await installStandalone(scratch, installation, resources);
      row.standalone = { kind: standalone.kind, version: standalone.version, archiveSha256: standalone.archiveSha256 ?? null,
        addonSha256: standalone.addonSha256, sameAddonBytes: standalone.addonSha256 === row.release.hostedAddonSha256 };
      let label = 0;
      const cli = async (input, who = owners.main, options) => runStandalone(standalone, scratch, `cli-${++label}`,
        [who.checkout, '--project-code', JSON.stringify(input)], options);
      const mcpStart = hostSnapshot();
      const mcp = await mcpSession(standalone, scratch, paths.main);
      t.after(() => mcp.kill());
      standalonePids.add(mcp.pid);
      const mcpQuery = async input => {
        const before = mcp.snapshot();
        const answer = await mcp.call('tracedecay_project_code', input);
        return { ...answer, usage: delta(before, mcp.snapshot()) };
      };
      const surfaces = { hosted, mcp: mcpQuery, cli };
      const order = rotation => Object.keys(surfaces).map((_, index, keys) => keys[(index + rotation) % keys.length]);
      const bytes = async (path = file) => sha256(await readFile(path));
      row.mcpReadyMs = mcp.readyMs;
      row.mcpParentDelta = delta(mcpStart, hostSnapshot());

      if (phase) {
        // Restart: the first answer after a new host process and an offline save.
        const after = await bytes();
        const restart = [];
        for (let trial = 0; trial <= trials; trial++) {
          for (const surface of order(trial)) {
            const answer = await surfaces[surface](queries.symbols);
            restart.push({ trial, surface, ms: answer.ms, usage: answer.usage ?? null,
              generation: answer.value?.index?.generation ?? null,
              class: classify(answer, { path: target.path, before: previous.finalDigest, after, probe: restartProbe }) });
          }
        }
        const checkoutsAfterRestart = [];
        for (const name of ['left', 'right', 'main']) {
          const freshness = await hosted({ operation: 'freshness' }, owners[name]);
          const answer = await hosted(queries.symbols, owners[name]);
          checkoutsAfterRestart.push({ checkout: name, freshness: freshness.value?.index.state, ms: answer.ms,
            class: classify(answer, { path: target.path, before: null, after: await bytes(join(paths[name], target.path)) }) });
        }
        Object.assign(row, { restart, checkoutsAfterRestart });
        row.mcpClose = await mcp.close();
        return;
      }

      // Cold: the first request each surface ever sees for this checkout.
      const digest = await bytes();
      row.cold = {};
      for (const surface of Object.keys(surfaces)) {
        const answer = await surfaces[surface](queries.affected);
        row.cold[surface] = { ms: answer.ms, usage: answer.usage ?? null, filesIndexed: answer.value?.coverage?.filesIndexed,
          filesListed: answer.value?.coverage?.filesListed, generation: answer.value?.index?.generation,
          class: classify(answer, { path: target.path, before: null, after: digest }) };
      }
      row.afterCold = hostSnapshot();

      // Semantics: the same requests through each surface, compared after removing IDs and generations.
      row.semantics = {};
      for (const [name, input] of Object.entries(queries)) {
        const answers = {};
        for (const surface of Object.keys(surfaces)) {
          answers[surface] = await surfaces[surface](input, ...(surface === 'cli' ? [owners.main, { expectFailure: true }] : []));
        }
        const value = answers.hosted.value;
        row.semantics[name] = {
          selection: value?.selection.state, nodes: value?.nodes.length, edges: value?.edges.length,
          coverage: value?.coverage.state, filesIndexed: value?.coverage.filesIndexed,
          resultLimitReached: value?.coverage.resultLimitReached,
          declarationFound: value?.nodes.some(node => node.name === target.symbol && node.path === target.path)
            || value?.matches.some(match => match.symbol.name === target.symbol),
          testFound: !!target.testPath && !!value?.nodes.some(node => node.path === target.testPath),
          callerPaths: [...new Set(value?.edges.filter(edge => edge.kind === 'calls')
            .map(edge => value.nodes.find(node => node.id === edge.source)?.path).filter(Boolean))].slice(0, 10),
          mcpDiffers: differences(value, answers.mcp.value), cliDiffers: differences(value, answers.cli.value),
          ms: Object.fromEntries(Object.entries(answers).map(([surface, answer]) => [surface, answer.ms])),
          refusals: Object.fromEntries(Object.entries(answers).filter(([, answer]) => answer.error || answer.isError || answer.code)
            .map(([surface, answer]) => [surface, answer.error ?? answer.value?.state ?? answer.value?.reason ?? answer.stderr])),
        };
      }

      // Retained warm (hosted, MCP) and fresh-process (CLI) repeats on unchanged code, interleaved.
      row.repeat = [];
      for (let trial = 0; trial < trials * 2; trial++) {
        for (const surface of order(trial)) {
          const answer = await surfaces[surface](queries.affected);
          row.repeat.push({ trial, surface, ms: answer.ms, usage: answer.usage ?? null,
            generation: answer.value?.index.generation ?? null,
            class: classify(answer, { path: target.path, before: null, after: digest }) });
        }
      }
      row.afterRepeat = hostSnapshot();

      // Saved edits at unchanged HEAD. Odd trials ask for freshness first, even trials ask for the graph first.
      row.edits = [];
      for (let trial = 1; trial <= trials; trial++) {
        const before = await bytes();
        const probe = `surfaceProbe${trial}`;
        const generations = {};
        for (const surface of ['hosted', 'mcp']) {
          generations[surface] = (await surfaces[surface]({ operation: 'freshness' })).value?.index.generation;
        }
        await appendFile(file, `\nexport function ${probe}() {\n  return ${trial};\n}\n`);
        const savedAt = performance.now();
        const after = await bytes();
        assert.notEqual(after, before);
        assert.equal(git(paths.main, 'rev-parse', 'HEAD'), repository.head);
        const freshnessFirst = trial % 2 === 1;
        for (const surface of order(trial)) {
          const steps = freshnessFirst ? ['freshness', 'source', 'symbols', 'source'] : ['symbols', 'freshness', 'source'];
          const surfaceStart = performance.now();
          const timeline = [];
          for (const step of steps) {
            let answer;
            if (step === 'freshness') answer = await surfaces[surface]({ operation: 'freshness' });
            else if (step === 'symbols') answer = await surfaces[surface](queries.symbols);
            else if (surface === 'mcp') answer = await mcp.call('tracedecay_code_source', { symbol: selector });
            else if (surface === 'cli') answer = await runStandalone(standalone, scratch, `cli-${++label}`,
              [paths.main, '--source', JSON.stringify({ symbol: selector })], { expectFailure: true });
            else continue; // The hosted catalog exposes no source-text read; its file evidence is the digest.
            const completed = performance.now();
            timeline.push({ step, ms: answer.ms, sinceSurfaceStartMs: completed - surfaceStart, sinceSaveMs: completed - savedAt,
              generation: answer.value?.index?.generation ?? null,
              state: answer.value?.index?.state ?? answer.value?.state ?? null,
              changedPaths: answer.value?.index?.changedPaths ?? null,
              class: classify(answer, { path: target.path, before, after, probe, generationBefore: generations[surface] }) });
          }
          const first = match => timeline.find(match)?.sinceSurfaceStartMs ?? null;
          row.edits.push({ trial, surface, freshnessFirst, before, after, generationBefore: generations[surface] ?? null,
            firstResponseMs: timeline[0]?.sinceSurfaceStartMs ?? null,
            firstStaleOrUnknownMs: first(step => ['explicit-stale', 'unknown'].includes(step.class)),
            firstCorrectMs: first(step => step.class === 'correct'),
            oldMarkedCurrent: timeline.filter(step => step.class === 'old-marked-current').length, timeline });
        }
      }
      row.finalDigest = await bytes();

      // Controls: unchanged freshness, identical bytes rewritten, a missing symbol and malformed input.
      const current = await readFile(file);
      row.controls = { unchanged: {}, rewrite: {}, missing: {}, invalid: {} };
      for (const surface of Object.keys(surfaces)) {
        const unchanged = await surfaces[surface]({ operation: 'freshness' });
        row.controls.unchanged[surface] = { state: unchanged.value?.index.state, changedFiles: unchanged.value?.index.changedFiles };
      }
      const retained = ['hosted', 'mcp'];
      const generationBefore = {};
      for (const surface of retained) generationBefore[surface] = (await surfaces[surface](queries.symbols)).value?.index.generation;
      await writeFile(file, current);
      for (const surface of retained) {
        const fresh = await surfaces[surface]({ operation: 'freshness' });
        const reread = await surfaces[surface](queries.symbols);
        row.controls.rewrite[surface] = { state: fresh.value?.index.state, changedPaths: fresh.value?.index.changedPaths,
          generationBefore: generationBefore[surface], generationAfter: reread.value?.index.generation,
          class: classify(reread, { path: target.path, before: null, after: sha256(current) }) };
      }
      const missing = { operation: 'callers', symbol: { name: 'surfaceOverheadMissingName' } };
      const invalid = { operation: 'callers' };
      for (const surface of Object.keys(surfaces)) {
        const options = surface === 'cli' ? [owners.main, { expectFailure: true }] : [];
        const absent = await surfaces[surface](missing, ...options);
        const malformed = await surfaces[surface](invalid, ...options);
        row.controls.missing[surface] = { selection: absent.value?.selection?.state ?? null, isError: !!absent.isError,
          code: absent.code ?? null, error: absent.error ?? null };
        row.controls.invalid[surface] = { answered: !!malformed.value?.index, isError: !!malformed.isError,
          code: malformed.code ?? null, error: malformed.error ?? null };
      }

      // Unchanged code with a request that brings another file into the hosted sample.
      const sample = [];
      for (const input of [{ operation: 'freshness' }, { operation: 'symbols', filePath: target.other },
        { operation: 'freshness' }, queries.symbols, { operation: 'freshness' }]) {
        const answer = await hosted(input);
        sample.push({ operation: input.operation, filePath: input.filePath ?? null, ms: answer.ms,
          state: answer.value?.index.state, generation: answer.value?.index.generation,
          changedPaths: answer.value?.index.changedPaths, filesIndexed: answer.value?.coverage.filesIndexed });
      }
      row.sampleChange = sample;

      // Three physical checkouts, one more than the native helper retains.
      row.alternation = [];
      for (let round = 0; round < trials; round++) {
        for (const name of ['main', 'left', 'right']) {
          const fresh = await hosted({ operation: 'freshness' }, owners[name]);
          const answer = await hosted(queries.symbols, owners[name]);
          const local = await cli(queries.symbols, owners[name]);
          const digestNow = await bytes(join(paths[name], target.path));
          row.alternation.push({ round, checkout: name, retained: fresh.value?.index.state, hostedMs: answer.ms,
            cliMs: local.ms, generation: answer.value?.index.generation, usage: answer.usage,
            hostedClass: classify(answer, { path: target.path, before: null, after: digestNow }),
            cliClass: classify(local, { path: target.path, before: null, after: digestNow }) });
        }
      }
      row.afterAlternation = hostSnapshot();

      if (process.platform !== 'win32') {
        row.cancellation = await execute(cancelParity(paths.main, standalone, queries.affected,
          hostedEffect(queries.affected, owners.main.scope)));
        const fresh = await hosted({ operation: 'freshness' });
        const recovered = await hosted(queries.affected);
        Object.assign(row.cancellation, { freshnessAfter: fresh.value?.index.state, recoveryMs: recovered.ms,
          recoveryClass: classify(recovered, { path: target.path, before: null, after: row.finalDigest }) });
      }

      // Idle, then edits to a registered but unqueried checkout and to an unregistered directory.
      const idle = async work => {
        const self = hostSnapshot();
        const server = mcp.snapshot();
        const started = performance.now();
        await Promise.all([sleep(idleMs), work?.()]);
        return { ms: performance.now() - started, host: delta(self, hostSnapshot()), mcp: delta(server, mcp.snapshot()),
          hostTree: hostSnapshot()?.tree ?? null, hostChildren: hostSnapshot()?.children ?? null };
      };
      const unrelated = join(root, 'unrelated');
      await mkdir(unrelated);
      const churn = async directory => {
        for (let edit = 0; edit < 20; edit++) {
          await writeFile(join(directory, `churn-${edit % 4}.ts`), `export const churn = ${edit};\n`);
          await sleep(idleMs / 20);
        }
      };
      row.idle = {
        quiet: await idle(),
        registeredCheckoutEdits: await idle(() => churn(paths.right)),
        unregisteredEdits: await idle(() => churn(unrelated)),
      };
      row.idle.mainAfter = (await hosted({ operation: 'freshness' })).value?.index;
      row.mcpBeforeClose = mcp.snapshot();
      row.mcpClose = await mcp.close();
    })().catch(error => { row.error = String(error?.stack ?? error).slice(0, 4000); }));
    endedAt = performance.now();
  }));
  row.hostShutdownMs = performance.now() - endedAt;
  row.afterShutdown = hostSnapshot();
  row.machineAfter = machine();

  // Summaries recorded beside the raw rows.
  const by = (rows, key, value = row => row.ms) => Object.fromEntries([...new Set(rows.map(row => row[key]))]
    .map(group => [group, distribution(rows.filter(row => row[key] === group).map(value))]));
  if (row.error) {
    // Keep the partial rows; the error is asserted below.
  } else if (phase) {
    row.summary = { restart: by(row.restart.filter(sample => sample.trial > 0), 'surface'),
      firstAfterRestart: Object.fromEntries(row.restart.filter(sample => sample.trial === 0).map(sample => [sample.surface, sample.ms])) };
  } else {
    row.summary = {
      repeat: by(row.repeat, 'surface'),
      firstCorrectAfterSave: by(row.edits, 'surface', edit => edit.firstCorrectMs),
      firstStaleOrUnknownAfterSave: by(row.edits, 'surface', edit => edit.firstStaleOrUnknownMs),
      alternationHosted: by(row.alternation, 'retained', sample => sample.hostedMs),
      alternationCli: distribution(row.alternation.map(sample => sample.cliMs)),
      hostedEvictions: row.alternation.filter(sample => sample.retained === 'unindexed').length,
    };
  }
  await append(row);
  assert.equal(row.error, undefined);

  const samples = phase ? row.restart : [...Object.values(row.cold), ...row.repeat, ...row.edits.flatMap(edit => edit.timeline),
    ...row.alternation.flatMap(sample => [{ class: sample.hostedClass }, { class: sample.cliClass }])];
  failures.push(...samples.filter(sample => ['old-marked-current', 'foreign-digest', 'error'].includes(sample.class))
    .map(sample => JSON.stringify(sample)));
  if (!phase) {
    for (const edit of row.edits) if (edit.firstCorrectMs === null) failures.push(`no correct answer: ${edit.surface} trial ${edit.trial}`);
  }
  assert.deepEqual(failures, []);
  assert.equal(git(paths.main, 'rev-parse', 'HEAD'), repository.head);
  return { repository, finalDigest: phase ? null : row.finalDigest };
});

test('delivery history finds an older accepted or uncertain send among unrelated receipts', {
  skip: requires, timeout: 900_000,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-surface-receipts-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const count = Number(process.env.TD_SURFACE_RECEIPTS ?? 1000);
  const host = await recoveryHost(t, root);
  const row = { receipts: count, provider: 'recorded fixture journal; no provider process or network send' };
  await host.run(Effect.gen(function* () {
    yield* host.seed;
    const coordinator = yield* host.ContextCoordinator;
    const store = yield* host.ContextDeliveryStore;
    const uncertain = turnInput('surface-uncertain');
    const accepted = turnInput('surface-accepted');
    yield* host.start(uncertain.turn);
    const lost = new Error('The provider acknowledgement was lost.');
    const record = input => recordPrompt(root, input.turn);
    assert.equal(yield* coordinator.deliver(uncertain, context => record(uncertain)(context)
      .pipe(Effect.andThen(Effect.fail(lost))), () => 'uncertain').pipe(Effect.flip), lost);
    yield* host.start(accepted.turn);
    yield* coordinator.deliver(accepted, record(accepted), () => 'uncertain');
    const sends = [];
    for (let index = 0; index < count; index++) {
      const input = turnInput('surface-unrelated-' + index);
      yield* host.start(input.turn);
      const start = performance.now();
      yield* coordinator.deliver(input, record(input), () => 'uncertain');
      sends.push(performance.now() - start);
    }
    row.unrelatedDeliveryMs = distribution(sends);
    row.lookups = {};
    for (const [name, input] of Object.entries({ uncertain, accepted })) {
      let start = performance.now();
      const page = yield* store.query(host.scope, identity.pluginId, { messageId: input.turn.messageId });
      const filteredMs = performance.now() - start;
      assert.deepEqual(page.items.map(item => [item.receipt.messageId, item.receipt.status]), [[input.turn.messageId, name]]);
      start = performance.now();
      let pages = 0;
      let cursor;
      let found;
      do {
        const next = yield* store.query(host.scope, identity.pluginId, cursor ? { cursor } : {});
        pages++;
        found = next.items.find(item => item.receipt.messageId === input.turn.messageId);
        cursor = next.nextCursor;
      } while (!found && cursor);
      const unfilteredMs = performance.now() - start;
      const sameAttempt = yield* coordinator.checkReplay(input.turn).pipe(Effect.flip);
      const retry = { ...input, turn: { ...input.turn, attemptId: 'retry-' + input.turn.attemptId,
        providerThreadId: 'replacement-provider' } };
      yield* host.retry(retry.turn);
      const retried = yield* coordinator.deliver(retry, record(retry), () => 'uncertain').pipe(
        Effect.as('sent'), Effect.catch(error => Effect.succeed('refused: ' + (error.reason ?? String(error)))));
      row.lookups[name] = { filteredMs, filteredPages: 1, coverage: page.coverage, unfilteredPages: pages,
        unfilteredMs, foundUnfiltered: !!found, sameAttemptRefusal: sameAttempt.reason, newAttempt: retried };
    }
  }));
  const sent = (await readFile(providerJournal(root), 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  const withNote = messageId => sent.filter(entry => entry.messageId === messageId && entry.context).length;
  row.providerSends = sent.length;
  row.contextBytes = sent.reduce((sum, entry) => sum + Buffer.byteLength(entry.context ?? ''), 0);
  row.contextDeliveries = { uncertain: withNote('message-surface-uncertain'), accepted: withNote('message-surface-accepted') };
  await append({ delivery: row });
  assert.deepEqual(row.contextDeliveries, { uncertain: 1, accepted: 1 });
  assert.deepEqual(Object.values(row.lookups).map(lookup => lookup.sameAttemptRefusal), ['uncertain', 'already-delivered']);
});
