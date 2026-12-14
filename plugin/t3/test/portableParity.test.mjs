import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { fixtureHost, serverImports } from './fixtureHost.mjs';
import { installStandalone, runCli } from './standalonePortable.test.mjs';

const fixture = resolve(import.meta.dirname,
  '../../../crates/tracedecay-code-extraction/fixtures/typescript-monorepo');
const path = 'apps/web/src/report.helpers.ts';
const testPath = 'apps/web/test/report.helpers.test.ts';
const symbol = 'buildReport';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const affected = { operation: 'affected', filePath: path, lineRanges: [{ start: 2, end: 2 }], limit: 10 };
const map = { directory: 'apps/web', search: path, offset: 0, branches: false, filesOnly: true };
const sortEvidence = values => values.toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

function affectedEvidence({ index, stats, nodes, edges, files, sourceDigests, symbolGroups, ...answer }) {
  const { generation, indexedAt, ...captured } = index;
  const { lastUpdated, ...counts } = stats;
  const byId = new Map(nodes.map(({ id, ...node }) => [id, node]));
  const address = id => {
    const node = byId.get(id);
    assert.ok(node, `Missing node for ${id}`);
    return [node.path, node.name, node.startLine, node.startColumn];
  };
  return { ...answer, index: captured, stats: counts,
    nodes: sortEvidence([...byId.values()]), files: sortEvidence(files), sourceDigests: sortEvidence(sourceDigests),
    edges: sortEvidence(edges.map(({ source, target, candidateTargets, ...edge }) => ({
      ...edge, source: address(source), target: address(target), candidateTargets: sortEvidence(candidateTargets.map(address)),
    }))),
    symbolGroups: sortEvidence(symbolGroups.map(({ symbol, callers, tests }) => ({
      symbol: address(symbol), callers: sortEvidence(callers.map(address)), tests: sortEvidence(tests.map(address)),
    }))),
  };
}

test('isolated standalone and selected host agree on bounded graph, changes and cited history', {
  skip: !process.env.T3_ROOT && 'Set T3_ROOT to run the T3 host fixture.', timeout: 120_000,
}, async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-portable-parity-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const standalone = await installStandalone(scratch, { enginePath: process.env.TD_PORTABLE_ENGINE });
  const checkout = join(scratch, 'checkout');
  await cp(fixture, checkout, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: checkout, env: standalone.env, encoding: 'utf8' });
  git('init', '-qb', 'main', '--template=');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const head = git('rev-parse', 'HEAD').trim();
  const projectId = 'portable-parity';
  const artifacts = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
  let packaged;
  if (artifacts) {
    const { environment } = JSON.parse(await readFile(join(artifacts, 'selection.json'), 'utf8'));
    const { plugins } = JSON.parse(environment.T3CODE_FEATURE_PLUGINS);
    packaged = plugins.find(({ enabled, release }) => enabled && release.pluginId === 'tracedecay/workspace').release;
  }
  const host = await fixtureHost(t, projectId, packaged);
  const scope = { environmentId: host.environmentId, projectId, threadId: 'parity' };
  await host.run(Effect.gen(function* () {
    yield* host.createProjectAt(projectId, checkout);
    yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated(scope)] });
  }), host.infrastructure);

  const history = join(scratch, 'decisions.sqlite');
  const read = (label, ...args) => runCli(standalone, scratch, label, [checkout, ...args]);
  const readCode = (label, input) => read(label, '--project-code', JSON.stringify(input));
  const inspect = (label, ...args) => read(label, path, symbol, '--history', history, ...args);
  const source = join(checkout, path);
  const original = await readFile(source, 'utf8');
  const revised = original.replace('join(",")', 'join(";")');
  assert.notEqual(original, revised);

  const { load } = serverImports();
  const verifyInstalledEffect = packaged && await Promise.all([
    load('plugins/ArtifactStore'), load('plugins/nodeArtifact'), load('plugins/featureShares'),
  ]);
  await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const commits = yield* host.Domain.DomainCommit;
    const [{ pluginId, releaseId, hostApiVersion, generation, available }] = runtime.catalog;
    assert.equal(available, true);
    if (verifyInstalledEffect) {
      const [{ resolveNodeEntry }, { loadNodePluginArtifact }, { featureNodeShares }] = verifyInstalledEffect;
      const installed = yield* resolveNodeEntry(packaged);
      const { featurePlugin } = yield* Effect.promise(() => loadNodePluginArtifact({
        pluginId, releaseId, artifact: installed.artifacts.node,
      }, featureNodeShares));
      assert.equal(featureNodeShares['effect/Effect'].lib(), Effect);
      assert.equal(Object.getPrototypeOf(featurePlugin.activate), Object.getPrototypeOf(Effect.succeed(null)));
    }
    const release = { pluginId, releaseId, hostApiVersion, generation };
    let requests = 0;
    const invoke = (operationId, input) => runtime.invoke({ ...release, operationId, input, scope,
      operationVersion: '1', requestId: `parity-${++requests}`, deadlineMs: 30_000,
    }, host.principal).pipe(Effect.map(result => result.value));
    const measure = process.env.TD_PARITY_BENCH === '1';
    const samples = [];
    const codePair = Effect.fn('compareCodeQuery')(function* (label, input, standaloneFirst = false, savedAt) {
      let localMs;
      const readLocal = () => {
        const start = performance.now();
        const result = readCode(label, input);
        localMs = performance.now() - start;
        return result;
      };
      const first = standaloneFirst ? readLocal() : undefined;
      const start = performance.now();
      const hosted = yield* invoke('code-query', input);
      const completedAt = performance.now();
      const local = first ?? readLocal();
      if (measure) {
        samples.push({ label, operation: input.operation, standaloneFirst, hostedMs: completedAt - start,
          standaloneOneShotMs: localMs, hostedGeneration: hosted.index.generation,
          standaloneGeneration: local.index.generation, hostedState: hosted.index.state,
          standaloneState: local.index.state, filesIndexed: hosted.coverage.filesIndexed,
          ...(savedAt === undefined ? {} : { saveToHostedResponseMs: completedAt - savedAt }) });
      }
      return { hosted, local };
    });
    const graph = Effect.fn('assertGraphParity')(function* (label, bytes, standaloneFirst = false, savedAt) {
      const { hosted, local } = yield* codePair(label, affected, standaloneFirst, savedAt);
      assert.deepEqual(affectedEvidence(local), affectedEvidence(hosted));
      assert.equal(hosted.index.headCommit, head);
      assert.equal(local.index.generation, 1);
      assert.equal(hosted.coverage.state, 'partial');
      assert.deepEqual(hosted.sourceDigests.find(row => row.path === path),
        { path, digest: hash(bytes), verified: true });
      assert.ok(hosted.symbolGroups.some(group => group.tests.some(id =>
        hosted.nodes.some(node => node.id === id && node.path === testPath))));
      assert.ok(Buffer.byteLength(JSON.stringify(hosted)) <= 65_536);
      return hosted.index.generation;
    });
    const initialGeneration = yield* graph('graph-before', original);
    if (measure) {
      for (let trial = 0; trial < 5; trial++) {
        const generation = yield* graph(`graph-repeat-${trial}`, original, trial % 2 === 1);
        assert.equal(generation, initialGeneration);
      }
    }
    const currentImpact = () => invoke('impact', { path, symbol });
    let authored = yield* currentImpact();
    for (let sequence = 1; sequence <= 5; sequence++) {
      const note = `Report delimiter decision ${sequence}`;
      const { digest, worktree } = authored.analysis;
      const requestId = `remember-${sequence}`;
      const saved = yield* commits.execute({ ...release, scope, domainId: 'knowledge',
        commandName: 'remember', commandVersion: '2', commandId: requestId, requestId,
        input: { path, digest, worktree, note, projectRevision: authored.projectRevision },
      }, host.principal);
      assert.deepEqual(saved.value, { decisionRevision: sequence });
      inspect(requestId, '--remember', note);
      authored = yield* currentImpact();
    }
    const assertHistory = (local, hosted, freshness) => {
      const comparable = ({ analysis, decisions, ...value }, threadId) => {
        const { reused, generation, ...evidence } = analysis;
        assert.ok(generation);
        return { ...value, analysis: evidence, decisions: decisions.map(({ authoredAt, ...row }) => {
          assert.equal(row.threadId, threadId);
          assert.ok(Number.isFinite(Date.parse(authoredAt)));
          return { ...row, threadId: null };
        }) };
      };
      assert.deepEqual(comparable(local, null), comparable(hosted, scope.threadId));
      assert.equal(local.analysis.state, 'ready');
      assert.equal(local.projectRevision, 5);
      assert.equal(local.more, true);
      assert.deepEqual(local.decisions.map(row => [row.revision, row.source, row.digest]),
        [5, 4, 3, 2].map(revision => [revision, freshness, hash(original)]));
    };
    assertHistory(inspect('history-before'), authored, 'matching');

    const savedAt = yield* Effect.promise(async () => {
      await writeFile(source, revised);
      const saved = performance.now();
      assert.equal(git('rev-parse', 'HEAD').trim(), head);
      return saved;
    });
    const { hosted: hostedFreshness, local: localFreshness } =
      yield* codePair('first-post-edit-freshness', { operation: 'freshness' }, false, savedAt);
    assert.equal(hostedFreshness.index.state, 'stale');
    assert.equal(hostedFreshness.index.generation, initialGeneration);
    assert.equal(hostedFreshness.index.headCommit, head);
    assert.equal(hostedFreshness.index.changedFiles, 1);
    assert.deepEqual(hostedFreshness.index.changedPaths, [path]);
    assert.equal(localFreshness.index.state, 'unindexed');
    assert.equal(localFreshness.index.headCommit, head);
    assert.equal(yield* graph('first-post-edit-graph', revised, false, savedAt), initialGeneration + 1);

    const localMap = read('map-after', '--survey', JSON.stringify(map));
    const hostedMap = yield* invoke('checkout-map', map);
    const mapEvidence = ({ checkoutId, observedAt, tips, ...value }) => ({ ...value, tips: tips.map(tip => {
      const { checkoutId, ...branch } = tip;
      return branch;
    }) });
    assert.notEqual(localMap.checkoutId, hostedMap.checkoutId);
    assert.deepEqual(mapEvidence(localMap), mapEvidence(hostedMap));
    assert.deepEqual(localMap.entries.map(({ path, changed }) => [path, changed]), [[path, 1]]);
    assertHistory(inspect('history-after'), yield* currentImpact(), 'changed');
    if (measure) t.diagnostic('parity timings ' + JSON.stringify({ head, samples }));
  }));
});
