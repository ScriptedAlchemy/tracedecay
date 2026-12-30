// A Go type implements an interface by the method set it carries, matched on
// qualified signatures, wherever in the project the two are declared
// (fixtures/go-satisfaction).
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Graph, files, fixture, increment, publish } = require('./support/graph.cjs');

const ADDER = 'calc/adder.go::Adder';
const SHAPE = 'shapes/shape.go::Shape';

/** Every implementor of `target`, sorted. */
function implementors(graph, target) {
  // A renamed type must fail rather than have no implementor.
  graph.symbol(target);
  return graph.edges('implements').filter(row => row.to.qualifiedName === target).map(row => row.from.qualifiedName).sort();
}

/** Publish `rows` as one change to the fixture. It equals a full build of the same files. */
async function change(t, rows) {
  const before = fixture('go-satisfaction');
  const after = [...before.filter(file => !(file.path in rows)), ...files(rows)];
  return new Graph(await increment(t, before, after));
}

test('a type implements an interface by qualified signatures', async t => {
  const graph = await publish(t, fixture('go-satisfaction'));
  // `Add(int64, int64)` does not satisfy `Add(int, int)`.
  assert.deepEqual(implementors(graph, ADDER), ['calc/simple.go::Simple']);
  // `g.Rect` and `geom.Rect` are one type.
  assert.deepEqual(implementors(graph, SHAPE), ['shapes/box.go::Box']);
  // An unexported method of another package satisfies nothing.
  assert.deepEqual(implementors(graph, 'priv/priv.go::sealed'), ['priv/priv.go::Ok']);
  // `io.Reader` is outside the project and `Box` is generic, so neither has an
  // implementor that can be decided.
  assert.deepEqual(implementors(graph, 'io/reader.go::Rows'), []);
  assert.deepEqual(implementors(graph, 'gen/gen.go::Box'), []);
});

test('an increment decides satisfaction again', async t => {
  const added = await change(t, {
    'calc/wrong.go': 'package calc\n\ntype Wrong struct{}\n\nfunc (Wrong) Add(a, b int) int {\n\treturn a + b\n}\n',
  });
  assert.deepEqual(implementors(added, ADDER), ['calc/simple.go::Simple', 'calc/wrong.go::Wrong']);
  assert.deepEqual(implementors(added, 'io/reader.go::Rows'), []);

  const removed = await change(t, { 'calc/simple.go': 'package calc\n\ntype Simple struct{}\n' });
  assert.deepEqual(implementors(removed, ADDER), []);
  assert.deepEqual(implementors(removed, SHAPE), ['shapes/box.go::Box']);

  const unrelated = await change(t, { 'notes/note.ts': 'export const note = 1;\n' });
  const before = await publish(t, fixture('go-satisfaction'));
  assert.deepEqual(unrelated.edges('implements'), before.edges('implements'));
  for (const target of ['io/reader.go::Rows', 'gen/gen.go::Box']) assert.deepEqual(implementors(unrelated, target), []);
});

test('embedded fields and aliases promote methods', async t => {
  const graph = await change(t, {
    'calc/wrapped.go': `package calc

type Wrapped struct {
	Simple
}

type PtrWrapped struct {
	*Simple
}

type Deep struct {
	Wrapped
}

type Same = Simple

type Failer interface {
	Error() string
}

type Failure struct {
	error
}
`,
    'shapes/framed.go': `package shapes

import "example.com/sat/calc"

type Framed struct {
	calc.Simple
}
`,
  });
  assert.deepEqual(implementors(graph, ADDER), ['calc/simple.go::Simple', 'calc/wrapped.go::Deep', 'calc/wrapped.go::PtrWrapped',
    'calc/wrapped.go::Same', 'calc/wrapped.go::Wrapped', 'shapes/framed.go::Framed']);
  // An embedded `error` promotes `Error() string`.
  assert.ok(implementors(graph, 'calc/wrapped.go::Failer').includes('calc/wrapped.go::Failure'));
});

test('an embedded external type lends no method', async t => {
  const graph = await change(t, {
    'buf/buf.go': `package buf

import "bytes"

type Writer interface {
	Write(p []byte) (int, error)
}

type Tagged interface {
	Write(p []byte) (int, error)
	tag()
}

type Buf struct {
	bytes.Buffer
}

type Outer struct {
	Buf
}

func (Outer) tag() {}
`,
  });
  for (const target of ['buf/buf.go::Writer', 'buf/buf.go::Tagged']) assert.deepEqual(implementors(graph, target), [], target);
  assert.deepEqual(implementors(graph, SHAPE), ['shapes/box.go::Box']);
});

test('promotion follows selector depth and ambiguity', async t => {
  const graph = await change(t, {
    'calc/depth.go': `package calc

type Left struct {
	*Right
	Simple
}

type Right struct {
	*Left
}

type Shadowed struct {
	Simple
}

func (Shadowed) Add(a, b int64) int { return int(a + b) }

type Twin struct{}

func (Twin) Add(x, y int) int { return x + y }

type Both struct {
	Simple
	Twin
}

type Picked struct {
	Both
	Simple
}

type ViaA struct {
	Simple
}

type ViaB struct {
	Simple
}

type Diamond struct {
	ViaA
	ViaB
}
`,
  });
  // The `Add` of Shadowed, Both and Diamond is hidden or ambiguous.
  assert.deepEqual(implementors(graph, ADDER).filter(name => name.startsWith('calc/depth.go')),
    ['Left', 'Picked', 'Right', 'Twin', 'ViaA', 'ViaB'].map(name => 'calc/depth.go::' + name));
});

test('a shared embedded interface ties only at equal depth', async t => {
  const graph = await change(t, {
    'calc/paths.go': `package calc

type LeftPath struct { Adder }
type RightPath struct { Adder }
type Tied struct { LeftPath; RightPath }
type Direct struct { Adder; LeftPath }
`,
  });
  assert.deepEqual(implementors(graph, ADDER).filter(name => name.startsWith('calc/paths.go')),
    ['Direct', 'LeftPath', 'RightPath'].map(name => 'calc/paths.go::' + name));
});

test('an empty interface lists no implementor', async t => {
  const graph = await change(t, { 'calc/any.go': 'package calc\n\ntype Any interface{}\n' });
  assert.deepEqual(implementors(graph, 'calc/any.go::Any'), []);
});

test('an external test package shares a directory but no unexported method', async t => {
  const graph = await change(t, {
    'priv/priv_ext_test.go': 'package priv_test\n\ntype Fake struct{}\n\nfunc (Fake) mark() {}\n',
  });
  assert.deepEqual(implementors(graph, 'priv/priv.go::sealed'), ['priv/priv.go::Ok']);
});

test('a field hides or ties a promoted method of its name', async t => {
  const graph = await change(t, {
    'calc/fielded.go': `package calc

type Fielded struct {
	Simple
	Add int
}

type Inner struct {
	Add int
}

type FieldTie struct {
	Inner
	Simple
}

type Add struct{}

type ByEmbed struct {
	Simple
	Add
}

type Kept struct {
	Simple
	name string
}
`,
  });
  assert.deepEqual(implementors(graph, ADDER).filter(name => name.startsWith('calc/fielded.go')), ['calc/fielded.go::Kept']);
});

test('an external embedding makes promotions at its depth uncertain', async t => {
  const graph = await change(t, {
    'shapes/mixed.go': `package shapes

import (
	"bytes"

	"example.com/sat/geom"
)

type Mixed struct {
	bytes.Buffer
	Box
}

type Owned struct {
	bytes.Buffer
}

func (Owned) Bounds() geom.Rect { return geom.Rect{} }

func (Owned) Name() string { return "owned" }
`,
  });
  // `bytes.Buffer` may tie the methods of `Box`. Declared ones are above both.
  assert.deepEqual(implementors(graph, SHAPE), ['shapes/box.go::Box', 'shapes/mixed.go::Owned']);
});

test('a generic type decides only signatures without its own parameters', async t => {
  const graph = await change(t, {
    'gen/gen.go': `package gen

type U int

type Namer interface {
	Name() string
}

type Getter interface {
	Get() U
}

type Box[T any] struct{ v T }

func (b *Box[T]) Name() string { return "box" }

type Cell[T any] struct{}

func (c Cell[U]) Get() U {
	var v U
	return v
}

type Labeler interface {
	Label() string
}

func (c Cell[string]) Label() string {
	var v string
	return v
}
`,
  });
  assert.ok(implementors(graph, 'gen/gen.go::Namer').includes('gen/gen.go::Box'));
  // `U` and `string` are the names of a type parameter there.
  assert.ok(!implementors(graph, 'gen/gen.go::Getter').includes('gen/gen.go::Cell'));
  assert.ok(!implementors(graph, 'gen/gen.go::Labeler').includes('gen/gen.go::Cell'));

  const embedded = await change(t, {
    'cells/cells.go': `package cells

type T int

type Getter interface {
	Get() T
}

type Cell[T any] struct{}

func (Cell[T]) Get() T {
	var v T
	return v
}

type Strings struct {
	Cell[string]
}
`,
  });
  assert.ok(!implementors(embedded, 'cells/cells.go::Getter').includes('cells/cells.go::Strings'));
});
