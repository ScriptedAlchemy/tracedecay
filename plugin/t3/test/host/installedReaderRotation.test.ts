import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { TestContext } from '@rstest/core';
import * as Deferred from 'effect/Deferred';
import * as Fiber from 'effect/Fiber';
import * as Effect from 'effect/Effect';
import { identity } from '../../src/schema.ts';
import { queryResultBytes } from '../../src/core/queryFrame.ts';
import { engineResourceDirectory, stageFixtureAddon } from '../engineResources.mjs';
import { installedHostCode, symbol } from '../hostCodeFixture.mjs';
import { installedTest } from '../installedRestart.mjs';
import type { ProjectCodeAnswer } from '../nativeFixture.ts';

type Event = { kind: string; path: string; pid: number; engine?: number; ms: number; rss: number; changed: string[]; retained: number };
type Checkout = { name: string; directory: string; owner: { threadId: string }; engine?: number | undefined };
type Sample = { label: string; ms: number; opens: number; indexMs: number | undefined; rss: number | undefined; parsed: number };

// Three physical checkouts of one project share a worker that retains two.
// Counts of source reads and parsed files are asserted. Timings are reported
// and never asserted, because a shared runner cannot hold a latency limit.
const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
const test = installedTest(import.meta.filename);
const skip = !store || !process.env.T3_ROOT;
const rounds = 6;
const definitionPath = symbol.filePath;
const callerPath = 'src/use.ts';
const callers = { operation: 'callers', symbol, depth: 4 };
const freshness = { operation: 'freshness' };
const chain = ['caller', 'distant', 'greet', 'reaches', 'relay'];
const names = (value: ProjectCodeAnswer) => value.nodes.map(node => node.name).sort();
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
// Everything a rebuild must reproduce. Generations and index times differ.
const evidence = ({ nodes, edges, sourceDigests, unresolvedReferences, coverage, stats }: ProjectCodeAnswer) => ({
  nodes, edges, sourceDigests, unresolvedReferences,
  filesIndexed: coverage.filesIndexed, pendingReferences: coverage.pendingReferences,
  stats: { nodes: stats?.nodes, edges: stats?.edges, files: stats?.files },
});

const added: Record<string, string> = {
  'src/relay.ts': 'import { caller } from "./use";\nexport function relay() { return caller(); }\n',
  'src/distant.ts': 'import { relay } from "./relay";\nexport function distant() { return relay(); }\n',
  'src/dangling.ts': 'export function dangling() { return missing(); }\n',
};
for (let i = 0; i < 54; i++) {
  added[`src/filler${i}.ts`] = Array.from({ length: 8 }, (_, j) =>
    `export function filler${i}_${j}(value: number) { return value + ${j}; }\n`).join('');
}
const fileCount = Object.keys(added).length + 3;

async function observeWorker(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'td-reader-rotation-'));
  const log = join(directory, 'events.ndjson');
  const wrapper = join(directory, 'node');
  const executable = process.execPath;
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(log, '');
  await writeFile(wrapper, `#!/bin/sh\nexport TD_READER_PROBE=${quote(log)}\nexec ${quote(executable)} --require ${
    quote(join(import.meta.dirname, '../installedReaderProbe.cjs'))} "$@"\n`, { mode: 0o700 });
  // T3 starts workers with its own executable.
  process.execPath = wrapper;
  t.onTestFinished(async () => {
    process.execPath = executable;
    await rm(directory, { recursive: true, force: true });
  });
  return async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((line): Event => JSON.parse(line));
}

test('installed reads of three checkouts reparse only saved files and recover exactly after eviction', {
  timeout: 180_000, skip,
}, async t => {
  // T3 captures the worker executable when it first builds the project layer.
  const events = await observeWorker(t);
  const { host, workspaceRoot, scratch, git, scope, query, createThread, workerRunning } = await installedHostCode(t);
  for (const [path, source] of Object.entries(added)) await writeFile(join(workspaceRoot, path), source);
  git(workspaceRoot, 'add', '.');
  git(workspaceRoot, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'sources');
  const head = git(workspaceRoot, 'rev-parse', 'HEAD');
  const main: Checkout = { name: 'main', directory: workspaceRoot, owner: scope };
  const linked: Checkout[] = [];
  for (const name of ['left', 'right']) {
    const directory = join(scratch, name);
    const owner = { ...scope, threadId: name };
    git(workspaceRoot, 'worktree', 'add', '--quiet', '-b', name, directory);
    await host.run(createThread(owner, { worktreePath: directory, branch: name }), host.infrastructure);
    linked.push({ name, directory, owner });
  }
  const [left, right] = linked;
  assert.ok(left && right);
  const checkouts = [main, left, right];

  // Every save keeps the size and modification time, so neither can reveal it.
  const savedTime = 1_700_000_000;
  const save = async (checkout: Checkout, path: string, change: (source: string) => string) => {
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
  const editDefinition = (checkout: Checkout) => save(checkout, definitionPath, source =>
    source.replace(/return ".{5}"/, `return "v${String(++version).padStart(4, '0')}"`));

  const samples: Sample[] = [];
  let widest = 0;
  const read = (label: string, checkout: Checkout, input: object = callers) => Effect.gen(function* () {
    const seen = (yield* Effect.promise(events)).length;
    const started = performance.now();
    const value: ProjectCodeAnswer = yield* query(input, { scope: checkout.owner });
    const ms = performance.now() - started;
    const rows = (yield* Effect.promise(events)).slice(seen);
    assert.equal(value.checkoutPath, checkout.directory, label);
    assert.equal(value.index.headCommit, head, label);
    widest = Math.max(widest, Buffer.byteLength(JSON.stringify(value)));
    const opened = rows.filter(row => ['open', 'lstat', 'stat'].includes(row.kind) &&
      row.path.startsWith(scratch) && row.path.endsWith('.ts'));
    assert.deepEqual(opened, [], label);
    const jobs = rows.filter(row => row.kind === 'index');
    const [indexed] = rows.filter(row => row.kind === 'indexed');
    samples.push({ label, ms, opens: opened.length, indexMs: indexed?.ms, rss: indexed?.rss,
      parsed: jobs.reduce((sum, job) => sum + job.changed.length, 0) });
    return { value, jobs, opens: opened.length, engineRows: rows.filter(row => row.kind === 'index' || row.kind === 'close') };
  });

  const checkAnswer = (checkout: Checkout, value: ProjectCodeAnswer, expected = chain) => Effect.gen(function* () {
    assert.deepEqual(names(value), expected);
    const bytes = yield* Effect.promise(() => readFile(join(checkout.directory, definitionPath)));
    assert.deepEqual(value.sourceDigests.find(row => row.path === definitionPath),
      { path: definitionPath, digest: digest(bytes), verified: true });
    assert.equal(value.coverage.filesIndexed, fileCount);
    assert.ok((value.coverage.pendingReferences ?? 0) > 0, 'The unresolved call must stay visible');
  });
  // No generation is held: parse the whole sample, then verify every file.
  const rebuild = (label: string, checkout: Checkout, { evicts, expected }: { evicts?: Checkout; expected?: string[] } = {}) => Effect.gen(function* () {
    const { value, jobs, opens, engineRows } = yield* read(label, checkout);
    assert.equal(jobs.length, 1, label);
    const [job] = jobs;
    assert.ok(job);
    assert.equal(job.changed.length, fileCount, label);
    assert.equal(job.retained, 0, label);
    assert.equal(opens, 0, label);
    // The least recently used engine closes before its replacement indexes.
    assert.deepEqual(engineRows.map(row => [row.kind, row.engine]),
      [...(evicts ? [['close', evicts.engine]] : []), ['index', job.engine]], label);
    if (evicts) evicts.engine = undefined;
    checkout.engine = job.engine;
    yield* checkAnswer(checkout, value, expected);
    return value;
  });
  // A generation is held: parse the saved file alone and reuse the engine.
  const refresh = (label: string, checkout: Checkout, path: string, expected?: string[]) => Effect.gen(function* () {
    const { value, jobs, opens, engineRows } = yield* read(label, checkout);
    assert.deepEqual(engineRows.map(row => [row.kind, row.engine]), [['index', checkout.engine]], label);
    assert.deepEqual(jobs[0]?.changed, [path], label);
    assert.equal(jobs[0]?.retained, fileCount - 1, label);
    assert.equal(opens, 0, label);
    yield* checkAnswer(checkout, value, expected);
    return value;
  });
  const reuse = (label: string, checkout: Checkout, generation: number, input: object) => Effect.gen(function* () {
    const { value, opens, engineRows } = yield* read(label, checkout, input);
    assert.deepEqual(engineRows, [], label);
    assert.equal(opens, 0, label);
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
    for (const [checkout, first] of [[left, leftCold], [right, rightCold]] as const) {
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
    const cut = (checkout: Checkout) => Effect.promise(() => save(checkout, callerPath, source => source.replace('greet();', '    42 ;')));
    const restore = (checkout: Checkout) => Effect.promise(() => save(checkout, callerPath, source => source.replace('    42 ;', 'greet();')));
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
      const checkout = order[visit % order.length]!;
      const evicts = order[(visit + 1) % order.length]!;
      const editedAway = Math.floor(visit / order.length) % 2 === 1;
      if (editedAway) yield* Effect.promise(() => editDefinition(checkout));
      const rebuilt = yield* rebuild(editedAway ? 'evicted-edit' : 'evicted', checkout, { evicts });
      if (!editedAway) assert.deepEqual(evidence(rebuilt), evidence(latest.get(checkout)!));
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
  const live = new Set<number | undefined>();
  for (const { kind, engine } of rows) {
    if (kind === 'index') live.add(engine);
    if (kind === 'close') assert.equal(live.delete(engine), true, 'An engine closes once');
    assert.ok(live.size <= 2, 'The worker retains at most two checkouts');
  }
  assert.equal(live.size, 0, 'Shutdown closes the retained engines');
  assert.ok(widest <= queryResultBytes);

  const round = (value: number) => Math.round(value * 10) / 10;
  const spread = (values: (number | undefined)[]) => {
    const sorted = values.filter((value): value is number => value !== undefined).sort((a, b) => a - b);
    if (!sorted.length) return undefined;
    return { min: round(sorted[0]!), median: round((sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2),
      max: round(sorted.at(-1)!) };
  };
  for (const [label, group] of Map.groupBy(samples, sample => sample.label)) {
    console.log('reader timings ' + JSON.stringify({ label, samples: group.length, files: fileCount,
      queryMs: spread(group.map(row => row.ms)), indexMs: spread(group.map(row => row.indexMs)),
      opens: spread(group.map(row => row.opens)), parsed: spread(group.map(row => row.parsed)) }));
  }
  const rss = samples.flatMap(row => row.rss ? [round(row.rss / 1024 / 1024)] : []);
  console.log('reader timings ' + JSON.stringify({ label: 'worker', largestReplyBytes: widest,
    rssMiB: { first: rss[0], last: rss.at(-1), max: Math.max(...rss) } }));
});

type Batch = {
  files: readonly { path: string; version?: string }[];
  maxBytes: number;
  validateOnly?: true;
};
type CheckoutRead = (root: string, input: Batch) => Effect.Effect<readonly { state: string; bytes?: Uint8Array }[]>;

test('installed checkout batches preserve bytes and reuse the standalone generation', {
  timeout: 45_000, skip,
}, async t => {
  const events = await observeWorker(t);
  const batches: { query: Batch; sent: number }[] = [];
  let hold: Deferred.Deferred<void> | undefined;
  let crossed: Deferred.Deferred<void> | undefined;
  const observe = (read: CheckoutRead): CheckoutRead => (root, query) => Effect.gen(function* () {
    assert.ok(query.files.length <= 32 && query.maxBytes <= 1024 * 1024);
    if (query.validateOnly && hold && crossed) {
      yield* Deferred.succeed(crossed, undefined);
      yield* Deferred.await(hold);
    }
    const rows = yield* read(root, query);
    batches.push({ query, sent: rows.reduce((size, row) => size + (row.bytes?.byteLength ?? 0), 0) });
    return rows;
  });
  const { host, workspaceRoot, scratch, query, git, scope } = await installedHostCode(t, undefined, observe);
  const bom = Buffer.from('\ufeffexport function greet() { return "a"; }\n');
  const edited = Buffer.from('\ufeffexport function greet() { return "b"; }\n');
  const nonText = Buffer.from([0x65, 0, 0xff, 0xc0]);
  await writeFile(join(workspaceRoot, definitionPath), bom);
  await writeFile(join(workspaceRoot, 'src/nontext.ts'), nonText);
  for (let i = 0; i < 49; i++)
    await writeFile(join(workspaceRoot, `src/data${i}.ts`), `export const datum${i} = ${i};\n`);
  git(workspaceRoot, 'add', '.');
  git(workspaceRoot, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'batch');
  const head = git(workspaceRoot, 'rev-parse', 'HEAD');
  const resources = engineResourceDirectory();
  assert.ok(resources);
  const addon = join(scratch, 'standalone.node');
  await stageFixtureAddon(resources, addon);
  const { createReader } = await import(pathToFileURL(join(resources, 'engine.mjs')).href);
  const standalone = createReader({ projectId: 'standalone', workspaceRoot }, addon);
  t.onTestFinished(() => standalone.close());
  await standalone.ready;

  const input = { operation: 'symbols', filePath: definitionPath };
  const pair = Effect.fnUntraced(function* (bytes: Buffer) {
    const actual = (yield* query(input)) as ProjectCodeAnswer;
    const expected = (yield* Effect.promise(() => standalone.query(null, { projectCode: input }))) as ProjectCodeAnswer;
    assert.deepEqual(actual.coverage, expected.coverage);
    assert.deepEqual(actual.sourceDigests, expected.sourceDigests);
    assert.deepEqual(actual.nodes.map(({ name, path }) => ({ name, path })),
      expected.nodes.map(({ name, path }) => ({ name, path })));
    assert.ok(actual.coverage.filesFailed, 'Invalid UTF-8 is partial coverage in both readers');
    assert.deepEqual(actual.sourceDigests.find(row => row.path === definitionPath),
      { path: definitionPath, digest: digest(bytes), verified: true });
    return { actual, expected };
  });
  await host.run(Effect.gen(function* () {
    const cold = yield* pair(bom);
    assert.ok(batches.filter(batch => !batch.query.validateOnly && batch.query.files.length > 1).length >= 2);
    assert.ok(batches.some(batch => batch.query.files.some(file => file.path === 'src/nontext.ts')));
    assert.ok(batches.length <= 12, 'Cold reads are bounded by batches, not paths');

    batches.length = 0;
    const warm = yield* pair(bom);
    assert.equal(warm.actual.index.generation, cold.actual.index.generation);
    assert.equal(warm.expected.index.generation, cold.expected.index.generation);
    assert.ok(batches.some(batch => batch.query.files.some(file => file.version)));
    assert.ok(batches.reduce((sum, batch) => sum + batch.sent, 0) <= nonText.length);
    assert.ok(batches.length <= 12);

    yield* Effect.promise(() => writeFile(join(workspaceRoot, definitionPath), edited));
    batches.length = 0;
    const stale = (yield* query({ operation: 'freshness' })) as ProjectCodeAnswer;
    assert.equal(stale.index.state, 'stale');
    assert.deepEqual(stale.index.changedPaths, [definitionPath]);
    assert.equal(stale.index.generation, warm.actual.index.generation);
    // Invalid UTF-8 has no retained version and may need to cross the channel again.
    const transferred = batches.reduce((sum, batch) => sum + batch.sent, 0);
    assert.ok(transferred <= edited.length + nonText.length, `Freshness transferred ${transferred} bytes`);

    hold = yield* Deferred.make<void>();
    const validating = crossed = yield* Deferred.make<void>();
    const pending = yield* Effect.forkChild(query(input));
    yield* Deferred.await(validating);
    yield* Fiber.interrupt(pending);
    hold = undefined;
    crossed = undefined;
    const indexes = () => Effect.promise(async () => (await events()).filter(row => row.kind === 'index'));
    assert.equal((yield* indexes()).length, 1, 'Cancellation during validation cannot promote a generation');

    const release = hold = yield* Deferred.make<void>();
    const verifying = crossed = yield* Deferred.make<void>();
    const revoked = yield* Effect.forkChild(Effect.result(query(input)));
    yield* Deferred.await(verifying);
    const metadata = join(workspaceRoot, '.git'), withheld = join(scratch, 'withheld-git');
    yield* Effect.promise(() => rename(metadata, withheld));
    const withheldReply = yield* Effect.gen(function* () {
      yield* Deferred.succeed(release, undefined);
      return yield* Fiber.join(revoked);
    }).pipe(Effect.ensuring(Effect.promise(() => rename(withheld, metadata))));
    hold = undefined;
    crossed = undefined;
    assert.equal(withheldReply._tag, 'Failure', 'T3 withdraws checkout authorization during the verification batch');
    assert.equal((yield* indexes()).length, 1, 'Loss of access cannot promote a generation');

    batches.length = 0;
    const changed = yield* pair(edited);
    assert.ok(changed.actual.index.generation > warm.actual.index.generation);
    assert.ok(changed.expected.index.generation > warm.expected.index.generation);
    assert.deepEqual((yield* Effect.promise(events)).filter(row => row.kind === 'index').at(-1)?.changed, [definitionPath]);
    assert.ok(batches.length <= 12);

    const runtime = yield* host.Runtime.FeatureRuntime;
    const active = runtime.catalog[0];
    assert.ok(active?.available);
    const { value } = yield* runtime.invoke({
      ...identity, generation: active.generation, operationId: 'checkout-places', operationVersion: '2',
      requestId: 'checkout-change', deadlineMs: 30_000, scope,
      input: { checkoutId: digest(Buffer.from(JSON.stringify([scope.environmentId, workspaceRoot]))),
        head, path: definitionPath, change: true, against: 'working' },
    }, host.principal);
    assert.ok(value && typeof value === 'object' && 'state' in value && value.state === 'change');
    assert.deepEqual('after' in value && value.after && typeof value.after === 'object' && 'digest' in value.after
      ? value.after.digest : undefined, digest(edited));
  }));
  assert.deepEqual((await events()).filter(row =>
    ['open', 'stat', 'lstat'].includes(row.kind) && row.path.startsWith(workspaceRoot) && row.path.endsWith('.ts')), []);
});
