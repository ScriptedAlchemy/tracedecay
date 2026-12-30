const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, padded, read } = require('../support.cjs');

test('test_go_extract_package', async () => {
  const file = await extract('main.go', `package main

import "fmt"

func main() {
    fmt.Println("hello")
}
`);
  assert.deepEqual(file.names('go_package'), ['main']);
});

test('test_go_extract_function', async () => {
  const file = await extract('math.go', `package main

// Add adds two numbers.
func Add(a, b int) int {
    return a + b
}

func helper() {}
`);
  assert.equal(file.all('function').length, 2);
  // An uppercase name is exported and a lowercase one is not.
  assert.equal(file.node('Add', 'function').visibility, 'public');
  assert.equal(file.node('helper', 'function').visibility, 'private');
});

test('test_go_extract_struct_with_fields', async () => {
  const file = await extract('model/point.go', `package model

// Point represents a 2D point.
type Point struct {
    X float64
    Y float64
    label string
}
`);
  assert.deepEqual(file.names('struct'), ['Point']);
  assert.equal(file.node('Point', 'struct').visibility, 'public');
  assert.equal(file.all('field').length, 3);
  assert.equal(file.node('X', 'field').visibility, 'public');
  assert.equal(file.node('label', 'field').visibility, 'private');
});

test('test_go_extract_struct_tags', async () => {
  const file = await extract('model/config.go', `package model

type Config struct {
    Name string \`json:"name" yaml:"name"\`
    Port int    \`json:"port"\`
}
`);
  assert.deepEqual(file.all('struct_tag').map(tag => [tag.name, tag.signature]), [
    ['Name:tag', '`json:"name" yaml:"name"`'],
    ['Port:tag', '`json:"port"`'],
  ]);
});

test('test_go_extract_interface', async () => {
  const file = await extract('io/reader.go', `package io

// Reader is the interface for reading.
type Reader interface {
    Read(p []byte) (n int, err error)
}
`);
  assert.deepEqual(file.names('interface_type'), ['Reader']);
  assert.equal(file.node('Reader', 'interface_type').visibility, 'public');
});

test('test_go_extract_method_with_receiver', async () => {
  const file = await extract('model/circle.go', `package model

type Circle struct {
    Radius float64
}

// Area calculates the area.
func (c *Circle) Area() float64 {
    return 3.14159 * c.Radius * c.Radius
}

func (c Circle) String() string {
    return "circle"
}
`);
  assert.equal(file.all('struct_method').length, 2);
  assert.deepEqual(file.pairs('receives'), [['Area', 'Circle'], ['String', 'Circle']]);
});

test('test_go_extract_imports', async () => {
  const file = await extract('main.go', `package main

import (
    "fmt"
    "os"
    "github.com/pkg/errors"
)
`);
  assert.equal(file.all('use').length, 3);
});

test('test_go_extract_const_and_var', async () => {
  const file = await extract('main.go', `package main

const MaxSize = 1024

var counter int
`);
  assert.deepEqual(file.names('const'), ['MaxSize']);
  assert.deepEqual(file.names('static'), ['counter']);
});

test('test_go_extract_call_sites', async () => {
  const file = await extract('main.go', `package main

import "fmt"

func greet(name string) {
    fmt.Println("Hello", name)
}

func main() {
    greet("world")
}
`);
  assert.deepEqual(file.calls(), ['fmt.Println', 'greet']);
});

test('test_go_extract_type_alias', async () => {
  const file = await extract('main.go', `package main

type StringSlice = []string
`);
  assert.deepEqual(file.names('type_alias'), ['StringSlice']);
});

test('test_go_extract_interface_embedding', async () => {
  const file = await extract('io/io.go', `package io

type Reader interface {
    Read(p []byte) (int, error)
}

type ReadWriter interface {
    Reader
    Write(p []byte) (int, error)
}
`);
  assert.ok([...file.edges, ...file.references].some(row => row.kind === 'extends'),
    'should detect interface embedding as Extends');
});

test('test_go_extract_generic_function', async () => {
  const file = await extract('main.go', `package main

func Map[T any, U any](s []T, f func(T) U) []U {
    r := make([]U, len(s))
    for i, v := range s {
        r[i] = f(v)
    }
    return r
}
`);
  assert.deepEqual(file.names('function'), ['Map']);
  assert.deepEqual(file.names('generic_param'), ['T', 'U']);
});

test('test_go_file_node_is_root', async () => {
  const file = await read('main.go', `package main

func main() {}
`);
  assert.deepEqual(file.names('file'), ['main.go']);
});

test('test_go_contains_edges', async () => {
  const file = await read('main.go', `package main

type Foo struct {
    Bar int
}

func (f Foo) Baz() {}
`);
  assert.deepEqual(file.pairs('contains'), [
    ['main.go', 'main'], ['main.go', 'Foo'], ['Foo', 'Bar'], ['main.go', 'Baz'],
  ]);
});

test('test_go_qualified_names', async () => {
  const file = await read('pkg/server/handler.go', `package server

func HandleRequest() {}
`);
  const functions = file.all('function');
  assert.equal(functions.length, 1);
  assert.ok(functions[0].qualifiedName.includes('HandleRequest'));
  assert.ok(functions[0].qualifiedName.includes('handler.go'));
});

test('test_go_calls_inside_func_literals_belong_to_the_enclosing_function', async () => {
  const file = await extract('main.go', `package main

func run(items []string) {
	go func() {
		work()
	}()
	each(items, func(s string) {
		handle(s)
	})
}
`);
  assert.deepEqual(file.calls(file.node('run')), ['work', 'each', 'handle']);
});

test('test_go_package_var_initializers_own_their_calls', async () => {
  const file = await extract('main.go', `package main

var registry = buildRegistry()

var (
	cache = newCache(8)
)

func run() {
	work()
}
`);
  assert.deepEqual(file.callsByOwner(), [
    ['static', 'registry', 2, ['buildRegistry']],
    ['static', 'cache', 5, ['newCache']],
    ['function', 'run', 8, ['work']],
  ]);
});

test('go_interface_method_specs_are_methods_the_interface_contains', async () => {
  const file = await extract('shapes/shapes.go', `package shapes

type Shape interface {
\t// Area is the enclosed area.
\tArea() float64
\tScale(factor float64) Shape
}

type Circle struct{ R float64 }

func (c Circle) Area() float64 { return c.R }
`);
  assert.deepEqual(file.all('abstract_method', 'struct_method')
    .map(node => [node.kind, node.qualifiedName, node.startLine, node.signature]), [
    ['abstract_method', 'shapes/shapes.go::Shape::Area', 4, 'Area() float64'],
    ['abstract_method', 'shapes/shapes.go::Shape::Scale', 5, 'Scale(factor float64) Shape'],
    ['struct_method', 'shapes/shapes.go::Area', 10, 'func (c Circle) Area() float64'],
  ]);
  const members = file.pairs('contains').filter(([owner]) => owner === 'Shape').map(([, member]) => member);
  assert.ok(members.includes('Area'));
  assert.ok(members.includes('Scale'));
});

/** The method-set rows of a file with the names of their nodes, in an order of their own. */
async function methodSets(source) {
  const file = await extract('pkg/file.go', source);
  const kinds = ['receiver', 'method', 'embeds', 'generic', 'empty', 'named', 'promotes', 'field'];
  const key = ([owner, row]) => [owner, kinds.indexOf(row.kind), JSON.stringify(row)];
  return file.methods.map(({ node, ...row }) => [file.owner(node).name, row]).sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    const i = x.findIndex((part, i) => part !== y[i]);
    return i < 0 ? 0 : x[i] < y[i] ? -1 : 1;
  });
}

const local = name => ({ local: name });

test('test_go_method_signature_strips_names_and_expands_grouped_params', async () => {
  assert.deepEqual(await methodSets(`package calc

type Simple struct{}

func (s *Simple) Add(a, b int) (sum int, err error) { return a + b, nil }
func (Simple) Log(format string, args ...any) {}
`), [
    ['Add', { kind: 'receiver', type: 'Simple', name: 'Add', params: [['int'], ['int']], results: [['int'], ['error']], generic: false }],
    ['Log', { kind: 'receiver', type: 'Simple', name: 'Log', params: [['string'], ['...', 'any']], results: [], generic: false }],
    ['Simple', { kind: 'named' }],
  ]);
});

test('test_go_method_signature_tokenizes_qualified_and_composite_types', async () => {
  const rows = await methodSets(`package shapes

import g "example.com/sat/geom"

type Box struct{}

func (Box) Map(m map[string]*g.Rect, f func(int) error) []Box { return nil }
`);
  const [, method] = rows.find(([name, row]) => name === 'Map' && row.kind === 'receiver');
  assert.deepEqual(method.params, [
    ['map', '[', 'string', ']', '*', { package: 'g', name: 'Rect' }],
    ['func', '(', 'int', ')', '(', 'error', ')'],
  ]);
  assert.deepEqual(method.results, [['[', ']', local('Box')]]);
});

test('test_go_generic_receiver_binds_its_type_name', async () => {
  const source = `package gen

type List[T any] struct{ items []T }

func (l *List[T]) Len() int { return len(l.items) }
`;
  const rows = await methodSets(source);
  assert.ok(rows.some(([name, row]) => name === 'Len' && row.kind === 'receiver' && row.type === 'List'));
  const file = await read('gen/list.go', source);
  assert.deepEqual(file.pairs('receives'), [['Len', 'List']]);
});

test('test_go_receiver_marks_methods_whose_signature_names_its_type_parameters', async () => {
  const rows = await methodSets(`package gen

type T int

type List[T any] struct{}

func (l *List[T]) Len() int { return 0 }
func (l List[U]) First() U { var v U; return v }
func (l List[U]) Each(f func(U) bool) {}
func (l List[U]) Base() T { return 0 }
func (l List[string]) Label() string { var v string; return v }
`);
  assert.deepEqual(rows.filter(([, row]) => row.kind === 'receiver').map(([name, row]) => [name, row.generic]), [
    ['Base', false], ['Each', true], ['First', true], ['Label', true], ['Len', false],
  ], "the receiver's own parameter names decide, not the type declaration's");
});

test('test_go_interface_rows_record_methods_embeddings_and_generics', async () => {
  assert.deepEqual(await methodSets(`package io

import "io"

type Rows interface {
    io.Reader
    Count() int
}

type Box[T any] interface {
    Get() T
}

type Any interface{}
`), [
    ['Any', { kind: 'empty' }],
    ['Box', { kind: 'generic' }],
    ['Rows', { kind: 'method', name: 'Count', params: [], results: [['int']] }],
    ['Rows', { kind: 'embeds', embedded: [{ package: 'io', name: 'Reader' }] }],
  ]);
});

test('test_go_embedded_fields_and_named_aliases_promote_methods', async () => {
  const promotes = (name, type) => [name, { kind: 'promotes', embedded: [type] }];
  const field = name => ['Wrapped', { kind: 'field', name }];
  assert.deepEqual(await methodSets(`package wrap

import "bytes"

type Base struct{}

type Ptr struct{}

type List[T any] struct{}

type Wrapped struct {
    Base
    *Ptr
    bytes.Buffer
    List[int]
    name string
}

type Same = Base

type Many = []Base
`), [
    ['Base', { kind: 'named' }],
    ['List', { kind: 'named' }],
    ['Many', { kind: 'named' }],
    ['Ptr', { kind: 'named' }],
    ['Same', { kind: 'named' }],
    promotes('Same', local('Base')),
    ['Wrapped', { kind: 'named' }],
    promotes('Wrapped', local('Base')),
    promotes('Wrapped', local('List')),
    promotes('Wrapped', local('Ptr')),
    promotes('Wrapped', { package: 'bytes', name: 'Buffer' }),
    field('Base'), field('Buffer'), field('List'), field('Ptr'), field('name'),
  ]);
});

test('a_variable_hides_the_package_of_its_name_to_the_end_of_its_block', async () => {
  const file = await read('b/b.go', `package b

import (
\t"ex.com/m/rows"
\tshort "ex.com/m/other"
)

func use(items []int) {
\trows, err := rows.Before()
\trows.Hidden(err)
\tif short := short.Kept(); short != nil {
\t\tshort.HiddenToo()
\t}
\tshort.After()
}

func param(short int) { short.Parameter(); rows.Free() }
`);
  assert.deepEqual(file.calls(), ['rows.Before', 'short.Kept', 'short.After', 'rows.Free']);
});

/** Function types nested in grouped parameters. Each level doubles the type inside it when it is spelled out. */
const nestedGroups = levels => 'func(a, b '.repeat(levels) + 'int' + ')'.repeat(levels);

test('nested_grouped_function_parameters_refuse_excessive_expansion', async () => {
  const file = await read('nested.go', `package p\ntype T interface { Accept(${nestedGroups(20)}) }\n`);
  assert.ok(file.errors.some(error => error.includes('Go type expansion')));
  assert.deepEqual(file.nodes, []);
  assert.deepEqual(file.methods, []);
});

test('type_switch_alias_only_hides_packages_in_its_cases', async () => {
  const file = await extract('types.go', `package p
import "fmt"
func F(v any) {
    switch fmt := v.(type) { case T: fmt.Println() }
    fmt.Println()
}
`);
  assert.deepEqual(file.references.filter(row => row.name === 'fmt.Println').map(row => row.line), [4]);
});

test('refused_type_expansion_discards_prior_graph_and_evidence', async () => {
  const source = parameters => `package demo
import "fmt"
type Record struct { Value int }
func before() { fmt.Println(1) }
type Writer interface { Write(${parameters}) }
`;
  for (const parameters of ['x, y int', `x ${nestedGroups(4)}`]) {
    const complete = await extract('example.go', source(parameters));
    for (const table of ['imports', 'methods', 'references', 'edges']) assert.notEqual(complete[table].length, 0, table);
  }
  const refused = await read('example.go', source(`x ${nestedGroups(20)}`));
  assert.deepEqual(refused.errors, ['Go type expansion exceeds the traversal budget']);
  assert.deepEqual(refused.everything(), { errors: refused.errors });
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'func tiny() int { return 1 }\n');
  const file = await extract('region.go', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.go', 'region.go', 'public', `0:0-${lines}:0`, null],
      ['function', 'region.go::tiny', 'tiny', 'private', `${lines}:0-${lines}:28`, 'func tiny() int'],
    ],
    edges: [['contains', 'region.go', 'region.go::tiny', lines]],
  });
  file.assertBorrowed();
});

// Every row that small files have.
test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.go', `package kit

import (
	"math/rand/v2"
	str "strings"
	. "math"
	_ "embed"
)

// Limit bounds a Box.
const Limit = 8

type (
	Side  int
	Pair = [2]Side
)

type Box[T any] struct {
	*Base
	Size int \`json:"size"\`
}

type Opener interface {
	str.Reader
	Open(name string) error
}

func (b *Box[T]) Grow(by, to int) T {
	fit := func(n int) int { return rand.N(n) }
	return str.Repeat(b, fit(by))
}
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.go', 'kit/kit.go', 'public', '0:0-30:0', null],
      ['go_package', 'kit/kit.go::kit', 'kit', 'public', '0:0-0:11', 'package kit'],
      ['use', 'kit/kit.go::math/rand/v2', 'math/rand/v2', 'private', '3:1-3:15', '"math/rand/v2"'],
      // An import with an alias keeps the opening quote in its name.
      ['use', 'kit/kit.go::str "strings', 'str "strings', 'private', '4:1-4:14', 'str "strings"'],
      ['use', 'kit/kit.go::. "math', '. "math', 'private', '5:1-5:9', '. "math"'],
      ['use', 'kit/kit.go::_ "embed', '_ "embed', 'private', '6:1-6:10', '_ "embed"'],
      ['const', 'kit/kit.go::Limit', 'Limit', 'public', '10:6-10:15', 'Limit = 8'],
      // Every type of a group has the span and the text of the group.
      ['type_alias', 'kit/kit.go::Side', 'Side', 'public', '12:0-15:1', 'type (\n\tSide  int\n\tPair = [2]Side\n)'],
      ['type_alias', 'kit/kit.go::Pair', 'Pair', 'public', '12:0-15:1', 'type (\n\tSide  int\n\tPair = [2]Side\n)'],
      ['struct', 'kit/kit.go::Box', 'Box', 'public', '17:0-20:1', 'type Box[T any] struct'],
      ['field', 'kit/kit.go::Box::<anonymous>', '<anonymous>', 'private', '18:1-18:6', '*Base'],
      ['field', 'kit/kit.go::Box::Size', 'Size', 'public', '19:1-19:23', 'Size int `json:"size"`'],
      ['struct_tag', 'kit/kit.go::Box::Size:tag', 'Size:tag', 'private', '19:10-19:23', '`json:"size"`'],
      ['interface_type', 'kit/kit.go::Opener', 'Opener', 'public', '22:0-25:1', 'type Opener interface'],
      ['abstract_method', 'kit/kit.go::Opener::Open', 'Open', 'public', '24:1-24:24', 'Open(name string) error'],
      ['struct_method', 'kit/kit.go::Grow', 'Grow', 'public', '27:0-30:1', 'func (b *Box[T]) Grow(by, to int) T'],
    ],
    edges: [
      ['contains', 'kit/kit.go', 'kit/kit.go::kit', 0],
      ['contains', 'kit/kit.go', 'kit/kit.go::math/rand/v2', 3],
      ['contains', 'kit/kit.go', 'kit/kit.go::str "strings', 4],
      ['contains', 'kit/kit.go', 'kit/kit.go::. "math', 5],
      ['contains', 'kit/kit.go', 'kit/kit.go::_ "embed', 6],
      ['contains', 'kit/kit.go', 'kit/kit.go::Limit', 10],
      ['contains', 'kit/kit.go', 'kit/kit.go::Side', 12],
      ['contains', 'kit/kit.go', 'kit/kit.go::Pair', 12],
      ['contains', 'kit/kit.go', 'kit/kit.go::Box', 17],
      ['contains', 'kit/kit.go::Box', 'kit/kit.go::Box::<anonymous>', 18],
      ['contains', 'kit/kit.go::Box::Size', 'kit/kit.go::Box::Size:tag', 19],
      ['contains', 'kit/kit.go::Box', 'kit/kit.go::Box::Size', 19],
      ['contains', 'kit/kit.go', 'kit/kit.go::Opener', 22],
      ['contains', 'kit/kit.go::Opener', 'kit/kit.go::Opener::Open', 24],
      ['contains', 'kit/kit.go', 'kit/kit.go::Grow', 27],
      ['receives', 'kit/kit.go::Grow', 'kit/kit.go::Box', 27],
    ],
    references: [
      ['uses', 'kit/kit.go::math/rand/v2', 'math/rand/v2', '3:1'],
      ['uses', 'kit/kit.go::str "strings', 'str "strings', '4:1'],
      ['uses', 'kit/kit.go::. "math', '. "math', '5:1'],
      ['uses', 'kit/kit.go::_ "embed', '_ "embed', '6:1'],
      ['receives', 'kit/kit.go::Grow', 'Box', '27:5'],
      ['calls', 'kit/kit.go::Grow', 'rand.N', '28:33'],
      ['calls', 'kit/kit.go::Grow', 'str.Repeat', '29:8'],
    ],
    imports: [
      ['math/rand/v2', '*', 'rand', 'value', '23-37', '3:1'],
      ['strings', '*', 'str', 'value', '39-52', '4:1'],
      ['math', '*', null, 'value', '54-62', '5:1', { glob: true }],
      ['embed', null, null, 'side_effect', '64-73', '6:1'],
    ],
    methods: [
      ['kit/kit.go::Opener', { kind: 'method', name: 'Open', params: [['string']], results: [['error']] }],
      ['kit/kit.go::Opener', { kind: 'embeds', embedded: [{ package: 'str', name: 'Reader' }] }],
      ['kit/kit.go::Box', { kind: 'named' }],
      ['kit/kit.go::Box', { kind: 'promotes', embedded: [local('Base')] }],
      ['kit/kit.go::Box', { kind: 'field', name: 'Base' }],
      ['kit/kit.go::Box', { kind: 'field', name: 'Size' }],
      ['kit/kit.go::Grow', {
        kind: 'receiver', type: 'Box', name: 'Grow', params: [['int'], ['int']], results: [[local('T')]], generic: true,
      }],
      ['kit/kit.go::Side', { kind: 'named' }],
      ['kit/kit.go::Pair', { kind: 'named' }],
    ],
  });
});

test('a manifest has its module and nothing else', async () => {
  // Manifests go through the Go grammar, so their parse always has errors.
  const lost = line => [`retained parse incomplete: [SyntaxErrors]; first Error at ${line}:1`];
  const file = await extract('kit/go.mod', '// The kit.\nmodule "example.com/kit" // v2\r\n\ngo 1.22\n');
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/go.mod', 'kit/go.mod', 'public', '0:0-3:0', null],
      ['module', 'kit/go.mod::example.com/kit', 'example.com/kit', 'public', '1:0-1:30', 'module "example.com/kit" // v2'],
    ],
    edges: [['contains', 'kit/go.mod', 'kit/go.mod::example.com/kit', 1]],
    lost: lost(2),
  });
  // Only a file named go.mod is a manifest.
  assert.deepEqual((await extract('kit/other.mod', 'module example.com/kit\n')).everything(), {
    nodes: [['file', 'kit/other.mod', 'kit/other.mod', 'public', '0:0-0:0', null]],
    lost: lost(1),
  });
});
