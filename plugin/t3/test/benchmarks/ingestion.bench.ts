import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { installedTest } from '../installedRestart.mjs';
import { standalone } from '../ingestionStandalone.mjs';
import { edit, event, idle, prepare } from '../ingestionWorkload.mjs';

type Delivery = ReturnType<typeof event>;
type Source = Awaited<ReturnType<typeof edit>>;
type Host = {
  work: { pages: number; changes: number; commits: number; waits: number };
  readyMs: number;
  firstWait: Promise<number>;
  validate(items: Delivery[], recent?: Delivery[]): Promise<void>;
  ingest(items: Delivery[]): Promise<void>;
  query(source: Source): Promise<void>;
};
type Interval = { stage: string; rows: number; bytes: number; samples: Record<string, number[]>; queueMs: number[] };

const mode = process.env.TD_INGESTION_MODE;
const mounted = mode !== 'standalone';
const local = mode !== 'hosted';
const idleMs = Number(process.env.TD_INGESTION_IDLE_MS ?? 15000);
const width = Number(process.env.TD_INGESTION_WIDTH ?? 1);
const count = Number(process.env.TD_INGESTION_PAIRS ?? 4);
const rounds = Number(process.env.TD_INGESTION_ROUNDS ?? 3);

installedTest(import.meta.filename)('installed ingestion stays current across edits and recovery',
  { phases: 2, timeout: 90_000 }, async (t, { root, phase }) => {
    assert.ok(mode !== undefined && ['standalone', 'hosted', 'both'].includes(mode));
    assert.equal(!!process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE, mounted);
    assert.equal(!!process.env.TD_INGESTION_CLI, local);
    assert.ok(!mounted || (process.env.T3_ROOT && process.env.TD_QUALIFY_SHA256));
    assert.equal(process.env.TD_PARITY_BENCH, '1', 'Forward timings from each installed host process');
    assert.ok([1, 2].includes(width));
    assert.ok(Number.isInteger(count) && count > 0 && Number.isInteger(rounds) && rounds > 0 && count + rounds <= 14);
    assert.ok(Number.isInteger(idleMs) && idleMs >= 2000 && idleMs <= 60000);
    const probe = process.env.TD_INGESTION_PROBE === '1' ? await import('../ingestionProbe.mjs') : undefined;
    const { repo, env } = await prepare(root, phase);
    const initial = await edit(repo, phase ? 'Offline' : 'Cold');
    const intervals: Interval[] = [];
    const begin = (stage: string, items: Delivery[] = []) => {
      const interval: Interval = { stage, rows: items.length, bytes: items.reduce((n, item) => n + Buffer.byteLength(item.text), 0),
        samples: {}, queueMs: [] };
      intervals.push(interval);
      return interval;
    };
    let current = begin('startup');
    const time = async <T>(name: string, action: () => T | Promise<T>): Promise<T> => {
      const { samples } = current;
      const start = performance.now();
      const result = await action();
      (samples[name] ??= []).push(performance.now() - start);
      return result;
    };
    const fixture = { root, repo, env, phase, time, automation: undefined };
    const backlog = Array.from({ length: 2 * count }, (_, index) => event(index));
    const bursts = Array.from({ length: rounds }, (_, index) => [event(2 * (count + index)), event(2 * (count + index) + 1)]);
    const live = [...backlog, ...bursts.flat()];
    const offline = [event(live.length), event(live.length + 1)];
    const pending = phase ? offline : backlog;
    const expected = phase ? [...live, ...offline] : [...backlog];
    const localApp = local ? await standalone(t, fixture) : undefined;
    const run = async (host?: Host) => {
      const query = (source: Source) => Promise.all([localApp?.query(source), host?.query(source)]);
      const send = async (items: Delivery[]) => {
        if (localApp) current.queueMs.push(...await time('hooks', () => localApp.ingest(items, width)));
      };
      const validate = () => Promise.all([localApp?.validate(expected), host?.validate(expected)]);
      current = begin(phase ? 'restart' : 'cold', pending);
      await time('convergence', async () => {
        await Promise.all([send(pending), query(initial), host?.firstWait]);
        await time('visibility', validate);
        if (localApp) await time('scheduler-check', localApp.verifyScheduler);
      });
      let idleWork: Awaited<ReturnType<typeof idle>> | undefined;
      if (!phase) {
        const settled = { ...host?.work };
        current = begin('idle');
        idleWork = await time('elapsed', () => idle(idleMs, localApp?.roles));
        assert.deepEqual({ ...host?.work }, settled);
        for (const [index, items] of bursts.entries()) {
          const source = await edit(repo, 'Burst' + index);
          current = begin('burst', items);
          await time('convergence', async () => {
            await Promise.all([
              send(items), host && time('hosted-commit', () => host.ingest(items)), query(source),
            ]);
            expected.push(...items);
            await time('visibility', validate);
          });
        }
      } else if (localApp) {
        current = begin('recovery');
        await time('crash-replay-erase-scenario', () => localApp.recover(event(expected.length), expected));
        await host?.validate(expected);
      }
      const profiles = await localApp?.close();
      if (probe) console.log('timings ' + JSON.stringify({ mode, phase, probe: probe.snapshot(), profiles }));
      console.log('timings ' + JSON.stringify({
        mode, phase, cpus: availableParallelism(), width, count, rounds, idleMs, intervals,
        idleWork, ticksPerSecond: Number(execFileSync('getconf', ['CLK_TCK'])), readyMs: host?.readyMs, firstWaitMs: await host?.firstWait,
        hosted: host?.work, rowsPerStore: expected.length, bytesPerStore: expected.reduce((n, item) => n + Buffer.byteLength(item.text), 0),
        driver: process.resourceUsage(),
      }));
    };
    if (mounted) {
      const { hosted } = await import('../ingestionHosted.mjs');
      await hosted(t, fixture, pending, run);
    } else await run();
  });
