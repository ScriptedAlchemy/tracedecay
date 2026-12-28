import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const filePath = 'src/defs.ts';

// Create the tracked checkout and its linked worktree once. A restart finds both on disk.
export async function prepare(root, phase) {
  const repo = join(root, 'repo');
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1', NODE_ENV: 'production' };
  if (!phase) {
    const git = (...args) => execFileSync('git', args, { cwd: repo, env });
    await mkdir(join(repo, 'src'), { recursive: true });
    await edit(repo, 'Cold');
    // The decision that context sends quote names this file.
    await writeFile(join(repo, 'src/lib.rs'), 'pub fn fixture() {}\n');
    git('init', '-q', '-b', 'main', '--template=');
    git('add', 'src');
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
    git('worktree', 'add', '-q', '--detach', join(root, 'linked'));
  }
  return { repo, env };
}

export function event(index) {
  const id = 'delivery' + String(index).padStart(4, '0');
  return { index, id, provider: index % 2 ? 'claude' : 'codex',
    text: 'IngestionMarker ' + id + ' Café 🪴\r\nCafe\u0301\n' + 'observed '.repeat(100) };
}

export async function edit(repo, version) {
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
    // procfs fields 14–17 follow the command name, which can contain spaces.
    selfCpuTicks: Number(stat[11]) + Number(stat[12]),
    waitedCpuTicks: Number(stat[13]) + Number(stat[14]),
    readBytes: Number(io.read_bytes), writeBytes: Number(io.write_bytes), readChars: Number(io.rchar),
  };
}

export async function idle(idleMs, roles) {
  const children = readFileSync('/proc/self/task/' + process.pid + '/children', 'utf8').trim();
  const pids = [process.pid, ...children.split(' ').filter(Boolean).map(Number)];
  const before = pids.map(counters);
  await sleep(idleMs);
  return pids.map((pid, index) => ({
    role: pid === process.pid ? 'driver' : roles?.get(pid) ?? 'host-child',
    ...Object.fromEntries(Object.entries(counters(pid)).map(([name, value]) => [name, value - before[index][name]])),
  }));
}
