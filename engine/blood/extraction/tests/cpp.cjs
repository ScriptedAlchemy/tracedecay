const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, parsesOf, readsInPlace } = require('../support.cjs');

const seen = nodes => nodes.map(node => [node.name, node.visibility]);

test('test_cpp_file_node_is_root', async () => {
  const file = await extract('test.cpp', `
int main() {
    return 0;
}
`);
  assert.deepEqual(file.names('file'), ['test.cpp']);
});

test('test_cpp_function_definition', async () => {
  const file = await extract('math.cpp', `
int add(int a, int b) {
    return a + b;
}
`);
  assert.deepEqual(file.all('function').map(node => [node.name, node.signature]), [['add', 'int add(int a, int b)']]);
});

test('function try blocks retain calls and the callable signature', async () => {
  const file = await extract('try.cpp', `void f() try {} catch (...) { g(); }
struct A { A() try { go(); } catch (...) { stop(); } };
`);
  const fn = file.node('f', 'function');
  const ctor = file.node('A', 'constructor');
  assert.deepEqual([fn.signature, file.calls(fn)], ['void f()', ['g']]);
  assert.deepEqual([ctor.signature, file.calls(ctor)], ['A()', ['go', 'stop']]);
});

test('record definitions retain the objects they declare in the enclosing scope', async () => {
  const file = await extract('records.cpp', `class C {} c;
struct S { void method(); } s;
union U {} u;
enum E {} e;
struct { int x; } data;
`);
  file.assertNames({ class: ['C'], struct: ['S'], union: ['U'], enum: ['E'], static: ['c', 's', 'u', 'e', 'data'] });
  assert.deepEqual(file.members('S'), ['method']);
  const objects = new Set(file.names('static'));
  assert.deepEqual(file.members('records.cpp').filter(name => objects.has(name)), ['c', 's', 'u', 'e', 'data']);
  assert.equal(file.node('data', 'static').signature, 'struct { int x; } data');
});

test('variable templates take their names from their declarators', async () => {
  const file = await extract('templates.cpp', `template<class T> T value;
template<class T> T *initialized = nullptr;
`);
  assert.deepEqual(file.all('template').map(node => [node.name, node.signature]), [
    ['value', 'template<class T> T value'],
    ['initialized', 'template<class T> T *initialized = nullptr'],
  ]);
});

test('conversion operators retain their destination type and body calls', async () => {
  const file = await extract('operators.cpp', `struct Box {
    operator int() const { return get(); }
    operator const char*() const;
    virtual operator bool() const = 0;
};
`);
  const conversion = file.node('operator int', 'method');
  assert.equal(conversion.signature, 'operator int() const');
  assert.deepEqual(file.calls(conversion), ['get']);
  assert.deepEqual(file.names('method'), ['operator int', 'operator const char*']);
  assert.deepEqual(file.names('abstract_method'), ['operator bool']);
});

test('scoped attributes take their name from the attribute name field', async () => {
  const file = await extract('attrs.cpp', '[[gnu::hot]] void run() {}');
  assert.equal(file.node('hot', 'annotation_usage').signature, '[[gnu::hot]]');
  assert.deepEqual(file.pairs('annotates'), [['hot', 'run']]);
  assert.deepEqual(file.refs('annotates'), ['hot']);
});

test('test_cpp_class_with_methods_and_fields', async () => {
  const file = await extract('dog.cpp', `
class Dog {
public:
    int age;
    void bark() {
        // woof
    }
private:
    int secret;
};
`);
  assert.deepEqual(file.names('class'), ['Dog']);
  assert.deepEqual(seen(file.all('method')), [['bark', 'public']]);
  assert.deepEqual(seen(file.all('field')), [['age', 'public'], ['secret', 'private']]);
});

test('test_cpp_constructor_and_destructor', async () => {
  const file = await extract('foo.cpp', `
class Foo {
public:
    Foo() {}
    Foo(int x) {}
    ~Foo() {}
};
`);
  assert.deepEqual(file.names('constructor'), ['Foo', 'Foo']);
  // A destructor is a method with a name of its own.
  assert.deepEqual(file.names('method').filter(name => name.startsWith('~')), ['~Foo']);
});

test('test_cpp_namespace', async () => {
  const file = await extract('lib.cpp', `
namespace mylib {
    void helper() {}
    int value = 42;
}
`);
  assert.deepEqual(file.names('namespace'), ['mylib']);
  assert.deepEqual(file.pairs('contains'), [['lib.cpp', 'mylib'], ['mylib', 'helper'], ['mylib', 'value']]);
  assert.deepEqual(file.names('function'), ['helper']);
});

test('test_cpp_template', async () => {
  const file = await extract('tmpl.cpp', `
template <typename T>
T maximum(T a, T b) {
    return (a > b) ? a : b;
}
`);
  assert.deepEqual(file.names('template'), ['maximum']);
});

test('test_cpp_virtual_methods', async () => {
  const file = await extract('shape.cpp', `
class Shape {
public:
    virtual void draw() {}
    virtual double area() = 0;
};
`);
  assert.deepEqual(file.names('method'), ['draw']);
  assert.deepEqual(file.names('abstract_method'), ['area']);
});

test('test_cpp_access_specifiers', async () => {
  const file = await extract('widget.cpp', `
class Widget {
    int default_priv;
public:
    int pub_field;
protected:
    int prot_field;
private:
    int priv_field;
};
`);
  assert.deepEqual(seen(file.all('field')), [
    ['default_priv', 'private'], ['pub_field', 'public'], ['prot_field', 'pub_super'], ['priv_field', 'private'],
  ]);
});

test('test_cpp_inheritance', async () => {
  const file = await extract('animals.cpp', `
class Animal {
public:
    void eat() {}
};

class Dog : public Animal {
public:
    void bark() {}
};
`);
  assert.equal(file.all('class').length, 2);
  assert.ok(file.refs('extends').includes('Animal'));
});

test('test_cpp_struct_default_public', async () => {
  const file = await extract('point.cpp', `
struct Point {
    int x;
    int y;
    void print() {}
};
`);
  assert.deepEqual(file.names('struct'), ['Point']);
  assert.deepEqual(seen(file.all('field')), [['x', 'public'], ['y', 'public']]);
});

test('test_cpp_enum', async () => {
  const file = await extract('color.cpp', `
enum Color {
    RED,
    GREEN,
    BLUE
};
`);
  assert.deepEqual(file.names('enum'), ['Color']);
  assert.deepEqual(file.names('enum_variant'), ['RED', 'GREEN', 'BLUE']);
});

test('test_cpp_union', async () => {
  const file = await extract('data.cpp', `
union Data {
    int i;
    float f;
    char c;
};
`);
  assert.deepEqual(file.names('union'), ['Data']);
});

test('test_cpp_typedef', async () => {
  const file = await extract('types.hpp', `
typedef unsigned long ulong;
`);
  assert.deepEqual(file.names('typedef'), ['ulong']);
});

test('test_cpp_preprocessor_and_include', async () => {
  const file = await extract('main.cpp', `
#define MAX_SIZE 1024
#include <iostream>
#include "myheader.h"
`);
  assert.deepEqual(file.names('preprocessor_def'), ['MAX_SIZE']);
  assert.equal(file.all('include').length, 2);
});

test('test_cpp_using_declaration', async () => {
  const file = await extract('main.cpp', `
using namespace std;
`);
  assert.equal(file.all('use').length, 1);
});

test('test_cpp_call_site_tracking', async () => {
  const file = await extract('main.cpp', `
int helper(int x) {
    return x * 2;
}

int main() {
    int result = helper(5);
    return 0;
}
`);
  assert.ok(file.calls().includes('helper'));
});

test('test_cpp_contains_edges', async () => {
  const file = await extract('test.cpp', `
void foo() {}
void bar() {}
`);
  assert.deepEqual(file.pairs('contains'), [['test.cpp', 'foo'], ['test.cpp', 'bar']]);
});

test('test_cpp_contains_edges_class_to_members', async () => {
  const file = await extract('rect.cpp', `
class Rect {
public:
    int width;
    int height;
    int area() { return width * height; }
};
`);
  assert.ok(file.node('Rect', 'class'));
  assert.deepEqual(file.members('Rect'), ['width', 'height', 'area']);
});

test('test_cpp_static_function_private', async () => {
  const file = await extract('utils.cpp', `
static int helper(int x) {
    return x * 2;
}
`);
  assert.deepEqual(seen(file.all('function')), [['helper', 'private']]);
});

test('test_cpp_non_static_function_pub', async () => {
  const file = await extract('api.cpp', `
int public_func() {
    return 42;
}
`);
  assert.deepEqual(seen(file.all('function')), [['public_func', 'public']]);
});

test('test_cpp_template_class', async () => {
  const file = await extract('container.hpp', `
template <typename T>
class Container {
public:
    T value;
    T get() { return value; }
};
`);
  assert.deepEqual(file.names('template'), ['Container']);
});

test('test_cpp_enum_class', async () => {
  const file = await extract('direction.cpp', `
enum class Direction {
    Up,
    Down,
    Left,
    Right
};
`);
  assert.deepEqual(file.names('enum'), ['Direction']);
  assert.equal(file.all('enum_variant').length, 4);
});

test('test_cpp_multiple_inheritance', async () => {
  const file = await extract('multi.cpp', `
class A {};
class B {};
class C : public A, public B {};
`);
  assert.deepEqual(file.refs('extends'), ['A', 'B']);
});

test('test_cpp_attributes_on_function_and_class', async () => {
  const file = await extract('attr.cpp', `
[[nodiscard]]
int getValue() { return 42; }

[[deprecated("use newFunc")]]
void oldFunc() {}

class [[nodiscard]] Result {
};
`);
  const attributes = ['nodiscard', 'deprecated', 'nodiscard'];
  assert.deepEqual(file.names('annotation_usage'), attributes);
  assert.deepEqual(file.pairs('annotates'), [
    ['nodiscard', 'getValue'], ['deprecated', 'oldFunc'], ['nodiscard', 'Result'],
  ]);
  assert.deepEqual(file.refs('annotates'), attributes);
});

test('test_cpp_function_pointer_typedef', async () => {
  const file = await extract('types.hpp', `
typedef int (*compare_fn)(const void *, const void *);
`);
  assert.deepEqual(file.names('typedef'), ['compare_fn']);
});

test('pure_specifiers_require_a_direct_zero_token', async () => {
  const file = await extract('methods.cpp', `struct A {
        virtual void f() noexcept(1 == 0);
        virtual void g() = 0;
        virtual void h() /* = 0 */;
        virtual void i() = /* pure */ 0;
        virtual void j() = 00;
        virtual void k() = 0UL;
    };`);
  assert.deepEqual(['f', 'g', 'h', 'i', 'j', 'k'].map(name => file.node(name).kind),
    ['method', 'abstract_method', 'method', 'abstract_method', 'method', 'method']);
});

test('test_fixture_cpp', async () => {
  const file = await fixture('sample.cpp');
  assert.ok(file.node('geom', 'namespace'));
  assert.ok(file.node('Vec2', 'struct'));
  for (const name of ['Shape', 'Circle', 'Rectangle']) assert.ok(file.node(name, 'class'));
  assert.ok(file.node('DEFAULT_CAPACITY', 'preprocessor_def'));
  file.assertNames({
    template: ['FixedBuffer'],
    method: [
      'length', '~Shape', 'name', 'area', 'perimeter', 'center', 'radius', '~Rectangle', 'area', 'perimeter', 'push', 'size',
    ],
    abstract_method: ['area', 'perimeter'],
    enum: ['Color'],
    union: ['Number'],
    typedef: ['EntityId'],
    include: ['iostream', 'string', 'vector', 'memory'],
  });
  assert.equal(file.node('internal_helper', 'function').visibility, 'private');
  assert.deepEqual(file.refs('extends'), ['Shape', 'Shape']);
  assert.deepEqual(file.calls(), [
    'std::sqrt', 'data_.reserve', 'data_.size', 'data_.push_back', 'data_.size', 'shape.name', 'shape.area',
    'shape.perimeter', 'print_shape', 'print_shape', 'buffer.push', 'buffer.push', 'internal_helper',
  ]);
});

const { complete, partial } = parsesOf('example.cc');

test('namespace_and_exception_wrappers_preserve_call_owners', async () => {
  const file = await complete(`LIB_BEGIN_NAMESPACE
#ifdef FEATURE
LIB_API const std::category& get() noexcept { return readCategory(); }
void run() {
  LIB_TRY { load(); }
  LIB_CATCH(...) { recover(); }
  after();
}
#endif
LIB_END_NAMESPACE
`.replaceAll('\n', '\r\n'));
  assert.deepEqual(file.starts(), [[2, 'get'], [3, 'run']]);
  assert.deepEqual(file.callsWithin('get'), ['readCategory 2:53']);
  assert.deepEqual(file.callsWithin('run'), ['load 4:12', 'recover 5:19', 'after 6:2']);
  const adjacent = await complete(
    'LIB_BEGIN_NAMESPACE\nLIB_API const std::category& get() noexcept { return readCategory(); }\nLIB_END_NAMESPACE\n');
  assert.deepEqual(adjacent.callsWithin('get'), ['readCategory 1:53']);
});

test('specialization_preserves_following_test_and_its_call', async () => {
  const file = await complete(`LIB_BEGIN_NAMESPACE
template <> struct box<int> { void print() { write(); } };
LIB_END_NAMESPACE

CASE(suite, example) { verify(); }
`);
  assert.deepEqual(file.starts(), [[1, 'box<int>'], [1, 'print'], [4, 'CASE']]);
  assert.deepEqual(file.callsWithin('print'), ['write 1:45']);
  assert.deepEqual(file.callsWithin('CASE'), ['verify 4:23']);
});

test('closing_namespace_marker_leaves_static_function_at_its_own_location', async () => {
  const file = await complete(
    'LIB_BEGIN_NAMESPACE\nvoid wrapped() { work(); }\nLIB_END_NAMESPACE\nstatic void local() { step(); }\n');
  assert.deepEqual(file.starts().filter(([line]) => line === 3), [[3, 'local']]);
  assert.deepEqual(file.callsWithin('local'), ['step 3:22']);
  assert.equal(file.node('local').visibility, 'private');
});

test('later_damage_keeps_the_correct_function_range_and_diagnostic', async () => {
  const { file, site } = await partial(
    'LIB_BEGIN_NAMESPACE\nvoid wrapped() { work(); }\nLIB_END_NAMESPACE\nstatic void local() { step(); }\nint broken( {\n');
  assert.ok(site.endsWith(' at 5:1'), site);
  assert.deepEqual(file.starts().filter(([line]) => line === 3), [[3, 'local']]);
  assert.deepEqual(file.callsWithin('local'), ['step 3:22']);
});

test('conditional_header_checks_preserve_branch_declarations', async () => {
  const included = await complete('#if V > 1 && LIB_HAS_INCLUDE(<version>)\n#  include <version>\n#endif\nint a;\n');
  assert.deepEqual(included.starts(), [[1, 'version'], [3, 'a']]);
  const branches = await complete('#if __has_include(<sys/a-b.h>)\nint b;\n#elif __has_include( <2d> )\nint c;\n#endif\n');
  assert.deepEqual(branches.starts(), [[1, 'b'], [3, 'c']]);
});

test('dependent_using_preserves_class_extent', async () => {
  const file = await complete(`template <typename Alloc, size_t N>
class sized : public Alloc {
 public:
  using typename Alloc::value_type;
  value_type* get() { return load(); }
};
`);
  assert.deepEqual(file.all('template').map(node => [node.name, node.startLine, node.endLine]), [['sized', 0, 5]]);
  assert.deepEqual(file.starts().filter(([line]) => line === 0 || line === 4), [[0, 'sized'], [4, 'get']]);
  assert.deepEqual(file.callsWithin('get'), ['load 4:29']);
  const box = await complete('template <class Base> struct box : Base {\n  using typename Base::value_type;\n};\n');
  assert.deepEqual(box.starts().filter(([line]) => line === 0), [[0, 'box']]);
});

test('test_macros_with_keyword_arguments_keep_their_bodies', async () => {
  const file = await complete(
    'TEST(suite, enum) { EXPECT_EQ(format("{}", value), "0"); }\r\nTEST(suite, class) { check(); }\r\n');
  assert.deepEqual(file.starts(), [[0, 'TEST'], [1, 'TEST']]);
  assert.deepEqual(file.callsWithin('TEST'), ['EXPECT_EQ 0:20', 'format 0:30', 'check 1:21']);
});

test('keyword repair reaches preprocessor branches without promoting local statements', async () => {
  for (const branch of ['#elif A', '#elifdef A', '#else']) {
    const file = await complete(`#if B\n${branch}\nTEST(suite, enum) { check(); }\n#endif\n`);
    assert.deepEqual(file.callsWithin('TEST'), ['check 2:20']);
  }
  const local = await complete('void f() { TEST(suite, enum) { check(); } }\n');
  assert.deepEqual(local.starts(), [[0, 'f']]);
});

test('deleted_templates_are_discoverable', async () => {
  const file = await complete(`namespace adl {
template <typename, typename Out> void write(Out, foo) = delete;
template <typename... T> void make(const T&...) = delete;
}
`);
  assert.deepEqual(file.starts(), [[0, 'adl'], [1, 'write'], [2, 'make']]);
});

test('negated_template_constraint_keeps_operator', async () => {
  const file = await complete(`struct v {
  template <typename T, LIB_ENABLE_IF(!is_integer<T>::value)>
  auto operator()(T) -> bool { return accept(); }
};
`);
  assert.deepEqual(file.all('template').map(node => [node.name, node.startLine, node.endLine]), [['operator()', 1, 2]]);
  assert.deepEqual(file.callsWithin('operator()'), ['accept 2:38']);
});

test('diagnostic_pragma_preserves_following_test', async () => {
  const file = await complete(
    '#if USE_BITINT\nLIB_PRAGMA_CLANG(diagnostic ignored "-Wbit-int-extension")\n\nTEST(suite, bitint) { check(); }\n#endif\n');
  assert.deepEqual(file.callsWithin('TEST'), ['check 3:22']);
});

test('unsupported_cpp_expressions_are_reported', async () => {
  for (const source of [
    '#if UNRELATED(<oops>)\nint x;\n#endif\n',
    '#if INCOMPLETE(\nint x;\n#endif\n',
    'ordinary(suite, enum) { run(); }\n',
    'template <typename T, wrong(!x)> void f(T);\n',
    'SOMETHING(diagnostic ignored "-Wx")\nint f() { return 1; }\n',
    '#if F(a < b)\nint x = ;\n#endif\n',
    'lib_pragma(diagnostic ignored "-Wx")\nint f() { return 1; }\n',
    'int a; LIB_PRAGMA(diagnostic ignored "-Wx")\nint b;\n',
    'TEST(suite, enum)\nint b;\n',
    'int* p = delete;\n',
    'void f() = -;\n',
    'void f() = !;\n',
    'void f() = *;\n',
    'void f() = delete, g();\n',
    'void f() delete;\n',
    'void f() = ;\n',
    'int g(int a, F(!b)) {}\n',
    'void f() { TEST(suite, enum) { run(); } }\nint g( ;\n',
  ]) await partial(source);
});

test('unmatched_wrappers_are_reported', async () => {
  for (const source of [
    'LIB_BEGIN_NAMESPACE\nvoid test() {}\nOTHER_END_NAMESPACE\n',
    'void f() { LIB_TRY { work(); } OTHER_CATCH(...) {} }',
    'void f() { LIB_TRY { work(); } LIB_CATCH(int) {} }',
    'lib_BEGIN_NAMESPACE\nvoid test() {}\nlib_END_NAMESPACE\n',
    'LIB_BEGIN_NAMESPACE\nvoid test() {}\nLIB_END_NAMESPACE\nreal_function() {}',
    'LIB_API get() { broken( ; }',
    '/*\nLIB_BEGIN_NAMESPACE\n*/\nauto text = R"(\nLIB_END_NAMESPACE\n)";\nint bad = ;',
  ]) await partial(source);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.cpp', 'int tiny() { return 1; }\n', line =>
    ['function', 'region.cpp::tiny', 'tiny', 'public', `${line}:0-${line}:24`, 'int tiny()']));

test('a partial parse names the first of several errors', async () => {
  const { file, site } = await partial('int f(void) { return ) 1; }\nint g(void) { return ) 2; }\n');
  assert.equal(site, 'Error at 1:22');
  assert.deepEqual(file.starts(), [[0, 'f'], [1, 'g']]);
});

// The rest of the file is one error then, and only whole definitions in it survive.
test('a conditional that never closes keeps its complete definitions', async () => {
  const { file, site } = await partial(
    '#ifdef FAST\nint fast() { return run(); }\nint odd(int a b) { return 1; }\nint broken( {\n' +
    'int later() { return stop(); }\nint half() {\n');
  assert.equal(site, 'Error at 1:1');
  assert.deepEqual(file.starts(), [[1, 'fast'], [4, 'later']]);
  assert.deepEqual([...file.callsWithin('fast'), ...file.callsWithin('later')], ['run 1:20', 'stop 4:21']);
});

// `unsupported_cpp_expressions_are_reported` has such lines too, but with a flag that the grammar reads differently.
test('only a pragma macro alone on its line becomes a pragma', async () => {
  const around = line => `#if USE_BITINT\n${line}\n\nTEST(suite, bitint) { check(); }\n#endif\n`;
  const warning = '(diagnostic ignored "-Wbit-int-extension")';
  await complete(around(`LIB_PRAGMA_CLANG${warning}`));
  assert.equal((await partial(around(`LIB_NOTICE_CLANG${warning}`))).site, 'Error at 2:1');
  assert.equal((await partial(around(`int a; LIB_PRAGMA_CLANG${warning}`))).site, 'Error at 2:8');
});

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.cpp', `#include <vector>
#define LIMIT 8
using namespace std;
using Word = unsigned long;
typedef struct { int raw; } Alias;

namespace kit {

enum class Side { Left, Right = 2 };
union Cell { int whole; };
int depth = 1;

[[nodiscard]] static int probe(int *at) { return *at; }

class Base {
	int hidden;
public:
	Base(int size) : hidden(size) { fill(size); }
	virtual ~Base() {}
	virtual int area() const = 0;
	int operator+(int by) { return hidden + by; }
protected:
	int kept[4], more;
#ifdef WIDE
public:
	int wide;
#else
	int narrow;
private:
	int spare;
#endif
	template <typename U> struct Slot { U held; };
	Base();
	void after();
	virtual void stop() = 00;
};

struct [[deprecated("old")]] Box final : public Base, private std::string {
	using Base::Base;
	int size = 0;
	[[nodiscard]] int area() const override { return this->scale(size); }
	template <typename T> T cast() { return T(size); }
	struct Inner { int deep; };
};

template <typename T>
class Holder : Base {
	T value;
public:
	T get() { return value; }
};

template <typename T> T largest(T a, T b) { return pick(a, b); }
template <typename T> T unseen(T a);

}

int Box::outside() { return kit::probe(0); }
int kit::Box::further() { return 0; }
extern int shared;
static int *cursor;
struct Later;
struct Named { int first; } named;
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.cpp', 'kit/kit.cpp', 'public', '0:0-62:0', null],
      ['include', 'kit/kit.cpp::vector', 'vector', 'public', '0:0-1:0', '#include <vector>'],
      ['preprocessor_def', 'kit/kit.cpp::LIMIT', 'LIMIT', 'public', '1:0-2:0', '#define LIMIT 8'],
      ['use', 'kit/kit.cpp::std', 'std', 'public', '2:0-2:20', 'using namespace std'],
      // `using Word = ...` has no row.
      ['typedef', 'kit/kit.cpp::Alias', 'Alias', 'public', '4:0-4:34', 'typedef struct { int raw; } Alias'],
      ['struct', 'kit/kit.cpp::Alias', 'Alias', 'public', '4:8-4:27', 'struct'],
      ['field', 'kit/kit.cpp::Alias::raw', 'raw', 'public', '4:17-4:25', 'int raw'],
      ['namespace', 'kit/kit.cpp::kit', 'kit', 'public', '6:0-55:1', 'namespace kit'],
      ['enum', 'kit/kit.cpp::kit::Side', 'Side', 'public', '8:0-8:35', 'enum class Side'],
      ['enum_variant', 'kit/kit.cpp::kit::Side::Left', 'Left', 'public', '8:18-8:22', 'Left'],
      ['enum_variant', 'kit/kit.cpp::kit::Side::Right', 'Right', 'public', '8:24-8:33', 'Right = 2'],
      // Members of a union have no rows here, unlike in C.
      ['union', 'kit/kit.cpp::kit::Cell', 'Cell', 'public', '9:0-9:25', 'union Cell'],
      ['static', 'kit/kit.cpp::kit::depth', 'depth', 'public', '10:0-10:14', 'int depth = 1'],
      ['function', 'kit/kit.cpp::kit::probe', 'probe', 'private', '12:0-12:55', '[[nodiscard]] static int probe(int *at)'],
      // An attribute lies beside what it marks, and is always private.
      ['annotation_usage', 'kit/kit.cpp::kit::@nodiscard', 'nodiscard', 'private', '12:2-12:11', '[[nodiscard]]'],
      ['class', 'kit/kit.cpp::kit::Base', 'Base', 'public', '14:0-35:1', 'class Base'],
      // A class starts out private, and each label holds until the next one.
      ['field', 'kit/kit.cpp::kit::Base::hidden', 'hidden', 'private', '15:1-15:12', 'int hidden'],
      ['constructor', 'kit/kit.cpp::kit::Base::Base', 'Base', 'public', '17:1-17:46', 'Base(int size) : hidden(size)'],
      ['method', 'kit/kit.cpp::kit::Base::~Base', '~Base', 'public', '18:1-18:19', 'virtual ~Base()'],
      ['abstract_method', 'kit/kit.cpp::kit::Base::area', 'area', 'public', '19:1-19:30', 'virtual int area() const = 0'],
      ['method', 'kit/kit.cpp::kit::Base::operator+', 'operator+', 'public', '20:1-20:46', 'int operator+(int by)'],
      // One declaration is one row, with its first name.
      ['field', 'kit/kit.cpp::kit::Base::kept', 'kept', 'pub_super', '22:1-22:19', 'int kept[4], more'],
      ['field', 'kit/kit.cpp::kit::Base::wide', 'wide', 'public', '25:1-25:10', 'int wide'],
      // `#else` and `#endif` return to the access before the conditional.
      ['field', 'kit/kit.cpp::kit::Base::narrow', 'narrow', 'pub_super', '27:1-27:12', 'int narrow'],
      ['field', 'kit/kit.cpp::kit::Base::spare', 'spare', 'private', '29:1-29:11', 'int spare'],
      // A member template is a record of its own. After it, the access of the class holds again.
      ['template', 'kit/kit.cpp::kit::Base::Slot', 'Slot', 'public', '31:1-31:47', 'template <typename U> struct Slot'],
      ['field', 'kit/kit.cpp::kit::Base::Slot::held', 'held', 'public', '31:37-31:44', 'U held'],
      ['constructor', 'kit/kit.cpp::kit::Base::Base', 'Base', 'pub_super', '32:1-32:8', 'Base()'],
      ['method', 'kit/kit.cpp::kit::Base::after', 'after', 'pub_super', '33:1-33:14', 'void after()'],
      ['method', 'kit/kit.cpp::kit::Base::stop', 'stop', 'pub_super', '34:1-34:26', 'virtual void stop() = 00'],
      ['struct', 'kit/kit.cpp::kit::Box', 'Box', 'public', '37:0-43:1', 'struct [[deprecated("old")]] Box final : public Base, private std::string'],
      ['annotation_usage', 'kit/kit.cpp::kit::@deprecated', 'deprecated', 'private', '37:9-37:26', '[[deprecated("old")]]'],
      ['use', 'kit/kit.cpp::kit::Box::Base::Base', 'Base::Base', 'public', '38:1-38:18', 'using Base::Base'],
      ['field', 'kit/kit.cpp::kit::Box::size', 'size', 'public', '39:1-39:14', 'int size = 0'],
      ['method', 'kit/kit.cpp::kit::Box::area', 'area', 'public', '40:1-40:70', '[[nodiscard]] int area() const override'],
      ['annotation_usage', 'kit/kit.cpp::kit::Box::@nodiscard', 'nodiscard', 'private', '40:3-40:12', '[[nodiscard]]'],
      ['template', 'kit/kit.cpp::kit::Box::cast', 'cast', 'public', '41:1-41:51', 'template <typename T> T cast()'],
      // A record inside another one is a field, named by the first field in it.
      ['field', 'kit/kit.cpp::kit::Box::deep', 'deep', 'public', '42:1-42:28', 'struct Inner { int deep; }'],
      // The template stands for its class. The base of it is not recorded.
      ['template', 'kit/kit.cpp::kit::Holder', 'Holder', 'public', '45:0-50:2', 'template <typename T>\nclass Holder : Base'],
      ['field', 'kit/kit.cpp::kit::Holder::value', 'value', 'private', '47:1-47:9', 'T value'],
      ['method', 'kit/kit.cpp::kit::Holder::get', 'get', 'public', '49:1-49:26', 'T get()'],
      ['template', 'kit/kit.cpp::kit::largest', 'largest', 'public', '52:0-52:64', 'template <typename T> T largest(T a, T b)'],
      ['template', 'kit/kit.cpp::kit::unseen', 'unseen', 'public', '53:0-53:36', 'template <typename T> T unseen(T a)'],
      // A definition outside its class keeps the last name after one `::`, and no name after two.
      ['function', 'kit/kit.cpp::outside', 'outside', 'public', '57:0-57:44', 'int Box::outside()'],
      ['function', 'kit/kit.cpp::<anonymous>', '<anonymous>', 'public', '58:0-58:37', 'int kit::Box::further()'],
      ['static', 'kit/kit.cpp::shared', 'shared', 'public', '59:0-59:18', 'extern int shared'],
      ['static', 'kit/kit.cpp::cursor', 'cursor', 'private', '60:0-60:19', 'static int *cursor'],
      // `struct Later;` declares nothing. The variable and its type both have rows.
      ['static', 'kit/kit.cpp::named', 'named', 'public', '62:0-62:34', 'struct Named { int first; } named'],
      ['struct', 'kit/kit.cpp::Named', 'Named', 'public', '62:0-62:27', 'struct Named'],
      ['field', 'kit/kit.cpp::Named::first', 'first', 'public', '62:15-62:25', 'int first'],
    ],
    edges: [
      ['contains', 'kit/kit.cpp', 'kit/kit.cpp::vector', 0],
      ['contains', 'kit/kit.cpp', 'kit/kit.cpp::LIMIT', 1],
      ['contains', 'kit/kit.cpp', 'kit/kit.cpp::std', 2],
      // Edges of one line follow the IDs of their ends.
      ['contains', 'kit/kit.cpp', 'kit/kit.cpp::Alias@4:8', 4],
      ['contains', 'kit/kit.cpp', 'kit/kit.cpp::Alias@4:0', 4],
      ['contains', 'kit/kit.cpp::Alias@4:8', 'kit/kit.cpp::Alias::raw', 4],
      ['contains', 'kit/kit.cpp', 'kit/kit.cpp::kit', 6],
      ['contains', 'kit/kit.cpp::kit::Side', 'kit/kit.cpp::kit::Side::Right', 8],
      ['contains', 'kit/kit.cpp::kit::Side', 'kit/kit.cpp::kit::Side::Left', 8],
      ['contains', 'kit/kit.cpp::kit', 'kit/kit.cpp::kit::Side', 8],
      ['contains', 'kit/kit.cpp::kit', 'kit/kit.cpp::kit::Cell', 9],
      ['contains', 'kit/kit.cpp::kit', 'kit/kit.cpp::kit::depth', 10],
      ['annotates', 'kit/kit.cpp::kit::@nodiscard', 'kit/kit.cpp::kit::probe', 12],
      ['contains', 'kit/kit.cpp::kit', 'kit/kit.cpp::kit::probe', 12],
      ['contains', 'kit/kit.cpp::kit', 'kit/kit.cpp::kit::Base', 14],
      ['contains', 'kit/kit.cpp::kit::Base', 'kit/kit.cpp::kit::Base::hidden', 15],
      ['contains', 'kit/kit.cpp::kit::Base', 'kit/kit.cpp::kit::Base::Base@17:1', 17],
      ['contains', 'kit/kit.cpp::kit::Base', 'kit/kit.cpp::kit::Base::~Base', 18],
      ['contains', 'kit/kit.cpp::kit::Base', 'kit/kit.cpp::kit::Base::area', 19],
      ['contains', 'kit/kit.cpp::kit::Base', 'kit/kit.cpp::kit::Base::operator+', 20],
      ['contains', 'kit/kit.cpp::kit::Base', 'kit/kit.cpp::kit::Base::kept', 22],
      ['contains', 'kit/kit.cpp::kit::Base', 'kit/kit.cpp::kit::Base::wide', 25],
      ['contains', 'kit/kit.cpp::kit::Base', 'kit/kit.cpp::kit::Base::narrow', 27],
      ['contains', 'kit/kit.cpp::kit::Base', 'kit/kit.cpp::kit::Base::spare', 29],
      ['contains', 'kit/kit.cpp::kit::Base', 'kit/kit.cpp::kit::Base::Slot', 31],
      ['contains', 'kit/kit.cpp::kit::Base::Slot', 'kit/kit.cpp::kit::Base::Slot::held', 31],
      ['contains', 'kit/kit.cpp::kit::Base', 'kit/kit.cpp::kit::Base::Base@32:1', 32],
      ['contains', 'kit/kit.cpp::kit::Base', 'kit/kit.cpp::kit::Base::after', 33],
      ['contains', 'kit/kit.cpp::kit::Base', 'kit/kit.cpp::kit::Base::stop', 34],
      ['annotates', 'kit/kit.cpp::kit::@deprecated', 'kit/kit.cpp::kit::Box', 37],
      ['contains', 'kit/kit.cpp::kit', 'kit/kit.cpp::kit::Box', 37],
      ['contains', 'kit/kit.cpp::kit::Box', 'kit/kit.cpp::kit::Box::Base::Base', 38],
      ['contains', 'kit/kit.cpp::kit::Box', 'kit/kit.cpp::kit::Box::size', 39],
      ['annotates', 'kit/kit.cpp::kit::Box::@nodiscard', 'kit/kit.cpp::kit::Box::area', 40],
      ['contains', 'kit/kit.cpp::kit::Box', 'kit/kit.cpp::kit::Box::area', 40],
      ['contains', 'kit/kit.cpp::kit::Box', 'kit/kit.cpp::kit::Box::cast', 41],
      ['contains', 'kit/kit.cpp::kit::Box', 'kit/kit.cpp::kit::Box::deep', 42],
      ['contains', 'kit/kit.cpp::kit', 'kit/kit.cpp::kit::Holder', 45],
      ['contains', 'kit/kit.cpp::kit::Holder', 'kit/kit.cpp::kit::Holder::value', 47],
      ['contains', 'kit/kit.cpp::kit::Holder', 'kit/kit.cpp::kit::Holder::get', 49],
      ['contains', 'kit/kit.cpp::kit', 'kit/kit.cpp::kit::largest', 52],
      ['contains', 'kit/kit.cpp::kit', 'kit/kit.cpp::kit::unseen', 53],
      ['contains', 'kit/kit.cpp', 'kit/kit.cpp::outside', 57],
      ['contains', 'kit/kit.cpp', 'kit/kit.cpp::<anonymous>', 58],
      ['contains', 'kit/kit.cpp', 'kit/kit.cpp::shared', 59],
      ['contains', 'kit/kit.cpp', 'kit/kit.cpp::cursor', 60],
      ['contains', 'kit/kit.cpp', 'kit/kit.cpp::named', 62],
      ['contains', 'kit/kit.cpp', 'kit/kit.cpp::Named', 62],
      ['contains', 'kit/kit.cpp::Named', 'kit/kit.cpp::Named::first', 62],
    ],
    references: [
      ['annotates', 'kit/kit.cpp::kit::@nodiscard', 'nodiscard', '12:2'],
      ['calls', 'kit/kit.cpp::kit::Base::Base@17:1', 'fill', '17:33'],
      ['annotates', 'kit/kit.cpp::kit::@deprecated', 'deprecated', '37:9'],
      ['extends', 'kit/kit.cpp::kit::Box', 'Base', '37:48'],
      ['extends', 'kit/kit.cpp::kit::Box', 'std::string', '37:62'],
      ['annotates', 'kit/kit.cpp::kit::Box::@nodiscard', 'nodiscard', '40:3'],
      ['calls', 'kit/kit.cpp::kit::Box::area', 'this->scale', '40:50'],
      // A conversion looks like a call.
      ['calls', 'kit/kit.cpp::kit::Box::cast', 'T', '41:41'],
      ['calls', 'kit/kit.cpp::kit::largest', 'pick', '52:51'],
      ['calls', 'kit/kit.cpp::outside', 'kit::probe', '57:28'],
    ],
  });
});
