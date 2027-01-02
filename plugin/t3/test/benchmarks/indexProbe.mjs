// Preload with `node --import` in a portable worker. Appends one JSON line per
// native indexing job, word index refresh, Git process and source open to TD_INDEX_PROBE.
import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';

const output = process.env.TD_INDEX_PROBE;
const now = () => performance.timeOrigin + performance.now();
const record = event => appendFileSync(output, JSON.stringify(event) + '\n');

// The worker requires the same file, so both share one CodeEngine class.
const { CodeEngine, WordIndex } = createRequire(import.meta.url)(process.env.TD_INDEX_PROBE_ADDON);
let active = 0;
for (const method of ['index', 'indexRetained', 'facts', 'selectProjectCodeV1', 'impact']) {
  const original = CodeEngine.prototype[method];
  CodeEngine.prototype[method] = function (...args) {
    const at = now();
    const job = original.apply(this, args);
    const indexing = method.startsWith('index');
    const concurrent = indexing ? ++active : undefined;
    const done = state => {
      if (indexing) active--;
      record({ kind: indexing ? 'index' : 'read', method, at, ms: now() - at, state, concurrent,
        ...(indexing && { changed: args[0].map(file => file.path), bytes: args[0].reduce((sum, file) => sum + file.source.length, 0),
          retained: method === 'indexRetained' ? args[1].length : 0 }) });
    };
    job.then(() => done('ready'), () => done('failed'));
    return job;
  };
}

const { refresh } = WordIndex.prototype;
WordIndex.prototype.refresh = function (...args) {
  const at = now(), job = refresh.apply(this, args);
  const done = view => record({ kind: 'words', at, ms: now() - at, listed: args[1].length, read: view?.changed, fromGit: view?.fromGit, pending: view?.pending });
  job.then(done, () => done());
  return job;
};

const { execFile } = childProcess;
childProcess.execFile = function (file, args, ...rest) {
  const at = now();
  const child = execFile.call(this, file, args, ...rest);
  child.once('close', () => record({ kind: 'git', at, ms: now() - at,
    command: args.find((arg, index) => !arg.startsWith('-') && args[index - 1] !== '-c'),
    // Git looks through the whole checkout, not only at named files.
    walk: args.includes('--others') && !args.includes('--literal-pathspecs') }));
  return child;
};
const { open } = fs;
fs.open = async (...args) => {
  const handle = await open(...args);
  const at = now();
  const { read, close } = handle;
  let ms = 0;
  handle.read = async function (...args) {
    const start = now();
    try { return await read.apply(this, args); }
    finally { ms += now() - start; }
  };
  handle.close = function (...args) {
    record({ kind: 'open', at, ms });
    return close.apply(this, args);
  };
  return handle;
};
syncBuiltinESMExports();
