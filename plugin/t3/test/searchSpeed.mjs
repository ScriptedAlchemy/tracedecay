// Measure searches on a large checkout: several at once, each one alone and cold,
// repeats, and retries under a short deadline. Compares two or more readers.
// See CODEGRAPH.md. It reads the checkout and never writes to it.
import { execFile } from 'node:child_process';
import { availableParallelism, loadavg, platform } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const together = ['state', 'error', 'thread read', 'truncate'];
const alone = ['state', 'error', 'thread read', 'truncate', 'entries', 'file', 'open', 'name', '$name', 'Struct', 'is name', 'is text',
  'is json', 'read', 'thread', 'useState', 'no such name'];
const seconds = ms => (ms / 1000).toFixed(1) + ' s';
const plain = text => text.toLowerCase().replaceAll(' ', '');

/** Runs in a process of its own, so nothing is warm. */
async function measure({ mode, plugin, addon, checkout, text }) {
  const { createReader } = await import(pathToFileURL(resolve(plugin, 'engine.mjs')));
  const reader = createReader({ workspaceRoot: checkout, projectId: 'speed' }, resolve(addon), undefined,
    { deadlineMs: mode === 'deadline' ? 3200 : 120_000 });
  const search = async text => {
    const from = performance.now();
    // A reader that reaches its deadline fails the query.
    const answer = await reader.query(checkout, { projectCode: { operation: 'search', text, limit: 50 } }).catch(error => ({ state: String(error) }));
    const rows = (answer.matches ?? []).map(({ symbol }) => ({ exact: plain(symbol.name) === plain(text),
      id: `${symbol.path}:${symbol.startLine} ${symbol.name}` }));
    return { text, ms: performance.now() - from, state: answer.state, rows };
  };
  const from = performance.now(), result = {};
  if (mode === 'together') {
    // One reader answers one question at a time, so later ones wait.
    result.first = [];
    for (const text of together) result.first.push({ ...await search(text), at: performance.now() - from });
    result.again = [];
    for (const text of together) result.again.push(await search(text));
  } else if (mode === 'deadline') {
    result.tries = [];
    do result.tries.push(await search(text)); while (!result.tries.at(-1).rows.length && result.tries.length < 10);
  } else {
    Object.assign(result, await search(text));
  }
  result.peakMiB = process.resourceUsage().maxRSS / 1024;
  await reader.close();
  return result;
}

if (process.argv[2] === '--measure') {
  process.stdout.write(JSON.stringify(await measure(JSON.parse(process.argv[3]))) + '\n', () => process.exit(0));
} else {
  const [checkout, ...readers] = process.argv.slice(2);
  if (!checkout || !readers.length || !readers.every(row => row.split('=').length === 3)) {
    console.error('usage: node searchSpeed.mjs <checkout> <label>=<plugin/t3 directory>=<addon.node> [<label>=...]');
    process.exit(2);
  }
  const named = readers.map(row => { const [label, plugin, addon] = row.split('='); return { label, plugin, addon, checkout: resolve(checkout) }; });
  // T3 Code runs its worker with four threads for file and native work.
  const { UV_THREADPOOL_SIZE: _, ...env } = process.env;
  // The shell adds up the time of everything that ran in it, Git and the start of Node included.
  const run = async input => {
    const { stdout } = await promisify(execFile)('/bin/sh', ['-c', '"$@" && times', 'sh', process.execPath, import.meta.filename, '--measure', JSON.stringify(input)],
      { env, maxBuffer: 1 << 26 });
    const [row, , children] = stdout.trim().split('\n');
    const cpu = children.trim().split(/\s+/).reduce((sum, time) => { const [, m, s] = /^(\d+)m([\d.]+)s$/.exec(time); return sum + m * 60 + Number(s); }, 0);
    return { ...JSON.parse(row), cpu: cpu * 1000 };
  };
  console.log(`${platform()} ${availableParallelism()} cores, load ${loadavg()[0].toFixed(1)}, Node ${process.version}`);
  console.log('\nFour searches sent at once to a cold reader, then the same again:');
  for (const reader of named) {
    const { first, cpu, again, peakMiB } = await run({ ...reader, mode: 'together' });
    console.log(`  ${reader.label}: ${first.map(row => `${row.text} after ${seconds(row.at)}`).join(', ')}`);
    console.log(`  ${reader.label} again: ${again.map(row => seconds(row.ms)).join(', ')}. CPU of both rounds ${seconds(cpu)}. Peak ${Math.round(peakMiB)} MiB`);
  }
  console.log('\nEach search alone and cold:');
  const totals = new Map(named.map(({ label }) => [label, { ms: 0, cpu: 0, worst: 0 }]));
  let behind = 0;
  for (const text of alone) {
    let base;
    // The last reader is the one to compare with.
    for (const reader of named.toReversed()) {
      const { ms, cpu, rows, state, peakMiB } = await run({ ...reader, mode: 'alone', text });
      const total = totals.get(reader.label);
      total.ms += ms; total.cpu += cpu; total.worst = Math.max(total.worst, ms);
      const exact = rows.filter(row => row.exact).length, weaker = rows.length - exact, shown = new Set(rows.map(row => row.id));
      const lost = base && weaker ? base.filter(row => row.exact && !shown.has(row.id)) : [];
      behind += lost.length;
      base ??= rows;
      console.log(`  ${text.padEnd(13)} ${reader.label.padEnd(8)} ${seconds(ms).padStart(7)}  CPU ${seconds(cpu).padStart(7)}  ${String(Math.round(peakMiB)).padStart(4)} MiB  ` +
        `${rows.length} rows, ${exact} exact${state ? ' ' + state : ''}${lost.length ? `  LOST ${lost.map(row => row.id).join(', ')}` : ''}`);
    }
  }
  for (const [label, { ms, cpu, worst }] of totals) console.log(`  all ${alone.length}: ${label} ${seconds(ms)}, CPU ${seconds(cpu)}, slowest ${seconds(worst)}`);
  if (named.length > 1) console.log(`  exact matches of ${named.at(-1).label} that another reader left out for weaker ones: ${behind}`);
  console.log('\nThe same search again and again with a 3.2 s deadline:');
  for (const reader of named) for (const text of ['error', 'is json']) {
    const { tries } = await run({ ...reader, mode: 'deadline', text });
    console.log(`  ${reader.label} ${text}: ${tries.map(row => row.rows.length ? `${row.rows.length} rows after ${seconds(row.ms)}` : 'no answer').join(', ')}`);
  }
}
