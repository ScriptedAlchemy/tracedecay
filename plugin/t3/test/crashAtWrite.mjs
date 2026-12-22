// Kills this process at the TD_CRASH_AT-th write to the --history file, or
// immediately after that write when TD_CRASH_AFTER is set.
import { DatabaseSync, StatementSync } from 'node:sqlite';

const writes = /^\s*(?:BEGIN|INSERT|UPDATE|DELETE|CREATE|DROP|COMMIT|VACUUM)/u;
let count = 0;
const boundary = (sql, work) => {
  if (!writes.test(sql) || ++count !== Number(process.env.TD_CRASH_AT)) return work();
  if (process.env.TD_CRASH_AFTER) work();
  process.kill(process.pid, 'SIGKILL');
};
const { exec } = DatabaseSync.prototype;
const { run } = StatementSync.prototype;
DatabaseSync.prototype.exec = function (sql) { return boundary(sql, () => exec.call(this, sql)); };
StatementSync.prototype.run = function (...values) { return boundary(this.sourceSQL, () => run.apply(this, values)); };
