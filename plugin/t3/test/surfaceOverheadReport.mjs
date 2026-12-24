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
export function byTrial(rows, value) {
  const trials = new Map();
  for (const row of rows) {
    const trial = trials.get(row.trial) ?? {};
    if (row.surface in trial) throw new Error(`Trial ${row.trial} repeats ${row.surface}`);
    trial[row.surface] = value(row);
    trials.set(row.trial, trial);
  }
  if (!trials.size) throw new Error('No trials to compare');
  for (const [trial, answers] of trials) {
    for (const surface of surfaces) {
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

export function summarize(rows) {
  const deliveries = rows.filter(row => row.delivery).map(row => row.delivery);
  const measured = rows.filter(row => !row.delivery);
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
  if (!workloads.length) throw new Error('The report holds no comparison');
  return { workloads, deliveries };
}

const span = ({ n, median, min, max }) => n === 1 ? round(median) : `${round(median)} (${round(min)} to ${round(max)})`;

export function markdown({ workloads, deliveries }) {
  const lines = ['## Hosted and standalone overhead', ''];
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
      `T3's CPU includes about ${round(item.samplingCpuMs)} ms per read for the test's own process sampling.`, '');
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
  lines.push('A shared hosted runner produced these times, so compare readers within one run and not runs with each other. ' +
    'The saves are synthetic in both workloads. No model, person or live T3 client took part.', '');
  return lines.join('\n');
}

if (import.meta.main) {
  const [file] = process.argv.slice(2);
  if (!file) throw new Error('Usage: node plugin/t3/test/surfaceOverheadReport.mjs <report.jsonl>');
  const rows = (await readFile(file, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  process.stdout.write(markdown(summarize(rows)));
}
