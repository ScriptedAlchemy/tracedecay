const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { resolve } = require('node:path');

const addon = process.env.TRACEDECAY_ENGINE_ADDON;
assert.ok(addon, 'Set TRACEDECAY_ENGINE_ADDON to the Bazel-built .node file');
const { CodeEngine } = require(resolve(addon));

const files = Array.from({ length: 96 }, (_, i) => ({
  path: `src/u${i}.ts`,
  source: (i ? `import {f${i - 1}} from "./u${i - 1}";\n` : '') +
    `export function f${i}() {return ${i ? `f${i - 1}()` : '1'};}\n` +
    Array.from({ length: 8 }, (_, j) => `export function g${i}_${j}(){return f${i}();}`).join('\n'),
}));

const sha256 = text => createHash('sha256').update(text).digest('hex');

async function measure() {
  const engine = new CodeEngine('fixture.storage', 'fixture.worktree');
  try {
    const started = performance.now();
    const built = await engine.index(files);
    const indexed = performance.now();
    const facts = await engine.facts(true);
    const fetched = performance.now();
    const impact = await engine.impact('src/u0.ts', 'f0');
    const finished = performance.now();
    assert.ok(built.generation);
    assert.equal(impact.generation, built.generation);
    assert.equal(facts.files.length, files.length);
    assert.deepEqual(facts.notRead, []);
    assert.equal(impact.selection, 'symbol');
    assert.ok(impact.callers.some(row => row.path === 'src/u1.ts' && row.name === 'f1'));
    const normalized = JSON.stringify([built, facts, impact])
      .replaceAll(built.generation, '<generation>');
    return {
      elapsedMs: finished - started,
      phasesMs: { index: indexed - started, facts: fetched - indexed, impact: finished - fetched },
      hash: sha256(normalized),
    };
  } finally {
    engine.close();
  }
}

async function main() {
  const warmup = await measure();
  const runs = [];
  for (let iteration = 0; iteration < 3; iteration++) {
    const result = await measure();
    assert.equal(result.hash, warmup.hash, 'generation output changed across iterations');
    runs.push(result);
  }
  const medianRun = runs.toSorted((a, b) => a.elapsedMs - b.elapsedMs)[1];
  const report = {
    hash: warmup.hash,
    timings: runs.map(run => run.elapsedMs),
    median: medianRun.elapsedMs,
    medianRunPhasesMs: medianRun.phasesMs,
    peakMiB: process.resourceUsage().maxRSS / 1024,
    uvThreadpoolSize: process.env.UV_THREADPOOL_SIZE ?? 'default',
    platform: process.platform,
    arch: process.arch,
    node: process.version,
  };
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
