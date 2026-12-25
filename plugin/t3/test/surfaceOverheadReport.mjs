import { readFile } from 'node:fs/promises';
import { distribution } from './surfaceOverheadProbe.mjs';

const surfaces = ['hosted', 'mcp', 'cli'];
const names = { hosted: 'T3 with the installed remote', mcp: 'Standalone MCP session', cli: 'Standalone CLI, one process per read' };
const kinds = ['synthetic fixture', 'real repository'];
const round = (value, digits = 1) => Number.isFinite(value) ? value.toFixed(digits) : 'n/a';
const mean = values => values.length && values.every(Number.isFinite)
  ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

const range = (first, last) => Array.from({ length: last - first + 1 }, (_, index) => first + index);
const trialCount = ({ trials }) => {
  if (!Number.isSafeInteger(trials) || trials < 1) throw new Error('The run does not say how many trials it planned');
  return trials;
};

// Every planned trial must hold one sample per reader. A lost reader or trial would otherwise
// shrink a distribution and shift the comparison without a trace.
export function byTrial(rows, value, planned) {
  const trials = new Map();
  for (const row of rows) {
    const trial = trials.get(row.trial) ?? {};
    if (row.surface in trial) throw new Error(`Trial ${row.trial} repeats ${row.surface}`);
    trial[row.surface] = value(row);
    trials.set(row.trial, trial);
  }
  const extra = [...trials.keys()].find(trial => !planned.includes(trial));
  if (extra !== undefined) throw new Error(`Trial ${extra} was not planned`);
  for (const trial of planned) {
    const answers = trials.get(trial);
    if (!answers) throw new Error(`Trial ${trial} is missing`);
    for (const surface of surfaces) {
      if (!Number.isFinite(answers[surface])) throw new Error(`Trial ${trial} has no ${surface} sample`);
    }
  }
  return planned.map(trial => trials.get(trial));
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
  const orphan = measured.find(row => row.phase === 1 && !measured.some(first => first.phase === 0 &&
    first.repository.evidence === row.repository.evidence && first.repository.head === row.repository.head));
  if (orphan) throw new Error(`The ${orphan.repository.evidence} has a restart but no first run`);
  const workloads = measured.filter(row => row.phase === 0).map(first => {
    const { evidence, head } = first.repository;
    if (!kinds.includes(evidence)) throw new Error('Unlabelled workload: ' + evidence);
    const restarts = measured.filter(row => row.phase === 1 && row.repository.evidence === evidence && row.repository.head === head);
    if (restarts.length !== 1) throw new Error(`Expected one restart for the ${evidence}, found ${restarts.length}`);
    const [restart] = restarts;
    const count = trialCount(first);
    if (restart.trials !== count) throw new Error('The restart planned other trials than the first run');
    // Even saves ask for the graph at once. Odd saves check freshness first, so they time two requests.
    const saves = (step, parity) => compare(byTrial(first.edits.filter(row => row.firstStep === step),
      row => row.sinceTurn.firstCorrectGraphMs, range(1, count * 2).filter(trial => trial % 2 === parity)));
    const restarted = byTrial(restart.restart, row => row.ms, range(0, count));
    const semantics = Object.entries(first.semantics ?? {});
    if (!semantics.length) throw new Error(`The ${evidence} has no coverage for its queries`);
    const cpu = Object.fromEntries(surfaces.map(surface =>
      [surface, mean(first.repeat.filter(row => row.surface === surface).map(readCpu))]));
    const { quiet } = first.idle;
    const share = usage => usage?.totalCpuMs == null ? null : 100 * usage.totalCpuMs / quiet.ms;
    const rss = label => first.boundaries[label]?.driver?.tree.rssKiB ?? null;
    return {
      evidence, head, trackedFiles: first.repository.trackedFiles, platform: first.platform, cpus: first.cpus, cpuModel: first.cpuModel,
      revision: first.revision, t3Revision: first.t3Revision, addonSha256: first.standalone.addonSha256,
      load: first.load, samplingCpuMs: first.samplingCpuMs, cpuTickMs: first.cpuTickMs, semantics,
      ms: {
        unchanged: compare(byTrial(first.repeat, row => row.ms, range(0, count * 2 - 1))),
        afterSave: saves('symbols', 0),
        afterSaveAndFreshness: saves('freshness', 1),
        afterRestart: compare(restarted.slice(0, 1)),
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
const whole = ({ min, max }) => min === max ? String(min) : `${min} to ${max}`;
const cpuNote = tick => 'Linux counts CPU ' + (Number.isFinite(tick) ? `in ${round(tick, 0)} ms steps` : 'in coarse steps') +
  ', separately for user and system time in each process. A single read can be wrong by several steps, so treat small differences in these means as noise.';

export function markdown({ workloads, deliveries }) {
  const lines = ['## Hosted and standalone overhead', ''];
  for (const item of workloads) {
    lines.push(`### ${item.evidence[0].toUpperCase() + item.evidence.slice(1)}`, '',
      `${item.trackedFiles} tracked files at \`${item.head.slice(0, 12)}\`. TraceDecay \`${item.revision.slice(0, 12)}\`, ` +
      `T3 \`${item.t3Revision.slice(0, 12)}\`, engine \`${item.addonSha256.slice(0, 12)}\` in every reader.`, '',
      `${item.platform}, ${item.cpus} CPUs (${item.cpuModel}), one-minute load ${round(item.load.median)} median and ${round(item.load.max)} highest.`, '',
      '| Milliseconds, median (range) | ' + surfaces.map(surface => names[surface]).join(' | ') + ' | T3 minus MCP | CLI minus MCP |',
      '| --- | --- | --- | --- | --- | --- |');
    for (const [label, row] of [['Unchanged read', item.ms.unchanged], ['First correct graph after a save, one request', item.ms.afterSave],
      ['First correct graph after a save, freshness check first', item.ms.afterSaveAndFreshness], ['First read after a restart', item.ms.afterRestart]]) {
      lines.push(`| ${label}, n=${row.hosted.n} | ` + [...surfaces, 'hostedMinusMcp', 'cliMinusMcp'].map(key => span(row[key])).join(' | ') + ' |');
    }
    const { unchangedCpuMs: cpu, idleCpuPercent: idle, rssMiB: rss, cancelMs: cancel } = item;
    lines.push('', '| Cost | ' + surfaces.map(surface => names[surface]).join(' | ') + ' |', '| --- | --- | --- | --- |',
      `| CPU per unchanged read, mean ms | ${surfaces.map(surface => round(cpu[surface])).join(' | ')} |`,
      `| Idle CPU, percent of one core | ${round(idle.hosted, 2)} | ${round(idle.mcp, 2)} | none |`,
      `| Memory, MiB | ${round(rss.hosted)} added since activation | ${round(rss.mcp)} whole process tree | ${round(rss.cli)} peak |`,
      `| Cancelled read, ms, n=1 | ${round(cancel?.hosted)} | not measured | ${round(cancel?.cli)} |`, '',
      `T3's CPU includes about ${round(item.samplingCpuMs)} ms per read for the test's own process sampling. ${cpuNote(item.cpuTickMs)} The CLI's own process is counted more finely, but not its children.`, '',
      "T3's memory is growth of the test process that hosts it, so it also holds the test's own data. MCP's is resident size after the last read. The CLI's is the highest peak of its main process.", '',
      ...cancel ? ['Both cancellations stop a read while Git lists the checkout. ' +
        "T3's time ends when its caller sees the interrupt. The test does not check when the engine stopped. The CLI's ends when the process has exited. Do not compare them. " +
        'The next read by each reader was correct.', ''] : [],
      '| Query | Files indexed | Files listed | Coverage | Symbols | Relations | Result limit reached |', '| --- | --- | --- | --- | --- | --- | --- |',
      ...item.semantics.map(([name, row]) => `| ${name} | ${row.filesIndexed} | ${row.filesListed} | ${row.coverage} | ${row.nodes} | ${row.edges} | ` +
        `${row.resultLimitReached ? 'yes' : 'no'}${row.testsLookedUp === false ? ', tests not looked up' : ''} |`), '',
      'All three readers gave the same answer to each of these queries.', '',
      'After a save, each reader is timed over its own requests, without the checks between them. ' +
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
