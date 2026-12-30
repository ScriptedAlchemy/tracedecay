// Runs in its own process, so peak memory, descriptors and threads belong to
// one engine at a time. Prints one JSON report. Linux only.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readdirSync, readFileSync, readlinkSync, writeFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const { CodeEngine } = require(resolve(process.env.TRACEDECAY_ENGINE_ADDON));
const cycles = Number(process.argv[2]);

// The shared reader stops a sample at 256 files or 1 MiB.
const files = Array.from({ length: 256 }, (_, file) => {
  const next = (file + 1) % 256;
  let source = 'import { f_' + next + '_0 } from "./m' + next + '";\n';
  for (let row = 0; row < 8; row++) {
    source += 'export function f_' + file + '_' + row + '(value: number) {\n';
    for (let line = 0; line < 12; line++) source += '  value = Math.max(value, ' + line + ');\n';
    source += '  return ' + (row ? 'f_' + file + '_' + (row - 1) : 'f_' + next + '_0') + '(value);\n}\n';
  }
  assert.ok(source.length < 4096);
  return { path: 'src/m' + file + '.ts', source: source.padEnd(4095) + '\n' };
});
const [first, ...rest] = files;
const edited = { ...first, source: first.source.replace('f_0_0', 'g_0_0') };
const retained = rest.map(({ path, source }) => ({
  path, digest: 'sha256:' + createHash('sha256').update(source).digest('hex'),
}));

const memory = name => Number(readFileSync('/proc/self/status', 'utf8').match(new RegExp('^' + name + ':\\s+(\\d+)', 'm'))[1]);
const live = (directory, read) => readdirSync(directory).flatMap(id => {
  try {
    return [read(directory + '/' + id)];
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
    return []; // The directory listing's own descriptor, or a thread that just exited.
  }
});
const descriptors = () => live('/proc/self/fd', readlinkSync).sort();
const workers = () => live('/proc/self/task', path => readFileSync(path + '/comm', 'utf8').trim())
  .filter(name => name.startsWith('tracedecay-')).length;

// Linux still lists a joined thread for a few milliseconds while it exits.
async function settled(count) {
  const deadline = Date.now() + 5000;
  while (workers() > count && Date.now() < deadline) await delay(5);
  return workers();
}

async function main() {
  // Load the grammar, the thread pool and one-time tables before the baseline.
  const warm = new CodeEngine('resources', 'warm');
  await warm.index([first]);
  warm.close();
  await settled(0);
  const before = descriptors();
  const report = { sourceBytes: files.reduce((sum, file) => sum + file.source.length, 0), files: files.length,
    before, samples: [] };
  for (let cycle = 0; cycle < cycles; cycle++) {
    global.gc();
    const baseline = memory('VmRSS');
    writeFileSync('/proc/self/clear_refs', '5'); // Restart the kernel's peak counter.
    const engine = new CodeEngine('resources', 'checkout');
    const started = performance.now();
    await engine.index(files);
    const indexMs = performance.now() - started;
    const coldPeakKiB = memory('VmHWM') - baseline;
    const open = { workers: await settled(0), descriptors: descriptors() };
    const update = performance.now();
    await engine.indexRetained([edited], retained);
    const updateMs = performance.now() - update;
    const peakKiB = memory('VmHWM') - baseline;
    global.gc();
    const openKiB = memory('VmRSS');
    const closing = performance.now();
    engine.close();
    const closeMs = performance.now() - closing;
    const closedWorkers = await settled(0);
    global.gc();
    report.samples.push({ baselineKiB: baseline, coldPeakKiB, peakKiB, openKiB, closedKiB: memory('VmRSS'), indexMs, updateMs, closeMs,
      openWorkers: open.workers, closedWorkers, openDescriptors: open.descriptors, closedDescriptors: descriptors() });
  }
  process.stdout.write(JSON.stringify(report));
}
main();
