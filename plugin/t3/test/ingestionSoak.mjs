import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import { availableParallelism, loadavg } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as Effect from 'effect/Effect';
import { checkoutIdentity } from '../src/core/standaloneIdentity.ts';
import { census } from './ingestionCensus.mjs';
import { generator } from './ingestionGenerator.mjs';
import { hosted } from './ingestionHosted.mjs';
import { contextSends } from './ingestionSends.mjs';
import { standalone } from './ingestionStandalone.mjs';
import { edit, event, prepare } from './ingestionWorkload.mjs';
import { installedTest } from './installedRestart.mjs';
import { distribution, processSnapshot } from './surfaceOverheadProbe.mjs';

const soakMs = Number(process.env.TD_INGESTION_SOAK_MS ?? 60_000);
const roundMs = Number(process.env.TD_INGESTION_ROUND_MS ?? 7500);
const pairs = Number(process.env.TD_INGESTION_BURST ?? 2);
const report = process.env.TD_INGESTION_REPORT;
const providers = ['codex', 'claude'];
const surfaces = new Set(['cli', 'mcp', 'search', 'lsp', 'dashboard', 'hosted-query']);
const retained = ['mcp', 'lsp', 'dashboard', 'scheduler', 't3-worker'];
const median = values => distribution(values).median;

// Compare the first and last quarter of a run. One slow round cannot decide it.
function drift(rounds, read) {
  const size = Math.max(1, Math.floor(rounds.length / 4));
  return { first: median(rounds.slice(0, size).map(read)), last: median(rounds.slice(-size).map(read)) };
}

function summarize(startup, rounds) {
  const merged = { ...startup };
  for (const { samples } of rounds) for (const [key, values] of Object.entries(samples)) (merged[key] ??= []).push(...values);
  const latency = Object.fromEntries(Object.entries(merged).map(([key, values]) => [key, distribution(values)]));
  const ratio = Object.fromEntries([...surfaces].map(name =>
    [name, latency['busy:' + name].median / latency['quiet:' + name].median]));
  const growth = Object.fromEntries([...retained, 'driver'].map(role => [role, Object.fromEntries(
    ['rssKiB', 'threads', 'openFiles', 'idleCpuMs'].map(key => [key, drift(rounds, row => row.processes[role][key])]))]));
  const slowdown = Object.fromEntries(['quiet:mcp', 'quiet:hosted-query', 'hooks', 'hosted-commit', 'context-send', 'visibility']
    .map(key => [key, drift(rounds, row => median(row.samples[key]))]));
  return { latency, ratio, growth, slowdown };
}

function check({ rounds, ownership, ratio, growth, slowdown }) {
  const { writers, writersAtOnce, indexers, schedulers, projectWorkers, duplicateSends } = ownership;
  // One owner for each kind of work, and nothing sent twice.
  assert.equal(schedulers, 1);
  assert.equal(projectWorkers, 1);
  assert.equal(writersAtOnce.jobs, 1);
  assert.equal(writersAtOnce.host, 1);
  // Brief writers can fall between samples, so name the roles that may write, not those that must appear.
  // `automation` queues a source before the scheduler starts. The scheduler publishes summaries to the history.
  const allowed = { jobs: ['scheduler', 'automation'], host: ['driver'], history: ['hook', 'conversation', 'scheduler'] };
  for (const [store, roles] of Object.entries(allowed)) {
    assert.deepEqual(Object.keys(writers[store]).filter(role => !roles.includes(role)), [], store + ' has an unexpected writer');
  }
  for (const [role, peak] of Object.entries(indexers)) assert.equal(peak, 1, role + ' ran two indexers');
  assert.deepEqual(duplicateSends, { context: 0, attempts: 0, summaries: 0, files: 0 });
  // Foreground reads stay responsive, and a long run costs no more than a short one.
  for (const [name, value] of Object.entries(ratio)) assert.ok(value < 4, `${name} slowed ${value} times under ingestion`);
  if (rounds < 8) return;
  for (const role of retained) {
    const { threads, openFiles, rssKiB } = growth[role];
    assert.ok(threads.last <= threads.first + 2 && openFiles.last <= openFiles.first + 2, role + ' leaks ' + JSON.stringify(growth[role]));
    assert.ok(rssKiB.last <= rssKiB.first * 1.5 + 65_536, role + ' keeps growing ' + JSON.stringify(rssKiB));
  }
  for (const [name, { first, last }] of Object.entries(slowdown)) assert.ok(last <= first * 3, `${name} slowed from ${first} to ${last} ms`);
}

installedTest(import.meta.filename)('a sustained ingestion run stays bounded, responsive and single-owner',
  { phases: 2, timeout: soakMs + 240_000 }, async (t, { root, phase, previous }) => {
    for (const name of ['T3_ROOT', 'T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE', 'TD_QUALIFY_SHA256', 'TD_INGESTION_CLI']) {
      assert.ok(process.env[name], 'The soak runs both installations and needs ' + name);
    }
    assert.ok(Number.isSafeInteger(roundMs) && roundMs >= 5000 && soakMs >= 4 * roundMs && pairs > 0 && pairs <= 4);
    const record = async row => {
      const line = { phase, atMs: performance.now(), load: loadavg(), ...row };
      if (report) await appendFile(report, JSON.stringify(line) + '\n');
      return line;
    };
    const { repo, env } = await prepare(root, phase);
    let source = await edit(repo, phase ? 'Offline' : 'Soak');
    let label = 'start';
    let samples = {};
    const time = async (name, action) => {
      const key = surfaces.has(name) ? label + ':' + name : name;
      const start = performance.now();
      const result = await action();
      (samples[key] ??= []).push(performance.now() - start);
      return result;
    };
    const backend = await generator(t);
    const summaryTargets = previous?.targets ?? [];
    const automation = { config: {
      settings: { enabled: true, backend: backend.backend, paidGeneration: 'allowed' },
      jobs: [{ id: 'digest', enabled: true, paid: true, schedule: { kind: 'interval', everyMs: 60_000 },
        output: 'digest.md', prompt: 'Write one sentence about a lake.' }],
      summaryConsent: summaryTargets.map(({ provider, sessionId }) => ({ provider, sessionId })), summaryTargets,
    } };
    const fixture = { root, repo, env, phase, time, automation };
    const next = count => Array.from({ length: count }, () => event(accepted.length + queued++));
    let queued = 0;
    const accepted = Array.from({ length: previous?.accepted ?? 0 }, (_, index) => event(index));
    // T3 receives its events before the host opens, so activation starts with a backlog.
    const backlog = next(2 * pairs);
    const files = { history: join(root, 'history.sqlite'), jobs: join(root, 'jobs.sqlite'), host: join(root, 'host.sqlite') };
    const count = census(files);
    t.after(count.stop);
    const app = await standalone(t, fixture);
    await hosted(t, fixture, backlog, async host => {
      const sends = await contextSends({ ...host, root, repo, phase });
      const read = () => Promise.all([app.query(source), host.query(source)]);
      const settled = async () => {
        for (let same = 0, work = ''; same < 4; await sleep(250)) {
          const current = JSON.stringify(host.work);
          same = current === work ? same + 1 : 0;
          work = current;
        }
      };
      const commit = items => {
        accepted.push(...items);
        queued = 0;
      };
      const validate = recent => time('visibility', () => Promise.all([
        app.validate(accepted, recent), host.validate(accepted, recent)]));
      // Repeat the same unedited reads for as long as `work` runs.
      const during = async (name, work) => {
        label = name;
        let busy = true;
        const reading = async () => {
          do await read(); while (busy);
        };
        await Promise.all([work().finally(() => { busy = false; }), reading()]);
      };

      if (phase) {
        // Both sessions were queued offline. Read while the scheduler generates their summaries.
        await during('summaries', () => t.waitFor(() => assert.equal(
          app.jobs("SELECT count(*) AS n FROM summary_receipts WHERE disposition='published'")[0].n, providers.length),
        { timeout: 60_000, interval: 250 }));
      }
      await Promise.all([app.ingest(backlog, 2), host.firstWait]);
      commit(backlog);
      await validate(backlog);
      // A restart must keep the oldest events as well as the newest.
      await app.validate(accepted, accepted.slice(0, 4));
      await app.verifyScheduler();
      if (!phase) {
        await sends.send('uncertain', true);
        await sends.send('accepted', false);
      } else {
        assert.equal(await sends.refusal('uncertain'), 'uncertain');
        assert.equal(await sends.refusal('accepted'), 'already-delivered');
      }
      const leaseOwners = new Set();
      const refuse = async () => {
        assert.equal(await app.replay(accepted.at(-1)), 'stale');
        const rival = await count.without(app.contend);
        assert.equal(rival.code, 1, 'A second scheduler ran beside the first');
        assert.match(rival.refusal, /busy/);
        leaseOwners.add(app.leaseOwner());
        return rival;
      };
      const rival = await refuse();

      const processes = () => {
        const workers = count.find('t3-worker');
        assert.equal(workers.length, 1, 'T3 must keep one code worker for the project');
        const pids = [...[...app.roles].map(([pid, role]) => [role, pid]), ['t3-worker', workers[0]], ['driver', process.pid]];
        return Object.fromEntries(pids.map(([role, pid]) => [role, processSnapshot(pid)]));
      };
      const startup = samples;
      const rounds = [];
      const began = performance.now();
      const until = phase ? 0 : soakMs;
      do {
        const started = performance.now();
        samples = {};
        label = 'quiet';
        for (let trial = 0; trial < 3; trial++) await read();
        const burst = next(2 * pairs);
        await during('busy', () => Promise.all([
          time('hooks', () => app.ingest(burst, 2)), time('hosted-commit', () => host.ingest(burst)),
          time('context-send', () => sends.send(`${phase}-${rounds.length}`, false)),
        ]));
        commit(burst);
        source = await edit(repo, `Round${phase}x${rounds.length}`);
        label = 'edited';
        await read();
        await validate(burst);
        await settled();
        const work = { ...host.work };
        const before = processes();
        const rest = Math.max(2000, roundMs - (performance.now() - started));
        await sleep(rest);
        const after = processes();
        assert.deepEqual({ ...host.work }, work, 'An unchanged project must not wake its worker');
        const row = { round: rounds.length, events: accepted.length, samples, idleMs: rest,
          processes: Object.fromEntries(Object.entries(after).map(([role, { rssKiB, threads, openFiles, cpuMs, childCpuMs }]) => [role, {
            rssKiB, threads, openFiles, idleCpuMs: cpuMs + childCpuMs - before[role].cpuMs - before[role].childCpuMs }])) };
        rounds.push(row);
        leaseOwners.add(app.leaseOwner());
        await record(row);
      } while (performance.now() - began < until);
      await refuse();
      assert.equal(leaseOwners.size, 1, 'The lease moved while its scheduler was alive');
      const takeoverMs = await app.replaceScheduler();
      assert.ok(!leaseOwners.has(app.leaseOwner()));
      await read();
      await validate(accepted.slice(-2));

      const owned = count.stop();
      const journal = await sends.journal();
      const [{ runs, receipts }] = app.jobs(`SELECT (SELECT count(*) FROM automation_runs) AS runs,
        (SELECT count(*) FROM summary_receipts) AS receipts`);
      const ownership = { ...owned, projectWorkers: host.workers(), takeoverMs, rival,
        duplicateSends: { context: journal.repeatedContext, attempts: journal.repeatedAttempts,
          summaries: backend.work.summaries - receipts,
          files: backend.work.files + (previous?.files ?? 0) - runs }, journal, generator: backend.work };
      const summary = await record({ summary: true, cpus: availableParallelism(), soakMs, roundMs, pairs, rounds: rounds.length,
        events: accepted.length, receipts: host.receipts, ownership, ...summarize(startup, rounds) });
      t.diagnostic('timings ' + JSON.stringify(summary));

      check(summary);
      if (!phase) {
        const checkoutId = (await Effect.runPromise(checkoutIdentity(repo))).checkoutId;
        const targets = await Promise.all(providers.map(async provider => {
          const { cursor, consentRevision } = await app.capture(provider);
          const { id } = accepted.findLast(item => item.provider === provider);
          return { provider, sessionId: provider + '-session', checkoutId, runId: 'Stop:id:' + id, sourceId: cursor,
            revision: app.revision(id), captureRevision: consentRevision, consentRevision: 'c'.repeat(64) };
        }));
        previous = { accepted: accepted.length, files: backend.work.files, targets };
      }
      await app.close();
    });
    return previous;
  });
