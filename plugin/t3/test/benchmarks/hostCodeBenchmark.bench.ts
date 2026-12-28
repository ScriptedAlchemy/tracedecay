// Measure warm project reads against a real checkout. CI does not run this.
// T3_ROOT=<host> TRACEDECAY_BENCH_REPO=<checkout> TRACEDECAY_BENCH_PATH=<file> \
//   [T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE=<installed>/plugin-artifacts] pnpm exec rstest run --root plugin/t3 --include test/benchmarks/hostCodeBenchmark.bench.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { hostCode, installedRelease } from '../hostCodeFixture.mjs';
import { processSnapshot } from '../surfaceOverheadProbe.mjs';

for (const name of ['T3_ROOT', 'TRACEDECAY_BENCH_REPO', 'TRACEDECAY_BENCH_PATH'])
  assert.ok(process.env[name], `Set ${name} to measure warm project reads.`);

type Answer = {
  coverage: Record<'filesListed' | 'filesIndexed' | 'filesSkipped' | 'filesUnsupported' | 'filesFailed'
    | 'pendingReferences' | 'indexedLanguages' | 'resultLimitReached' | 'limitations', unknown> & { state: string };
  index: { generation: unknown };
  stats: unknown;
  nodes: unknown[];
  sourceDigests: { path: string; digest: string; verified: boolean }[];
};
type IdleWindow = { windowMs: number; hostRssDeltaBytes: number; workerRssDeltaBytes: number | null; hostCpuMs: number };
type Measured = {
  cold: Answer; coldMs: number; warm: number[]; symbols: Answer; probeMs: number; rss: number;
  childrenRss: number | null; workerRssDuringRead: number | null; idle: IdleWindow[];
};

const unavailable = (result: Answer) => result.coverage.state === 'unavailable';
const percentile = (values: number[], fraction: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))]!;
};
const round = (value: number) => Math.round(value * 10) / 10;

test('benchmark repeated warm project reads against a real checkout',
  { timeout: 600000 }, async t => {
    const benchRoot = await realpath(process.env.TRACEDECAY_BENCH_REPO!);
    // An installed companion replaces the local build in dist.
    const store = process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE;
    const release = store ? await installedRelease(store) : undefined;
    const { host, query } = await hostCode(t, benchRoot, false, release);
    const probePath = process.env.TRACEDECAY_BENCH_PATH!;
    const repetitions = Number(process.env.TRACEDECAY_BENCH_READS ?? 40);
    const sample = () => ({ rss: process.memoryUsage().rss, cpu: process.cpuUsage() });
    assert.ok(Number.isSafeInteger(repetitions) && repetitions > 0);
    // Only the Node worker counts, not Git. Linux names it after its main thread, `node-MainThread`.
    const childrenRss = () => (processSnapshot(process.pid)?.children ?? [])
      .filter(({ name }) => /^node\b/.test(name)).reduce((sum, { rssKiB }) => sum + rssKiB, 0) * 1024 || null;
    const measured: Measured = await host.run(Effect.gen(function* () {
      // `status` indexes nothing, so ask for the file's name. The symbols read below is the changed question.
      const input = { operation: 'search', text: basename(probePath, extname(probePath)) };
      const coldStart = performance.now();
      const cold: Answer = yield* query(input);
      const coldMs = performance.now() - coldStart;
      const warm: number[] = [];
      for (let index = 0; index < repetitions; index++) {
        const start = performance.now();
        const result: Answer = yield* query(input);
        warm.push(performance.now() - start);
        assert.equal(unavailable(result), false, JSON.stringify(result));
        assert.equal(result.index.generation, cold.index.generation);
      }
      // Sample a separate read so running ps does not perturb the warm latencies.
      let workerRssDuringRead = childrenRss();
      const sampler = setInterval(() => {
        const rss = childrenRss();
        if (rss) workerRssDuringRead = Math.max(workerRssDuringRead ?? 0, rss);
      }, 100);
      try {
        yield* query(input);
      } finally {
        clearInterval(sampler);
      }
      const probeStart = performance.now();
      const symbols: Answer = yield* query({ operation: 'symbols', filePath: probePath });
      const probeMs = performance.now() - probeStart;
      // Steady state: let post-query work finish, then observe consecutive windows in which no
      // query is in flight. Each window is reported; none is discarded.
      yield* Effect.sleep('1000 millis');
      const idle: IdleWindow[] = [];
      for (let index = 0; index < 3; index++) {
        const childrenStart = childrenRss();
        const start = sample();
        yield* Effect.sleep('2000 millis');
        const end = sample();
        const childrenEnd = childrenRss();
        idle.push({ windowMs: 2000, hostRssDeltaBytes: end.rss - start.rss,
          workerRssDeltaBytes: childrenStart && childrenEnd ? childrenEnd - childrenStart : null,
          hostCpuMs: (end.cpu.user - start.cpu.user + end.cpu.system - start.cpu.system) / 1000 });
      }
      return { cold, coldMs, warm, symbols, probeMs, rss: process.memoryUsage().rss, childrenRss: childrenRss(),
        workerRssDuringRead, idle };
    }));
    const coverage = measured.cold.coverage;
    console.log(JSON.stringify({
      repository: benchRoot,
      release: release?.releaseId ?? 'local build',
      reads: { cold: { ms: round(measured.coldMs), state: coverage.state },
        warm: { count: measured.warm.length, medianMs: round(percentile(measured.warm, 0.5)),
          p95Ms: round(percentile(measured.warm, 0.95)), maxMs: round(Math.max(...measured.warm)) } },
      coverage: { state: coverage.state, filesListed: coverage.filesListed,
        filesIndexed: coverage.filesIndexed, filesSkipped: coverage.filesSkipped,
        filesUnsupported: coverage.filesUnsupported, filesFailed: coverage.filesFailed,
        pendingReferences: coverage.pendingReferences, indexedLanguages: coverage.indexedLanguages,
        resultLimitReached: coverage.resultLimitReached },
      index: measured.cold.index,
      stats: measured.cold.stats,
      process: { hostRssBytes: measured.rss, workerRssBytes: measured.childrenRss,
        workerRssDuringReadBytes: measured.workerRssDuringRead,
        idle: measured.idle.map(window => ({ windowMs: window.windowMs,
          hostRssDeltaBytes: window.hostRssDeltaBytes, workerRssDeltaBytes: window.workerRssDeltaBytes,
          hostCpuMs: round(window.hostCpuMs) })) },
      symbolProbe: { path: probePath, ms: round(measured.probeMs), nodes: measured.symbols.nodes.length,
        filesIndexed: measured.symbols.coverage.filesIndexed, generation: measured.symbols.index.generation,
        coverage: measured.symbols.coverage.state,
        limitations: measured.symbols.coverage.limitations },
    }, null, 1));
    assert.equal(unavailable(measured.cold), false, 'the real checkout must be answered by the worker');
    assert.equal(measured.warm.length, repetitions);
    // An explicit file query must focus and analyze the requested source.
    assert.equal(unavailable(measured.symbols), false, probePath + ' must be answered by the worker');
    const cited = measured.symbols.sourceDigests.find(row => row.path === probePath);
    assert.equal(cited?.verified, true);
    assert.equal(cited.digest, createHash('sha256').update(await readFile(join(benchRoot, probePath))).digest('hex'));
  });
