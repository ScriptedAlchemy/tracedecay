// Preload with `node --require` in an installed worker. Appends one JSON line
// per source open or stat, native indexing job and engine close to TD_READER_PROBE.
// It only observes calls, so the verified worker and addon stay unmodified.
const { appendFileSync } = require('node:fs');
const fs = require('node:fs/promises');
const Module = require('node:module');

const record = event => appendFileSync(process.env.TD_READER_PROBE, JSON.stringify({ pid: process.pid, ...event }) + '\n');

for (const method of ['open', 'lstat', 'stat']) {
  const original = fs[method];
  fs[method] = (path, ...args) => {
    record({ kind: method, path: String(path) });
    return original(path, ...args);
  };
}
Module.syncBuiltinESMExports();

const load = Module._extensions['.node'];
Module._extensions['.node'] = function (module, filename) {
  load(module, filename);
  const methods = module.exports.CodeEngine?.prototype;
  if (!methods) return;
  const engines = new WeakMap();
  let created = 0;
  for (const method of ['index', 'indexRetained']) {
    const original = methods[method];
    methods[method] = function (files, ...args) {
      if (!engines.has(this)) engines.set(this, ++created);
      const engine = engines.get(this);
      record({ kind: 'index', engine, changed: files.map(file => file.path),
        retained: method === 'indexRetained' ? args[0].length : 0 });
      const started = performance.now();
      const job = original.call(this, files, ...args);
      // Registered before the reader's own handler, so the row precedes the reply.
      job.then(() => record({ kind: 'indexed', engine, ms: performance.now() - started, rss: process.memoryUsage.rss() }), () => {});
      return job;
    };
  }
  const { close } = methods;
  methods.close = function () {
    if (engines.has(this)) record({ kind: 'close', engine: engines.get(this) });
    return close.call(this);
  };
};
