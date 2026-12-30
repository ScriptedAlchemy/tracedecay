const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, padded, read, syntax } = require('../support.cjs');

test('test_c_file_node_is_root', async () => {
  const file = await extract('test.c', `
int main() {
    return 0;
}
`);
  assert.deepEqual(file.names('file'), ['test.c']);
});

test('test_c_function_definition', async () => {
  const file = await extract('math.c', `
int add(int a, int b) {
    return a + b;
}
`);
  assert.deepEqual(file.all('function').map(node => [node.name, node.signature]), [['add', 'int add(int a, int b)']]);
});

test('test_c_function_declaration_prototype', async () => {
  const file = await extract('math.h', `
int add(int a, int b);
void process(const char *data);
`);
  assert.deepEqual(file.all('function').map(node => [node.name, node.signature]), [
    ['add', 'int add(int a, int b)'], ['process', 'void process(const char *data)'],
  ]);
});

test('test_c_struct_with_fields', async () => {
  const file = await extract('point.h', `
struct Point {
    int x;
    int y;
    float z;
};
`);
  assert.deepEqual(file.names('struct'), ['Point']);
  assert.deepEqual(file.names('field'), ['x', 'y', 'z']);
});

test('test_c_union_with_fields', async () => {
  const file = await extract('data.h', `
union Data {
    int i;
    float f;
};
`);
  assert.deepEqual(file.names('union'), ['Data']);
  assert.deepEqual(file.names('field'), ['i', 'f']);
  assert.deepEqual(file.pairs('contains').filter(([owner]) => owner === 'Data'), [['Data', 'i'], ['Data', 'f']]);
});

test('test_c_enum_with_constants', async () => {
  const file = await extract('color.h', `
enum Color {
    RED,
    GREEN,
    BLUE
};
`);
  assert.deepEqual(file.names('enum'), ['Color']);
  assert.deepEqual(file.names('enum_variant'), ['RED', 'GREEN', 'BLUE']);
});

test('test_c_typedef', async () => {
  const file = await extract('types.h', `
typedef unsigned long ulong;
`);
  assert.deepEqual(file.names('typedef'), ['ulong']);
});

test('test_c_preprocessor_define', async () => {
  const file = await extract('defs.h', `
#define MAX_SIZE 1024
#define PI 3.14159
`);
  assert.deepEqual(file.names('preprocessor_def'), ['MAX_SIZE', 'PI']);
});

test('test_c_include', async () => {
  const file = await extract('main.c', `
#include <stdio.h>
#include "myheader.h"
`);
  assert.equal(file.all('include').length, 2);
});

test('test_c_static_function_private', async () => {
  const file = await extract('utils.c', `
static int helper(int x) {
    return x * 2;
}
`);
  assert.deepEqual(file.all('function').map(node => [node.name, node.visibility]), [['helper', 'private']]);
});

test('test_c_non_static_function_pub', async () => {
  const file = await extract('api.c', `
int public_func(void) {
    return 42;
}
`);
  assert.deepEqual(file.all('function').map(node => [node.name, node.visibility]), [['public_func', 'public']]);
});

test('test_c_call_site_tracking', async () => {
  const file = await extract('main.c', `
int helper(int x) {
    return x * 2;
}

int main() {
    int result = helper(5);
    printf("Result: %d\\n", result);
    return 0;
}
`);
  assert.deepEqual(file.calls(), ['helper', 'printf']);
});

test('test_c_contains_edges_file_to_function', async () => {
  const file = await extract('test.c', `
void foo() {}
void bar() {}
`);
  assert.deepEqual(file.pairs('contains'), [['test.c', 'foo'], ['test.c', 'bar']]);
});

test('test_c_shared_root_span_and_containment', async () => {
  const file = await read('root.c', 'int untouched(void) { return 1; }\n\nint edited(void) { return 2; }\n');
  // `everything` also checks the ID of each node.
  assert.deepEqual(file.everything().nodes[0], ['file', 'root.c', 'root.c', 'public', '0:0-2:0', null]);
  assert.deepEqual(file.pairs('contains'), [['root.c', 'untouched'], ['root.c', 'edited']]);
});

test('test_c_contains_edges_struct_to_field', async () => {
  const file = await extract('rect.h', `
struct Rect {
    int width;
    int height;
};
`);
  assert.ok(file.node('Rect', 'struct'));
  assert.equal(file.pairs('contains').filter(([owner]) => owner === 'Rect').length, 2);
});

test('test_c_function_pointer_typedef', async () => {
  const file = await extract('types.h', `
typedef int (*compare_fn)(const void *, const void *);
`);
  assert.deepEqual(file.names('typedef'), ['compare_fn']);
});

test('test_c_typedef_struct', async () => {
  const file = await extract('point.h', `
typedef struct {
    int x;
    int y;
} Point;
`);
  assert.deepEqual(file.names('typedef'), ['Point']);
  assert.equal(file.all('struct').length, 1);
  assert.equal(file.all('field').length, 2);
});

test('test_c_enum_with_values', async () => {
  const file = await extract('log.h', `
enum LogLevel {
    LOG_DEBUG = 0,
    LOG_INFO = 1,
    LOG_WARN = 2,
    LOG_ERROR = 3
};
`);
  assert.equal(file.all('enum_variant').length, 4);
});

test('test_c_static_global_variable', async () => {
  const file = await extract('state.c', `
static int counter = 0;
`);
  assert.deepEqual(file.all('static').map(node => [node.name, node.visibility]), [['counter', 'private']]);
});

test('test_fixture_c', async () => {
  const file = await fixture('sample.c');
  const names = {
    include: ['stdio.h', 'stdlib.h', 'string.h'],
    preprocessor_def: ['MAX_BUFFER_SIZE'],
    typedef: ['Point', 'Variant', 'Status', 'Callback'],
    struct: ['Point', 'Color'],
    field: ['x', 'y', 'r', 'g', 'b', 'a', 'int_val', 'float_val', 'str_val'],
    union: ['Variant'],
    enum: ['Status'],
    enum_variant: ['STATUS_OK', 'STATUS_ERROR', 'STATUS_PENDING', 'STATUS_TIMEOUT'],
    function: ['point_distance', 'point_new', 'set_error', 'process_variant', 'main'],
  };
  for (const [kind, expected] of Object.entries(names)) assert.deepEqual(file.names(kind), expected, kind);
  assert.equal(file.node('set_error', 'function').visibility, 'private');
  assert.deepEqual(file.calls(), [
    'sqrt', 'strncpy', 'cb', 'printf', 'set_error', 'point_new', 'point_new', 'point_distance', 'printf', 'process_variant',
  ]);
});

test('test_fixture_c_header', async () => {
  const file = await fixture('sample.h');
  assert.ok(file.node('sample.h', 'file'));
  assert.ok(file.node('API_VERSION', 'preprocessor_def'));
  assert.ok(file.node('Rect', 'typedef'));
  assert.deepEqual(file.names('enum'), ['LogLevel']);
  assert.deepEqual(file.names('function'), ['rect_new', 'rect_area', 'rect_contains', 'log_init']);
});

/** Calls as `name line:column`, each with the only declaration of `owner` around it. */
function owned(file, owner) {
  return file.references.filter(row => row.kind === 'calls').flatMap(row => {
    const around = file.nodes.filter(node => node.name === owner && node.startLine <= row.line && row.line <= node.endLine);
    if (around.length === 0) return [];
    assert.deepEqual(around.map(node => node.id), [row.source], `${row.name} belongs to ${owner}`);
    return [`${row.name} ${row.line}:${row.column}`];
  });
}

/** Names of the nodes that start on each line, without the file. */
const lines = file => file.nodes.slice(1).map(node => [node.startLine, node.name]);

/** Reads a file that must parse as a whole. */
async function complete(source) {
  const file = await read('example.c', source);
  assert.equal(file.lost, null, source);
  return file;
}

const PARTIAL = 'retained parse incomplete: [SyntaxErrors]; first ';

/** The first site that a partial parse names, and its file. */
async function partial(source) {
  const file = await read('example.c', source);
  assert.ok(file.lost?.startsWith(PARTIAL), `${file.lost} for ${source}`);
  return { file, site: file.lost.slice(PARTIAL.length) };
}

test('initializer_include_preserves_following_call_with_crlf', async () => {
  const file = await complete([
    '#include "outside.h"', 'static const struct entry entries[] = {', '\t# \tinclude\t"data/entries.h" \t', '};',
    'int after(void) { return before(); }', '',
  ].join('\r\n'));
  assert.deepEqual(lines(file), [[0, 'outside.h'], [1, 'entries'], [4, 'after']]);
  assert.deepEqual(owned(file, 'after'), ['before 4:25']);
});

test('conditional_c_definitions_keep_each_body_and_its_calls', async () => {
  const file = await complete(
    '#ifdef FAST\nint fast(void) { return run(); }\n#else\nint slow(void) { return wait(); }\n#endif\n');
  assert.deepEqual(lines(file), [[1, 'fast'], [3, 'slow']]);
  assert.deepEqual(owned(file, 'fast'), ['run 1:24']);
  assert.deepEqual(owned(file, 'slow'), ['wait 3:24']);
});

const FOREACH_BODY = `int count(jv keys) {
  int n = 0;
  jv_array_foreach(keys, i, key) {
    n++;
  }
  return n;
}
`;

test('statement_macro_inside_a_callable_does_not_hide_a_later_error', async () => {
  assert.deepEqual(lines(await complete(FOREACH_BODY)), [[0, 'count']]);
  assert.equal((await partial(`${FOREACH_BODY}int broken(int a, {\n}\n`)).site, 'Error at 8:1');
});

test('owned_terminators_leave_a_later_error_as_the_first_site', async () => {
  const { file, site } = await partial(
    'int f(void) { return 1 }\nint g(void) { return 2 }\nint broken(int a, {\n}\n');
  assert.deepEqual(lines(file), [[0, 'f'], [1, 'g']]);
  assert.equal(site, 'Error at 3:1');
});

test('mixed_insertions_name_the_first_missing_delimiter', async () => {
  const { site } = await partial([
    'int f(void) { return 1 }', 'void g(void) { emit("λ", 2; }', 'int h(void) { return 3 }', 'int i(void) { return 4;', '',
  ].join('\r\n'));
  assert.equal(site, 'Missing { token: ")" } at 2:28');
});

test('diagnostic_spans_the_declaration_lost_to_a_syntax_error', async () => {
  const source = 'int broken(int a, {\n}\nint after(void) { return 1; }\n';
  assert.equal((await partial(source)).site, 'Error at 1:1');
  const { rows } = await syntax('c', source);
  const error = rows.find(row => row.kind === 'ERROR');
  assert.deepEqual([error.startByte, error.endByte], [0, source.trimEnd().length]);
});

test('invalid_initializer_directives_are_reported', async () => {
  for (const body of [
    '#include <entries.h>\n',
    '#include ENTRIES\n',
    '#define VALUE "entries.h"\n',
    '#include ""\n',
    '#include L"entries.h"\n',
    '#include "entries.h\n',
    '#include "entries.h" "extra.h"\n',
    '#include "entries.h",\n',
    '#include\n"entries.h"\n',
    '1, #include "entries.h"\n',
    '\\\n#include "entries.h"\n',
  ]) await partial(`int entries[] = {\n${body}};\n`);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'int tiny(void) { return 1; }\n');
  const file = await extract('region.c', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.c', 'region.c', 'public', `0:0-${lines}:0`, null],
      ['function', 'region.c::tiny', 'tiny', 'public', `${lines}:0-${lines}:28`, 'int tiny(void)'],
    ],
    edges: [['contains', 'region.c', 'region.c::tiny', lines]],
  });
  file.assertBorrowed();
});

test('a partial parse names the first of several errors', async () => {
  const { file, site } = await partial('int f(void) { return ) 1; }\nint g(void) { return ) 2; }\n');
  assert.equal(site, 'Error at 1:22');
  assert.deepEqual(lines(file), [[0, 'f'], [1, 'g']]);
});

// The rest of the file is one error then, and only whole definitions in it survive.
test('a conditional that never closes keeps its complete definitions', async () => {
  const { file, site } = await partial(
    '#ifdef FAST\nint fast(void) { return run(); }\nint odd(int a b) { return 1; }\nint broken( {\n' +
    'int later(void) { return stop(); }\nint half(void) {\n');
  assert.equal(site, 'Error at 1:1');
  assert.deepEqual(lines(file), [[1, 'fast'], [4, 'later']]);
  assert.deepEqual([...owned(file, 'fast'), ...owned(file, 'later')], ['run 1:24', 'stop 4:25']);
});

// Every row that a small file has.
test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.c', `#include <stdio.h>
#include "kit.h"
#include CONFIG
#define LIMIT 8
#define SQUARE(x) ((x) * (x))

typedef unsigned long word;
typedef word size;
typedef int (*compare)(const void *, const void *);
typedef enum { OFF, ON = 1 } Switch;

struct Box {
	int size, extra;
	word *cells[4];
	struct { int inner; } part;
};
struct Later;
union Cell { int whole; } cell;

static int count = 0;
static int sizes[] = { 1, 2 };
char *names[] = { "a", "b" };
int first, second;
int (*picked)(int);

word grow(struct Box *box, int by);
static word shrink(struct Box *box) {
	compare order = pick(box);
	return order(box, SQUARE(2)) + box->size;
}
int (*chosen(void))(int) { return 0; }

#ifdef FAST
int turbo(void) { return grow(0, 1); }
#elif SLOW
int turbo(void) { return 1; }
#else
int turbo(void);
#endif
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.c', 'kit/kit.c', 'public', '0:0-38:0', null],
      // A directive ends at the start of the next line.
      ['include', 'kit/kit.c::stdio.h', 'stdio.h', 'public', '0:0-1:0', '#include <stdio.h>'],
      ['include', 'kit/kit.c::kit.h', 'kit.h', 'public', '1:0-2:0', '#include "kit.h"'],
      ['include', 'kit/kit.c::<unknown>', '<unknown>', 'public', '2:0-3:0', '#include CONFIG'],
      // A macro with parameters has no row.
      ['preprocessor_def', 'kit/kit.c::LIMIT', 'LIMIT', 'public', '3:0-4:0', '#define LIMIT 8'],
      ['typedef', 'kit/kit.c::word', 'word', 'public', '6:0-6:27', 'typedef unsigned long word'],
      ['typedef', 'kit/kit.c::size', 'size', 'public', '7:0-7:18', 'typedef word size'],
      ['typedef', 'kit/kit.c::compare', 'compare', 'public', '8:0-8:51', 'typedef int (*compare)(const void *, const void *)'],
      ['typedef', 'kit/kit.c::Switch', 'Switch', 'public', '9:0-9:36', 'typedef enum { OFF, ON = 1 } Switch'],
      // An enum or record without a name of its own takes the one of its alias.
      ['enum', 'kit/kit.c::Switch', 'Switch', 'public', '9:8-9:28', 'enum'],
      ['enum_variant', 'kit/kit.c::Switch::OFF', 'OFF', 'public', '9:15-9:18', 'OFF'],
      ['enum_variant', 'kit/kit.c::Switch::ON', 'ON', 'public', '9:20-9:26', 'ON = 1'],
      ['struct', 'kit/kit.c::Box', 'Box', 'public', '11:0-15:1', 'struct Box'],
      // One declaration is one row, with the first name in it, even when that name belongs to a struct inside.
      ['field', 'kit/kit.c::Box::size', 'size', 'public', '12:1-12:17', 'int size, extra'],
      ['field', 'kit/kit.c::Box::cells', 'cells', 'public', '13:1-13:16', 'word *cells[4]'],
      ['field', 'kit/kit.c::Box::inner', 'inner', 'public', '14:1-14:28', 'struct { int inner; } part'],
      // `struct Later;` declares nothing. A variable starts where its type does and ends later, so it comes first.
      ['static', 'kit/kit.c::cell', 'cell', 'public', '17:0-17:31', 'union Cell { int whole; } cell'],
      ['union', 'kit/kit.c::Cell', 'Cell', 'public', '17:0-17:25', 'union Cell'],
      ['field', 'kit/kit.c::Cell::whole', 'whole', 'public', '17:13-17:23', 'int whole'],
      ['static', 'kit/kit.c::count', 'count', 'private', '19:0-19:21', 'static int count = 0'],
      // The values of an array are cut off, but not behind a pointer.
      ['static', 'kit/kit.c::sizes', 'sizes', 'private', '20:0-20:30', 'static int sizes[]'],
      ['static', 'kit/kit.c::names', 'names', 'public', '21:0-21:29', 'char *names[] = { "a", "b" }'],
      ['static', 'kit/kit.c::first', 'first', 'public', '22:0-22:18', 'int first, second'],
      // A variable that points to a function looks like a function.
      ['function', 'kit/kit.c::picked', 'picked', 'public', '23:0-23:19', 'int (*picked)(int)'],
      ['function', 'kit/kit.c::grow', 'grow', 'public', '25:0-25:35', 'word grow(struct Box *box, int by)'],
      ['function', 'kit/kit.c::shrink', 'shrink', 'private', '26:0-29:1', 'static word shrink(struct Box *box)'],
      ['function', 'kit/kit.c::chosen', 'chosen', 'public', '30:0-30:38', 'int (*chosen(void))(int)'],
      ['function', 'kit/kit.c::turbo', 'turbo', 'public', '33:0-33:38', 'int turbo(void)'],
      ['function', 'kit/kit.c::turbo', 'turbo', 'public', '35:0-35:29', 'int turbo(void)'],
      ['function', 'kit/kit.c::turbo', 'turbo', 'public', '37:0-37:16', 'int turbo(void)'],
    ],
    edges: [
      ['contains', 'kit/kit.c', 'kit/kit.c::stdio.h', 0],
      ['contains', 'kit/kit.c', 'kit/kit.c::kit.h', 1],
      ['contains', 'kit/kit.c', 'kit/kit.c::<unknown>', 2],
      ['contains', 'kit/kit.c', 'kit/kit.c::LIMIT', 3],
      ['contains', 'kit/kit.c', 'kit/kit.c::word', 6],
      ['contains', 'kit/kit.c', 'kit/kit.c::size', 7],
      ['contains', 'kit/kit.c', 'kit/kit.c::compare', 8],
      // Edges of one line follow the IDs of their ends.
      ['contains', 'kit/kit.c::Switch@9:8', 'kit/kit.c::Switch::OFF', 9],
      ['contains', 'kit/kit.c::Switch@9:8', 'kit/kit.c::Switch::ON', 9],
      ['contains', 'kit/kit.c', 'kit/kit.c::Switch@9:8', 9],
      ['contains', 'kit/kit.c', 'kit/kit.c::Switch@9:0', 9],
      ['contains', 'kit/kit.c', 'kit/kit.c::Box', 11],
      ['contains', 'kit/kit.c::Box', 'kit/kit.c::Box::size', 12],
      ['contains', 'kit/kit.c::Box', 'kit/kit.c::Box::cells', 13],
      ['contains', 'kit/kit.c::Box', 'kit/kit.c::Box::inner', 14],
      ['contains', 'kit/kit.c', 'kit/kit.c::cell', 17],
      ['contains', 'kit/kit.c', 'kit/kit.c::Cell', 17],
      ['contains', 'kit/kit.c::Cell', 'kit/kit.c::Cell::whole', 17],
      ['contains', 'kit/kit.c', 'kit/kit.c::count', 19],
      ['contains', 'kit/kit.c', 'kit/kit.c::sizes', 20],
      ['contains', 'kit/kit.c', 'kit/kit.c::names', 21],
      ['contains', 'kit/kit.c', 'kit/kit.c::first', 22],
      ['contains', 'kit/kit.c', 'kit/kit.c::picked', 23],
      ['contains', 'kit/kit.c', 'kit/kit.c::grow', 25],
      ['contains', 'kit/kit.c', 'kit/kit.c::shrink', 26],
      ['contains', 'kit/kit.c', 'kit/kit.c::chosen', 30],
      ['contains', 'kit/kit.c', 'kit/kit.c::turbo@33:0', 33],
      ['contains', 'kit/kit.c', 'kit/kit.c::turbo@35:0', 35],
      ['contains', 'kit/kit.c', 'kit/kit.c::turbo@37:0', 37],
    ],
    references: [
      // A call of a macro looks like any other. Includes state no reference.
      ['calls', 'kit/kit.c::shrink', 'pick', '27:17'],
      ['calls', 'kit/kit.c::shrink', 'order', '28:8'],
      ['calls', 'kit/kit.c::shrink', 'SQUARE', '28:19'],
      ['calls', 'kit/kit.c::turbo@33:0', 'grow', '33:25'],
    ],
  });
});
