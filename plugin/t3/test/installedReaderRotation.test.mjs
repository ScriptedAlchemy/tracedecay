import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { queryResultBytes } from '../src/core/queryFrame.ts';
import { installedHostCode, symbol } from './hostCodeFixture.mjs';

// Three physical checkouts of one project share a worker that retains two.
// Counts of source reads and parsed files are asserted. Timings are reported
// and never asserted, because a shared runner cannot hold a latency limit.
const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
const rounds = 6;
const definitionPath = symbol.filePath;
const callerPath = 'src/use.ts';
const callers = { operation: 'callers', symbol, depth: 4 };
const freshness = { operation: 'freshness' };
const chain = ['caller', 'distant', 'greet', 'reaches', 'relay'];
const names = value => value.nodes.map(node => node.name).sort();
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
// Everything a rebuild must reproduce. Generations and index times differ.
const evidence = ({ nodes, edges, sourceDigests, unresolvedReferences, coverage, stats }) => ({
  nodes, edges, sourceDigests, unresolvedReferences,
  filesIndexed: coverage.filesIndexed, pendingReferences: coverage.pendingReferences,
  stats: { nodes: stats.nodes, edges: stats.edges, files: stats.files },
});

const added = {
  'src/relay.ts': 'import { caller } from "./use";\nexport function relay() { return caller(); }\n',
  'src/distant.ts': 'import { relay } from "./relay";\nexport function distant() { return relay(); }\n',
  'src/dangling.ts': 'export function dangling() { return missing(); }\n',
};
for (let i = 0; i < 54; i++) {
  added[`src/filler${i}.ts`] = Array.from({ length: 8 }, (_, j) =>
    `export function filler${i}_${j}(value: number) { return value + ${j}; }\n`).join('');
}
const fileCount = Object.keys(added).length + 3;

async function observeWorker(t) {
  const directory = await mkdtemp(join(tmpdir(), 'td-reader-rotation-'));
  const log = join(directory, 'events.ndjson');
  const wrapper = join(directory, 'node');
  const executable = process.execPath;
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(log, '');
  await writeFile(wrapper, `#!/bin/sh\nexport TD_READER_PROBE=${quote(log)}\nexec ${quote(executable)} --require ${
    quote(join(import.meta.dirname, 'installedReaderProbe.cjs'))} "$@"\n`, { mode: 0o700 });
  // T3 starts workers with its own executable.
  process.execPath = wrapper;
  t.after(async () => {
    process.execPath = executable;
    await rm(directory, { recursive: true, force: true });
  });
  return async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
}

test('installed reads of three checkouts reparse only saved files and recover exactly after eviction', {
  skip: (!store || !process.env.T3_ROOT) && 'Requires an installed TraceDecay distribution and T3_ROOT.',
  timeout: 180_000,
}, async t => {
  // T3 captures the worker executable when it first builds the project layer.
  const events = await observeWorker(t);
  const { host, workspaceRoot, scratch, git, scope, query, createThread, workerRunning } = await installedHostCode(t);
  for (const [path, source] of Object.entries(added)) await writeFile(join(workspaceRoot, path), source);
  git(workspaceRoot, 'add', '.');
  git(workspaceRoot, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'sources');
  const head = git(workspaceRoot, 'rev-parse', 'HEAD');
  const main = { name: 'main', directory: workspaceRoot, owner: scope };
  const linked = [];
  for (const name of ['left', 'right']) {
    const directory = join(scratch, name);
    const owner = { ...scope, threadId: name };
    git(workspaceRoot, 'worktree', 'add', '--quiet', '-b', name, directory);
    await host.run(createThread(owner, { worktreePath: directory, branch: name }), host.infrastructure);
    linked.push({ name, directory, owner });
  }
  const [left, right] = linked;
  const checkouts = [main, left, right];

  // Every save keeps the size and modification time, so neither can reveal it.
  const savedTime = 1_700_000_000;
  const save = async (checkout, path, change) => {
    const file = join(checkout.directory, path);
    const before = await readFile(file, 'utf8');
    const after = change(before);
    assert.notEqual(after, before);
    assert.equal(Buffer.byteLength(after), Buffer.byteLength(before));
    await writeFile(file, after);
    await utimes(file, savedTime, savedTime);
  };
  for (const { directory } of checkouts) {
    for (const path of [definitionPath, callerPath]) await utimes(join(directory, path), savedTime, savedTime);
  }
  let version = 0;
  const editDefinition = checkout => save(checkout, definitionPath, source =>
    source.replace(/return ".{5}"/, `return "v${String(++version).padStart(4, '0')}"`));

  const samples = [];
  let widest = 0;
  const read = (label, checkout, input = callers) => Effect.gen(function* () {
    const seen = (yield* Effect.promise(events)).length;
    const started = performance.now();
    const value = yield* query(input, { scope: checkout.owner });
    const ms = performance.now() - started;
    const rows = (yield* Effect.promise(events)).slice(seen);
    assert.equal(value.checkoutPath, checkout.directory, label);
    assert.equal(value.index.headCommit, head, label);
    widest = Math.max(widest, Buffer.byteLength(JSON.stringify(value)));
    const opened = rows.filter(row => row.kind === 'open' && row.path.startsWith(scratch) && row.path.endsWith('.ts'));
    // One checkout's read never touches another checkout's sources.
    assert.ok(opened.every(row => row.path.startsWith(checkout.directory + '/')), label);
    const jobs = rows.filter(row => row.kind === 'index');
    const [indexed] = rows.filter(row => row.kind === 'indexed');
    samples.push({ label, ms, opens: opened.length, indexMs: indexed?.ms, rss: indexed?.rss,
      parsed: jobs.reduce((sum, job) => sum + job.changed.length, 0) });
    return { value, jobs, opens: opened.length, engineRows: rows.filter(row => row.kind === 'index' || row.kind === 'close') };
  });

  const checkAnswer = (checkout, value, expected = chain) => Effect.gen(function* () {
    assert.deepEqual(names(value), expected);
    const bytes = yield* Effect.promise(() => readFile(join(checkout.directory, definitionPath)));
    assert.deepEqual(value.sourceDigests.find(row => row.path === definitionPath),
      { path: definitionPath, digest: digest(bytes), verified: true });
    assert.equal(value.coverage.filesIndexed, fileCount);
    assert.ok(value.coverage.pendingReferences > 0, 'The unresolved call must stay visible');
  });
  // No generation is held: parse the whole sample, then verify every file.
  const rebuild = (label, checkout, { evicts, expected } = {}) => Effect.gen(function* () {
    const { value, jobs, opens, engineRows } = yield* read(label, checkout);
    assert.equal(jobs.length, 1, label);
    assert.equal(jobs[0].changed.length, fileCount, label);
    assert.equal(jobs[0].retained, 0, label);
    assert.equal(opens, 2 * fileCount, label);
    // The least recently used engine closes before its replacement indexes.
    assert.deepEqual(engineRows.map(row => [row.kind, row.engine]),
      [...(evicts ? [['close', evicts.engine]] : []), ['index', jobs[0].engine]], label);
    if (evicts) evicts.engine = undefined;
    checkout.engine = jobs[0].engine;
    yield* checkAnswer(checkout, value, expected);
    return value;
  });
  // A generation is held: parse the saved file alone and reuse the engine.
  const refresh = (label, checkout, path, expected) => Effect.gen(function* () {
    const { value, jobs, opens, engineRows } = yield* read(label, checkout);
    assert.deepEqual(engineRows.map(row => [row.kind, row.engine]), [['index', checkout.engine]], label);
    assert.deepEqual(jobs[0].changed, [path], label);
    assert.equal(jobs[0].retained, fileCount - 1, label);
    assert.equal(opens, fileCount + 1, label);
    yield* checkAnswer(checkout, value, expected);
    return value;
  });
  const reuse = (label, checkout, generation, input) => Effect.gen(function* () {
    const { value, opens, engineRows } = yield* read(label, checkout, input);
    assert.deepEqual(engineRows, [], label);
    assert.equal(opens, fileCount, label);
    assert.equal(value.index.generation, generation, label);
    return value;
  });

  await host.run(Effect.gen(function* () {
    const cold = yield* rebuild('cold', main);
    const { generation: workerGeneration } = yield* workerRunning;
    const leftCold = yield* rebuild('cold', left);
    const rightCold = yield* rebuild('cold', right, { evicts: main });

    // Alternating between the two retained checkouts and changing the query
    // verifies current bytes without parsing any of them again.
    for (const [checkout, first] of [[left, leftCold], [right, rightCold]]) {
      const { generation } = first.index;
      assert.deepEqual(yield* reuse('warm', checkout, generation, callers), first);
      const limited = yield* reuse('changed-query', checkout, generation, { ...callers, limit: 2 });
      assert.ok(limited.nodes.length <= 2 && limited.edges.length <= 2);
      assert.equal(limited.coverage.resultLimitReached, true);
      const tests = yield* reuse('changed-query', checkout, generation, { operation: 'tests', symbol });
      assert.ok(names(tests).includes('reaches'));
      const found = yield* reuse('changed-query', checkout, generation, { operation: 'search', text: 'distant' });
      assert.ok(names(found).includes('distant'));
      yield* reuse('changed-query', checkout, generation, { operation: 'status' });
    }

    // Drop and restore the call that connects every distant caller. One edit
    // meets a retained generation and the other an evicted checkout.
    const cut = checkout => Effect.promise(() => save(checkout, callerPath, source => source.replace('greet();', '    42 ;')));
    const restore = checkout => Effect.promise(() => save(checkout, callerPath, source => source.replace('    42 ;', 'greet();')));
    yield* cut(left);
    const stale = (yield* read('freshness', left, freshness)).value;
    assert.equal(stale.index.state, 'stale');
    assert.deepEqual(stale.index.changedPaths, [callerPath]);
    const leftCut = yield* refresh('retained-edit', left, callerPath, ['greet']);
    assert.deepEqual(leftCut.edges, []);
    yield* cut(main);
    assert.equal((yield* read('freshness', main, freshness)).value.index.state, 'unindexed');
    const mainCut = yield* rebuild('evicted-edit', main, { evicts: right, expected: ['greet'] });
    assert.deepEqual(mainCut.edges, []);
    yield* restore(left);
    const leftBack = yield* refresh('retained-edit', left, callerPath);
    assert.deepEqual(evidence(leftBack), evidence(leftCold));
    yield* restore(main);
    const mainBack = yield* refresh('retained-edit', main, callerPath);
    assert.deepEqual(evidence(mainBack), evidence(cold));

    // Visit the evicted checkout each time, so every visit evicts the next.
    // Without an edit while away, the rebuild must equal the last incremental answer.
    const latest = new Map([[main, mainBack], [left, leftBack], [right, rightCold]]);
    const order = [right, left, main];
    for (let visit = 0; visit < rounds * order.length; visit++) {
      const checkout = order[visit % order.length];
      const evicts = order[(visit + 1) % order.length];
      const editedAway = Math.floor(visit / order.length) % 2 === 1;
      if (editedAway) yield* Effect.promise(() => editDefinition(checkout));
      const rebuilt = yield* rebuild(editedAway ? 'evicted-edit' : 'evicted', checkout, { evicts });
      if (!editedAway) assert.deepEqual(evidence(rebuilt), evidence(latest.get(checkout)));
      yield* Effect.promise(() => editDefinition(checkout));
      const refreshed = yield* refresh('retained-edit', checkout, definitionPath);
      assert.ok(refreshed.index.generation > rebuilt.index.generation);
      assert.deepEqual(yield* reuse('warm', checkout, refreshed.index.generation, callers), refreshed);
      latest.set(checkout, refreshed);
    }
    assert.equal((yield* workerRunning).generation, workerGeneration, 'One worker must serve the whole rotation');
  }));

  const rows = (await events()).filter(row => row.kind !== 'open');
  assert.equal(new Set(rows.map(row => row.pid)).size, 1);
  const live = new Set();
  for (const { kind, engine } of rows) {
    if (kind === 'index') live.add(engine);
    if (kind === 'close') assert.equal(live.delete(engine), true, 'An engine closes once');
    assert.ok(live.size <= 2, 'The worker retains at most two checkouts');
  }
  assert.equal(live.size, 0, 'Shutdown closes the retained engines');
  assert.ok(widest <= queryResultBytes);

  const round = value => Math.round(value * 10) / 10;
  const spread = values => {
    const sorted = values.filter(value => value !== undefined).sort((a, b) => a - b);
    if (!sorted.length) return undefined;
    return { min: round(sorted[0]), median: round((sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2),
      max: round(sorted.at(-1)) };
  };
  for (const [label, group] of Map.groupBy(samples, sample => sample.label)) {
    t.diagnostic('reader timings ' + JSON.stringify({ label, samples: group.length, files: fileCount,
      queryMs: spread(group.map(row => row.ms)), indexMs: spread(group.map(row => row.indexMs)),
      opens: spread(group.map(row => row.opens)), parsed: spread(group.map(row => row.parsed)) }));
  }
  const rss = samples.filter(row => row.rss).map(row => round(row.rss / 1024 / 1024));
  t.diagnostic('reader timings ' + JSON.stringify({ label: 'worker', largestReplyBytes: widest,
    rssMiB: { first: rss[0], last: rss.at(-1), max: Math.max(...rss) } }));
});
