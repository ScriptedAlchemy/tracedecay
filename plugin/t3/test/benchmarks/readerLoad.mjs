// Measure a portable worker on a large repository: startup, unchanged reads,
// bursts of saves and queries queued behind indexing. See CODEGRAPH.md.
// Counts are asserted. Timings are reported, and only compared with a limit that TD_LOAD_REPEAT_MS sets.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmod, copyFile, cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { bundleWorker } from '../../bundleWorker.ts';
import { nativeAddon } from '../engineResources.mjs';

const repository = process.env.TD_LOAD_REPOSITORY;
const target = JSON.parse(process.env.TD_LOAD_TARGET ?? 'null');
const rounds = Number(process.env.TD_LOAD_ROUNDS ?? 10);
const queued = 8, saved = 5;
const repeatLimit = process.env.TD_LOAD_REPEAT_MS && Number(process.env.TD_LOAD_REPEAT_MS);
assert.ok(repository && target?.path && target.symbol,
  'Set TD_LOAD_REPOSITORY to a disposable clone and TD_LOAD_TARGET to {"path","symbol"}');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const now = () => performance.timeOrigin + performance.now();
const summary = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const round = value => Math.round(value * 10) / 10;
  const half = sorted.length >> 1;
  return { samples: sorted.length, min: round(sorted[0]),
    median: round(sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2),
    p95: round(sorted[Math.ceil(sorted.length * 0.95) - 1]), max: round(sorted.at(-1)) };
};
const report = (phase, value) => console.log(JSON.stringify({ phase, ...value }));

const scratch = await realpath(await mkdtemp(join(tmpdir(), 'td-reader-load-')));
const root = await realpath(repository);
const linked = join(scratch, 'linked');
const untracked = target.path.replace(/[^/]*$/, 'td_reader_load' + target.path.slice(target.path.lastIndexOf('.')));
const touched = new Map();
const workers = new Set();

async function open(workspaceRoot, name) {
  const events = join(scratch, name + '.jsonl');
  await writeFile(events, '');
  const started = now();
  const child = spawn(process.execPath, ['--import', resolve(import.meta.dirname, 'indexProbe.mjs'), join(scratch, 'engine.mjs')], {
    cwd: scratch, stdio: ['pipe', 'pipe', 'inherit'],
    env: { HOME: scratch, PATH: process.env.PATH, TD_INDEX_PROBE: events, TD_INDEX_PROBE_ADDON: join(scratch, 'engine.node') },
  });
  const exit = once(child, 'exit');
  const waiting = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    const { id, value } = JSON.parse(line);
    waiting.get(id)({ value, at: now() });
    waiting.delete(id);
  });
  child.stdin.write(JSON.stringify({ format: 1, project: { projectId: name, workspaceRoot } }) + '\n');
  let id = 0;
  const worker = {
    started,
    // Send every frame in one write, so later frames wait behind the first.
    async ask(...queries) {
      const at = now();
      const replies = queries.map(() => new Promise(done => waiting.set(++id, done))
        .then(reply => ({ value: reply.value, ms: reply.at - at })));
      child.stdin.write(queries.map((projectCode, index) =>
        JSON.stringify({ id: id - queries.length + index + 1, input: { projectCode } }) + '\n').join(''));
      const settled = await Promise.race([Promise.all(replies),
        exit.then(() => { throw new Error('The worker exited early'); })]);
      return Object.assign(settled, { at });
    },
    async since(at) {
      const rows = (await readFile(events, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
        .filter(row => row.at >= at);
      const total = rows => rows.reduce((sum, row) => sum + row.ms, 0);
      const jobs = rows.filter(row => row.kind === 'index');
      const opens = rows.filter(row => row.kind === 'open');
      const commands = rows.filter(row => row.kind === 'git');
      return { jobs, indexMs: total(jobs), git: commands.length, gitMs: total(commands),
        walks: commands.filter(row => row.walk).length, listingMs: total(commands.filter(row => row.walk)),
        wordsMs: total(rows.filter(row => row.kind === 'words')),
        nativeReadMs: total(rows.filter(row => row.kind === 'read')), opens: opens.length, sourceReadMs: total(opens) };
    },
    async close() {
      workers.delete(worker);
      child.stdin.end();
      await exit;
    },
  };
  workers.add(worker);
  return worker;
}

const callers = { operation: 'callers', symbol: { name: target.symbol, filePath: target.path }, limit: 50 };
const status = { operation: 'status' };
const ready = (value, message) => {
  assert.ok(value.index?.generation && ['complete', 'partial'].includes(value.coverage?.state),
    message + ' failed: ' + JSON.stringify(value).slice(0, 400));
  return value;
};
async function timeCallers(worker) {
  const [reply] = await worker.ask(callers);
  ready(reply.value, 'repeated callers');
  return reply.ms;
}

async function save(path, note) {
  if (!touched.has(path)) touched.set(path, await readFile(join(root, path), 'utf8').catch(() => null));
  await writeFile(join(root, path), (touched.get(path) ?? '') + '\n// ' + note + '\n');
}

try {
  await writeFile(join(scratch, 'engine.mjs'), process.env.TD_LOAD_WORKER ? await readFile(process.env.TD_LOAD_WORKER) : await bundleWorker());
  await copyFile(nativeAddon, join(scratch, 'engine.node'));
  await chmod(join(scratch, 'engine.node'), 0o400);
  assert.equal(git(root, 'status', '--porcelain'), '', 'The repository must be a clean disposable clone');
  git(root, 'worktree', 'add', '-q', '--detach', linked);
  report('subject', {
    revision: git(resolve(import.meta.dirname, '../../../..'), 'rev-parse', 'HEAD').trim(),
    addonSha256: createHash('sha256').update(await readFile(nativeAddon)).digest('hex'),
    repositoryHead: git(root, 'rev-parse', 'HEAD').trim(),
    trackedFiles: git(root, 'ls-files', '-z').split('\0').length - 1,
    target, rounds, node: process.version, cpus: availableParallelism(), loadavg: loadavg(),
  });

  const startup = { ms: [], listingMs: [], sourceReadMs: [], wordsMs: [], indexMs: [], nativeReadMs: [], gitMs: [] };
  let cold;
  for (let trial = 0; trial < 5; trial++) {
    const worker = await open(root, 'startup');
    const [first] = await worker.ask(callers);
    startup.ms.push(now() - worker.started);
    ready(first.value, 'startup');
    const work = await worker.since(worker.started);
    assert.ok(work.jobs.length, 'the first question must index');
    for (const stage of ['listingMs', 'sourceReadMs', 'wordsMs', 'indexMs', 'nativeReadMs']) startup[stage].push(work[stage]);
    startup.gitMs.push(work.gitMs);
    cold = work;
    await worker.close();
  }
  const [job] = cold.jobs;
  report('startup', { ms: summary(startup.ms), listingMs: summary(startup.listingMs),
    sourceReadMs: summary(startup.sourceReadMs), wordsMs: summary(startup.wordsMs),
    indexMs: summary(startup.indexMs), nativeReadMs: summary(startup.nativeReadMs), gitMs: summary(startup.gitMs),
    sampleFiles: job.changed.length, sampleBytes: job.bytes, git: cold.git, opens: cold.opens });

  // Leave the exact bytes the reader indexed for the segment codec benchmark.
  if (process.env.TD_LOAD_SAMPLE) {
    for (const path of job.changed) await cp(join(root, path), join(process.env.TD_LOAD_SAMPLE, path));
  }

  const worker = await open(root, 'main');
  const peer = await open(linked, 'peer');
  ready((await worker.ask(callers))[0].value, 'first read');
  ready((await peer.ask(callers))[0].value, 'first peer read');
  const unchanged = [], alone = [];
  const from = now();
  for (let trial = 0; trial < rounds * 2; trial++) unchanged.push(await timeCallers(worker));
  const repeat = await worker.since(from);
  assert.equal(repeat.jobs.length, 0, 'an unchanged read must not index');
  report('unchanged', { ms: summary(unchanged), gitPerQuery: repeat.git / unchanged.length,
    gitMsPerQuery: repeat.gitMs / unchanged.length, walks: repeat.walks, listingMsPerQuery: repeat.listingMs / unchanged.length,
    sourceReadMsPerQuery: repeat.sourceReadMs / unchanged.length, indexMsPerQuery: repeat.indexMs / unchanged.length,
    wordsMsPerQuery: repeat.wordsMs / unchanged.length, nativeMsPerQuery: repeat.nativeReadMs / unchanged.length,
    opensPerQuery: repeat.opens / unchanged.length, limitMs: repeatLimit });
  if (repeatLimit) {
    assert.ok(repeat.walks <= 1, 'Git must not look through an unchanged checkout for every question');
    assert.ok(summary(unchanged).median <= repeatLimit, `a repeated question took ${summary(unchanged).median} ms, over ${repeatLimit} ms`);
  }
  for (let trial = 0; trial < rounds * 2; trial++) alone.push(await timeCallers(peer));

  const members = job.changed.filter(path => path !== target.path).slice(0, saved - 1);
  const burst = { ms: [], indexMs: [], git: [], opens: [], retained: [] };
  for (let round = 0; round < rounds; round++) {
    // Five files, saved three times each. Only the final bytes can be indexed.
    for (let pass = 0; pass < 3; pass++) {
      await Promise.all([target.path, ...members].map(path => save(path, 'burst ' + round + '.' + pass)));
    }
    const replies = await worker.ask(callers);
    ready(replies[0].value, 'burst');
    const { jobs, indexMs, git, opens } = await worker.since(replies.at);
    assert.equal(jobs.length, 1, 'one read after a burst must run one indexer');
    assert.deepEqual(jobs[0].changed.toSorted(), [target.path, ...members].toSorted());
    burst.ms.push(replies[0].ms);
    burst.indexMs.push(indexMs);
    burst.git.push(git);
    burst.opens.push(opens);
    burst.retained.push(jobs[0].retained);
  }
  report('burst', { savesPerRound: 3 * saved, ms: summary(burst.ms), indexMs: summary(burst.indexMs),
    git: summary(burst.git), opens: summary(burst.opens), changed: [target.path, ...members], retainedFiles: summary(burst.retained) });

  const positions = Array.from({ length: queued }, () => []);
  const during = [], backlog = { indexMs: [], git: [], opens: [] };
  for (let round = 0; round < rounds; round++) {
    await save(untracked, 'backlog ' + round);
    await save(target.path, 'backlog ' + round);
    const pending = worker.ask(...Array.from({ length: queued }, (_, index) => index % 2 ? status : callers));
    // A second project's worker keeps answering while this one has a backlog.
    let busy = true;
    const settled = pending.finally(() => { busy = false; });
    while (busy) during.push(await timeCallers(peer));
    const replies = await settled;
    replies.forEach((reply, index) => positions[index].push(reply.ms));
    const work = await worker.since(replies.at);
    assert.equal(work.jobs.length, 1, 'one save must run one indexer for the whole queue');
    assert.equal(work.jobs[0].concurrent, 1);
    assert.equal(new Set(replies.map(reply => ready(reply.value, 'backlog').index.generation)).size, 1);
    backlog.indexMs.push(work.indexMs);
    backlog.git.push(work.git);
    backlog.opens.push(work.opens);
  }
  report('backlog', { queued, latencyMsByPosition: positions.map(summary), indexMs: summary(backlog.indexMs),
    git: summary(backlog.git), opens: summary(backlog.opens) });
  report('peer', { aloneMs: summary(alone), duringBacklogMs: summary(during) });
} finally {
  for (const worker of workers) await worker.close();
  for (const [path, bytes] of touched) {
    if (bytes === null) await rm(join(root, path), { force: true });
    else await writeFile(join(root, path), bytes);
  }
  execFileSync('git', ['-C', root, 'worktree', 'remove', '--force', linked], { stdio: 'ignore' });
  await rm(scratch, { recursive: true, force: true });
}
