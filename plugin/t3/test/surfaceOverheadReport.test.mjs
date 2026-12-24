import assert from 'node:assert/strict';
import { test } from 'node:test';
import { delta } from './surfaceOverheadProbe.mjs';
import { byTrial, markdown, summarize } from './surfaceOverheadReport.mjs';

const usage = {
  hosted: { totalCpuMs: 30 }, mcp: { totalCpuMs: 20 },
  cli: { userCpuMs: 200, systemCpuMs: 40, childCpuMs: 10, maxRssKiB: 102400 },
};
const each = (trials, times, more) => trials.flatMap(trial => Object.entries(times)
  .map(([surface, values]) => ({ trial, surface, ...more(values[trial] ?? values[0], surface) })));
const read = (ms, surface) => ({ ms, usage: usage[surface] });

function phases(evidence = 'synthetic fixture') {
  const shared = { repository: { evidence, head: 'a'.repeat(40), trackedFiles: 12 }, platform: 'linux-x64', cpus: 4, cpuModel: 'Fixture',
    revision: 'b'.repeat(40), t3Revision: 'c'.repeat(40), standalone: { addonSha256: 'd'.repeat(64) }, load: { median: 1, max: 2 } };
  return [{ ...shared, phase: 0, samplingCpuMs: 2,
    // The slowest trial is slow for both retained readers, so the paired difference stays near 10.
    repeat: each([0, 1, 2], { hosted: [30, 110, 32], mcp: [20, 100, 21], cli: [500, 600, 510] }, read),
    edits: each([1, 2], { hosted: [0, 60, 70], mcp: [0, 50, 40], cli: [0, 400, 420] }, ms => ({ sinceTurn: { firstCorrectGraphMs: ms } })),
    idle: { quiet: { ms: 5000, host: { totalCpuMs: 50 }, mcp: { totalCpuMs: 0 } } },
    boundaries: { beforeActivation: { driver: { tree: { rssKiB: 102400 } } }, afterQueries: { driver: { tree: { rssKiB: 307200 } } } },
    mcpBeforeClose: { tree: { rssKiB: 153600 } }, cancellation: { hostedInterruptMs: 4, standaloneSigintToExitMs: 9 } },
  { ...shared, phase: 1, restart: each([0, 1], { hosted: [90, 1], mcp: [80, 1], cli: [450, 1] }, read) }];
}

test('overhead is paired within a trial and keeps each population separate', () => {
  const { workloads: [item] } = summarize(phases());
  assert.deepEqual([item.ms.unchanged.hostedMinusMcp.median, item.ms.unchanged.hostedMinusMcp.max], [10, 11]);
  assert.deepEqual([item.ms.afterSave.hosted.n, item.ms.afterSave.hostedMinusMcp.median], [2, 20]);
  // Only the first read of the new process counts. Later reads there are warm.
  assert.deepEqual([item.ms.afterRestart.hosted.n, item.ms.afterRestart.hosted.median], [1, 90]);
  assert.deepEqual(item.unchangedCpuMs, { hosted: 30, mcp: 20, cli: 250 });
  assert.deepEqual(item.idleCpuPercent, { hosted: 1, mcp: 0 });
  assert.deepEqual(item.rssMiB, { hosted: 200, mcp: 150, cli: 100 });
});

test('each workload says whether its repository is synthetic or real', () => {
  const rows = [...phases(), ...phases('real repository')];
  const text = markdown(summarize(rows));
  assert.match(text, /### Synthetic fixture/);
  assert.match(text, /### Real repository/);
  assert.throws(() => summarize(phases('fixture')), /Unlabelled workload/);
});

test('a missing reader, repeated sample, lost restart or failed run is refused', () => {
  const [first, restart] = phases();
  assert.throws(() => summarize([]), /no comparison/);
  assert.throws(() => summarize([first]), /Expected one restart/);
  assert.throws(() => summarize([{ ...first, error: 'wrong digest' }, restart]), /wrong digest/);
  assert.throws(() => summarize([{ ...first, repeat: first.repeat.slice(1) }, restart]), /no hosted sample/);
  assert.throws(() => byTrial([first.repeat[0], first.repeat[0]], row => row.ms), /repeats hosted/);
});

test('an unavailable counter is reported as missing, never as zero', () => {
  const [first, restart] = phases();
  const unknown = { ...first, repeat: first.repeat.map(row => row.surface === 'mcp' ? { ...row, usage: null } : row) };
  const summary = summarize([unknown, restart]);
  assert.equal(summary.workloads[0].unchangedCpuMs.mcp, null);
  assert.match(markdown(summary), /CPU per unchanged read, mean ms \| 30\.0 \| n\/a \| 250\.0/);
});

test('CPU includes a child that the reader started and reaped during the read', () => {
  const counters = { readCalls: 0, readChars: 0, storageReadBytes: 0, writeCalls: 0, writeChars: 0, storageWriteBytes: 0 };
  const snapshot = (cpuMs, childCpuMs) => ({ cpuMs, childCpuMs, children: [], tree: { ...counters, cpuMs } });
  assert.equal(delta(snapshot(100, 40), snapshot(110, 70)).totalCpuMs, 40);
  // macOS reports no CPU time for reaped children.
  assert.equal(delta(snapshot(100), snapshot(110)).totalCpuMs, null);
});
