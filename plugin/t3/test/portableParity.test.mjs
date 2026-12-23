import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { AuthOrchestrationReadScope } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import { currentFixtureHost } from './fixtureHost.mjs';
import { cancelParity } from './portableParityCancellation.mjs';
import { refuseParity } from './portableParityRefusals.mjs';
import { checkInstalledEffect, parityStandalone } from './portableParityRuntime.mjs';
import { runCli } from './standaloneFixture.mjs';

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
  // Native symbol identities are scoped to the owning repository, and the
  // isolated standalone checkout and selected host intentionally differ.
  const byId = new Map(nodes.map(({ id, identity, ...node }) => [id, node]));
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
  const projectId = 'portable-parity';
  const host = await currentFixtureHost(t, projectId);
  const checkout = join(scratch, 'checkout');
  await cp(fixture, checkout, { recursive: true });
  const git = (...args) => execFileSync('git', args, {
    cwd: checkout, encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: scratch,
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  git('init', '-qb', 'main', '--template=');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const head = git('rev-parse', 'HEAD').trim();
  const scope = { environmentId: host.environmentId, projectId, threadId: 'parity' };
  const main = { root: checkout, scope };
  const linked = ['left', 'right'].map(branch => {
    const root = join(scratch, branch);
    git('worktree', 'add', '-q', '-b', branch, root);
    assert.equal(git('-C', root, 'rev-parse', 'HEAD').trim(), head);
    return { root, scope: { ...scope, threadId: branch }, branch };
  });
  await host.run(Effect.gen(function* () {
    yield* host.createProjectAt(projectId, checkout);
    yield* (yield* host.Sink.EventSinkV2).write({ events: [host.threadCreated(scope),
      ...linked.map(({ scope, root, branch }) => host.threadCreated(scope, { worktreePath: root, branch })),
    ] });
  }), host.infrastructure);

  const history = join(scratch, 'decisions.sqlite');
  const source = join(checkout, path);
  const original = await readFile(source, 'utf8');
  const revised = original.replace('join(",")', 'join(";")');
  assert.notEqual(original, revised);

  const startup = performance.now();
  await host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const commits = yield* host.Domain.DomainCommit;
    const activationMs = performance.now() - startup;
    assert.equal(runtime.catalog.length, 1);
    const [active] = runtime.catalog;
    assert.equal(active.available, true);
    const { pluginId, releaseId, hostApiVersion, generation } = active;
    const release = { pluginId, releaseId, hostApiVersion, generation };
    const installation = yield* host.Runtime.InstalledFeatures;
    if (process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE) {
      assert.ok(installation);
      yield* Effect.promise(() => checkInstalledEffect(installation, active));
    }
    const standalone = yield* Effect.promise(() => parityStandalone(scratch, installation, host.resources));
    const read = (owner, label, ...args) => runCli(standalone, scratch, label, [owner.root, ...args]);
    const inspect = (owner, label, ...args) => read(owner, label, path, symbol, '--history', history, ...args);
    let requests = 0;
    const invoke = (operationId, input, owner = main, principal = host.principal) => runtime.invoke({
      ...release, operationId, input, scope: owner.scope,
      operationVersion: '1', requestId: `parity-${++requests}`, deadlineMs: 30_000,
    }, principal).pipe(Effect.map(result => result.value));
    const measure = process.env.TD_PARITY_BENCH === '1';
    const samples = [];
    const codePair = Effect.fn('compareCodeQuery')(function* (label, input, options = {}) {
      const { owner = main, standaloneFirst = false, savedAt } = options;
      let localMs;
      const readLocal = () => {
        const start = performance.now();
        const result = read(owner, label, '--project-code', JSON.stringify(input));
        localMs = performance.now() - start;
        return result;
      };
      const first = standaloneFirst ? readLocal() : undefined;
      const start = performance.now();
      const hosted = yield* invoke('code-query', input, owner);
      const completedAt = performance.now();
      const local = first ?? readLocal();
      assert.equal(hosted.checkoutPath, owner.root);
      assert.equal(local.checkoutPath, owner.root);
      assert.equal(local.index.headCommit, head);
      assert.equal(hosted.index.headCommit, head);
      if (measure) {
        samples.push({ label, operation: input.operation, standaloneFirst, hostedMs: completedAt - start,
          standaloneOneShotMs: localMs, hostedGeneration: hosted.index.generation,
          standaloneGeneration: local.index.generation, hostedState: hosted.index.state,
          standaloneState: local.index.state, filesIndexed: hosted.coverage.filesIndexed,
          filesListed: hosted.coverage.filesListed, digest: hosted.sourceDigests.find(row => row.path === path)?.digest,
          ...(savedAt === undefined ? {} : { saveToHostedResponseMs: completedAt - savedAt }) });
      }
      return { hosted, local };
    });
    const graph = Effect.fn('assertGraphParity')(function* (label, bytes, options) {
      const { hosted, local } = yield* codePair(label, affected, options);
      assert.deepEqual(affectedEvidence(local), affectedEvidence(hosted));
      assert.equal(local.index.generation, 1);
      assert.equal(hosted.coverage.relationSemantics, 'static-candidates');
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
        const generation = yield* graph(`graph-repeat-${trial}`, original, { standaloneFirst: trial % 2 === 1 });
        assert.equal(generation, initialGeneration);
      }
    }
    const currentImpact = owner => invoke('impact', { path, symbol }, owner);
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
      inspect(main, requestId, '--remember', note);
      authored = yield* currentImpact();
    }
    const assertHistory = (local, hosted, freshness, root, bytes) => {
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
      assert.equal(local.analysis.worktree, hash(root));
      assert.equal(local.analysis.digest, hash(bytes));
      assert.equal(local.analysis.head, head);
      assert.equal(local.projectRevision, 5);
      assert.equal(local.more, true);
      assert.deepEqual(local.decisions.map(row => [row.revision, row.source, row.digest, row.worktree, row.note]),
        [5, 4, 3, 2].map(revision => [revision, freshness, hash(original), hash(checkout),
          `Report delimiter decision ${revision}`]));
    };
    assertHistory(inspect(main, 'history-before'), authored, 'matching', checkout, original);

    const savedAt = yield* Effect.promise(async () => {
      await writeFile(source, revised);
      const saved = performance.now();
      assert.equal(git('rev-parse', 'HEAD').trim(), head);
      return saved;
    });
    const { hosted: hostedFreshness, local: localFreshness } =
      yield* codePair('first-post-edit-freshness', { operation: 'freshness' }, { savedAt });
    assert.equal(hostedFreshness.index.state, 'stale');
    assert.equal(hostedFreshness.index.generation, initialGeneration);
    assert.equal(hostedFreshness.index.headCommit, head);
    assert.equal(hostedFreshness.index.changedFiles, 1);
    assert.deepEqual(hostedFreshness.index.changedPaths, [path]);
    assert.equal(localFreshness.index.state, 'unindexed');
    assert.equal(localFreshness.index.headCommit, head);
    assert.equal(yield* graph('first-post-edit-graph', revised, { savedAt }), initialGeneration + 1);

    const localMap = read(main, 'map-after', '--survey', JSON.stringify(map));
    const hostedMap = yield* invoke('checkout-map', map);
    const mapEvidence = ({ checkoutId, observedAt, tips, ...value }) => ({ ...value, tips: tips.map(tip => {
      const { checkoutId, ...branch } = tip;
      return branch;
    }) });
    assert.notEqual(localMap.checkoutId, hostedMap.checkoutId);
    assert.equal(localMap.checkoutId, hash(JSON.stringify(['standalone', checkout])));
    assert.equal(hostedMap.checkoutId, hash(JSON.stringify([scope.environmentId, checkout])));
    const { generation: localGeneration, next, ...localEvidence } = localMap;
    assert.match(localGeneration, /^[0-9a-f]{64}$/);
    assert.equal(next, null);
    assert.deepEqual(mapEvidence(localEvidence), mapEvidence(hostedMap));
    const differentEntries = localEvidence.entries.map(entry => ({ ...entry, changed: entry.changed + 1 }));
    assert.notDeepEqual(mapEvidence({ ...localEvidence, entries: differentEntries }), mapEvidence(hostedMap));
    assert.deepEqual(localMap.entries.map(({ path, changed }) => [path, changed]), [[path, 1]]);
    assertHistory(inspect(main, 'history-after'), yield* currentImpact(), 'changed', checkout, revised);
    for (const [i, owner] of linked.entries()) {
      const bytes = original.replace('join(",")', i ? 'join("|")' : 'join(":")');
      yield* Effect.promise(() => writeFile(join(owner.root, path), bytes));
      yield* graph('graph-' + owner.branch, bytes, { owner });
      if (i === 0) {
        assertHistory(inspect(owner, 'history-left'), yield* currentImpact(owner), 'other-worktree', owner.root, bytes);
      }
    }
    const evicted = yield* invoke('code-query', { operation: 'freshness' });
    assert.equal(evicted.index.state, 'unindexed');
    assert.equal(evicted.checkoutPath, checkout);
    let cancellation;
    if (process.platform !== 'win32') {
      cancellation = yield* cancelParity(checkout, standalone, affected, invoke('code-query', affected));
      const afterCancel = yield* invoke('code-query', { operation: 'freshness' });
      assert.equal(afterCancel.index.state, 'unindexed');
      assert.equal(afterCancel.checkoutPath, checkout);
    }
    const removed = linked[1];
    git('worktree', 'remove', '--force', removed.root);
    let refused = 0;
    yield* refuseParity({ checkout, scratch, path, removed,
      hosted: (input, { owner, withoutFiles } = {}) => invoke('code-query', input, owner, withoutFiles
        ? { ...host.principal, scopes: [AuthOrchestrationReadScope] } : undefined),
      local: (input, { owner = main, status } = {}) => runCli(standalone, scratch, 'refused-' + ++refused,
        [owner.root, '--project-code', JSON.stringify(input)], { status }),
    });
    yield* graph('return-to-main', revised);
    if (measure) t.diagnostic('parity timings ' + JSON.stringify({
      head, activationMs, cancellation, releaseId, companion: process.env.TD_QUALIFY_SHA256,
      hostedEffect: installation?.selection.plugins[0].release.effectVersion,
      standaloneEffect: standalone.version, addon: standalone.pin, samples,
    }));
  }));
});
