import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

const { TD_CRASH_AT } = process.env;
assert.ok(['before', 'after'].includes(TD_CRASH_AT));
const { exec } = DatabaseSync.prototype;
DatabaseSync.prototype.exec = function (sql) {
  if (sql !== 'COMMIT' || this.location() !== process.argv[process.argv.indexOf('--history') + 1])
    return exec.call(this, sql);
  if (TD_CRASH_AT === 'after') exec.call(this, sql);
  process.kill(process.pid, 'SIGKILL');
};
