// The source each symbol shows, and what a large or broken file keeps. A
// reader hashes and displays exactly the published bytes, so they must follow
// the declaration and nothing else.
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { Graph, covered, files, open, publish } = require('./support/graph.cjs');

const PATH = 'src/lib.rs';
const publishRust = (t, source) => publish(t, { [PATH]: source });

/** The symbols of one file, outermost first. */
const outermost = graph => graph.facts.symbols.toSorted((a, b) => a.startByte - b.startByte || b.endByte - a.endByte);

test('nested symbols keep their identity and source when lines move', async t => {
  const source = `mod outer {
    mod inner {
        struct Repeated;
        #[cfg(unix)]
        impl Repeated {
            fn run() {}
        }
        #[cfg(not(unix))]
        impl Repeated {
            fn run() {}
        }
    }
}
`;
  const shifted = '\n' + source;
  const [base, moved] = [await publishRust(t, source), await publishRust(t, shifted)];
  for (const graph of [base, moved]) {
    for (const [kind, name] of [['impl', 'Repeated'], ['method', 'Repeated::run']]) {
      const rows = graph.facts.symbols.filter(row => row.kind === kind && row.qualifiedName === `${PATH}::outer::inner::${name}`);
      assert.equal(rows.length, 2, name);
      assert.notEqual(rows[0].id, rows[1].id);
      assert.notEqual(rows[0].identity, rows[1].identity);
    }
  }
  const shown = (graph, text) => outermost(graph).map(row => [row.kind, covered(text, row)]);
  const rows = shown(base, source);
  assert.deepEqual(rows[0], ['module', source]);
  const implementation = '#[cfg(unix)]\n        impl Repeated {\n            fn run() {}\n        }';
  assert.ok(rows.some(([kind, text]) => kind === 'impl' && text.trim() === implementation), JSON.stringify(rows));
  assert.deepEqual(shown(moved, shifted), rows);

  // A new ID follows from the new content. Nothing else depends on the lines.
  const place = (graph, by) => outermost(graph).map(({ id, ...row }) =>
    ({ ...row, startLine: row.startLine + by, endLine: row.endLine + by, startByte: row.startByte + by, endByte: row.endByte + by }));
  assert.deepEqual(place(moved, 0), place(base, 1));
});

test('blank text widens only the declaration that it touches', async t => {
  const [first, second, third] = ['fn first(&self) {}', 'fn second(&self) {}', 'fn third() {}'];
  const implementation = `impl Inner {\n        ${first}\n        ${second}\n    }`;
  const outer = `mod outer {\n    ${implementation}\n}\u2003\u00a0\u3000`;
  const next = `mod next {\n    ${third}\n}`;
  const trailing = '\u2028\u2029';
  const shown = async source => outermost(await publishRust(t, source)).map(row => covered(source, row));
  assert.deepEqual(await shown(outer + next), [outer, implementation, first, second, next, third]);
  assert.deepEqual(await shown(outer + next + trailing), [outer, implementation, first, second, next + trailing, third]);
});

test('a syntax error is partial coverage and not a failure', async t => {
  const engine = open(t);
  const { coverage, partialPaths } = await engine.index(files({ [PATH]: 'fn broken(\n', 'src/ok.rs': 'pub fn ok() {}\n' }));
  assert.deepEqual([partialPaths, coverage.filesIndexed, coverage.filesPartial], [[PATH], 2, 1]);
});

test('a file over the facts budget keeps a consistent prefix', async t => {
  // Every declaration fits, so only calls near the end are cut.
  const source = Array.from({ length: 6000 }, (_, i) => `export function caller${i}() { first${i}(); second${i}(); }\n`).join('');
  const engine = open(t);
  const { coverage, partialPaths } = await engine.index(files({ 'a.ts': source, 'b.ts': 'export function one() { two(); }' }));
  assert.deepEqual(partialPaths, ['a.ts']);
  // A file is no symbol, so the relation that contains each declaration abstains.
  assert.ok(coverage.edgeAbstentions >= 6000, String(coverage.edgeAbstentions));
  const graph = new Graph(await engine.facts(true));
  assert.equal(graph.facts.symbols.filter(row => row.name.startsWith('caller')).length, 6000);
  assert.equal(graph.unbound('b.ts::one').length, 1);
  const last = Math.max(...graph.unbound().map(row => Number(/^second(\d+)$/.exec(row.name)?.[1] ?? -1)));
  assert.ok(last > 100 && last < 5999, String(last));
});

// At the top of a file the chain is recovered syntax, which an extractor walks
// more deeply than a function body. An index reads on its own thread, and an
// outline of several files on the pool. Both need the stack for it.
test('every indexing thread reads a chain just below the nesting limit', async t => {
  const source = 'fn after() {}\n1' + ' + 1'.repeat(990) + '\n';
  const deep = Array.from({ length: 24 }, (_, i) => ({ path: `src/deep${i}.rs`, source }));
  const engine = open(t);
  for (const read of ['index', 'outline']) {
    await engine[read](deep);
    const { symbols } = await engine.facts();
    assert.equal(symbols.filter(row => row.name === 'after').length, deep.length);
  }
  for (const { names } of await engine.declarationNames(deep)) assert.ok(names.includes('after'), String(names));
});

test('a cancellation inside a long file is no parse failure, and the file indexes afterwards', async t => {
  const source = Array.from({ length: 20_000 }, (_, i) => `pub fn item_${i}() -> u64 { call(${i}) }\n`).join('');
  const engine = open(t);
  let stopped = 0;
  for (const wait of [0, 1, 2, 4, 8, 16, 32, 64]) {
    const running = engine.index(files({ [PATH]: source }));
    const settled = running.then(() => 'indexed', error => error.code);
    await delay(wait);
    const accepted = engine.cancel();
    assert.equal(await settled, accepted ? 'Cancelled' : 'indexed');
    if (accepted) stopped += 1;
  }
  assert.ok(stopped > 1, String(stopped));
  const small = Array.from({ length: 2000 }, (_, i) => `fn item_${i}() -> u64 { ${i} }\n`).join('');
  await engine.index(files({ [PATH]: small }));
  assert.equal((await engine.facts()).symbols.length, 2000);
});
