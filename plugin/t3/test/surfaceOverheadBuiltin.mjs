import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import * as Effect from 'effect/Effect';
import { identity } from '../src/schema.ts';
import { hostCode } from './hostCodeFixture.mjs';
import { coverageOf, relationPairs, verdict } from './surfaceOverheadChecks.mjs';
import { cpuTickMs, delta, distribution, load, machine, processSnapshot, sha256 } from './surfaceOverheadProbe.mjs';

const target = JSON.parse(process.env.TD_SURFACE_TARGET ?? 'null');
const trials = Number(process.env.TD_SURFACE_TRIALS ?? 5);
const idleMs = Number(process.env.TD_SURFACE_IDLE_MS ?? 5000);
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
  env: { PATH: process.env.PATH, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();

async function openBuiltin(t, checkout, state) {
  const { PATH, T3_BUILTIN_ROOT, T3_BUILTIN_BIN } = process.env;
  const started = performance.now();
  const child = spawn(process.execPath, [join(import.meta.dirname, 'surfaceOverheadBuiltinReader.mjs')], {
    cwd: T3_BUILTIN_ROOT, stdio: ['pipe', 'pipe', 'inherit'],
    env: { PATH, HOME: state, T3_BUILTIN_ROOT, T3_BUILTIN_BIN, TD_BUILTIN_CHECKOUT: checkout, TD_BUILTIN_STATE: state,
      NODE_NO_WARNINGS: '1' },
  });
  const closed = once(child, 'close');
  t.after(() => child.kill('SIGKILL'));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => {
    const { value, done } = await lines.next();
    assert.ok(!done, 'The built-in reader closed');
    return JSON.parse(value);
  };
  const { codeIndexDir } = await next();
  const ask = (method, input) => {
    child.stdin.write(JSON.stringify({ method, input }) + '\n');
    return next();
  };
  return { pid: child.pid, codeIndexDir, readyMs: performance.now() - started, ask,
    async close() {
      child.stdin.end();
      return (await closed)[0];
    } };
}

const directoryBytes = async root => (await Promise.all((await readdir(root, { recursive: true, withFileTypes: true }))
  .filter(entry => entry.isFile()).map(entry => stat(join(entry.parentPath, entry.name)).then(info => info.size))))
  .reduce((sum, size) => sum + size, 0);

// Both readers answer about the same bytes. T3's reader indexes the whole checkout in the
// background and answers from its last generation. TraceDecay indexes a sample and waits for it.
test('the T3 built-in and installed TraceDecay readers converge on the same saves', { timeout: 1_800_000 }, async t => {
  for (const name of ['T3_ROOT', 'T3_BUILTIN_ROOT', 'T3_BUILTIN_BIN', 'T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE', 'TD_QUALIFY_SHA256',
    'TD_SURFACE_REPOSITORY']) assert.ok(process.env[name], 'Set ' + name + ' to compare the readers');
  assert.ok(target?.path && target.symbol, 'Set TD_SURFACE_TARGET to {"path","symbol"}');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-surface-builtin-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, 'main');
  git(root, 'clone', '-q', '--shared', process.env.TD_SURFACE_REPOSITORY, checkout);
  const { environment } = JSON.parse(await readFile(join(process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE, 'selection.json'), 'utf8'));
  const { release } = JSON.parse(environment.T3CODE_FEATURE_PLUGINS).plugins.find(row => row.release.pluginId === identity.pluginId);
  const { host, query } = await hostCode(t, checkout, false, release);
  const row = { builtin: true, platform: `${process.platform}-${process.arch}`, cpus: cpus().length, trials, cpuTickMs,
    trackedFiles: git(checkout, 'ls-files').split('\n').length, head: git(checkout, 'rev-parse', 'HEAD'),
    revision: git(import.meta.dirname, 'rev-parse', 'HEAD'), t3Revision: git(process.env.T3_ROOT, 'rev-parse', 'HEAD'),
    builtinRevision: git(process.env.T3_BUILTIN_ROOT, 'rev-parse', 'HEAD'), cpuModel: cpus()[0]?.model ?? null, before: machine() };
  await host.run(Effect.gen(function* () {
    const execute = Effect.runPromiseWith(yield* Effect.context());
    yield* Effect.promise(async () => {
      const reader = await openBuiltin(t, checkout, join(root, 'builtin'));
      row.builtinReadyMs = reader.readyMs;
      const snapshots = {
        tracedecay: () => processSnapshot(process.pid, new Set([reader.pid])), builtin: () => processSnapshot(reader.pid),
      };
      const ask = {
        tracedecay: input => execute(query(input)).then(value => ({ value }), error => ({ error: { code: error.code } })),
        builtin: input => reader.ask('query', input),
      };
      const names = Object.keys(ask);
      const order = trial => trial % 2 ? names.toReversed() : names;
      // The host runs in this process, so sampling it costs TraceDecay CPU and never the built-in reader.
      const samplingStart = process.cpuUsage();
      for (let sample = 0; sample < 20; sample++) snapshots.tracedecay();
      const sampling = process.cpuUsage(samplingStart);
      row.samplingCpuMs = (sampling.user + sampling.system) / 20_000;
      // T3's reader checks its index after it answers. Its next measurement must not inherit that work.
      const settle = name => name === 'builtin' ? reader.ask('settle') : undefined;
      // Built-in queries run in short-lived processes, so add the CPU of children that have
      // already exited.
      const cpuMs = snapshot => snapshot && snapshot.tree.cpuMs + snapshot.childCpuMs;
      const cpuSince = (name, before) => before && cpuMs(snapshots[name]()) - cpuMs(before);
      const measure = async (name, action) => {
        const before = snapshots[name]();
        const start = performance.now();
        const answer = await action();
        const ms = performance.now() - start;
        // The answer's own index check belongs to its CPU, not to its latency.
        await settle(name);
        return { ...answer, ms, load: load(), cpuMs: cpuSince(name, before) };
      };
      const file = join(checkout, target.path);
      const expected = { path: target.path, symbol: target.symbol, digest: sha256(await readFile(file)) };
      // The probes land at the end of the file. T3's reader sorts by line and drops the last rows past its limit.
      const symbols = { operation: 'symbols', filePath: target.path, limit: 200 };
      // Ask until an answer cites the saved bytes and names the new declaration. Nothing here
      // reads the process table, so the times hold only requests and the wait between them.
      const converge = async name => {
        const start = performance.now();
        const answers = [];
        for (;;) {
          const askedAt = performance.now();
          const answer = await ask[name](symbols);
          const answeredAt = performance.now();
          assert.ok(!answer.value?.coverage.resultLimitReached, name + ' cut its answer short, so it cannot show the probe');
          const sample = { verdict: verdict(answer, expected), state: answer.value?.index?.state ?? answer.error?.code,
            sinceMs: answeredAt - start, ms: answeredAt - askedAt, coverage: answer.value ? coverageOf(answer.value) : null };
          answers.push(sample);
          if (name === 'tracedecay') assert.notEqual(sample.verdict, 'wrong', 'TraceDecay presented old content as current');
          if (sample.verdict === 'right') return { first: answers[0], correctMs: sample.sinceMs, answers: answers.length,
            outlineRows: answer.value.nodes.length, coverage: sample.coverage, load: load() };
          assert.ok(answeredAt - start < 600_000, name + ' never answered from the saved bytes: ' +
            JSON.stringify({ answer: sample, index: answer.value?.index }));
          // Clients read again when T3 publishes an index. Polling would slow the build it waits for.
          if (name === 'builtin') await settle(name);
          else await sleep(100);
        }
      };
      row.cold = {};
      for (const name of names) row.cold[name] = await converge(name);
      await settle('builtin');

      row.repeat = [];
      row.relations = {};
      const callers = { operation: 'callers', symbol: { name: target.symbol, filePath: target.path }, limit: 50 };
      // Trial 0 may change TraceDecay's sample, so the summary leaves it out.
      for (let trial = 0; trial <= trials * 2; trial++) {
        for (const name of order(trial)) {
          const answer = await measure(name, () => ask[name](callers));
          assert.equal(answer.value?.selection.state, 'matched', JSON.stringify(answer.error));
          const outcome = verdict(answer, expected);
          assert.equal(outcome, 'right', `${name} answered unchanged read ${trial} from other bytes: ` + JSON.stringify(answer.value.index));
          const relations = relationPairs(answer.value);
          if (trial > 0) assert.deepEqual(relations, row.relations[name] ??= relations, name + ' changed its relations between unchanged reads');
          row.repeat.push({ trial, name, ms: answer.ms, load: answer.load, cpuMs: answer.cpuMs, verdict: outcome,
            coverage: coverageOf(answer.value), edgeKinds: [...new Set(answer.value.edges.map(edge => edge.kind))].sort() });
        }
      }
      // Each reader gets its own save, so neither answers after the other's build.
      // The other reader's last save is still new to this one, so it catches up first.
      const save = async (name, probe, value) => {
        await ask[name](symbols);
        await settle(name);
        await appendFile(file, `\nexport function ${probe}() {\n  return ${value};\n}\n`);
        Object.assign(expected, { symbol: probe, digest: sha256(await readFile(file)) });
      };
      row.edits = [];
      for (let trial = 1; trial <= trials; trial++) {
        for (const name of order(trial)) {
          await save(name, `builtinProbe${name}${trial}`, trial);
          const before = snapshots[name]();
          const answer = await converge(name);
          await settle(name);
          row.edits.push({ trial, name, ...answer, cpuMs: cpuSince(name, before) });
        }
      }
      // Sampling runs in TraceDecay's host and slows it. Memory gets its own saves, and no times.
      row.memory = [];
      for (let trial = 1; trial <= trials; trial++) {
        for (const name of order(trial)) {
          await save(name, `builtinMemoryProbe${name}${trial}`, trial);
          const rss = () => snapshots[name]()?.tree.rssKiB ?? null;
          const beforeRssKiB = rss();
          let peakRssKiB = beforeRssKiB;
          let samples = 1;
          const sample = () => { peakRssKiB = Math.max(peakRssKiB, rss()); samples++; };
          const timer = beforeRssKiB === null ? undefined : setInterval(sample, 100);
          try {
            await converge(name);
            await settle(name);
          } finally {
            clearInterval(timer);
          }
          if (timer) sample();
          row.memory.push({ trial, name, beforeRssKiB, peakRssKiB, samples });
        }
      }
      await sleep(1000);
      row.idle = {};
      const before = Object.fromEntries(names.map(name => [name, snapshots[name]()]));
      await sleep(idleMs);
      for (const name of names) {
        const after = snapshots[name]();
        row.idle[name] = { usage: delta(before[name], after), rssKiB: after?.tree.rssKiB ?? null,
          processes: after?.tree.processes ?? null, threads: after?.tree.threads ?? null };
      }
      row.builtinIndexBytes = await directoryBytes(reader.codeIndexDir);
      assert.equal(await reader.close(), 0);
      const by = (rows, read) => Object.fromEntries(names.map(name => [name, distribution(rows.filter(sample => sample.name === name).map(read))]));
      const repeats = row.repeat.filter(sample => sample.trial > 0);
      row.summary = { repeatMs: by(repeats, sample => sample.ms), repeatCpuMs: by(repeats, sample => sample.cpuMs),
        editFirstAnswerMs: by(row.edits, sample => sample.first.sinceMs), editCorrectMs: by(row.edits, sample => sample.correctMs),
        editCpuMs: by(row.edits, sample => sample.cpuMs), editPeakRssKiB: by(row.memory, sample => sample.peakRssKiB),
        firstVerdicts: Object.fromEntries(names.map(name => [name, row.edits.filter(sample => sample.name === name).map(sample => sample.first.verdict)])),
        firstStates: Object.fromEntries(names.map(name => [name, row.edits.filter(sample => sample.name === name).map(sample => sample.first.state)])) };
    });
  }));
  row.after = machine();
  if (process.env.TD_SURFACE_REPORT) await appendFile(process.env.TD_SURFACE_REPORT, JSON.stringify(row) + '\n');
  t.diagnostic(JSON.stringify(row.summary));
});
