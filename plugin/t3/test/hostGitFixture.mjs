import { execFileSync } from 'node:child_process';

/** Answers a worker's `checkoutGit` snapshot read from the fixture repository, as T3 does for the checkout it authorized. */
export function gitSnapshot(root, env) {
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
