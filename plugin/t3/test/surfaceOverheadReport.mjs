import { readFile } from 'node:fs/promises';
import { distribution } from './surfaceOverheadProbe.mjs';

const surfaces = ['hosted', 'mcp', 'cli'];
const names = { hosted: 'T3 with the installed remote', mcp: 'Standalone MCP session', cli: 'Standalone CLI, one process per read' };
const kinds = ['synthetic fixture', 'real repository'];
const round = (value, digits = 1) => Number.isFinite(value) ? value.toFixed(digits) : 'n/a';
const mean = values => values.length && values.every(Number.isFinite)
  ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

// Every trial must hold one sample per reader. A missing reader would otherwise shrink
// one distribution and shift the comparison without a trace.
export function byTrial(rows, value, readers = surfaces) {
  const trials = new Map();
  for (const row of rows) {
    const trial = trials.get(row.trial) ?? {};
    if (row.surface in trial) throw new Error(`Trial ${row.trial} repeats ${row.surface}`);
    trial[row.surface] = value(row);
    trials.set(row.trial, trial);
  }
  if (!trials.size) throw new Error('No trials to compare');
  for (const [trial, answers] of trials) {
    for (const surface of readers) {
      if (!Number.isFinite(answers[surface])) throw new Error(`Trial ${trial} has no ${surface} sample`);
    }
  }
  return [...trials.values()];
}

// Subtract within a trial. Both readers then answered the same query about the same bytes.
const compare = trials => ({
  ...Object.fromEntries(surfaces.map(surface => [surface, distribution(trials.map(trial => trial[surface]))])),
  hostedMinusMcp: distribution(trials.map(trial => trial.hosted - trial.mcp)),
  cliMinusMcp: distribution(trials.map(trial => trial.cli - trial.mcp)),
});

const readCpu = ({ surface, usage }) => surface === 'cli'
  ? usage && usage.childCpuMs !== null ? usage.userCpuMs + usage.systemCpuMs + usage.childCpuMs : null
  : usage?.totalCpuMs ?? null;

const builtinReaders = ['builtin', 'tracedecay'];
const tally = values => Object.entries(Object.groupBy(values, value => value))
  .map(([value, all]) => `${value} (${all.length})`).join(', ');

function summarizeBuiltin(row) {
  const samples = rows => rows.map(({ name, ...sample }) => ({ ...sample, surface: name }));
  const pair = (rows, value) => {
    const trials = byTrial(samples(rows), value, builtinReaders);
    return Object.fromEntries(builtinReaders.map(name => [name, distribution(trials.map(trial => trial[name]))]));
  };
  const each = read => Object.fromEntries(builtinReaders.map(name => [name, read(name)]));
  // Trial 0 may move TraceDecay's sample to the target, so it is not an unchanged read.
  const repeats = row.repeat.filter(sample => sample.trial > 0);
  const last = name => repeats.findLast(sample => sample.name === name);
  return {
    head: row.head, trackedFiles: row.trackedFiles, platform: row.platform, cpus: row.cpus, cpuModel: row.cpuModel,
    revision: row.revision, t3Revision: row.t3Revision, builtinRevision: row.builtinRevision, samplingCpuMs: row.samplingCpuMs,
    load: distribution([...repeats, ...row.edits].map(sample => sample.load)),
    coldMs: each(name => row.cold[name].correctMs),
    repeatMs: pair(repeats, sample => sample.ms),
    // macOS cannot count exited children, so its CPU is missing rather than zero.
    repeatCpuMs: each(name => mean(repeats.filter(sample => sample.name === name).map(sample => sample.cpuMs))),
    firstMs: pair(row.edits, sample => sample.first.sinceMs),
    correctMs: pair(row.edits, sample => sample.correctMs),
    firstStates: each(name => tally(row.edits.filter(sample => sample.name === name)
      .map(sample => sample.first.verdict === 'right' ? 'correct' : `${sample.first.verdict}, reported as ${sample.first.state}`))),
    savePeakMiB: each(name => Math.max(...row.edits.filter(sample => sample.name === name).map(sample => sample.peakRssKiB)) / 1024),
    filesIndexed: each(name => last(name).filesIndexed),
    relations: each(name => last(name).edges),
  };
}

export function summarize(rows) {
  const deliveries = rows.filter(row => row.delivery).map(row => row.delivery);
  const builtins = rows.filter(row => row.builtin).map(summarizeBuiltin);
  const measured = rows.filter(row => !row.delivery && !row.builtin);
  const failed = measured.find(row => row.error);
  if (failed) throw new Error('The comparison failed: ' + failed.error);
  const workloads = measured.filter(row => row.phase === 0).map(first => {
    const { evidence, head } = first.repository;
    if (!kinds.includes(evidence)) throw new Error('Unlabelled workload: ' + evidence);
    const restarts = measured.filter(row => row.phase === 1 && row.repository.evidence === evidence && row.repository.head === head);
    if (restarts.length !== 1) throw new Error(`Expected one restart for the ${evidence}, found ${restarts.length}`);
    const [restart] = restarts;
    const cpu = Object.fromEntries(surfaces.map(surface =>
      [surface, mean(first.repeat.filter(row => row.surface === surface).map(readCpu))]));
    const { quiet } = first.idle;
    const share = usage => usage?.totalCpuMs == null ? null : 100 * usage.totalCpuMs / quiet.ms;
    const rss = label => first.boundaries[label]?.driver?.tree.rssKiB ?? null;
    return {
      evidence, head, trackedFiles: first.repository.trackedFiles, platform: first.platform, cpus: first.cpus, cpuModel: first.cpuModel,
      revision: first.revision, t3Revision: first.t3Revision, addonSha256: first.standalone.addonSha256,
      load: first.load, samplingCpuMs: first.samplingCpuMs,
      ms: {
        unchanged: compare(byTrial(first.repeat, row => row.ms)),
        afterSave: compare(byTrial(first.edits, row => row.sinceTurn.firstCorrectGraphMs)),
        afterRestart: compare(byTrial(restart.restart.filter(row => row.trial === 0), row => row.ms)),
      },
      unchangedCpuMs: cpu,
      idleCpuPercent: { hosted: share(quiet.host), mcp: share(quiet.mcp) },
      rssMiB: {
        hosted: rss('afterQueries') === null || rss('beforeActivation') === null ? null
          : (rss('afterQueries') - rss('beforeActivation')) / 1024,
        mcp: first.mcpBeforeClose ? first.mcpBeforeClose.tree.rssKiB / 1024 : null,
        cli: Math.max(...first.repeat.filter(row => row.surface === 'cli').map(row => row.usage?.maxRssKiB ?? NaN)) / 1024,
      },
      cancelMs: first.cancellation && { hosted: first.cancellation.hostedInterruptMs, cli: first.cancellation.standaloneSigintToExitMs },
    };
  });
  if (!workloads.length && !builtins.length) throw new Error('The report holds no comparison');
  return { workloads, deliveries, builtins };
}

const span = ({ n, median, min, max }) => n === 1 ? round(median) : `${round(median)} (${round(min)} to ${round(max)})`;

function builtinMarkdown(item) {
  const line = (label, values, show = span) => `| ${label} | ${builtinReaders.map(name => show(values[name])).join(' | ')} |`;
  return ['## T3 built-in reader and the installed remote', '',
    `Real repository, ${item.trackedFiles} tracked files at \`${item.head.slice(0, 12)}\`. TraceDecay \`${item.revision.slice(0, 12)}\` in ` +
    `T3 \`${item.t3Revision.slice(0, 12)}\`, built-in reader from T3 \`${item.builtinRevision.slice(0, 12)}\`.`, '',
    `${item.platform}, ${item.cpus} CPUs (${item.cpuModel}), one-minute load ${round(item.load.median)} median and ${round(item.load.max)} highest.`, '',
    '| Median (range) | T3 built-in reader | T3 with the installed remote |', '| --- | --- | --- |',
    line('Files indexed for the last read', item.filesIndexed, String),
    line('Relations in the last callers answer', item.relations, String),
    line('First correct graph from nothing, ms, n=1', item.coldMs, round),
    line(`Unchanged callers read, ms, n=${item.repeatMs.builtin.n}`, item.repeatMs),
    line('CPU per unchanged read, mean ms', item.repeatCpuMs, round),
    line(`First answer after a save, ms, n=${item.firstMs.builtin.n}`, item.firstMs),
    line('What that first answer was', item.firstStates, String),
    line(`First correct graph after a save, ms, n=${item.correctMs.builtin.n}`, item.correctMs),
    line('Highest process tree memory after a save, MiB', item.savePeakMiB, round), '',
    'The readers do different work. The built-in reader indexes the whole checkout in the background and answers from its last index. ' +
    'TraceDecay indexes a bounded selection and waits for it. Compare the files indexed before the times.', '',
    'The built-in reader is called directly in its own process. TraceDecay answers through the plugin runtime and its authorization, ' +
    `inside the test's T3 host, so its memory includes that host and its CPU includes about ${round(item.samplingCpuMs)} ms per read of sampling. ` +
    'TraceDecay reads the new checkout first, so the built-in reader starts with a warmer file cache.', ''];
}

export function markdown({ workloads, deliveries, builtins }) {
  const lines = workloads.length ? ['## Hosted and standalone overhead', ''] : [];
  for (const item of workloads) {
    lines.push(`### ${item.evidence[0].toUpperCase() + item.evidence.slice(1)}`, '',
      `${item.trackedFiles} tracked files at \`${item.head.slice(0, 12)}\`. TraceDecay \`${item.revision.slice(0, 12)}\`, ` +
      `T3 \`${item.t3Revision.slice(0, 12)}\`, engine \`${item.addonSha256.slice(0, 12)}\` in every reader.`, '',
      `${item.platform}, ${item.cpus} CPUs (${item.cpuModel}), one-minute load ${round(item.load.median)} median and ${round(item.load.max)} highest.`, '',
      '| Milliseconds, median (range) | ' + surfaces.map(surface => names[surface]).join(' | ') + ' | T3 minus MCP | CLI minus MCP |',
      '| --- | --- | --- | --- | --- | --- |');
    for (const [label, row] of [['Unchanged read', item.ms.unchanged], ['First correct graph after a save', item.ms.afterSave],
      ['First read after a restart', item.ms.afterRestart]]) {
      lines.push(`| ${label}, n=${row.hosted.n} | ` + [...surfaces, 'hostedMinusMcp', 'cliMinusMcp'].map(key => span(row[key])).join(' | ') + ' |');
    }
    const { unchangedCpuMs: cpu, idleCpuPercent: idle, rssMiB: rss, cancelMs: cancel } = item;
    lines.push('', '| Cost | ' + surfaces.map(surface => names[surface]).join(' | ') + ' |', '| --- | --- | --- | --- |',
      `| CPU per unchanged read, mean ms | ${surfaces.map(surface => round(cpu[surface])).join(' | ')} |`,
      `| Idle CPU, percent of one core | ${round(idle.hosted, 2)} | ${round(idle.mcp, 2)} | none |`,
      `| Memory, MiB | ${round(rss.hosted)} added since activation | ${round(rss.mcp)} whole process tree | ${round(rss.cli)} peak |`,
      `| Cancelled read, ms | ${round(cancel?.hosted)} | not measured | ${round(cancel?.cli)} |`, '',
      `T3's CPU includes about ${round(item.samplingCpuMs)} ms per read for the test's own process sampling.`, '',
      'After a save, each reader is timed from the start of its own turn. Odd trials ask for freshness before the graph, so their time holds two requests. ' +
      'After the restart, T3 always reads first. That row leaves out starting T3 and the MCP session, but every CLI read includes its process start.', '');
  }
  for (const row of deliveries.filter(item => item.receipts > 0)) {
    lines.push('### Context delivery with a simulated provider', '',
      `${row.receipts} unrelated synthetic receipts. No provider was contacted.`, '',
      '| Older send | Filtered lookup ms | Unfiltered lookup ms | Pages without the filter | Context deliveries |', '| --- | --- | --- | --- | --- |',
      ...Object.entries(row.lookups).map(([name, look]) =>
        `| ${name} | ${round(look.filteredMs)} | ${round(look.unfilteredMs)} | ${look.unfilteredPages} | ${row.contextDeliveries[name]} |`), '',
      '| Provider delay ms | Before the provider ms | After its reply ms |', '| --- | --- | --- |',
      ...row.providerDelay.map(sample => `| ${sample.delayMs} | ${round(sample.beforeProviderMs)} | ${round(sample.afterReplyMs)} |`), '');
  }
  for (const item of builtins) lines.push(...builtinMarkdown(item));
  lines.push('A shared hosted runner produced these times, so compare readers within one run and not runs with each other. ' +
    'The saves are synthetic in every workload. No model, person or live T3 client took part.', '');
  return lines.join('\n');
}

if (import.meta.main) {
  const [file] = process.argv.slice(2);
  if (!file) throw new Error('Usage: node plugin/t3/test/surfaceOverheadReport.mjs <report.jsonl>');
  const rows = (await readFile(file, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  process.stdout.write(markdown(summarize(rows)));
}
