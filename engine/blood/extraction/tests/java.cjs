const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, readsInPlace } = require('../support.cjs');

test('java_records_call_argument_counts_and_declared_parameter_lists', async () => {
  const file = await extract('Validate.java', `
class Validate {
    Validate(int a, int b) {}
    static void notNull(Object obj, String msg) {}
    static String format(String pattern, Object... args) { return pattern; }
    void run() {
        notNull(this, /* why */ "m");
        format("x");
        Validate.notNull(null, String.valueOf(1));
    }
}
`);
  const arities = file.arities.map(({ node, parameters, variadic }) => [file.owner(node).name, parameters, variadic]);
  assert.deepEqual(arities.sort(), [
    ['Validate', 2, false], ['format', 2, true], ['notNull', 2, false], ['run', 0, false],
  ]);
  const calls = file.references.filter(row => row.kind === 'calls').map(row => [row.name, row.arguments]);
  assert.deepEqual(calls, [['notNull', 2], ['format', 1], ['Validate.notNull', 2], ['String.valueOf', 1]]);
});

test('test_java_empty_javadoc_no_panic', async () => {
  const file = await extract('PanicReproduction.java', `
public class PanicReproduction {
    /**/
    public enum Problem {
        VALUE
    }
}
`);
  assert.deepEqual(file.names('enum'), ['Problem']);
});

test('test_java_extract_package', async () => {
  const file = await extract('src/Main.java', `package com.example.app;

public class Main {
    public static void main(String[] args) {}
}
`);
  assert.deepEqual(file.names('package'), ['com.example.app']);
});

test('test_java_extract_class', async () => {
  const file = await extract('Calculator.java', `package com.example;

/**
 * A simple calculator.
 */
public class Calculator {
    public int add(int a, int b) {
        return a + b;
    }
}
`);
  assert.deepEqual(file.names('class'), ['Calculator']);
  assert.equal(file.node('Calculator', 'class').visibility, 'public');
});

test('test_java_extract_methods', async () => {
  const file = await extract('Foo.java', `
public class Foo {
    public void doSomething() {}
    private int compute(int x) { return x * 2; }
    protected String getName() { return "foo"; }
}
`);
  assert.deepEqual(file.all('method').map(method => [method.name, method.visibility]), [
    ['doSomething', 'public'], ['compute', 'private'],
    // Java has no crate, and `protected` maps to it.
    ['getName', 'pub_crate'],
  ]);
});

test('java_visibility_and_abstractness_follow_modifier_tokens', async () => {
  const file = await extract('Hidden.java', `
@Flag("public") class Hidden {}
abstract class Example {
    @Flag("public") protected native void run();
    @Flag(" abstract ") native void load();
    @Flag("private") public abstract void read();
}
`);
  assert.equal(file.node('Hidden', 'class').visibility, 'private');
  assert.deepEqual(file.all('method').map(node => [node.name, node.visibility]), [
    ['run', 'pub_crate'], ['load', 'private'],
  ]);
  assert.deepEqual(file.all('abstract_method').map(node => [node.name, node.visibility]), [
    ['read', 'public'],
  ]);
});

test('test_java_extract_constructor', async () => {
  const file = await extract('Person.java', `
public class Person {
    private String name;
    public Person(String name) {
        this.name = name;
    }
}
`);
  assert.deepEqual(file.names('constructor'), ['Person']);
});

test('test_java_extract_interface', async () => {
  const file = await extract('Drawable.java', `
public interface Drawable {
    void draw();
    double area();
}
`);
  assert.deepEqual(file.names('interface'), ['Drawable']);
  assert.equal(file.all('method', 'abstract_method').length, 2);
});

test('test_java_extract_enum', async () => {
  const file = await extract('Color.java', `
public enum Color {
    RED,
    GREEN,
    BLUE
}
`);
  assert.equal(file.all('enum').length, 1);
  assert.equal(file.all('enum_variant').length, 3);
});

test('test_java_extract_fields', async () => {
  const file = await extract('Config.java', `
public class Config {
    public static final int MAX_SIZE = 1024;
    private String name;
    protected int port;
}
`);
  assert.equal(file.all('field').length, 3);
  assert.equal(file.node('MAX_SIZE', 'field').visibility, 'public');
});

test('test_java_extract_imports', async () => {
  const file = await extract('Foo.java', `
import java.util.List;
import java.util.Map;
import static java.lang.Math.PI;

public class Foo {}
`);
  assert.equal(file.all('use').length, 3);
});

test('test_java_extract_extends_implements', async () => {
  const file = await extract('Worker.java', `
interface Runnable { void run(); }
class Base {}
class Worker extends Base implements Runnable {
    public void run() {}
}
`);
  assert.deepEqual(file.refs('extends'), ['Base']);
  assert.deepEqual(file.refs('implements'), ['Runnable']);
});

const ANNOTATED = `
public class Foo {
    @Deprecated
    @SuppressWarnings("unchecked")
    public void oldMethod() {}
}
`;

test('test_java_extract_marker_and_regular_annotations', async () => {
  const file = await extract('Foo.java', ANNOTATED);
  assert.deepEqual(file.names('annotation_usage'), ['Deprecated', 'SuppressWarnings']);
  assert.deepEqual(file.pairs('annotates'), [['Deprecated', 'oldMethod'], ['SuppressWarnings', 'oldMethod']]);
});

test('java_extractor_emits_marker_and_regular_annotation_usages', async () => {
  const file = await extract('Foo.java', ANNOTATED);
  // The grammar has a kind for annotations without arguments and one for the others.
  const uses = file.all('annotation_usage');
  assert.deepEqual(uses.map(use => [use.name, use.signature, use.startLine, use.startColumn, use.attrsLine]), [
    ['Deprecated', '@Deprecated', 2, 4, 2],
    ['SuppressWarnings', '@SuppressWarnings("unchecked")', 3, 4, 3],
  ]);
  const references = file.references.filter(row => row.kind === 'annotates');
  assert.deepEqual(references.map(row => [file.owner(row.source).name, row.name, row.line, row.column]), [
    ['Deprecated', 'Deprecated', 2, 4],
    ['SuppressWarnings', 'SuppressWarnings', 3, 4],
  ]);
});

test('test_java_extract_inner_class', async () => {
  const file = await extract('Outer.java', `
public class Outer {
    public class Inner {
        public void innerMethod() {}
    }
}
`);
  assert.deepEqual(file.names('inner_class'), ['Inner']);
});

test('test_java_extract_static_init_block', async () => {
  const file = await extract('Registry.java', `
public class Registry {
    private static Map<String, Object> cache;
    static {
        cache = new HashMap<>();
    }
}
`);
  assert.equal(file.all('init_block').length, 1);
});

test('test_java_extract_abstract_method', async () => {
  const file = await extract('Shape.java', `
public abstract class Shape {
    public abstract double area();
    public void describe() { System.out.println("shape"); }
}
`);
  assert.deepEqual(file.names('abstract_method'), ['area']);
});

test('test_java_extract_generics', async () => {
  const file = await extract('Box.java', `
public class Box<T> {
    private T value;
    public T getValue() { return value; }
}
`);
  assert.deepEqual(file.names('generic_param'), ['T']);
});

test('test_java_extract_call_sites', async () => {
  const file = await extract('App.java', `
public class App {
    public void run() {
        System.out.println("hello");
        helper();
        new ArrayList<>();
    }
    private void helper() {}
}
`);
  assert.deepEqual(file.calls(), ['System.out.println', 'helper', 'new ArrayList<>']);
});

test('test_java_extract_annotation_type', async () => {
  const file = await extract('MyAnnotation.java', `
public @interface MyAnnotation {
    String value();
}
`);
  assert.deepEqual(file.names('annotation'), ['MyAnnotation']);
});

test('test_java_file_node_is_root', async () => {
  const file = await extract('src/Main.java', 'public class Main {}');
  assert.deepEqual(file.names('file'), ['src/Main.java']);
});

test('test_java_contains_edges', async () => {
  const file = await extract('Foo.java', `
public class Foo {
    private int x;
    public void bar() {}
}
`);
  assert.deepEqual(file.pairs('contains'), [['Foo.java', 'Foo'], ['Foo', 'x'], ['Foo', 'bar']]);
});

test('test_java_qualified_names', async () => {
  const file = await extract('src/App.java', `
package com.example;

public class App {
    public void run() {}
}
`);
  assert.deepEqual(file.all('method').map(method => method.qualifiedName), ['src/App.java::App::run']);
});

test('java_declaration_line_is_past_its_annotations', async () => {
  const file = await extract('app/Circle.java', `package app;

@Deprecated
class Circle {
@Deprecated
private double r;

@Override
public double area() {
return r;
}

@SuppressWarnings("unused")
@Override
double perimeter() {
return r;
}

public String name() {
return "c";
}
}
`);
  assert.deepEqual(file.all('class', 'field', 'method').map(node => [node.name, node.startLine, node.attrsLine]), [
    ['Circle', 3, 2], ['r', 5, 4], ['area', 8, 7], ['perimeter', 14, 12], ['name', 18, 18],
  ]);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.java', 'public class Tiny {}\n', line =>
    ['class', 'region.java::Tiny', 'Tiny', 'public', `${line}:0-${line}:20`, 'public class Tiny']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('Box.java', `package com.example.kit;

import java.util.List;
import java.io.*;
import static java.lang.Math.max;
import static java.lang.System.*;
import Plain;

/** Holds a side. */
@Deprecated
public class Box<T extends Side> extends Base<T> implements Opener, Comparable<Box> {
    private static final int LIMIT = 8, FLOOR = load();
    @Deprecated
    protected List<Side> sides;
    static { sides = List.of(); }

    @Inject
    public Box(Side first, int... rest) {
        super(first);
        check(first);
    }

    @Override
    @java.lang.SafeVarargs
    public T open(String name, List<Lid> lids) {
        Runnable task = new Runnable() { public void run() { hidden(); } };
        return this.grow(max(LIMIT, FLOOR), /* by */ new Lid(name));
    }

    public T open(String name) { return make().open(name, List.<Lid>of()); }

    protected abstract void shut();

    enum Lid {
        FLAT,
        @Deprecated ROUND(1);
        void turn() { spin(); }
    }

    class Hinge {}
}

interface Opener {
    Object open(String name);
    default void close() { shut(); }
    class Key { native void turn(); }
}

@interface Sealed {
    String value();
}
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'Box.java', 'Box.java', 'public', '0:0-50:0', null],
      ['package', 'Box.java::com.example.kit', 'com.example.kit', 'public', '0:0-0:24', 'package com.example.kit;'],
      ['use', 'Box.java::java.util.List', 'java.util.List', 'private', '2:0-2:22', 'import java.util.List;'],
      // The star is part of the name.
      ['use', 'Box.java::java.io.*', 'java.io.*', 'private', '3:0-3:17', 'import java.io.*;'],
      [
        'use', 'Box.java::java.lang.Math.max', 'java.lang.Math.max', 'private', '4:0-4:33',
        'import static java.lang.Math.max;',
      ],
      [
        'use', 'Box.java::java.lang.System.*', 'java.lang.System.*', 'private', '5:0-5:33',
        'import static java.lang.System.*;',
      ],
      ['use', 'Box.java::Plain', 'Plain', 'private', '6:0-6:13', 'import Plain;'],
      // A declaration starts below its annotations. Its ID and signature start above them.
      [
        'class', 'Box.java::Box', 'Box', 'public', '10:0-40:1',
        '@Deprecated\npublic class Box<T extends Side> extends Base<T> implements Opener, Comparable<Box>',
        { attrsLine: 9 },
      ],
      // A type parameter is no member of its class, although the class contains it.
      ['generic_param', 'Box.java::T', 'T', 'private', '10:17-10:31', 'T extends Side'],
      [
        'field', 'Box.java::Box::LIMIT', 'LIMIT', 'private', '11:4-11:55',
        'private static final int LIMIT = 8, FLOOR = load();',
      ],
      // Each declarator has the text of the whole declaration.
      [
        'field', 'Box.java::Box::FLOOR', 'FLOOR', 'private', '11:4-11:55',
        'private static final int LIMIT = 8, FLOOR = load();',
      ],
      // `protected` has the visibility of a crate.
      [
        'field', 'Box.java::Box::sides', 'sides', 'pub_crate', '13:4-13:31',
        '@Deprecated\n    protected List<Side> sides;', { attrsLine: 12 },
      ],
      // The line keeps two blocks apart. What a block calls has no rows.
      ['init_block', 'Box.java::Box::<static_init>:14', '<static_init>:14', 'private', '14:4-14:33', 'static { ... }'],
      // Only the annotations of methods are nodes, not those of types, fields and constructors.
      [
        'constructor', 'Box.java::Box::Box', 'Box', 'public', '17:4-20:5',
        '@Inject\n    public Box(Side first, int... rest)', { attrsLine: 16 },
      ],
      ['annotation_usage', 'Box.java::Box::@Override', 'Override', 'private', '22:4-22:13', '@Override'],
      [
        'annotation_usage', 'Box.java::Box::@java.lang.SafeVarargs', 'java.lang.SafeVarargs', 'private', '23:4-23:26',
        '@java.lang.SafeVarargs',
      ],
      [
        'method', 'Box.java::Box::open', 'open', 'public', '24:4-27:5',
        '@Override\n    @java.lang.SafeVarargs\n    public T open(String name, List<Lid> lids)', { attrsLine: 22 },
      ],
      ['method', 'Box.java::Box::open', 'open', 'public', '29:4-29:76', 'public T open(String name)'],
      ['abstract_method', 'Box.java::Box::shut', 'shut', 'pub_crate', '31:4-31:35', 'protected abstract void shut()'],
      // Of an enum only its variants have rows, not its methods.
      ['enum', 'Box.java::Box::Lid', 'Lid', 'private', '33:4-37:5', 'enum Lid'],
      ['enum_variant', 'Box.java::Box::Lid::FLAT', 'FLAT', 'public', '34:8-34:12', 'FLAT'],
      ['enum_variant', 'Box.java::Box::Lid::ROUND', 'ROUND', 'public', '35:20-35:28', '@Deprecated ROUND(1)'],
      ['inner_class', 'Box.java::Box::Hinge', 'Hinge', 'private', '39:4-39:18', 'class Hinge'],
      // Members of an interface are public in Java, but only a modifier counts here.
      ['interface', 'Box.java::Opener', 'Opener', 'private', '42:0-46:1', 'interface Opener'],
      ['abstract_method', 'Box.java::Opener::open', 'open', 'private', '43:4-43:29', 'Object open(String name)'],
      ['method', 'Box.java::Opener::close', 'close', 'private', '44:4-44:36', 'default void close()'],
      ['inner_class', 'Box.java::Opener::Key', 'Key', 'private', '45:4-45:37', 'class Key'],
      // Below an interface every method without a body is abstract, also a native one.
      ['abstract_method', 'Box.java::Opener::Key::turn', 'turn', 'private', '45:16-45:35', 'native void turn()'],
      // The elements of an annotation type have no rows.
      ['annotation', 'Box.java::Sealed', 'Sealed', 'private', '48:0-50:1', '@interface Sealed'],
    ],
    edges: [
      ['contains', 'Box.java', 'Box.java::com.example.kit', 0],
      ['contains', 'Box.java', 'Box.java::java.util.List', 2],
      ['contains', 'Box.java', 'Box.java::java.io.*', 3],
      ['contains', 'Box.java', 'Box.java::java.lang.Math.max', 4],
      ['contains', 'Box.java', 'Box.java::java.lang.System.*', 5],
      ['contains', 'Box.java', 'Box.java::Plain', 6],
      ['contains', 'Box.java::Box', 'Box.java::T', 10],
      ['contains', 'Box.java', 'Box.java::Box', 10],
      ['contains', 'Box.java::Box', 'Box.java::Box::LIMIT', 11],
      ['contains', 'Box.java::Box', 'Box.java::Box::FLOOR', 11],
      ['contains', 'Box.java::Box', 'Box.java::Box::sides', 13],
      ['contains', 'Box.java::Box', 'Box.java::Box::<static_init>:14', 14],
      ['contains', 'Box.java::Box', 'Box.java::Box::Box', 17],
      ['annotates', 'Box.java::Box::@Override', 'Box.java::Box::open@24:4', 22],
      ['annotates', 'Box.java::Box::@java.lang.SafeVarargs', 'Box.java::Box::open@24:4', 23],
      ['contains', 'Box.java::Box', 'Box.java::Box::open@24:4', 24],
      ['contains', 'Box.java::Box', 'Box.java::Box::open@29:4', 29],
      ['contains', 'Box.java::Box', 'Box.java::Box::shut', 31],
      ['contains', 'Box.java::Box', 'Box.java::Box::Lid', 33],
      ['contains', 'Box.java::Box::Lid', 'Box.java::Box::Lid::FLAT', 34],
      ['contains', 'Box.java::Box::Lid', 'Box.java::Box::Lid::ROUND', 35],
      ['contains', 'Box.java::Box', 'Box.java::Box::Hinge', 39],
      ['contains', 'Box.java', 'Box.java::Opener', 42],
      ['contains', 'Box.java::Opener', 'Box.java::Opener::open', 43],
      ['contains', 'Box.java::Opener', 'Box.java::Opener::close', 44],
      ['contains', 'Box.java::Opener::Key', 'Box.java::Opener::Key::turn', 45],
      ['contains', 'Box.java::Opener', 'Box.java::Opener::Key', 45],
      ['contains', 'Box.java', 'Box.java::Sealed', 48],
    ],
    references: [
      ['uses', 'Box.java::java.util.List', 'java.util.List', '2:0'],
      ['uses', 'Box.java::java.io.*', 'java.io.*', '3:0'],
      ['uses', 'Box.java::java.lang.Math.max', 'java.lang.Math.max', '4:0'],
      ['uses', 'Box.java::java.lang.System.*', 'java.lang.System.*', '5:0'],
      ['uses', 'Box.java::Plain', 'Plain', '6:0'],
      ['extends', 'Box.java::Box', 'Base<T>', '10:41'],
      ['implements', 'Box.java::Box', 'Opener', '10:60'],
      ['implements', 'Box.java::Box', 'Comparable<Box>', '10:68'],
      // Only headers of callables name types. `String` and other built-in types are left out.
      ['uses', 'Box.java::Box::Box', 'Side', '17:15'],
      ['calls', 'Box.java::Box::Box', 'check', '19:8', 1],
      ['annotates', 'Box.java::Box::@Override', 'Override', '22:4'],
      ['annotates', 'Box.java::Box::@java.lang.SafeVarargs', 'java.lang.SafeVarargs', '23:4'],
      ['uses', 'Box.java::Box::open@24:4', 'T', '24:11'],
      ['uses', 'Box.java::Box::open@24:4', 'List', '24:31'],
      ['uses', 'Box.java::Box::open@24:4', 'Lid', '24:36'],
      // What an anonymous class calls belongs to nobody. A creation has no argument count.
      ['calls', 'Box.java::Box::open@24:4', 'new Runnable', '25:24'],
      ['calls', 'Box.java::Box::open@24:4', 'this.grow', '26:15', 2],
      ['calls', 'Box.java::Box::open@24:4', 'max', '26:25', 2],
      ['calls', 'Box.java::Box::open@24:4', 'new Lid', '26:53'],
      ['uses', 'Box.java::Box::open@29:4', 'T', '29:11'],
      ['calls', 'Box.java::Box::open@29:4', 'make', '29:40', 0],
      // A receiver keeps its own call.
      ['calls', 'Box.java::Box::open@29:4', 'make().open', '29:40', 2],
      ['calls', 'Box.java::Box::open@29:4', 'List.of', '29:58', 0],
      ['calls', 'Box.java::Opener::close', 'shut', '44:27', 0],
    ],
    imports: [
      // An import of the default package has no module, so it makes no row.
      ['java.util', 'List', 'List', 'type', '26-48', '2:0'],
      ['java.io', '*', null, 'type', '49-66', '3:0', { glob: true }],
      ['java.lang.Math', 'max', 'max', 'value', '67-100', '4:0'],
      ['java.lang.System', '*', null, 'value', '101-134', '5:0', { glob: true }],
    ],
    arities: [
      ['Box.java::Box::shut', { parameters: 0, variadic: false }],
      ['Box.java::Opener::Key::turn', { parameters: 0, variadic: false }],
      ['Box.java::Opener::open', { parameters: 1, variadic: false }],
      ['Box.java::Box::Box', { parameters: 2, variadic: true }],
      ['Box.java::Box::open@29:4', { parameters: 1, variadic: false }],
      ['Box.java::Box::open@24:4', { parameters: 2, variadic: false }],
      ['Box.java::Opener::close', { parameters: 0, variadic: false }],
    ],
  });
});

test('a call with a damaged argument list has no argument count', async () => {
  const file = await extract('App.java', `class App {
    void run() { whole(1, 2); damaged(1, , 2); }
}
`);
  assert.deepEqual(file.references.map(row => [row.name, row.arguments]), [['whole', 2], ['damaged', null]]);
  assert.equal(file.lost, 'retained parse incomplete: [SyntaxErrors]; first Error at 2:40');
});
