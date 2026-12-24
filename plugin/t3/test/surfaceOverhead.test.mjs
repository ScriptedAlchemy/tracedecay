import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { appendFile, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { cpus, tmpdir, totalmem } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import * as Effect from 'effect/Effect';
import { untracedTests } from '../src/core/projectCode.ts';
import { identity } from '../src/schema.ts';
import { note, recordPrompt, providerJournal, recoveryHost, turnInput } from './deliveryRecoveryFixture.mjs';
import { currentFixtureHost } from './fixtureHost.mjs';
import { installedTest } from './installedRestart.mjs';
import { cancelParity } from './portableParityCancellation.mjs';
import { checkInstalledEffect } from './portableParityRuntime.mjs';
import { checkoutAddon, engineResourceDirectory } from './engineResources.mjs';
import { comparable, editTimes, freshness, graph, refusals, relationPairs, successful, verdict, verifyJournal, verifySource } from './surfaceOverheadChecks.mjs';
import { cpuTickMs, delta, distribution, load, machine, mcpSession, processSnapshot, runStandalone, sha256 } from './surfaceOverheadProbe.mjs';

const report = process.env.TD_SURFACE_REPORT;
const trials = Number(process.env.TD_SURFACE_TRIALS ?? 5);
// Half the saves ask for the graph first and half check freshness first.
const saves = trials * 2;
const idleMs = Number(process.env.TD_SURFACE_IDLE_MS ?? 5000);
const providerDelays = [0, 250, 2000];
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

function requireInstallation() {
  for (const name of ['T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE', 'TD_QUALIFY_SHA256', 'TD_STANDALONE_TARBALL']) {
    assert.ok(process.env[name], 'Installed comparison requires ' + name);
  }
  assert.match(process.env.TD_QUALIFY_SHA256, /^[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(trials) && trials > 0, 'Expected positive TD_SURFACE_TRIALS');
  assert.ok(Number.isSafeInteger(idleMs) && idleMs > 0, 'Expected positive TD_SURFACE_IDLE_MS');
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
  assert.equal(git(main, 'rev-parse', 'HEAD'), git(source, 'rev-parse', 'HEAD'));
  const tree = git(main, 'ls-tree', '-r', '-l', 'HEAD').split('\n').filter(Boolean);
  return { source: process.env.TD_SURFACE_REPOSITORY ? source : 'typescript-monorepo fixture',
    evidence: process.env.TD_SURFACE_REPOSITORY ? 'real repository' : 'synthetic fixture',
    head: git(main, 'rev-parse', 'HEAD'), trackedFiles: tree.length,
    trackedBytes: tree.reduce((sum, line) => sum + (Number(line.split(/\s+/)[3]) || 0), 0) };
}

async function installStandalone(scratch) {
  const tarball = process.env.TD_STANDALONE_TARBALL;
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
  const addonSha256 = sha256(await readFile(checkoutAddon(installed)));
  assert.equal(addonSha256, manifest.tracedecayStandalone.addonSha256);
  return { kind: 'npm-installed release archive', root: installed, env, cli: join(installed, manifest.bin.tracedecay),
    version: manifest.version, archiveSha256: sha256(await readFile(tarball)),
    addonSha256 };
}

const measuredTest = installedTest(import.meta.filename);

measuredTest('hosted, retained standalone and one-shot standalone readers over the same checkouts and saved edits', {
  skip: requires, phases: 2, timeout: Number(process.env.TD_SURFACE_TIMEOUT_MS ?? 1_800_000),
}, async (t, { root, phase, previous }) => {
  requireInstallation();
  root = await realpath(root);
  // The driver hosts T3. Exclude the live MCP process from its snapshots.
  const standalonePids = new Set();
  const hostSnapshot = () => processSnapshot(process.pid, standalonePids);
  const paths = checkouts(root);
  const file = join(paths.main, target.path);
  const boundaries = {};
  const mark = label => {
    boundaries[label] = { atMs: performance.now(), machine: machine(), driver: hostSnapshot() };
  };
  mark('beforeCheckout');
  const repository = phase ? previous.repository : await prepareCheckouts(root);
  mark('afterCheckout');
  const assertHeads = () => {
    for (const path of Object.values(paths)) assert.equal(git(path, 'rev-parse', 'HEAD'), repository.head);
  };
  assertHeads();
  const bytes = async (path = file) => sha256(await readFile(path));
  const original = await readFile(join(paths.left, target.path), 'utf8');
  const declarationLine = original.split('\n').findIndex(line =>
    new RegExp(`function\\s+${RegExp.escape(target.symbol)}\\b`).test(line)) + 1;
  assert.ok(declarationLine > 0, `${target.symbol} is not declared in ${target.path}`);
  assert.equal(await bytes(), phase ? previous.finalDigest : sha256(original));
  assert.equal(await bytes(join(paths.right, target.path)), sha256(original));
  const selector = { name: target.symbol, filePath: target.path };
  const queries = {
    search: { operation: 'search', text: target.symbol, limit: 20 },
    // Every save adds a declaration at the end, where a shorter list would cut it off.
    symbols: { operation: 'symbols', filePath: target.path, limit: 200 },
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
  mark('beforeHostImport');
  const hostStart = performance.now();
  const host = await currentFixtureHost(t, projectId, root);
  const hostImportMs = performance.now() - hostStart;
  mark('afterHostImport');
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
  const row = { phase, repository, target: { ...target, declarationLine }, trials, cpuTickMs, node: process.version,
    platform: `${process.platform}-${process.arch}`, cpus: cpus().length, cpuModel: cpus()[0]?.model ?? null,
    totalMemoryMiB: Math.round(totalmem() / 1048576), boundaries, revision: git(import.meta.dirname, 'rev-parse', 'HEAD'),
    t3Revision: git(process.env.T3_ROOT, 'rev-parse', 'HEAD'), federationManifestSha256: process.env.TD_QUALIFY_SHA256 ?? null,
    selectionSha256: sha256(await readFile(join(process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE, 'selection.json'))),
    hostImportMs };
  let endedAt;
  mark('beforeActivation');
  const activationStart = performance.now();
  await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    row.activationMs = performance.now() - activationStart;
    mark('afterActivation');
    assert.equal(runtime.catalog.length, 1);
    const [active] = runtime.catalog;
    assert.equal(active?.available, true, 'TraceDecay failed to activate');
    const installation = yield* host.Runtime.InstalledFeatures;
    assert.ok(installation);
    yield* Effect.promise(() => checkInstalledEffect(installation, active));
    const release = installation.selection.plugins[0].release;
    const resources = release.projectWorkers[0].resources;
    row.release = { pluginId: active.pluginId, releaseId: active.releaseId, generation: active.generation,
      hostedEffect: release?.effectVersion ?? null,
      hostedAddonSha256: resources.find(entry => entry.localId === 'addon').gzip.sha256 };
    const execute = Effect.runPromiseWith(yield* Effect.context());
    let requests = 0;
    const hostedEffect = (input, scope) => runtime.invoke({ pluginId: active.pluginId, releaseId: active.releaseId,
      hostApiVersion: active.hostApiVersion, generation: active.generation, operationId: 'code-query',
      operationVersion: '1', input, scope, requestId: `surface-${phase}-${++requests}`, deadlineMs: 30_000,
    }, host.principal).pipe(Effect.map(result => result.value));
    // Reading the process table takes time. A turn of several requests must not include it.
    const hosted = async (input, who = owners.main, { sample = true } = {}) => {
      const before = sample ? hostSnapshot() : null;
      const start = performance.now();
      try {
        const value = await execute(hostedEffect(input, who.scope));
        const completedAt = performance.now();
        return { value, completedAt, ms: completedAt - start, load: load(), usage: sample ? delta(before, hostSnapshot()) : null };
      } catch (error) {
        const ms = performance.now() - start;
        const { _tag, code, retryable, requestId } = error ?? {};
        return { error: { _tag, code, retryable, requestId }, ms, load: load() };
      }
    };

    yield* Effect.promise(() => (async () => {
      const scratch = join(root, `standalone-${phase}`);
      await mkdir(scratch);
      const compressed = await readFile(join(engineResourceDirectory(), 'engine.node.gz'));
      assert.equal(sha256(gunzipSync(compressed)), row.release.hostedAddonSha256);
      mark('beforeNpm');
      const standalone = await installStandalone(scratch);
      mark('afterNpm');
      row.standalone = { kind: standalone.kind, version: standalone.version, archiveSha256: standalone.archiveSha256 ?? null,
        addonSha256: standalone.addonSha256, sameAddonBytes: standalone.addonSha256 === row.release.hostedAddonSha256 };
      assert.equal(standalone.addonSha256, row.release.hostedAddonSha256);
      if (phase) {
        assert.equal(previous.selectionSha256, row.selectionSha256);
        assert.deepEqual(previous.standalone, row.standalone);
      }
      let label = 0;
      const cli = async (input, who = owners.main, options) => runStandalone(standalone, scratch, `cli-${++label}`,
        [who.checkout, '--project-code', JSON.stringify(input)], options);
      mark('beforeMcp');
      const mcp = await mcpSession(standalone, scratch, paths.main);
      t.after(() => mcp.kill());
      standalonePids.add(mcp.pid);
      const mcpQuery = async (input, who, { sample = true } = {}) => {
        const before = sample ? mcp.snapshot() : null;
        const answer = await mcp.call('tracedecay_project_code', input);
        return { ...answer, usage: sample ? delta(before, mcp.snapshot()) : null };
      };
      const surfaces = { hosted, mcp: mcpQuery, cli };
      const order = rotation => Object.keys(surfaces).map((_, index, keys) => keys[(index + rotation) % keys.length]);
      row.mcpReadyMs = mcp.readyMs;
      // Reading the process table costs the driver CPU, which counts toward T3 alone.
      const samplingStart = process.cpuUsage();
      for (let sample = 0; sample < 20; sample++) hostSnapshot();
      const sampling = process.cpuUsage(samplingStart);
      row.samplingCpuMs = (sampling.user + sampling.system) / 20_000;
      mark('beforeQueries');

      const fresh = { operation: 'freshness' };
      const retained = ['hosted', 'mcp'];
      const main = { ...target, checkout: paths.main, head: repository.head, line: declarationLine, digest: await bytes() };
      const queryAll = async (input, trial = 0) => {
        const answers = {};
        for (const surface of order(trial)) {
          answers[surface] = await surfaces[surface](input, owners.main, { expectFailure: true });
        }
        return answers;
      };
      const matched = (answers, operation, expected) => {
        const samples = {};
        for (const [surface, answer] of Object.entries(answers)) {
          samples[surface] = { ...graph(answer, operation, expected), usage: answer.usage };
          if (surface === 'cli') assert.equal(samples.cli.generation, 1);
        }
        const reference = comparable(answers.hosted.value);
        for (const surface of ['mcp', 'cli']) assert.deepEqual(comparable(answers[surface].value), reference);
        return samples;
      };
      const atCheckout = async name => {
        const checkout = paths[name];
        const digest = await bytes(join(checkout, target.path));
        assert.equal(digest, name === 'main' ? main.digest : sha256(original));
        return { ...main, checkout, digest };
      };

      if (phase) {
        assert.notEqual(main.digest, previous.finalDigest);
        Object.assign(main, { symbol: restartProbe, line: (await readFile(file, 'utf8')).split('\n').length - 3 });
        row.restart = [];
        let first;
        for (let trial = 0; trial <= trials; trial++) {
          const answers = await queryAll(queries.symbols, trial);
          if (!first) row.firstAfterRestart = Object.fromEntries(Object.entries(answers)
            .map(([surface, answer]) => [surface, verdict(answer, main)]));
          const samples = matched(answers, 'symbols', main);
          first ??= answers;
          for (const surface of order(trial)) {
            if (surface !== 'cli') assert.deepEqual(answers[surface].value, first[surface].value);
            row.restart.push({ trial, surface, ...samples[surface] });
          }
        }
        row.checkoutsAfterRestart = [];
        for (const name of ['left', 'right', 'main']) {
          const expected = await atCheckout(name);
          if (name !== 'main') Object.assign(expected, { symbol: target.symbol, line: declarationLine });
          const index = freshness(await hosted(fresh, owners[name]), expected, 'unindexed');
          const answer = await hosted(queries.symbols, owners[name]);
          row.checkoutsAfterRestart.push({ checkout: name, freshness: index.state, ...graph(answer, 'symbols', expected) });
        }
        mark('afterQueries');
        row.mcpClose = await mcp.close();
        assert.equal(row.mcpClose.code, 0);
        return;
      }

      const cold = {};
      for (const surface of order(0)) {
        mark('beforeCold-' + surface);
        cold[surface] = await surfaces[surface](queries.affected);
        mark('afterCold-' + surface);
      }
      row.cold = matched(cold, 'affected', main);

      row.semantics = {};
      let baseline;
      for (const [name, input] of Object.entries(queries)) {
        const answers = await queryAll(input);
        // A sample too dense to trace still names the symbol, and must say that no test was looked for.
        const untraced = name === 'tests' && row.semantics.impact.testAttributionLimited;
        const samples = matched(answers, name, untraced ? { ...main, testPath: undefined } : main);
        if (untraced) {
          for (const { value } of Object.values(answers)) {
            assert.ok(value.coverage.limitations.includes(untracedTests));
            assert.deepEqual([value.edges, value.symbolGroups, value.coverage.resultLimitReached], [[], undefined, true]);
          }
        }
        const value = answers.hosted.value;
        for (const { path, digest } of value.sourceDigests) assert.equal(digest, await bytes(join(paths.main, path)));
        row.semantics[name] = {
          selection: value.selection.state, nodes: value.nodes.length, edges: value.edges.length,
          coverage: value.coverage.state, filesIndexed: value.coverage.filesIndexed, filesListed: value.coverage.filesListed,
          resultLimitReached: value.coverage.resultLimitReached,
          testAttributionLimited: value.coverage.limitations.includes('Native test attribution exceeded its work budget.'),
          testsLookedUp: !untraced,
          testFound: value.nodes.some(node => node.path === target.testPath),
          ms: Object.fromEntries(Object.entries(samples).map(([surface, sample]) => [surface, sample.ms])),
        };
        if (name === 'affected') baseline = answers;
      }

      row.repeat = [];
      for (let trial = 0; trial < trials * 2; trial++) {
        const answers = await queryAll(queries.affected, trial);
        const samples = matched(answers, 'affected', main);
        for (const surface of order(trial)) {
          if (surface !== 'cli') assert.deepEqual(answers[surface].value, baseline[surface].value);
          row.repeat.push({ trial, surface, ...samples[surface] });
        }
      }
      mark('afterRepeat');

      row.edits = [];
      row.source = [];
      for (let trial = 1; trial <= saves; trial++) {
        const prior = await readFile(file, 'utf8');
        const before = sha256(prior);
        assert.equal(before, main.digest);
        const probe = 'surfaceProbe' + trial;
        const text = 'export function ' + probe + '() {\n  return ' + trial + ';\n}\n';
        assert.ok(!prior.includes(probe));
        const generations = {};
        for (const surface of retained) {
          generations[surface] = freshness(await surfaces[surface](fresh), main, 'partial').generation;
        }
        await appendFile(file, '\n' + text);
        const savedAt = performance.now();
        const after = await bytes();
        assert.equal(after, sha256(prior + '\n' + text));
        assert.notEqual(after, before);
        main.digest = after;
        const expected = { ...main, symbol: probe, line: prior.split('\n').length + 1 };
        const steps = trial % 2 ? [fresh, queries.symbols] : [queries.symbols, fresh];
        const symbols = {};
        const turns = order(trial);
        for (const [position, surface] of turns.entries()) {
          const generationBefore = generations[surface];
          const turnAt = performance.now();
          const timeline = [];
          let requestMs = 0;
          for (const input of steps) {
            const answer = await surfaces[surface](input, owners.main, { sample: false });
            // Count the requests alone. The checks between them belong to this test.
            requestMs += answer.ms;
            const timing = { step: input.operation, ms: answer.ms, load: answer.load,
              verdict: verdict(answer, expected, generationBefore), sinceTurnMs: requestMs,
              sinceSaveMs: answer.completedAt - savedAt };
            if (input === fresh) {
              const state = surface === 'cli' ? 'unindexed' : symbols[surface] ? 'partial' : 'stale';
              const generation = symbols[surface]?.value.index.generation ?? generationBefore;
              const index = freshness(answer, main, state, surface === 'cli' ? 0 : generation);
              timeline.push({ ...timing, state, changedPaths: index.changedPaths, generation: index.generation });
            } else {
              const sample = graph(answer, 'symbols', expected);
              if (surface !== 'cli') assert.ok(sample.generation > generationBefore);
              symbols[surface] = answer;
              timeline.push({ ...timing, ...sample, state: answer.value.index.state });
            }
          }
          row.edits.push({ trial, surface, position, firstStep: steps[0].operation, before, after, generationBefore,
            firstAnswer: timeline[0].verdict, timeline,
            ...editTimes(timeline, turnAt - savedAt) });
        }
        matched(symbols, 'symbols', expected);
        assertHeads();
        // Re-read the same retained generations before separate source lookups.
        for (const surface of retained) {
          const reread = successful(await surfaces[surface](queries.symbols));
          assert.deepEqual(reread, symbols[surface].value);
        }
        const source = { symbol: { filePath: target.path, name: probe } };
        for (const surface of ['mcp', 'cli']) {
          const answer = surface === 'mcp' ? await mcp.call('tracedecay_code_source', source)
            : await runStandalone(standalone, scratch, 'cli-' + ++label, [paths.main, '--source', JSON.stringify(source)]);
          const generation = symbols[surface].value.index.generation;
          verifySource(answer, expected, generation, text);
          row.source.push({ trial, surface, ms: answer.ms, load: answer.load, generation, digest: answer.value.digest, symbol: probe });
        }
      }
      row.finalDigest = await bytes();
      assert.equal(row.finalDigest, main.digest);

      const current = await readFile(file);
      row.controls = { unchanged: {}, rewrite: {}, missing: {} };
      const last = { ...main, symbol: 'surfaceProbe' + saves, line: current.toString().split('\n').length - 3 };
      const pinned = await queryAll(queries.symbols);
      matched(pinned, 'symbols', last);
      for (const surface of order(0)) {
        const index = freshness(await surfaces[surface](fresh), main, surface === 'cli' ? 'unindexed' : 'partial',
          surface === 'cli' ? 0 : pinned[surface].value.index.generation);
        row.controls.unchanged[surface] = index;
      }
      await writeFile(file, current);
      assert.equal(await bytes(), row.finalDigest);
      const rewrites = {};
      for (const surface of order(0)) {
        const generationBefore = pinned[surface].value.index.generation;
        const index = freshness(await surfaces[surface](fresh), main, surface === 'cli' ? 'unindexed' : 'partial',
          surface === 'cli' ? 0 : generationBefore);
        const answer = await surfaces[surface](queries.symbols);
        rewrites[surface] = answer;
        const sample = graph(answer, 'symbols', last);
        if (surface !== 'cli') assert.deepEqual(answer.value, pinned[surface].value);
        row.controls.rewrite[surface] = { state: index.state, generationBefore, ...sample };
      }
      matched(rewrites, 'symbols', last);
      const missing = { ...queries.callers, symbol: { ...selector, name: 'surfaceOverheadMissingName' } };
      for (const [surface, answer] of Object.entries(await queryAll(missing))) {
        row.controls.missing[surface] = { ms: answer.ms, load: answer.load, selection: answer.value?.selection?.state,
          reason: answer.error?.code ?? answer.value?.reason ?? answer.value?.state };
        if (surface === 'mcp') {
          assert.equal(answer.isError, true);
          assert.equal(answer.value.reason, 'not-found');
        } else successful(answer);
        const value = answer.value;
        assert.equal(value.checkoutPath, main.checkout);
        assert.equal(value.index.headCommit, main.head);
        assert.equal(value.operation, missing.operation);
        assert.deepEqual(value.selection, { state: 'not-found', candidates: [] });
        assert.deepEqual(value.nodes, []);
      }
      const invalid = { operation: 'callers' };
      row.controls.invalid = refusals(await queryAll(invalid), invalid, main.checkout, 'invalid-input');

      const other = { checkout: main.checkout, head: main.head, path: target.other,
        digest: await bytes(join(main.checkout, target.other)) };
      assert.notEqual(other.path, main.path);
      row.sampleChange = [];
      let priorIndex = freshness(await hosted(fresh), main, 'partial');
      for (const expected of [other, last]) {
        const answer = await hosted({ ...queries.symbols, filePath: expected.path });
        const sample = graph(answer, 'symbols', expected);
        const index = freshness(await hosted(fresh), expected, 'partial', sample.generation);
        row.sampleChange.push({ path: expected.path, generationBefore: priorIndex.generation, ...sample });
        assert.ok(sample.generation >= priorIndex.generation);
        if (target.expectSampleChange) assert.ok(sample.generation > priorIndex.generation);
        priorIndex = index;
      }
      assert.equal(await bytes(), main.digest);

      const seen = new Set(['main']);
      row.alternation = [];
      for (let round = 0; round < trials; round++) {
        for (const name of ['main', 'left', 'right']) {
          const expected = name === 'main' ? last : await atCheckout(name);
          const index = freshness(await hosted(fresh, owners[name]), expected,
            name === 'main' && round === 0 ? 'partial' : 'unindexed');
          const answer = await hosted(queries.symbols, owners[name]);
          const local = await cli(queries.symbols, owners[name]);
          const verdicts = { hosted: verdict(answer, expected), cli: verdict(local, expected) };
          const sample = graph(answer, 'symbols', expected);
          graph(local, 'symbols', expected);
          assert.deepEqual(comparable(answer.value), comparable(local.value));
          row.alternation.push({ round, checkout: name, seenBefore: seen.has(name), retained: index.state,
            verdicts, hostedMs: answer.ms, cliMs: local.ms, load: answer.load, generation: sample.generation, digest: sample.digest, usage: answer.usage });
          seen.add(name);
        }
      }
      mark('afterAlternation');

      if (process.platform !== 'win32') {
        row.cancellation = await execute(cancelParity(paths.main, standalone, queries.affected,
          hostedEffect(queries.affected, owners.main.scope)));
        const index = freshness(await hosted(fresh), main, 'unindexed');
        const recovered = await queryAll(queries.affected);
        row.cancellation.load = load();
        row.cancellation.freshnessAfter = index.state;
        row.cancellation.firstAnswer = Object.fromEntries(Object.entries(recovered)
          .map(([surface, answer]) => [surface, verdict(answer, main)]));
        row.cancellation.recovery = matched(recovered, 'affected', main);
      }

      // These intervals include the driver's writes to the other checkout or directory.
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
      row.idle.mainAfter = freshness(await hosted(fresh), main, 'partial');
      mark('afterQueries');
      row.mcpBeforeClose = mcp.snapshot();
      row.mcpClose = await mcp.close();
      assert.equal(row.mcpClose.code, 0);
    })().catch(error => { row.error = String(error?.stack ?? error).slice(0, 4000); }));
    mark('beforeShutdown');
    endedAt = performance.now();
  }));
  row.hostShutdownMs = performance.now() - endedAt;
  mark('afterShutdown');

  // Summaries recorded beside the raw rows.
  const by = (rows, key, value = row => row.ms) => Object.fromEntries([...new Set(rows.map(row => row[key]))]
    .map(group => [group, distribution(rows.filter(row => row[key] === group).map(value))]));
  const tally = (rows, key, value) => Object.fromEntries([...new Set(rows.map(row => row[key]))]
    .map(group => [group, Object.groupBy(rows.filter(row => row[key] === group).map(value), answer => answer)])
    .map(([group, answers]) => [group, Object.fromEntries(Object.entries(answers).map(([answer, all]) => [answer, all.length]))]));
  const loads = [...JSON.stringify(row).matchAll(/"load":([\d.]+)/g)].map(match => Number(match[1]));
  row.load = { ...distribution(loads), cpus: cpus().length };
  if (row.error) {
    await append(row);
    assert.fail(row.error);
  }
  if (phase) {
    row.summary = { restart: by(row.restart.filter(sample => sample.trial > 0), 'surface'),
      verdicts: row.firstAfterRestart,
      firstAfterRestart: Object.fromEntries(row.restart.filter(sample => sample.trial === 0).map(sample => [sample.surface, sample.ms])) };
  } else {
    row.summary = {
      repeat: by(row.repeat, 'surface'),
      // One request and two requests are different workloads.
      edits: Object.fromEntries(['symbols', 'freshness'].map(step => [step + 'First',
        Object.fromEntries(['sinceSave', 'sinceTurn'].map(origin => [origin,
          Object.fromEntries(['firstResponseMs', 'firstStaleOrUnknownMs', 'firstCorrectGraphMs'].map(event =>
            [event, by(row.edits.filter(edit => edit.firstStep === step), 'surface', edit => edit[origin][event])]))]))])),
      firstAnswers: tally(row.edits, 'surface', edit => edit.firstAnswer),
      alternationAnswers: { hosted: tally(row.alternation, 'checkout', sample => sample.verdicts.hosted),
        cli: tally(row.alternation, 'checkout', sample => sample.verdicts.cli) },
      queueMs: by(row.edits, 'surface', edit => edit.queueMs),
      alternationHosted: by(row.alternation, 'retained', sample => sample.hostedMs),
      alternationCli: distribution(row.alternation.map(sample => sample.cliMs)),
      coldOwners: row.alternation.filter(sample => !sample.seenBefore).length,
      unindexedRevisits: row.alternation.filter(sample => sample.seenBefore && sample.retained === 'unindexed').length,
    };
  }
  assertHeads();
  await append(row);
  return { repository, finalDigest: row.finalDigest, standalone: row.standalone, selectionSha256: row.selectionSha256 };
});

test('delivery history finds an older accepted or uncertain send among unrelated receipts', {
  skip: requires, timeout: 900_000,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-surface-receipts-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const count = Number(process.env.TD_SURFACE_RECEIPTS ?? 1000);
  requireInstallation();
  assert.ok(Number.isSafeInteger(count) && count >= 0, 'Expected nonnegative TD_SURFACE_RECEIPTS');
  const attempts = [];
  const host = await recoveryHost(t, root);
  const row = { receipts: count, provider: 'recorded fixture journal; no provider process or network send' };
  await host.run(Effect.gen(function* () {
    yield* host.seed;
    const coordinator = yield* host.ContextCoordinator;
    const store = yield* host.ContextDeliveryStore;
    const uncertain = turnInput('surface-uncertain');
    const accepted = turnInput('surface-accepted');
    attempts.push({ turn: uncertain.turn, includeContext: true }, { turn: accepted.turn, includeContext: true });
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
      attempts.push({ turn: input.turn, includeContext: true });
      yield* host.start(input.turn);
      const start = performance.now();
      yield* coordinator.deliver(input, record(input), () => 'uncertain');
      sends.push(performance.now() - start);
    }
    row.unrelatedDeliveryMs = distribution(sends);
    row.load = load();
    const limit = 100;
    row.pageSize = limit;
    row.lookups = {};
    for (const [name, input] of Object.entries({ uncertain, accepted })) {
      let start = performance.now();
      const page = yield* store.query(host.scope, identity.pluginId, { limit, messageId: input.turn.messageId });
      const filteredMs = performance.now() - start;
      assert.equal(page.nextCursor, null);
      assert.equal(page.coverage, name === 'uncertain' ? 'unknown' : 'complete');
      assert.deepEqual(page.items.map(({ receipt }) => [receipt.messageId, receipt.attemptId, receipt.status]),
        [[input.turn.messageId, input.turn.attemptId, name]]);
      const expectedPages = Math.ceil((count + (name === 'accepted' ? 1 : 2)) / limit);
      start = performance.now();
      let cursor;
      const receipts = [];
      const seen = new Set();
      let found;
      let pages = 0;
      do {
        assert.ok(pages < expectedPages && !seen.has(cursor), 'Receipt pagination did not advance');
        seen.add(cursor);
        const next = yield* store.query(host.scope, identity.pluginId, cursor ? { limit, cursor } : { limit });
        pages++;
        receipts.push(...next.items.map(item => item.receipt));
        found = next.items.find(item => item.receipt.messageId === input.turn.messageId);
        cursor = next.nextCursor;
        if (cursor) assert.equal(next.items.length, limit);
      } while (!found && cursor);
      const unfilteredMs = performance.now() - start;
      assert.equal(pages, expectedPages);
      assert.deepEqual(found, page.items[0]);
      if (name === 'uncertain') {
        assert.equal(cursor, null);
        assert.equal(receipts.length, count + 2);
        for (const [i, receipt] of receipts.reverse().entries()) {
          assert.equal(receipt.messageId, attempts[i].turn.messageId);
          assert.equal(receipt.attemptId, attempts[i].turn.attemptId);
          assert.equal(receipt.status, i === 0 ? 'uncertain' : 'accepted');
        }
        row.confirmedReceipts = receipts.length;
      }
      const sameAttempt = yield* coordinator.checkReplay(input.turn).pipe(Effect.flip);
      assert.equal(sameAttempt.reason, name === 'accepted' ? 'already-delivered' : 'uncertain');
      const retry = { ...input, turn: { ...input.turn, attemptId: 'retry-' + input.turn.attemptId,
        providerThreadId: 'replacement-provider' } };
      yield* host.retry(retry.turn);
      attempts.push({ turn: retry.turn, includeContext: false });
      yield* coordinator.deliver(retry, record(retry), () => 'uncertain');
      row.lookups[name] = { filteredMs, filteredPages: 1, coverage: page.coverage, unfilteredPages: pages,
        unfilteredMs, load: load(), messageId: found.receipt.messageId, status: found.receipt.status,
        sameAttemptRefusal: sameAttempt.reason, newAttemptId: retry.turn.attemptId };
    }
    // Separate our work from the provider's. A slow provider must not hold the store,
    // and its receipt cannot read as accepted before it replies.
    row.providerDelay = [];
    for (const delayMs of providerDelays) {
      const input = turnInput('surface-delay-' + delayMs);
      attempts.push({ turn: input.turn, includeContext: true });
      yield* host.start(input.turn);
      const statuses = store.query(host.scope, identity.pluginId, { limit, messageId: input.turn.messageId })
        .pipe(Effect.map(page => page.items.map(item => item.receipt.status)));
      const sample = { delayMs, load: load() };
      const start = performance.now();
      let replied;
      yield* coordinator.deliver(input, context => Effect.gen(function* () {
        const entered = performance.now();
        sample.beforeProviderMs = entered - start;
        yield* record(input)(context);
        sample.whileWaiting = yield* statuses;
        sample.lookupWhileWaitingMs = performance.now() - entered;
        yield* Effect.sleep(delayMs + ' millis');
        replied = performance.now();
        sample.providerMs = replied - entered;
      }), () => 'uncertain');
      sample.afterReplyMs = performance.now() - replied;
      sample.settled = yield* statuses;
      row.providerDelay.push(sample);
      // Timers can fire up to a millisecond early.
      assert.ok(sample.providerMs >= delayMs - 1);
      assert.equal(sample.whileWaiting.includes('accepted'), false, 'A send reads as accepted before the provider replied');
      assert.deepEqual(sample.settled, ['accepted']);
    }
  }));
  const sent = (await readFile(providerJournal(root), 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  const withNote = messageId => sent.filter(entry => entry.messageId === messageId && entry.context).length;
  row.providerSends = sent.length;
  row.contextBytes = sent.reduce((sum, entry) => sum + Buffer.byteLength(entry.context ?? ''), 0);
  row.contextDeliveries = { uncertain: withNote('message-surface-uncertain'), accepted: withNote('message-surface-accepted') };
  row.contextSends = sent.filter(entry => entry.context).length;
  assert.equal(sent.length, count + 4 + providerDelays.length);
  verifyJournal(sent, attempts, note);
  assert.equal(row.contextSends, count + 2 + providerDelays.length);
  assert.deepEqual(row.contextDeliveries, { uncertain: 1, accepted: 1 });
  await append({ delivery: row });
});

test('saved-edit measurements require the new graph independently of the source and queue', { skip: requires }, () => {
  const expected = { checkout: '/fixture', head: 'head', symbol: 'added', path: 'file.ts', digest: 'saved', line: 3 };
  const value = { operation: 'symbols', checkoutPath: expected.checkout,
    index: { state: 'partial', generation: 2, headCommit: 'head', indexedCommit: 'head' },
    coverage: { state: 'partial', filesIndexed: 1, filesListed: 1 }, selection: { state: 'not-required' },
    sourceDigests: [{ path: 'file.ts', digest: 'saved', verified: true }],
    nodes: [{ path: 'file.ts', name: 'added', startLine: 3 }] };
  const sample = graph({ value }, 'symbols', expected);
  const declaration = { state: 'source', checkoutPath: expected.checkout, symbol: value.nodes[0],
    path: expected.path, startLine: 3, truncated: false, text: 'body', digest: expected.digest, index: value.index };
  verifySource({ value: declaration }, expected, 2, 'body');
  assert.throws(() => verifySource({ value: declaration }, expected, 2, 'wrong'));
  for (const change of [{ nodes: [] }, { sourceDigests: [] }, { checkoutPath: '/other' },
    { index: { ...value.index, headCommit: 'other' } }, { state: 'unavailable', index: undefined },
    { sourceDigests: [{ ...value.sourceDigests[0], verified: false }] },
    { sourceDigests: [{ ...value.sourceDigests[0], digest: 'old' }] }]) {
    assert.throws(() => graph({ value: { ...value, ...change } }, 'symbols', expected));
  }
  // The verdict comes from the saved bytes, whatever the answer claims about itself.
  const freshnessAnswer = index => ({ value: { operation: 'freshness', index: { generation: 2, changedPaths: [], ...index } } });
  for (const [answer, outcome] of [
    [{ value }, 'right'],
    [{ value: { ...value, sourceDigests: [{ ...value.sourceDigests[0], digest: 'old' }] } }, 'wrong'],
    [{ value: { ...value, nodes: [] } }, 'wrong'],
    [{ value: { ...value, sourceDigests: [] } }, 'unknown'],
    [{ error: { code: 'unavailable' } }, 'unknown'],
    [freshnessAnswer({ state: 'unindexed' }), 'unknown'],
    [freshnessAnswer({ state: 'stale', changedPaths: [expected.path] }), 'stale'],
    [freshnessAnswer({ state: 'stale', changedPaths: ['other.ts'] }), 'wrong'],
    [freshnessAnswer({ state: 'partial' }), 'wrong'],
    [freshnessAnswer({ state: 'partial', generation: 3 }), 'right'],
  ]) assert.equal(verdict(answer, expected, 2), outcome);
  const stale = { value: { ...value, operation: 'freshness',
    index: { ...value.index, state: 'stale', changedFiles: 1, changedPaths: ['other.ts'] } } };
  assert.throws(() => freshness(stale, expected, 'stale', 2));
  const first = { step: 'freshness', state: 'stale', sinceSaveMs: 18, sinceTurnMs: 3 };
  const source = { step: 'source', digest: 'saved', sinceSaveMs: 20, sinceTurnMs: 5 };
  assert.throws(() => editTimes([first, source], 15));
  assert.deepEqual(editTimes([first, source, { ...sample, step: 'symbols', sinceSaveMs: 25, sinceTurnMs: 10 }], 15), {
    queueMs: 15, sinceSave: { firstResponseMs: 18, firstStaleOrUnknownMs: 18, firstCorrectGraphMs: 25 },
    sinceTurn: { firstResponseMs: 3, firstStaleOrUnknownMs: 3, firstCorrectGraphMs: 10 },
  });
  assert.deepEqual(distribution([2, 8, 4, 6]), { n: 4, min: 2, median: 5, p95NearestRank: 8, max: 8 });
});

test('relations are compared by the symbols they join, not by call site', { skip: requires }, () => {
  const nodes = [{ id: 'a', path: 'use.ts', name: 'caller' }, { id: 'b', path: 'defs.ts', name: 'greet' }];
  const edges = [{ source: 'a', target: 'b', line: 2 }, { source: 'a', target: 'b', line: 9 }];
  assert.deepEqual(relationPairs({ nodes, edges }), ['use.ts#caller -> defs.ts#greet']);
  assert.throws(() => relationPairs({ nodes: nodes.slice(1), edges }), /Missing graph endpoint a/);
});

test('a suppressed send or duplicate context cannot pass as delivery recovery', { skip: requires }, () => {
  const { turn } = turnInput('control');
  const { attemptId, messageId, threadId, text } = turn;
  const original = { attemptId, messageId, threadId, text, context: JSON.stringify({ note }) };
  const retry = { attemptId: 'retry', messageId, threadId, text };
  const attempts = [{ turn, includeContext: true }, { turn: retry, includeContext: false }];
  verifyJournal([original, retry], attempts, note);
  assert.throws(() => verifyJournal([original], attempts, note));
  assert.throws(() => verifyJournal([original, { ...retry, context: original.context }], attempts, note));
  assert.throws(() => verifyJournal([original, retry, retry], attempts, note));
});
