import { execFileSync } from 'node:child_process';

const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });

/** The files a tour has to visit: what Git tracks, at one revision. */
export const checkout = root => ({ root, revision: git(root, 'rev-parse', 'HEAD').trim(),
  paths: git(root, 'ls-files', '-z').split('\0').filter(Boolean).sort() });
