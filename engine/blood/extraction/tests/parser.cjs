// Rules of the parse, the document walk and the file node, which hold for every language.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { extract, languages, read, syntax } = require('../support.cjs');

// The program reads on a quarter of the stack that indexing gives a worker, so
// a visitor that recurses too far ends it, and with it every test.

// The nesting limit that Blood keeps every tree within.
const MAX_TREE_DEPTH = 1_000;
const LEVELS = 6_000;
const CUT = 'retained parse incomplete: [NestedTooDeeply]';
const WORK_LIMIT = { message: 'parser work limit exceeded' };

const nested = (open, middle, close, levels) => open.repeat(levels) + middle + close.repeat(levels);
const parenthesized = levels => nested('(', '1', ' + 1)', levels);
const lost = async (source, path = 'src/deep.rs') => (await read(path, source)).lost;

/** Lines as Rust, Git and editors count them. The last one needs no newline. */
const lines = source => source.split('\n').length - (source === '' || source.endsWith('\n') ? 1 : 0);
const lastLine = source => Math.max(0, lines(source) - 1);

test('a_deep_expression_costs_its_own_part_and_nothing_else', async () => {
  for (const [extension, before, after] of [
    ['rs', 'fn deep() { let a = ', '; }\nfn after() { b(); }\n'],
    ['go', 'package p\n\nfunc deep() { a := ', ' }\n\nfunc after() { b() }\n'],
    ['py', 'def deep():\n    return ', '\n\ndef after():\n    b()\n'],
    ['ts', 'function deep() { return ', '; }\nfunction after() { b(); }\n'],
    ['tsx', 'function deep() { return ', '; }\nfunction after() { b(); }\n'],
    ['js', 'function deep() { return ', '; }\nfunction after() { b(); }\n'],
    ['java', 'class C { void deep() { int a = ', '; } void after() { b(); } }\n'],
    ['cs', 'class C { void deep() { int a = ', '; } void after() { b(); } }\n'],
    ['scala', 'object C {\n  def deep() = ', '\n  def after() = b()\n}\n'],
    ['kt', 'fun deep() { val a = ', ' }\nfun after() { b() }\n'],
    ['swift', 'func deep() { let a = ', ' }\nfunc after() { b() }\n'],
    ['dart', 'int deep() { return ', '; }\nint after() { return b(); }\n'],
    ['c', 'int deep() { return ', '; }\nint after() { return b(); }\n'],
    ['cpp', 'int deep() { return ', '; }\nint after() { return b(); }\n'],
    ['php', '<?php\nfunction deep() { return ', '; }\nfunction after() { b(); }\n'],
    ['rb', 'def deep\n  a = ', '\nend\n\ndef after\n  b\nend\n'],
    ['lua', 'function deep() return ', ' end\nfunction after() b() end\n'],
  ]) {
    const source = before + parenthesized(LEVELS) + after;
    const file = await read(`deep.${extension}`, source);
    file.node('deep');
    const line = source.slice(0, source.indexOf('after')).split('\n').length - 1;
    assert.equal(file.node('after').startLine, line, file.path);
  }
});

test('a_parse_says_what_was_nested_too_deeply', async () => {
  const source = inner => `fn deep() { let a = ${inner}; }\nfn after() {}\n`;
  assert.equal(await lost(source(parenthesized(LEVELS))), CUT);
  assert.equal(await lost(source('(1 + 1)')), null);
});

test('a_cut_keeps_every_offset_and_the_declarations_beside_it', async () => {
  const deep = nested('(', '1', ')', MAX_TREE_DEPTH);
  const file = await read('a.rs', `fn deep() {\r\n    let α = ${deep};\r\n}\r\nfn after() {}\r\n`);
  // No syntax error: the literal in place of the deep part is valid Rust.
  assert.equal(file.lost, CUT);
  assert.deepEqual(file.nodes.slice(1).map(node =>
    [node.name, [node.startLine, node.startColumn], [node.endLine, node.endColumn]]), [
    ['deep', [0, 0], [2, 1]],
    ['after', [3, 0], [3, 13]],
  ]);
});

test('a_syntax_read_names_its_state_and_stops_where_the_document_does', async () => {
  assert.deepEqual(await syntax('definitely-not-registered', 'a'), { state: 'unsupported', rows: [] });
  // The inline Markdown parser reads fragments, so no key names it.
  for (const key of ['markdow', 'markdown_inline', 'markdown\0', 'Markdown']) {
    assert.equal((await syntax(key, '# A\n')).state, 'unsupported', key);
  }
  const blocks = '{-'.repeat(5_000);
  // Every newline inside the run scans the rest of it.
  const run = `a\n${'  \n'.repeat(16_384)}b\n`;
  for (const [language, path, source] of [['objc', 'a.m', blocks], ['elixir', 'a.ex', run]]) {
    await assert.rejects(read(path, source), WORK_LIMIT, language);
    await assert.rejects(syntax(language, source), WORK_LIMIT, language);
  }
});

// Shapes that nest in one grammar or another, closed and left open, offered to
// every parser. Most are errors in most languages. None may end the program.
test('no_shape_of_nesting_overflows_any_extractor', async () => {
  const shapes = [
    ['(', ')'], ['[', ']'], ['{', '}'], ['f(', ')'], ['{a:', '}'], ['<a>', '</a>'],
    ['if a { ', ' }'], ['if (a) { ', ' }'], ['if (a) b; else ', ''], ['if a then ', ' end'],
    ['a + ', ''], ['a.', ''], ['-', ''], ['not ', ''], ['> ', ''], ['begin ', ' end'],
    ['fn a() { ', ' }'], ['function a() { ', ' }'], ['class A { ', ' }'], ['namespace a { ', ' }'],
    ['$(', ')'], ['*', '*'],
  ];
  const extensions = (await languages()).flatMap(language => language.extensions);
  await Promise.all(extensions.flatMap(extension => shapes.map(async ([open, close]) => {
    const source = nested(open, '1', close, MAX_TREE_DEPTH + 500) + '\n';
    try {
      await read(`deep.${extension}`, source);
    } catch (error) {
      assert.equal(error.message, WORK_LIMIT.message, `${extension} ${open}`);
    }
  })));
});

// Files that ask a grammar's scanner to save more than it has room for. Each
// ended the process, or wrote past a buffer, before it was fitted.
test('no_file_overruns_the_state_of_its_scanner', async () => {
  const blocks = Array.from({ length: 520 }, (_, i) => `${' '.repeat(i + 1)}if a:\n`).join('');
  const line = 'A'.repeat(3_000);
  for (const [extension, source, names, calls] of [
    // Each malformed template leaves one string open for good.
    ['kt', 'fun deep() { val a = "${ ) }" }\n'.repeat(3_000) + 'fun after() { b() }\n',
      [...Array(3_000).fill('deep'), 'after'], ['b']],
    ['py', `def deep():\n${blocks}${' '.repeat(521)}c = "x"\ndef after():\n    b()\n`, ['deep', 'after'], ['b']],
    ['pl', `sub deep { my $a = <<EOT;\n${line}\nEOT\n}\nsub after { b(); }\n`, ['deep', 'after'], ['b']],
    ['pl', `sub deep { my $a = <<${line};\nx\n}\nsub after { b(); }\n`, [], []],
    // `out` is a parameter, and without its operator it would be a call.
    ['rb', `def deep(out)\n  out <<"${'some words '.repeat(300)}"\nend\ndef after\n  b\nend\n`, ['deep', 'after'], []],
  ]) {
    const file = await read(`deep.${extension}`, source);
    assert.deepEqual([file.names('function'), file.calls()], [names, calls], file.path);
  }
});

// Repairs read a tree before it is cut.
test('a_repair_never_climbs_a_tree_past_the_limit', async () => {
  const source = `function deep() { return ${nested('<a>', 'x', '</a>', 20_000)}; }\nfunction after() { b(; }\n`;
  for (const language of ['javascript', 'typescript', 'tsx']) {
    // The work limit may refuse such a file, but nothing else.
    try {
      await syntax(language, source);
    } catch (error) {
      assert.equal(error.message, WORK_LIMIT.message, language);
    }
  }
});

// A macro body is one flat token tree to the file's parse and is parsed again
// as items. That second tree can be deep even when the first is not.
test('a_macro_body_that_parses_deep_keeps_the_process', async () => {
  const body = `fn inner() -> i32 { 1${' + 1'.repeat(LEVELS * 4)} }`;
  const file = await read('deep.rs', `m! {\n    ${body}\n}\nfn after() {}\n`);
  // Only the file's own tree can be cut, so the whole body goes.
  assert.deepEqual(file.names('macro_invocation', 'function'), ['m!', 'after']);
});

// The first cut leaves this tree too deep, so the next one takes the item.
test('a_part_that_stays_deep_costs_its_whole_item', async () => {
  const file = await read('deep.sh', `first\n${nested('$(', '1', ')', MAX_TREE_DEPTH + 500)}\nlast\n`);
  assert.equal(file.lost, CUT);
  assert.deepEqual(file.calls(), ['first', 'last']);
});

test('a_leaf_at_the_depth_limit_is_kept_but_its_parent_would_be_cut', async () => {
  // The integer is four edges below the root before adding parentheses:
  // source_file → function_item → block → let_declaration → integer_literal.
  const atLimit = MAX_TREE_DEPTH - 4;
  const source = levels => `fn deep() { let a = ${nested('(', '1', ')', levels)}; }\n`;
  assert.equal(await lost(source(atLimit)), null);
  assert.equal(await lost(source(atLimit + 1)), CUT);
});

test('an_ordinary_depth_is_left_alone', async () => {
  assert.equal(await lost(`fn deep() { let a = ${parenthesized(400)}; }\n`), null);
});

test('test_language_registry_dispatches_by_extension', async () => {
  for (const path of ['Main.scala', 'src/com/example/App.scala', 'script.sc']) {
    assert.equal((await read(path, '')).language, 'Scala', path);
  }
  for (const path of ['style.css', 'README.unknown']) {
    await assert.rejects(read(path, ''), { message: `no parser takes ${path}` });
  }
});

test('every_registered_extension_reads_an_empty_file', async () => {
  for (const { name, extensions } of await languages()) {
    for (const extension of extensions) {
      const path = `empty.${extension}`;
      const file = await extract(path, '');
      assert.equal(file.nodes[0].kind, 'file', path);
      // No extension belongs to two languages.
      assert.equal(file.language, name, path);
    }
  }
});

// heap.c stops a job before and during a parse.
test('a_refused_parse_gives_its_reason_and_no_rows', async () => {
  await assert.rejects(read('a.x', 'function a() {}'), { message: 'no parser takes a.x' });
});

test('the_file_root_spans_every_line_ending_shape', async () => {
  for (const source of [
    '',
    'fn a() -> u32 { 1 }',
    'fn a() -> u32 { 1 }\n',
    'fn a() -> u32 { 1 }\n\n\n',
    'fn a() -> u32 { 1 }\r\nfn b() {}\r\n',
    'fn a() -> u32 { 1 } // é界\nfn b() {}',
  ]) {
    const file = await read('src/lib.rs', source);
    assert.equal(file.lost, null, JSON.stringify(source));
    assert.equal(file.all('file')[0].endLine, lastLine(source), JSON.stringify(source));
  }
});

test('inserted_terminator_inside_a_callable_keeps_parse_partial_and_coverage_whole', async () => {
  assert.equal(await lost('fn main() {\n    let x = 1\n    let y = 2;\n}\n', 'src/lib.rs'),
    'retained parse incomplete: [SyntaxErrors]');
});

test('inserted_terminator_outside_any_callable_stays_unaccounted', async () => {
  assert.equal(await lost('const X: u8 = 1\nfn after() {}\n', 'src/lib.rs'),
    'retained parse incomplete: [SyntaxErrors]; first Missing { token: ";" } at 1:16');
});

test('syntax_errors_preserve_the_unaffected_neighbor_and_its_call', async () => {
  for (const [path, broken] of [
    ['example.c', 'int entries[] = {\n#include "entries.h"\n};\nint broken( {'],
    ['example.cc', 'LIB_BEGIN_NAMESPACE\nint test() { broken( ; }\nLIB_END_NAMESPACE\n'],
    ['example.cc', 'struct s : B { using typename B::type; };\nint broken( ;\n'],
  ]) {
    const file = await read(path, `int neighbor(void) { return keep(); }\n${broken}`);
    assert.match(file.lost, /^retained parse incomplete: \[SyntaxErrors\]; first (?!.* at 1:)/, broken);
    const [neighbor, ...more] = file.nodes.filter(node => node.name === 'neighbor');
    assert.deepEqual([neighbor.startLine, more], [0, []], broken);
    assert.deepEqual(file.references.filter(row => row.kind === 'calls' && row.name === 'keep')
      .map(row => [row.source, row.line, row.column]), [[neighbor.id, 0, 28]], broken);
  }
});

test('unowned_terminator_and_truncated_body_report_the_missing_token', async () => {
  for (const [path, source, site] of [
    ['example.cc', 'void helper() {}\nordinary(suite, enum) {\n  helper();\n}\n', 'Missing { token: ";" } at 2:22'],
    ['example.c', 'int f(void) {\n  return 1;\n', 'Missing { token: "}" } at 2:12'],
  ]) {
    assert.equal((await read(path, source)).lost, `retained parse incomplete: [SyntaxErrors]; first ${site}`);
  }
});

// A long call keeps only a qualified member. A bare one could bind to an
// unrelated local function, so nothing else in its text may bind.
test('an_oversized_callee_keeps_only_its_member', async () => {
  const long = 'é'.repeat(1024);
  for (const [path, callee, expected] of [
    ['a.ts', `${long}.run`, '….run'],
    ['a.ts', `${long}?.run`, '….run'],
    ['a.ts', `${long}\n  . run`, '….run'],
    ['a.cpp', `${long}->run`, '…->run'],
    ['a.cpp', `${long}::run`, '…::run'],
    ['a.ts', long, '…'],
    ['a.ts', `(() => { a.run('${long}') })`, '…'],
    ['a.ts', `a.${long}`, '…'],
  ]) {
    const file = await extract(path, `${path === 'a.ts' ? 'function' : 'void'} f() { ${callee}(); }\n`);
    assert.deepEqual(file.calls().filter(name => name !== 'a.run'), [expected], path);
  }
  const longest = 'a'.repeat(1024);
  const file = await read('a.ts', `function f() { ${longest}(); }\n`);
  assert.equal(file.references[0].name, longest);
});

test('file_node_preserves_identity_span_and_defaults', async () => {
  const file = await extract('root.rs', 'fn first() {}\r\nfn second() {}\r\n');
  assert.equal(file.nodes.length, 3);
  assert.deepEqual(file.nodes[0], {
    id: `file:${createHash('sha256').update('root.rs:file:root.rs:0').digest('hex').slice(0, 32)}`,
    kind: 'file', name: 'root.rs', qualifiedName: 'root.rs', signature: null, parent: null,
    visibility: 'public', async: false, startLine: 0, startColumn: 0, endLine: 1, endColumn: 0, attrsLine: 0,
  });
});

test('document_walk_preserves_file_ownership_and_containment', async () => {
  const file = await extract('root.cpp', 'void first() {}\n\nvoid second() {}\n');
  const [root, ...declarations] = file.nodes;
  assert.deepEqual([root.kind, root.parent], ['file', null]);
  assert.deepEqual(declarations.map(node => [node.name, node.qualifiedName]),
    [['first', 'root.cpp::first'], ['second', 'root.cpp::second']]);
  for (const node of declarations) {
    assert.ok(file.edges.some(edge => edge.kind === 'contains' && edge.source === root.id && edge.target === node.id));
  }
});

test('blank_document_has_only_the_file_root', async () => {
  const file = await extract('root.cpp', '\n');
  assert.deepEqual(file.nodes.map(node => [node.kind, node.endLine]), [['file', 0]]);
});

// Grammars that end their input in different ways: plain lexers, a scanner that
// makes up tokens for the last indentation, a masked parse, the block grammar
// of Markdown, and COBOL, whose scanner used to spin at the end of every shape
// here that is shorter than six columns.
test('file_end_line_matches_the_lines_convention_for_every_line_ending_shape', async () => {
  for (const path of ['root.rs', 'root.cpp', 'root.py', 'root.ts', 'root.md', 'root.cob']) {
    // A count of newlines and a count of lines differ on these.
    for (const source of [
      '', '\n', '\n\n', '\r', '\r\n', ' \n\t\n', 'x', 'x\n', 'x\n\n', 'x\n\n\n', 'x\ny', 'x\ny\n', 'x\r\ny',
      'x\r\ny\r\n', 'x\r\ny\r\n\r\n', 'x\ry\n', 'é\n界', 'é\n界\n', 'é\r\n界\r\n', 'x // é界\ny\n',
    ]) {
      const [root] = (await read(path, source)).nodes;
      assert.deepEqual([root.kind, root.endLine], ['file', lastLine(source)], `${path}: ${JSON.stringify(source)}`);
    }
  }
});

test('file_end_line_matches_the_lines_convention_for_every_checked_in_fixture', async () => {
  const fixtures = join(__dirname, '../../../../tests/fixtures');
  const extensions = new Set((await languages()).flatMap(language => language.extensions));
  const names = readdirSync(fixtures, { withFileTypes: true })
    .filter(entry => !entry.isDirectory() && extensions.has(entry.name.split('.').at(-1))).map(entry => entry.name);
  assert.ok(names.length > 0, 'the fixtures must be read');
  for (const name of names) {
    const source = readFileSync(join(fixtures, name), 'utf8');
    const [root] = (await read(name, source)).nodes;
    assert.deepEqual([root.kind, root.endLine], ['file', lastLine(source)], name);
  }
});
