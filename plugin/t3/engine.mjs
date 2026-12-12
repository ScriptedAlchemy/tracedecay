import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { open, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, extname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const maxFile = 1024 * 1024;
const interactiveBytes = 512 * 1024;
const interactiveFiles = 64;
const source = /\.(?:rs|tsx?|jsx?|[cm][jt]s|py|go|java|kt|c|cpp|h|hpp|rb|cs|swift|scala|php|sh|vue|svelte)$/i;

function logicalPath(path) {
  return typeof path === 'string' && Buffer.byteLength(path) <= 360 && !/[\\:\x00-\x1f]/.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

async function git(cwd, args, signal) {
  const { stdout } = await execute('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, signal, timeout: 5000, maxBuffer: 8 * maxFile,
    env: { SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  });
  return stdout;
}

async function repository(path, signal) {
  if (!isAbsolute(path)) throw new Error('Missing checkout');
  const root = await realpath(path);
  const [top, common] = (await git(root, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], signal)).split('\n');
  if (!top || !common || await realpath(top) !== root) throw new Error('Expected a Git worktree root');
  return { root, common: await realpath(common) };
}

async function readSource(root, path) {
  const file = join(root, path);
  if (await realpath(file) !== file) throw new Error('Noncanonical source');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxFile) throw new Error('Unsupported source');
    const bytes = Buffer.alloc(stat.size + 1);
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    if (read !== stat.size || await realpath(file) !== file) throw new Error('Source changed');
    const content = bytes.subarray(0, read);
    return { path, source: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content), sha: digest(content), size: read };
  } finally {
    await handle.close();
  }
}

async function capture(root, path, signal) {
  const names = await git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], signal);
  const paths = new Set(names.split('\0').filter(name => logicalPath(name) && source.test(name)));
  if (!paths.has(path)) return null;
  const head = await git(root, ['rev-parse', '--verify', 'HEAD'], signal).then(value => value.trim(), () => undefined);
  const directory = dirname(path).split('/');
  const language = extname(path);
  const rank = name => {
    if (name === path) return -1;
    const parts = dirname(name).split('/');
    let common = 0;
    while (common < directory.length && directory[common] === parts[common]) common++;
    const distance = directory.length + parts.length - 2 * common;
    return distance * 4 + (extname(name) === language ? 0 : 2) + (/(?:test|spec)/i.test(name) ? 0 : 1);
  };
  const candidates = [...paths].map(name => ({ name, rank: rank(name) }))
    .sort((a, b) => a.rank - b.rank || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const files = [];
  let size = 0;
  for (const { name } of candidates.slice(0, interactiveFiles)) {
    if (size >= interactiveBytes) break;
    signal.throwIfAborted();
    const file = await readSource(root, name).catch(() => null);
    if (!file || (files.length && file.size + size > interactiveBytes)) {
      if (name === path) return null;
      continue;
    }
    size += file.size;
    files.push(file);
  }
  const fingerprint = digest(JSON.stringify([root, head, files.map(file => [file.path, file.sha]).sort()]));
  return { files, head, fingerprint, omitted: paths.size - files.length };
}

function bounded(value) {
  for (const list of [value.symbols, value.callers, value.tests]) {
    let bytes = 0;
    const cutoff = list.findIndex(entry => (bytes += Buffer.byteLength(JSON.stringify(entry)) + 1) > 10000);
    if (cutoff >= 0) {
      list.length = cutoff;
      value.coverage.resultLimitReached = true;
    }
  }
  return value;
}

const require = createRequire(import.meta.url);
function loadStagedEngine() {
  const packed = readFileSync(new URL('./engine.node.gz', import.meta.url));
  const directory = mkdtempSync(join(import.meta.dirname, 'native-'));
  try {
    const addon = join(directory, 'engine.node');
    writeFileSync(addon, gunzipSync(packed, { maxOutputLength: 192 * maxFile }), { flag: 'wx', mode: 0o400 });
    return require(addon);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function createReader(project, addon) {
  const { CodeEngine } = addon ? require(addon) : loadStagedEngine();
  const stop = new AbortController();
  let current;
  function close() {
    stop.abort();
    current?.engine.cancel();
    current?.engine.close();
    current = undefined;
  }
  async function query(worktreePath, input) {
    if (!logicalPath(input?.path) || (input.symbol !== undefined && (typeof input.symbol !== 'string' || !input.symbol.trim() || input.symbol.length > 256)))
      return { state: 'invalid-path' };
    const { signal } = stop;
    const main = await repository(project.workspaceRoot, signal);
    const checkout = worktreePath === null ? main : await repository(worktreePath, signal);
    if (checkout.common !== main.common) return { state: 'unavailable' };
    const snapshot = await capture(checkout.root, input.path, signal);
    signal.throwIfAborted();
    if (!snapshot) return { state: 'missing' };
    const worktree = digest(checkout.root);
    if (current?.worktree !== worktree) {
      current?.engine.close();
      current = { worktree, engine: new CodeEngine(project.projectId, worktree) };
    }
    const reused = current.fingerprint === snapshot.fingerprint;
    if (!reused) {
      await current.engine.index(snapshot.files, snapshot.head);
      signal.throwIfAborted();
      current.fingerprint = snapshot.fingerprint;
    }
    const impact = await current.engine.impact(input.path, input.symbol);
    signal.throwIfAborted();
    if (!impact.sourceDigest) return { state: 'unindexed' };
    const latest = await capture(checkout.root, input.path, signal);
    signal.throwIfAborted();
    if (latest?.fingerprint !== snapshot.fingerprint) return { state: 'changed' };
    return bounded({ state: 'ready', ...impact, worktree, digest: snapshot.files[0].sha,
      head: snapshot.head ?? null, omitted: latest.omitted, reused });
  }
  return { query, close };
}

async function serve() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let reader;
  function shutdown() {
    lines.close();
    process.stdin.destroy();
    reader?.close();
  }
  process.once('SIGTERM', shutdown);
  try {
    for await (const line of lines) {
      const frame = JSON.parse(line);
      if (!reader) {
        if (frame.format !== 1 || !frame.project?.projectId) throw new Error('Expected a worker envelope');
        reader = createReader(frame.project);
        continue;
      }
      const value = await reader.query(frame.worktreePath, frame.input).catch(() => ({ state: 'unavailable' }));
      process.stdout.write(JSON.stringify({ id: frame.id, value }) + '\n');
    }
  } finally {
    shutdown();
  }
}
if (import.meta.main) await serve();
