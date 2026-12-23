import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { basename } from 'node:path';

// Processes end while /proc is read. Their rows disappear.
const read = path => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
};
const flags = { '--mcp': 'mcp', '--lsp': 'lsp', '--dashboard': 'dashboard', '--hook': 'hook',
  '--automation-every-ms': 'scheduler', '--automation': 'automation', '--conversation': 'conversation' };

function role(pid, command) {
  if (pid === process.pid) return 'driver';
  const flag = Object.keys(flags).find(name => command.includes(name));
  if (flag) return flags[flag];
  if (command.some(arg => arg.endsWith('engine.mjs'))) return 't3-worker';
  return command.includes('--source') ? 'cli' : basename(command[0]);
}

function family() {
  const rows = [];
  const visit = (pid, parent) => {
    const text = read(`/proc/${pid}/cmdline`);
    if (!text) return;
    const row = { pid, command: text.split('\0').filter(Boolean) };
    // Between fork and exec a child still shows its parent's command and descriptors.
    if (text !== parent) rows.push(row);
    let tasks = [];
    try {
      tasks = readdirSync(`/proc/${pid}/task`);
    } catch {}
    for (const task of tasks) {
      for (const child of read(`/proc/${pid}/task/${task}/children`).split(' ').filter(Boolean)) visit(Number(child), text);
    }
  };
  visit(process.pid);
  return rows;
}

function writable(pid, files) {
  let descriptors = [];
  try {
    descriptors = readdirSync(`/proc/${pid}/fd`);
  } catch {}
  return new Set(descriptors.flatMap(fd => {
    let target;
    try {
      target = readlinkSync(`/proc/${pid}/fd/${fd}`);
    } catch {
      return [];
    }
    const name = Object.keys(files).find(key => files[key] === target);
    const mode = /^flags:\s*(\d+)/m.exec(read(`/proc/${pid}/fdinfo/${fd}`));
    return name && mode && (Number.parseInt(mode[1], 8) & 3) ? [name] : [];
  }));
}

const intervalMs = 100;

// Watch this process and its descendants from outside, so installed code runs unchanged.
// A writer holds a store open for writing. An indexer has the native engine mapped.
// `peak` keeps the most processes of each role seen in one sample.
export function census(files) {
  const peak = { writers: Object.fromEntries(Object.keys(files).map(name => [name, {}])), indexers: {}, schedulers: 0,
    writersAtOnce: {} };
  let samples = 0;
  let costMs = 0;
  const raise = (target, key, value) => { target[key] = Math.max(target[key] ?? 0, value); };
  const sample = () => {
    const start = performance.now();
    const now = { writers: Object.fromEntries(Object.keys(files).map(name => [name, {}])), indexers: {}, schedulers: 0 };
    const add = (target, key) => { target[key] = (target[key] ?? 0) + 1; };
    for (const { pid, command } of family()) {
      const name = role(pid, command);
      if (name === 'scheduler') now.schedulers++;
      for (const store of writable(pid, files)) add(now.writers[store], name);
      if (/\/[^/\s]*engine[^/\s]*\.node$/m.test(read(`/proc/${pid}/maps`))) add(now.indexers, name);
    }
    for (const [store, roles] of Object.entries(now.writers)) {
      for (const [name, value] of Object.entries(roles)) raise(peak.writers[store], name, value);
      raise(peak.writersAtOnce, store, Object.values(roles).reduce((sum, value) => sum + value, 0));
    }
    for (const [name, value] of Object.entries(now.indexers)) raise(peak.indexers, name, value);
    raise(peak, 'schedulers', now.schedulers);
    samples++;
    costMs += performance.now() - start;
  };
  let timer = setInterval(sample, intervalMs);
  return {
    find: wanted => family().filter(({ pid, command }) => role(pid, command) === wanted).map(row => row.pid),
    // Leave out processes the test starts to be refused.
    async without(action) {
      clearInterval(timer);
      try {
        return await action();
      } finally {
        timer = setInterval(sample, intervalMs);
      }
    },
    stop() {
      clearInterval(timer);
      return { census: { samples, intervalMs, meanSampleMs: costMs / samples }, ...peak };
    },
  };
}
