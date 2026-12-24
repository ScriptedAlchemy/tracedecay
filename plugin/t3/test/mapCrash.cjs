// Preloaded into a T3 server process, and so into its database threads, by
// projectMapHost.test.mjs. The process dies inside T3's own transaction, at the
// nth commit of a map.
const { DatabaseSync } = require('node:sqlite');
const { prepare } = DatabaseSync.prototype;
let commits = 0;
DatabaseSync.prototype.prepare = function (sql, ...rest) {
  const statement = prepare.call(this, sql, ...rest);
  if (!sql.includes('INSERT INTO plugin_project_commits')) return statement;
  for (const name of ['run', 'all', 'get', 'iterate']) {
    const work = statement[name];
    statement[name] = function (...values) {
      if (values.flat().includes('map') && ++commits === Number(process.env.TD_MAP_CRASH_AT)) process.kill(process.pid, 'SIGKILL');
      return work.apply(this, values);
    };
  }
  return statement;
};
