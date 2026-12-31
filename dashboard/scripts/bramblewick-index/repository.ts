import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import type { ScriptEntry } from './scripts.ts';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
const regularModes = new Set(['100644', '100755']);

function isProgramPath(path: string | undefined): path is string {
  return typeof path === 'string' && !/[\\:\x00-\x1f]/.test(path) &&
    path.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

export function sourceGap(path: string) {
  if (path.split('/').some(part => /^(node_modules|vendor|vendors|third[_-]?party|dist|app-dist|coverage|generated|__generated__|\.next|\.output|\.yarn|bazel-.+)$/i.test(part)) ||
      /(?:\.generated|\.gen|\.min|\.bundle)\.[cm]?[jt]sx?$/i.test(path)) {
    return 'Excluded by the path-name filter. File provenance is unknown.';
  }
  if (/\.d\.[cm]?ts$/i.test(path)) return 'A TypeScript declaration file has no implementation interiors.';
  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(path)) return 'This adapter supports TypeScript and JavaScript source files.';
  return undefined;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', cwd, ...args], {
    env: { ...gitEnv, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function gitText(cwd: string, ...args: string[]) {
  return utf8.decode(git(cwd, ...args)).replace(/\n$/, '');
}

function trackedFiles(root: string) {
  const index = git(root, 'ls-files', '--stage', '-z');
  const files = new Map<string, { path: string; digest: string; mode: string; stage: string }>();
  let unrepresentable = 0;
  for (let start = 0; start < index.length;) {
    const end = index.indexOf(0, start);
    const tab = index.indexOf(9, start);
    if (end < 0 || tab < 0 || tab > end) throw new Error('Git returned a malformed index entry.');
    const [mode, oid, stage] = index.toString('ascii', start, tab).split(' ') as [mode: string, oid: string, stage: string];
    let path: string | undefined;
    try {
      path = utf8.decode(index.subarray(tab + 1, end));
    } catch {
      // Git permits byte paths that cannot be represented by the program schema.
    }
    start = end + 1;
    if (!isProgramPath(path)) {
      unrepresentable++;
      continue;
    }
    if (!files.has(path)) files.set(path, { path, digest: `git:${oid}`, mode, stage });
  }
  return { files, unrepresentable };
}

async function readRegularFile(root: string, path: string): Promise<{ gap: string; bytes?: never } | { gap?: never; bytes: Buffer }> {
  const segments = path.split('/');
  let directory = root;
  for (const segment of segments.slice(0, -1)) {
    directory = join(directory, segment);
    if (!(await lstat(directory)).isDirectory()) {
      return { gap: 'A parent directory is a symlink or is not a directory.' };
    }
  }
  const absolute = join(root, path);
  const expected = await lstat(absolute);
  if (!expected.isFile()) return { gap: 'The worktree entry is a symlink or is not a regular file.' };
  const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    const canonical = relative(root, await realpath(absolute));
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino ||
        canonical.split(sep).join('/') !== path) {
      return { gap: 'The worktree entry changed while being opened or resolves outside its tracked path.' };
    }
    return { bytes: await handle.readFile() };
  } finally {
    await handle.close();
  }
}

export async function readRepository(checkout: string) {
  const root = await realpath(gitText(resolve(checkout), 'rev-parse', '--show-toplevel'));
  let revision: string | null;
  try {
    revision = gitText(root, 'rev-parse', '--verify', 'HEAD^{commit}');
  } catch {
    revision = null; // Git allows staged files before the first commit.
  }
  const { files, unrepresentable } = trackedFiles(root);
  // Avoid running repository clean filters. Compare staged entries with HEAD,
  // then hash the exact bytes already read for the rooms as Git blobs.
  let dirty: boolean | null = revision ?
    git(root, 'diff-index', '--cached', '--no-renames', '--name-only', '-z', revision, '--').length > 0 : null;
  let incomplete = unrepresentable > 0;
  const limitations = [
    'Only tracked paths are indexed. Untracked and ignored files outside the Git index are absent.',
    'The revision identifies Git HEAD. Dirty means staged changes or analyzed bytes differing from their index blobs, including line-ending conversions. Skipped worktree bytes are unchecked and git-prefixed digests refer to index entries.',
  ];
  if (unrepresentable) {
    limitations.push(`${unrepresentable} Git index entries used paths the program format cannot represent.`);
  }
  const sources: ScriptEntry[] = [];
  for (const { path, digest, mode, stage } of files.values()) {
    const gap = stage !== '0' ? 'Unmerged Git index entry.' :
      !regularModes.has(mode) ? 'Git entry is a symlink, submodule, or other non-regular file.' :
      sourceGap(path);
    if (gap) {
      sources.push({ path, digest, status: 'unsupported', limitation: gap });
      continue;
    }
    try {
      const result = await readRegularFile(root, path);
      if (result.gap !== undefined) {
        incomplete = true;
        sources.push({ path, digest, status: 'unsupported', limitation: result.gap });
        continue;
      }
      if (dirty === false) {
        const hash = createHash(revision!.length === 64 ? 'sha256' : 'sha1');
        hash.update(`blob ${result.bytes.length}\0`).update(result.bytes);
        dirty = `git:${hash.digest('hex')}` !== digest;
      }
      let text: string;
      try {
        text = utf8.decode(result.bytes);
      } catch {
        sources.push({ path, digest, status: 'unsupported', limitation: 'Source is not UTF-8.' });
        continue;
      }
      if (text.includes('\0')) {
        sources.push({ path, digest, status: 'unsupported', limitation: 'Source contains a binary NUL byte.' });
        continue;
      }
      sources.push({ path, text });
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (revision && code === 'ENOENT') dirty = true;
      else incomplete = true;
      sources.push({ path, digest, status: 'failed', limitation: `Worktree file could not be read (${code ?? 'read error'}).` });
    }
  }
  if (dirty === false && incomplete) dirty = null;
  if (dirty === true) limitations.push('Dirty input. The indexed snapshot differs from HEAD.');
  if (dirty === null) limitations.push('Tracked changes relative to HEAD could not be fully checked.');
  return { sources, revision, dirty, limitations };
}
