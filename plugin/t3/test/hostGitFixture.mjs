import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

function gitSnapshot(root, env) {
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const optional = (...args) => { try { return git(...args).trim(); } catch { return null; } };
  const changes = [];
  const rows = git('status', '--porcelain=v1', '-z', '-uall').split('\0');
  for (let i = 0; i < rows.length; i++) {
    if (!rows[i]) continue;
    const [index, working] = rows[i].replaceAll(' ', '.');
    changes.push({ path: rows[i].slice(3), previousPath: index === 'R' ? rows[++i] : null, index, working });
  }
  const oid = optional('rev-parse', '--verify', 'HEAD');
  return {
    state: 'ready', kind: 'snapshot', revision: oid ?? 'unborn', head: { ref: optional('symbolic-ref', '-q', 'HEAD'), oid },
    defaultRef: null, divergence: null, shallow: false, partial: false, association: {}, changes,
    refs: git('for-each-ref', '--format=%(refname) %(objectname) %(committerdate:unix)', 'refs/heads').split('\n').filter(Boolean)
      .map(line => { const [ref, id, at] = line.split(' '); return { ref, oid: id, at: Number(at) * 1000 }; }),
  };
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function* byteFrames({ files, maxBytes, validateOnly }, root) {
  let left = maxBytes;
  const results = [];
  for (const { path, version: known } of files) {
    const file = join(realpathSync(root), path);
    let stat;
    try { stat = lstatSync(file, { bigint: true }); } catch { results.push({ state: 'missing' }); continue; }
    if (!stat.isFile() || realpathSync(file) !== file) { results.push({ state: 'denied' }); continue; }
    const size = Number(stat.size);
    const version = sha256(JSON.stringify([file, ...[stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)]));
    if (size > 1024 * 1024) results.push({ state: 'oversized', size, reason: 'file' });
    else if (known === version) results.push({ state: 'unchanged', size, version });
    else if (validateOnly) results.push({ state: 'changed' });
    else if (size > left) results.push({ state: 'oversized', size, reason: 'budget' });
    else {
      const bytes = readFileSync(file);
      left -= size;
      for (let at = 0; at < size; at += 30_000) yield { checkoutBytes: { data: bytes.subarray(at, at + 30_000).toString('base64') } };
      results.push({ state: 'read', size, version, sha256: sha256(bytes) });
    }
  }
  yield { checkoutBytes: { state: 'ready', results } };
}

/**
 * T3 searches what Git stored. It names candidates, and the tracked files that differ on disk.
 * `code/hostedSearch.test.ts` compares this with the pinned T3. T3 also names files without searching them when they
 * hold UTF-16, pass through a Git filter or are assumed unchanged. No fixture has one.
 */
function* searchFrames({ terms }, root, env) {
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', maxBuffer: 2 ** 29 });
  const lines = terms.map(term => term.map(text => (/^\w/.test(text) ? '(?<!\\w)' : '') + text.split(/[\t ]+/).map(RegExp.escape).join('[\\t ]*') +
    (/\w$/.test(text) ? '(?!\\w)' : '')).join('.*'));
  let matches = '';
  // Git ends with 1 when nothing matches.
  try { matches = git('grep', '--cached', '--text', '-zP', '-e', lines.join('|')); } catch (error) { if (error.status !== 1) throw error; }
  const differs = new Set(git('--no-optional-locks', 'diff', '--name-only', '-z').split('\0').filter(Boolean)), found = new Map(), tests = lines.map(line => new RegExp(line));
  for (const [, path, line] of matches.matchAll(/([^\0]+)\0(.*)\n/g)) {
    if (differs.has(path)) continue;
    if (!found.has(path)) found.set(path, new Set());
    for (const [at, test] of tests.entries()) if (test.test(line)) found.get(path).add(at);
  }
  const rows = Array.from(found, ([path, held]) => ({ path, terms: [...held] })), 
    // Of a folder that is gone T3 cannot tell whether it is excluded, so it leaves out its files.
    rest = [...differs].filter(path => existsSync(join(root, dirname(path))));
  for (let at = 0; at < rows.length; at += 200) yield { checkoutSearch: { found: rows.slice(at, at + 200) } };
  for (let at = 0; at < rest.length; at += 200) yield { checkoutSearch: { unsearched: rest.slice(at, at + 200) } };
  yield { checkoutSearch: { state: 'ready' } };
}

/** Every frame T3 sends in answer to one worker read of the fixture checkout at `root`. */
export function hostReadFrames(read, root, env) {
  if (read.checkoutBytes) return [...byteFrames(read.checkoutBytes, root)];
  if (read.checkoutSearch) return [...searchFrames(read.checkoutSearch, root, env)];
  return [read.checkoutGit?.kind === 'snapshot' ? gitSnapshot(root, env) : { state: 'unavailable' }];
}
