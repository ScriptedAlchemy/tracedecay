// Times a first build of a corpus and an update after one file changed.
const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { edit: checked, open, retain } = require('./graph.cjs');

const root = resolve(process.env.INDEX_BUILD_BENCH_CORPUS ?? join(__dirname, '../../../../benchmark_data/index-bench/corpus'));

async function main() {
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).filter(path => /\.(go|java|py|rs|ts)$/.test(path)).sort()
    .map(path => ({ path: path.slice(root.length + 1).replaceAll('\\', '/'), source: readFileSync(path, 'utf8') }));
  assert.ok(files.length > 1, 'empty corpus ' + root);
  const [first, ...rest] = files;
  const changed = { ...first, source: first.source + '\n' };

  const closing = [];
  const scope = { after: close => closing.push(close) };
  try {
    const engine = open(scope);
    const started = performance.now();
    await engine.index(files);
    const indexed = performance.now();
    await engine.indexRetained([changed], rest.map(retain));
    const updated = performance.now();
    console.log(JSON.stringify({ files: files.length, coldMs: indexed - started, editMs: updated - indexed }));
    // The update has to equal a build of the same files from nothing.
    await checked(engine, open(scope), [changed, ...rest], [changed, ...rest]);
  } finally {
    for (const close of closing) close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
