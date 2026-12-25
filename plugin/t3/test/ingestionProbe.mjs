import { subscribe } from 'node:diagnostics_channel';
import { writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { StatementSync } from 'node:sqlite';

const work = { statements: 0, vmSteps: 0, git: 0, children: 0 };
for (const name of ['all', 'get', 'run']) {
  const method = StatementSync.prototype[name];
  StatementSync.prototype[name] = function (...args) {
    const before = this.stat('vmStep');
    const result = method.apply(this, args);
    work.statements++;
    work.vmSteps += this.stat('vmStep') - before;
    return result;
  };
}
subscribe('child_process', ({ process: child }) => child.once('spawn', () => {
  work.children++;
  if (['git', 'git.exe'].includes(basename(child.spawnfile).toLowerCase())) {
    work.git++;
    work.firstGitMs ??= performance.now();
  }
}));

export const snapshot = () => ({ ...work, ...process.resourceUsage() });

if (process.env.TD_INGESTION_SAMPLE)
  process.on('exit', () => writeFileSync(process.env.TD_INGESTION_SAMPLE, JSON.stringify(snapshot())));
