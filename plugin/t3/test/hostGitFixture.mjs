import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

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
    if (known === version) results.push({ state: 'unchanged', size, version });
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

/** T3 searches what Git stored. It names candidates, and the tracked files that differ on disk. */
function* searchFrames({ terms }, root, env) {
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' });
  const list = (...args) => git(...args, '-z').split('\0').filter(Boolean);
  const lines = terms.map(term => new RegExp(term.map(text => text.split(/[\t ]+/).map(RegExp.escape).join('[\\t ]*') +
    (/\w$/.test(text) ? '(?!\\w)' : '')).join('.*')));
  for (const path of list('ls-files')) {
    const stored = git('show', ':' + path), held = lines.flatMap((line, at) => line.test(stored) ? [at] : []);
    if (held.length) yield { checkoutSearch: { found: [{ path, terms: held }] } };
  }
  for (const path of list('diff-files', '--name-only')) yield { checkoutSearch: { unsearched: [path] } };
  yield { checkoutSearch: { state: 'ready' } };
}

/** Every frame T3 sends in answer to one worker read of the fixture checkout at `root`. */
export function hostReadFrames(read, root, env) {
  if (read.checkoutBytes) return [...byteFrames(read.checkoutBytes, root)];
  if (read.checkoutSearch) return [...searchFrames(read.checkoutSearch, root, env)];
  return [read.checkoutGit?.kind === 'snapshot' ? gitSnapshot(root, env) : { state: 'unavailable' }];
}
