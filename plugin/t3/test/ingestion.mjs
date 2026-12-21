import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { installedTest } from './installedRestart.mjs';
import { standalone } from './ingestionStandalone.mjs';

const mode = process.env.TD_INGESTION_MODE;
const mounted = mode !== 'standalone';
const local = mode !== 'hosted';
const idleMs = Number(process.env.TD_INGESTION_IDLE_MS ?? 15000);
const width = Number(process.env.TD_INGESTION_WIDTH ?? 1);
const count = Number(process.env.TD_INGESTION_PAIRS ?? 4);
const rounds = Number(process.env.TD_INGESTION_ROUNDS ?? 3);
const filePath = 'src/defs.ts';

function event(index) {
  const id = 'delivery' + String(index).padStart(4, '0');
  return { index, id, provider: index % 2 ? 'claude' : 'codex',
    text: 'IngestionMarker ' + id + ' Café 🪴\r\nCafe\u0301\n' + 'observed '.repeat(100) };
}

async function edit(repo, version) {
  const symbol = { filePath, name: 'greet' + version };
  const text = 'export function ' + symbol.name + '() { return "é"; }\n';
  await writeFile(join(repo, filePath), text);
  await writeFile(join(repo, 'src/use.ts'), 'import { ' + symbol.name +
    ' } from "./defs";\nexport function caller() { return ' + symbol.name + '(); }\n');
  return { symbol, text, digest: createHash('sha256').update(text).digest('hex') };
}

function counters(pid) {
  const read = file => readFileSync('/proc/' + pid + '/' + file, 'utf8');
  const stat = read('stat').split(') ').at(-1).split(' ');
  const io = Object.fromEntries(read('io').trim().split('\n').map(line => line.split(': ')));
  return {
    cpuTicks: stat.slice(11, 15).reduce((sum, value) => sum + Number(value), 0),
    readBytes: Number(io.read_bytes), writeBytes: Number(io.write_bytes), readChars: Number(io.rchar),
  };
}

async function idle(roles) {
  const children = readFileSync('/proc/self/task/' + process.pid + '/children', 'utf8').trim();
  const pids = [process.pid, ...children.split(' ').filter(Boolean).map(Number)];
  const before = pids.map(counters);
  await sleep(idleMs);
  return pids.map((pid, index) => ({
    role: pid === process.pid ? 'driver' : roles?.get(pid) ?? 'host-child',
    ...Object.fromEntries(Object.entries(counters(pid)).map(([name, value]) => [name, value - before[index][name]])),
  }));
}

installedTest(import.meta.filename)('installed ingestion stays current across edits and recovery',
  { phases: 2, timeout: 90_000 }, async (t, { root, phase }) => {
    assert.ok(['standalone', 'hosted', 'both'].includes(mode));
    assert.equal(!!process.env.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE, mounted);
    assert.equal(!!process.env.TD_INGESTION_CLI, local);
    assert.ok(!mounted || (process.env.T3_ROOT && process.env.TD_QUALIFY_SHA256));
    assert.equal(process.env.TD_PARITY_BENCH, '1', 'Forward timings from each installed host process');
    assert.ok([1, 2].includes(width));
    assert.ok(Number.isInteger(count) && count > 0 && Number.isInteger(rounds) && rounds > 0 && count + rounds <= 14);
    assert.ok(Number.isInteger(idleMs) && idleMs >= 2000 && idleMs <= 60000);
    const probe = process.env.TD_INGESTION_PROBE === '1' ? await import('./ingestionProbe.mjs') : undefined;
    const repo = join(root, 'repo');
    const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1', NODE_ENV: 'production' };
    const git = (...args) => execFileSync('git', args, { cwd: repo, env });
    await mkdir(join(repo, 'src'), { recursive: true });
    const initial = await edit(repo, phase ? 'Offline' : 'Cold');
    if (!phase) {
      git('init', '-q', '-b', 'main', '--template=');
      git('add', 'src');
      git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
      git('worktree', 'add', '-q', '--detach', join(root, 'linked'));
    }
    const samples = {};
    const time = async (name, action) => {
      const start = performance.now();
      const result = await action();
      (samples[name] ??= []).push(performance.now() - start);
      return result;
    };
    const fixture = { root, repo, env, phase, time };
    const backlog = Array.from({ length: 2 * count }, (_, index) => event(index));
    const bursts = Array.from({ length: rounds }, (_, index) => [event(2 * (count + index)), event(2 * (count + index) + 1)]);
    const live = [...backlog, ...bursts.flat()];
    const offline = [event(live.length), event(live.length + 1)];
    const pending = phase ? offline : backlog;
    const expected = phase ? [...live, ...offline] : [...backlog];
    const localApp = local ? await standalone(t, fixture) : undefined;
    const run = async host => {
      const queueMs = [];
      const query = source => Promise.all([localApp?.query(source), host?.query(source)]);
      const send = async items => {
        if (localApp) queueMs.push(...await time('hooks', () => localApp.ingest(items, width)));
      };
      const validate = () => Promise.all([localApp?.validate(expected), host?.validate(expected)]);
      await time(phase ? 'restart' : 'cold', async () => {
        await Promise.all([send(pending), query(initial), host?.firstWait]);
        await time('visibility', validate);
        if (localApp) await time('scheduler-check', localApp.verifyScheduler);
      });
      let idleWork;
      if (!phase) {
        const settled = { ...host?.work };
        idleWork = await time('idle', () => idle(localApp?.roles));
        assert.deepEqual({ ...host?.work }, settled);
        for (const [index, items] of bursts.entries()) {
          const source = await edit(repo, 'Burst' + index);
          await time('burst', () => Promise.all([
            send(items), host && time('hosted-commit', () => host.ingest(items)), query(source),
          ]));
          expected.push(...items);
          await time('visibility', validate);
        }
      } else if (localApp) {
        await time('crash-replay-erase', () => localApp.recover(event(expected.length), expected));
        await host?.validate(expected);
      }
      const profiles = await localApp?.close();
      if (probe) t.diagnostic('timings ' + JSON.stringify({ mode, phase, probe: probe.snapshot(), profiles }));
      t.diagnostic('timings ' + JSON.stringify({
        mode, phase, cpus: availableParallelism(), width, count, rounds, idleMs, samples, queueMs,
        idleWork, ticksPerSecond: Number(execFileSync('getconf', ['CLK_TCK'])), readyMs: host?.readyMs, firstWaitMs: await host?.firstWait,
        hosted: host?.work, rowsPerStore: expected.length, bytesPerStore: expected.reduce((n, item) => n + Buffer.byteLength(item.text), 0),
        driver: process.resourceUsage(),
      }));
    };
    if (mounted) {
      const { hosted } = await import('./ingestionHosted.mjs');
      await hosted(t, fixture, pending, run);
    } else await run();
  });
