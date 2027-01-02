// The addon under test, and what an index publishes about its symbols, read
// through `facts` alone.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readdirSync, readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

assert.ok(process.env.TRACEDECAY_ENGINE_ADDON, 'Set TRACEDECAY_ENGINE_ADDON to the Bazel-built .node file');
const addon = resolve(process.env.TRACEDECAY_ENGINE_ADDON);
const native = require(addon);

// From the working directory: Bazel runs a copy of this file beside no fixtures.
const FIXTURES = resolve('tests/fixtures');

const digest = source => 'sha256:' + createHash('sha256').update(source).digest('hex');
const retain = ({ path, source }) => ({ path, digest: digest(source) });
const files = rows => Object.entries(rows).map(([path, source]) => ({ path, source }));

/**
 * Enough files to keep a job running until `cancel()` is called. A job of one small file can end
 * on its worker first, and then there is nothing left to cancel.
 */
const ballast = (extension, line) => Array.from({ length: 64 }, (_, i) =>
  ({ path: `ballast/file${i}.${extension}`, source: line.repeat(1024) }));

/** Every file below a fixture directory, in the byte order of paths. */
function fixture(name) {
  const root = join(FIXTURES, name);
  return readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => !entry.isDirectory())
    .map(entry => join(entry.parentPath, entry.name))
    .map(path => ({ path: path.slice(root.length + 1).replaceAll('\\', '/'), source: readFileSync(path, 'utf8') }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}

function open(t, project = 'fixture.graph', worktree = 'fixture.worktree') {
  const engine = new native.CodeEngine(project, worktree);
  t.after(() => engine.close());
  return engine;
}

/** Supply only what differs from `before`, and compare with a full build of `after`. */
async function edit(engine, cold, before, after) {
  const held = new Map(before.map(file => [file.path, file.source]));
  const kept = after.filter(file => held.get(file.path) === file.source);
  const changed = after.filter(file => held.get(file.path) !== file.source);
  await engine.indexRetained(changed, kept.map(retain));
  await cold.index(after);
  const facts = await engine.facts(true);
  assert.deepEqual(facts, await cold.facts(true));
  return facts;
}

/** Build `before` from nothing, then `after` on top of it. */
async function increment(t, before, after) {
  const engine = open(t);
  await engine.index(before);
  return edit(engine, open(t), before, after);
}

/** The function or method name that a call reference ends in. */
function calledName(name) {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? name.split('::').at(-1) : name.slice(dot + 1).split('::')[0];
}

class Graph {
  constructor(facts) {
    this.facts = facts;
    this.rows = new Map(facts.symbols.map(row => [row.id, row]));
  }

  /** The first symbol with this name. A misspelled name fails. */
  symbol(qualifiedName, kind) {
    const row = this.facts.symbols.find(row => row.qualifiedName === qualifiedName && (!kind || row.kind === kind));
    assert.ok(row, 'missing symbol ' + qualifiedName);
    return row;
  }

  /** Relations of `kind` with the symbols they join, in the published order. */
  edges(kind) {
    return this.facts.relations.filter(row => !kind || row.kind === kind)
      .map(row => ({ ...row, from: this.rows.get(row.source), to: this.rows.get(row.target) }));
  }

  /** The authority of the first `kind` relation between two symbols, or undefined. */
  authority(from, to, kind = 'calls') {
    for (const name of [from, to]) this.symbol(name);
    return this.edges(kind).find(row => row.from.qualifiedName === from && row.to.qualifiedName === to)?.authority;
  }

  /** The caller of every call to `target`, sorted. */
  callers(target, authority) {
    const { id } = typeof target === 'string' ? this.symbol(target) : target;
    return this.edges('calls').filter(row => row.target === id && (!authority || row.authority === authority))
      .map(row => row.from.qualifiedName).sort();
  }

  /** Every call as `caller -> target`, sorted. */
  calls() {
    return this.edges('calls').map(row => `${row.from.qualifiedName} -> ${row.to.qualifiedName}`).sort();
  }

  /** Call sites that no relation explains, optionally those of one caller. */
  unbound(caller) {
    const source = caller && this.symbol(caller).id;
    return this.facts.unresolved.filter(row => row.kind === 'calls' && (!source || row.source === source));
  }

  /** The unbound calls in `caller` that name `name`. */
  open(caller, name) { return this.unbound(caller).filter(row => calledName(row.name) === name); }

  /** Whether some unbound call may name `target`, so its callers are not all known. */
  partial(target) {
    const { name } = typeof target === 'string' ? this.symbol(target) : target;
    return this.unbound().some(row => calledName(row.name) === name);
  }

  /** The other files that call or use `path`, and whether an unbound call names one of its symbols. */
  dependents(path) {
    const own = this.facts.symbols.filter(row => row.path === path);
    assert.ok(own.length > 0, path + ' publishes symbols');
    const from = this.edges().filter(row => ['calls', 'uses'].includes(row.kind) && row.to.path === path && row.from.path !== path)
      .map(row => row.from.path);
    return [[...new Set(from)].sort(), own.some(row => this.partial(row))];
  }
}

/** Index files, or an object from path to source, from nothing. */
async function publish(t, sources) {
  const engine = open(t);
  await engine.index(Array.isArray(sources) ? sources : files(sources));
  return new Graph(await engine.facts(true));
}

/** The source text that a row covers. */
const covered = (source, { startByte, endByte }) => Buffer.from(source).subarray(startByte, endByte).toString();

/** The whole statement of an import row. */
const importStatement = (source, row) => covered(source, { startByte: row.statementStart, endByte: row.statementEnd });

/** Count equal texts. */
const tally = rows => rows.reduce((counts, row) => ({ ...counts, [row]: (counts[row] ?? 0) + 1 }), {});

/** What `read` returns for each entry of a `/proc/self` directory. */
const live = (directory, read) => readdirSync(directory).flatMap(id => {
  try {
    return [read(directory + '/' + id)];
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
    return []; // The directory listing's own descriptor, or a thread that just exited.
  }
});

/** The names of the engine's own threads, which only Linux lists. */
const indexWorkers = () => process.platform !== 'linux' ? []
  : live('/proc/self/task', path => readFileSync(path + '/comm', 'utf8').trim()).filter(name => name.startsWith('tracedecay-'));

/** Linux still lists a joined thread for a few milliseconds while it exits. */
async function settledWorkers(count) {
  const deadline = Date.now() + 5000;
  while (indexWorkers().length > count && Date.now() < deadline) await delay(5);
  return indexWorkers();
}

module.exports = {
  Graph, addon, ballast, covered, digest, edit, files, fixture, importStatement, increment, indexWorkers, live, native, open,
  publish, retain, settledWorkers, tally,
};
