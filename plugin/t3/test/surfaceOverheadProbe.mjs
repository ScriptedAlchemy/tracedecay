import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { availableParallelism, uptime } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const linux = process.platform === 'linux';
const ticks = linux ? Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' })) : 0;

function proc(pid, name) {
  try {
    return readFileSync(`/proc/${pid}/${name}`, 'utf8');
  } catch {
    return undefined;
  }
}
const fields = text => Object.fromEntries((text ?? '').split('\n').filter(Boolean).map(line => {
  const [key, value] = line.split(':');
  return [key.trim(), value.trim()];
}));
const kib = value => value === undefined ? null : Number.parseInt(value, 10);
const statFields = pid => {
  const stat = proc(pid, 'stat');
  // The command name may contain spaces; fields resume after its closing parenthesis.
  return stat && stat.slice(stat.lastIndexOf(')') + 2).split(' ');
};
const countDirectory = path => {
  try {
    return readdirSync(path).length;
  } catch {
    return null;
  }
};

// Live descendants, so worker and Git subprocesses are counted with their owner.
// Excluded PIDs (the standalone processes the test itself starts) and their subtrees are skipped.
function descendants(root, exclude) {
  const parents = new Map();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = statFields(entry);
    if (stat) parents.set(Number(entry), { ppid: Number(stat[1]), name: proc(entry, 'comm')?.trim() });
  }
  const found = [];
  const queue = [root];
  while (queue.length) {
    const parent = queue.shift();
    for (const [pid, row] of parents) if (row.ppid === parent && !exclude.has(pid)) {
      found.push({ pid, name: row.name });
      queue.push(pid);
    }
  }
  return found;
}

function one(pid) {
  const status = fields(proc(pid, 'status'));
  const io = fields(proc(pid, 'io'));
  const stat = statFields(pid);
  if (!stat) return null;
  return {
    rssKiB: kib(status.VmRSS), peakRssKiB: kib(status.VmHWM), threads: Number(status.Threads),
    openFiles: countDirectory(`/proc/${pid}/fd`),
    cpuMs: (Number(stat[11]) + Number(stat[12])) * 1000 / ticks,
    childCpuMs: (Number(stat[13]) + Number(stat[14])) * 1000 / ticks,
    readCalls: Number(io.syscr), readChars: Number(io.rchar), storageReadBytes: Number(io.read_bytes),
    writeCalls: Number(io.syscw), writeChars: Number(io.wchar), storageWriteBytes: Number(io.write_bytes),
  };
}

const counters = ['cpuMs', 'readCalls', 'readChars', 'storageReadBytes', 'writeCalls', 'writeChars', 'storageWriteBytes'];

// Exclusions apply only to live descendants. Linux rolls reaped I/O into the parent,
// including npm, Git and the CLI. Take deltas around one operation at a time.
// CPU excludes the root's reaped children. Live workers include their child CPU.
export function processSnapshot(pid = process.pid, exclude = new Set()) {
  if (!linux) return null;
  const self = one(pid);
  if (!self) return null;
  const children = descendants(pid, exclude).map(child => ({ ...child, ...one(child.pid) }))
    .filter(child => child.cpuMs !== undefined);
  const tree = { rssKiB: self.rssKiB, threads: self.threads, openFiles: self.openFiles, processes: 1 + children.length };
  for (const key of counters) tree[key] = self[key];
  for (const child of children) {
    tree.rssKiB += child.rssKiB;
    tree.threads += child.threads;
    tree.openFiles += child.openFiles ?? 0;
    for (const key of counters) tree[key] += child[key];
    tree.cpuMs += child.childCpuMs;
  }
  return { ...self, tree, children: children.map(({ pid, name, rssKiB, threads }) => ({ pid, name, rssKiB, threads })) };
}

export const delta = (before, after) => {
  if (!before || !after) return null;
  const pids = snapshot => snapshot.children.map(child => child.pid).join(',');
  return { ...Object.fromEntries(counters.map(key => [key, after.tree[key] - before.tree[key]])),
    selfCpuMs: after.cpuMs - before.cpuMs, processesChanged: pids(before) !== pids(after) };
};

// Loaded with --import by each standalone process. It writes its own totals at exit,
// so a short CLI invocation reports peak RSS and CPU without a sampling race.
const exitUsage = `
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
const file = process.env.TD_SURFACE_USAGE;
const read = name => { try { return readFileSync('/proc/self/' + name, 'utf8'); } catch { return ''; } };
process.on('exit', code => {
  if (!file) return;
  const usage = process.resourceUsage();
  let openFiles = null;
  try { openFiles = readdirSync('/proc/self/fd').length; } catch {}
  const stat = read('stat');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  writeFileSync(file, JSON.stringify({ code, usage, status: read('status'), io: read('io'), openFiles,
    childTicks: Number(fields[13]) + Number(fields[14]),
    uptimeMs: process.uptime() * 1000 }));
});
`;
const exitUsageUrl = 'data:text/javascript;base64,' + Buffer.from(exitUsage).toString('base64');

async function readExitUsage(file) {
  const text = await readFile(file, 'utf8').catch(() => undefined);
  await rm(file, { force: true });
  if (!text) return null;
  const { code, usage, status, io, openFiles, uptimeMs, childTicks } = JSON.parse(text);
  const process = fields(status);
  const counters = fields(io);
  return {
    code, uptimeMs, maxRssKiB: usage.maxRSS, userCpuMs: usage.userCPUTime / 1000, systemCpuMs: usage.systemCPUTime / 1000,
    childCpuMs: linux ? childTicks * 1000 / ticks : null,
    voluntarySwitches: usage.voluntaryContextSwitches, involuntarySwitches: usage.involuntaryContextSwitches,
    threadsAtExit: process.Threads === undefined ? null : Number(process.Threads), openFilesAtExit: openFiles,
    readCalls: counters.syscr === undefined ? null : Number(counters.syscr),
    readChars: counters.rchar === undefined ? null : Number(counters.rchar),
    storageReadBytes: counters.read_bytes === undefined ? null : Number(counters.read_bytes),
  };
}

// One fresh standalone process per call. It closes its reader at exit, so each answer
// rebuilds an in-memory generation and is never a warm read.
export async function runStandalone(standalone, scratch, label, args, { expectFailure = false, signal } = {}) {
  const usageFile = join(scratch, `${label}.usage.json`);
  const started = performance.now();
  const child = spawn(process.execPath, ['--import', exitUsageUrl, standalone.cli, ...args], {
    cwd: scratch, env: { ...standalone.env, TD_SURFACE_USAGE: usageFile }, stdio: ['ignore', 'pipe', 'pipe'], signal,
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [code, killed] = await once(child, 'close');
  const completedAt = performance.now();
  if (!expectFailure) assert.equal(code, 0, `${label}: ${stderr || stdout}`);
  let value;
  try {
    value = JSON.parse(stdout);
  } catch {
    value = undefined;
  }
  return { value, completedAt, ms: completedAt - started, code, signal: killed,
    stderr: stderr.slice(0, 2000), usage: await readExitUsage(usageFile) };
}

// A retained standalone reader: one MCP process answering every call in its session.
export async function mcpSession(standalone, scratch, checkout) {
  const usageFile = join(scratch, `mcp-${Date.now()}.usage.json`);
  const started = performance.now();
  const child = spawn(process.execPath, ['--import', exitUsageUrl, standalone.cli, checkout, '--mcp'], {
    cwd: scratch, env: { ...standalone.env, TD_SURFACE_USAGE: usageFile }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const send = frame => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  const ask = async (method, params) => {
    send({ id: ++id, method, params });
    const { value, done } = await replies.next();
    assert.ok(!done, 'MCP server closed: ' + stderr);
    const frame = JSON.parse(value);
    assert.equal(frame.id, id);
    assert.ok(!frame.error, JSON.stringify(frame.error));
    return frame.result;
  };
  await ask('initialize', { protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'surface-overhead', version: '1' } });
  send({ method: 'notifications/initialized' });
  const readyMs = performance.now() - started;
  return {
    pid: child.pid, readyMs,
    async call(name, args) {
      const start = performance.now();
      const result = await ask('tools/call', { name, arguments: args });
      const completedAt = performance.now();
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
      return { value: result.structuredContent, isError: result.isError === true, completedAt, ms: completedAt - start };
    },
    snapshot: () => processSnapshot(child.pid),
    kill: () => child.exitCode === null && child.signalCode === null && child.kill('SIGKILL'),
    async close() {
      const start = performance.now();
      child.stdin.end();
      const [code, signal] = await closed;
      return { code, signal, shutdownMs: performance.now() - start, usage: await readExitUsage(usageFile), requests: id };
    },
  };
}

export function distribution(values) {
  const sorted = values.filter(Number.isFinite).toSorted((a, b) => a - b);
  if (!sorted.length) return { n: 0 };
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  const round = value => Math.round(value * 100) / 100;
  return { n: sorted.length, min: round(sorted[0]), median: round(median), p95NearestRank: round(sorted[Math.ceil(0.95 * sorted.length) - 1]),
    max: round(sorted.at(-1)) };
}

export function machine() {
  if (!linux) return null;
  return { loadavg: readFileSync('/proc/loadavg', 'utf8').trim(), uptimeSeconds: uptime(),
    parallelism: availableParallelism() };
}
