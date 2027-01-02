#!/usr/bin/env node
// Runs each test file in its own runner, up to TEST_JOBS at once (default 1), in the order given.
// Put the longest files first. `KEY=value@file` sets a variable for one run of a file, `A=1,B=2@file` several.
// Fails if any test is skipped or todo, so an absent T3_ROOT, browser or remote cannot pass as success.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

const runs = process.argv.slice(2).map(name => {
  const [, settings, file] = /^([A-Z][A-Z0-9_]*=.*)@([^@]+)$/.exec(name) ?? [];
  if (!settings) return { name, file: name };
  const env = Object.fromEntries(settings.split(',').map(setting => {
    const [, key, value] = /^([^=]+)=(.*)$/.exec(setting);
    return [key, value];
  }));
  // The variables only prepare the run. Name it by them if the file runs more than once.
  return { name: settings.length > 40 ? file : name, file, env };
});
if (!runs.length) {
  console.error('Pass at least one test file.');
  process.exit(2);
}
const requestedJobs = Number(process.env.TEST_JOBS || 1);
if (!Number.isInteger(requestedJobs) || requestedJobs < 1) throw new Error('TEST_JOBS must be a positive integer.');

// xyOps can run two suites alongside T3 on the same worker. Each file starts
// its own processes. Use the hosted Linux limit to keep host deadlines intact.
const sharedLinux = process.env.T3_CLEAN === '1' && process.platform === 'linux';
const jobs = sharedLinux ? Math.min(requestedJobs, 5) : requestedJobs;
// Keep disposable Git checkouts and SQLite journals off the shared disk. A job passes its own folder in memory,
// which the fleet deletes with whatever a killed run leaves in it.
const scratch = mkdtempSync(join(sharedLinux ? process.env.TD_SDK_TMPDIR || '/dev/shm' : tmpdir(), 'td-tests-'));
const children = new Set();
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(name, (_, number) => {
    for (const child of children) child.kill(); // Node's test runner passes SIGTERM on, but not SIGHUP.
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
    } catch (error) {
      console.error(`${scratch} stays: ${error.message}`); // A test's own process can still write there.
    }
    process.exit(128 + number);
  });
}
const results = [];
// One run at a time streams its output. Several would mix theirs, so each is printed when it ends.
const output = jobs === 1 ? 'inherit' : 'pipe';
async function run({ name, file, env }, index) {
  const tap = join(scratch, `${index}.tap`), started = performance.now();
  const rstest = file.endsWith('.test.ts') || file.endsWith('.bench.ts');
  const args = rstest
    ? ['node_modules/@rstest/core/bin/rstest.js', 'run', '--root', 'plugin/t3', '--include', relative('plugin/t3', file).replaceAll('\\', '/')]
    : ['--test', '--test-concurrency=1',
      '--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=tap', `--test-reporter-destination=${tap}`, file];
  const child = spawn(process.execPath, args, {
    env: { ...process.env, ...(sharedLinux && { TMPDIR: scratch }), ...env, ...(rstest && { CI: 'true' }) },
    stdio: ['ignore', output, output],
  });
  children.add(child);
  const printed = [];
  child.stdout?.on('data', data => printed.push(data));
  child.stderr?.on('data', data => printed.push(data));
  const [code, signal] = await once(child, 'close');
  children.delete(child);
  let report = '';
  if (!rstest && code === 0) report = readFileSync(tap, 'utf8');
  const lines = report.split('\n');
  const complete = rstest || (lines.includes('# skipped 0') && lines.includes('# todo 0'));
  const seconds = Math.round((performance.now() - started) / 1000);
  let problem = '';
  if (signal) problem = `received ${signal}`;
  else if (code !== 0) problem = `exited with code ${code}`;
  else if (!complete) problem = 'did not run every test';
  results.push({ name, seconds, problem });
  if (printed.length) process.stdout.write(Buffer.concat([Buffer.from(`\n=== ${name}\n`), ...printed]));
  if (!complete) console.error(lines.filter(line => /# (SKIP|TODO)/.test(line)).join('\n'));
  // xyOps collects lines starting with FAIL, including when the runner died after printing a passing summary.
  if (problem) console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : 'FAIL '}${name} ${problem} after ${seconds} s`);
}

const queue = runs.entries();
try {
  await Promise.all(Array.from({ length: Math.min(jobs, runs.length) }, async () => {
    for (const [index, one] of queue) await run(one, index);
  }));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
if (runs.length > 1) {
  console.log(`\nSlowest of ${runs.length}, ${jobs} at once:`);
  for (const { name, seconds, problem } of results.toSorted((a, b) => b.seconds - a.seconds).slice(0, 10))
    console.log(`${String(seconds).padStart(5)} s  ${name}${problem && `  ${problem}`}`);
}
if (results.some(({ problem }) => problem)) process.exitCode = 1;
