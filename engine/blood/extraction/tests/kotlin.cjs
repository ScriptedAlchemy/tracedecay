const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, read, readsInPlace } = require('../support.cjs');

const kotlin = source => extract('test.kt', source);

test('test_kt_file_node_is_root', async () => {
  const file = await kotlin('fun main() {}');
  assert.deepEqual(file.names('file'), ['test.kt']);
});

test('test_kt_package', async () => {
  const file = await kotlin('package com.example.app\n\nfun main() {}');
  assert.deepEqual(file.names('kotlin_package'), ['com.example.app']);
});

test('test_kt_import', async () => {
  const file = await kotlin('import kotlin.collections.List\nimport java.io.File');
  assert.deepEqual(file.names('use'), ['kotlin.collections.List', 'java.io.File']);
});

test('test_kt_function', async () => {
  const file = await kotlin('fun greet(name: String): String = "Hello $name"');
  assert.deepEqual(file.names('function'), ['greet']);
});

test('test_kt_class', async () => {
  const file = await kotlin('class MyClass(val x: Int) {\n  fun hello(): String = "hi"\n}');
  assert.deepEqual(file.names('class'), ['MyClass']);
});

test('kotlin_delegated_supertype_names_the_type', async () => {
  const file = await kotlin('class Box(d: View) : View by d');
  assert.deepEqual(file.refs('extends', file.node('Box', 'class')), ['View']);
});

test('test_kt_data_class', async () => {
  const file = await kotlin('data class Person(val name: String, val age: Int)');
  assert.deepEqual(file.names('data_class'), ['Person']);
});

test('test_kt_sealed_class', async () => {
  const file = await kotlin(`sealed class Result {
    data class Success(val value: String) : Result()
    data class Error(val msg: String) : Result()
}`);
  assert.deepEqual(file.names('sealed_class'), ['Result']);
  assert.equal(file.all('data_class').length, 2);
});

test('test_kt_object', async () => {
  const file = await kotlin('object Singleton {\n  val name = "singleton"\n}');
  assert.deepEqual(file.names('kotlin_object'), ['Singleton']);
});

test('test_kt_companion_object', async () => {
  const file = await kotlin(`class MyClass {
    companion object {
        val CONST = 42
    }
}`);
  assert.deepEqual(file.names('companion_object'), ['Companion']);
});

test('test_kt_interface', async () => {
  const file = await kotlin('interface Greeter {\n  fun greet(name: String): String\n}');
  assert.deepEqual(file.names('trait'), ['Greeter']);
});

test('test_kt_enum_class', async () => {
  const file = await kotlin('enum class Color {\n  RED,\n  GREEN,\n  BLUE\n}');
  assert.deepEqual(file.names('enum'), ['Color']);
  assert.deepEqual(file.names('enum_variant'), ['RED', 'GREEN', 'BLUE']);
});

test('test_kt_property_val', async () => {
  const file = await kotlin('val name: String = "hello"');
  assert.deepEqual(file.all('property').map(node => [node.name, node.signature]), [['name', 'val name: String']]);
});

test('kotlin_destructuring_emits_each_bound_property', async () => {
  const file = await kotlin('val (a, b) = pair\nval (_, label) = other');
  assert.deepEqual(file.all('property').map(node => [node.name, node.signature]), [
    ['b', 'val (a, b)'], ['a', 'val (a, b)'], ['label', 'val (_, label)'],
  ]);
  assert.deepEqual(file.members('test.kt'), ['b', 'a', 'label']);
});

test('test_kt_constructor', async () => {
  const file = await kotlin('class Foo(x: Int) {\n  constructor(x: Int, y: Int) : this(x)\n}');
  assert.deepEqual(file.names('constructor'), ['constructor']);
});

const DEPRECATED = '@Deprecated("use other")\nfun oldFunc() {}';

test('test_kt_annotation', async () => {
  const file = await kotlin(DEPRECATED);
  assert.deepEqual(file.names('annotation_usage'), ['Deprecated']);
  assert.deepEqual(file.pairs('annotates'), [['Deprecated', 'oldFunc']]);
});

test('kotlin_qualified_annotation_names_the_annotation_type', async () => {
  const file = await kotlin('@pkg.Mark class Box');
  assert.equal(file.node('Mark', 'annotation_usage').signature, '@pkg.Mark');
  assert.deepEqual(file.pairs('annotates'), [['Mark', 'Box']]);
  assert.deepEqual(file.refs('annotates'), ['Mark']);
});

test('kotlin_extractor_emits_annotation_usage', async () => {
  const file = await kotlin(DEPRECATED);
  const use = file.node('Deprecated', 'annotation_usage');
  assert.deepEqual([use.signature, use.startLine, use.startColumn, use.attrsLine], ['@Deprecated("use other")', 0, 0, 0]);
  const [reference] = file.references.filter(row => row.kind === 'annotates');
  assert.deepEqual([reference.source, reference.name, reference.line, reference.column], [use.id, 'Deprecated', 0, 0]);
});

test('test_kt_extension_function', async () => {
  const file = await kotlin('fun String.addExcl(): String = this + "!"');
  // The signature keeps the receiver, and the name does not.
  assert.deepEqual(file.all('function').map(node => [node.name, node.signature]),
    [['addExcl', 'fun String.addExcl(): String']]);
});

test('test_kt_visibility_public', async () => {
  const file = await kotlin('fun publicFunc() {}');
  assert.equal(file.node('publicFunc', 'function').visibility, 'public');
});

test('test_kt_visibility_private', async () => {
  const file = await kotlin('private fun secret() {}');
  assert.deepEqual(file.all('function').map(node => node.visibility), ['private']);
});

test('test_kt_visibility_internal', async () => {
  const file = await kotlin('internal fun packageLevel() {}');
  assert.deepEqual(file.all('function').map(node => node.visibility), ['pub_crate']);
});

test('test_kt_visibility_protected', async () => {
  const file = await kotlin('open class Base {\n  protected fun familyOnly() {}\n}');
  assert.deepEqual(file.all('method').map(node => node.visibility), ['pub_super']);
});

test('test_kt_call_site', async () => {
  const file = await kotlin('fun caller() { println("hello") }');
  assert.deepEqual(file.calls(), ['println']);
});

test('test_kt_contains_edges', async () => {
  const file = await kotlin('class MyClass {\n  fun hello() {}\n}');
  assert.deepEqual(file.pairs('contains'), [['test.kt', 'MyClass'], ['MyClass', 'hello']]);
});

test('test_kt_method_inside_class', async () => {
  const file = await kotlin('class MyClass {\n  fun hello(): String = "hi"\n}');
  assert.deepEqual(file.names('method'), ['hello']);
});

test('test_kt_abstract_method_in_interface', async () => {
  const file = await kotlin('interface Greeter {\n  fun greet(name: String): String\n}');
  assert.deepEqual(file.names('abstract_method'), ['greet']);
});

test('kotlin_abstract_class_distinguishes_abstract_and_implemented_methods', async () => {
  const file = await kotlin('abstract class Box {\n  abstract fun read()\n  fun write() {}\n}');
  assert.deepEqual(file.names('abstract_method'), ['read']);
  assert.deepEqual(file.names('method'), ['write']);
  assert.deepEqual(file.members('Box'), ['read', 'write']);
});

test('test_kt_suspend_function', async () => {
  const file = await kotlin('suspend fun fetchData(): String = "data"');
  assert.deepEqual(file.all('function').map(node => node.async), [true]);
});

test('test_kt_property_inside_object', async () => {
  const file = await kotlin('object Config {\n  val name: String = "app"\n}');
  assert.deepEqual(file.names('property'), ['name']);
});

test('kotlin_declaration_line_is_past_its_annotations', async () => {
  const file = await kotlin(`@Deprecated("x")
class Circle {
@JvmField
val r: Double = 1.0

@Deprecated("x")
@JvmStatic
fun area(): Double = r

fun name(): String = "c"
}
`);
  assert.deepEqual(file.all('class', 'property', 'method').map(node => [node.name, node.startLine, node.attrsLine]),
    [['Circle', 1, 0], ['r', 3, 2], ['area', 7, 5], ['name', 9, 9]]);
});

test('test_fixture_kotlin', async () => {
  const file = await fixture('sample.kt');
  file.assertNames({
    kotlin_package: ['com.example.app'],
    use: ['kotlin.math.sqrt', 'java.time.Instant'],
    data_class: ['Point', 'Success', 'Failure'],
    sealed_class: ['Result'],
    trait: ['Repository'],
    annotation_usage: ['Target', 'Retention', 'Cacheable'],
    class: ['Cacheable', 'Entity', 'User'],
    // Properties of a primary constructor are not listed.
    property: ['MAX_RETRIES', 'APP_NAME', 'createdAt', 'lastLogin'],
    companion_object: ['Companion'],
    enum: ['Role'],
    kotlin_object: ['Loading', 'Logger'],
    function: ['toSlug', 'processUser', 'helperFunction'],
  });
  assert.equal(file.node('helperFunction').visibility, 'pub_super');
  assert.deepEqual(file.calls(), [
    'sqrt', 'name.isNotBlank', 'email.contains', 'println', 'mapOf', 'User', 'println', 'println', 'this.lowercase',
    'this.lowercase().replace', 'repo.count', 'Logger.info', 'Result.Success', 'User.guest', 'Logger.info',
  ]);
});

// A local function is no node, so its calls belong to the one around it. A
// name that the owner or a type around it binds may be something else.
test('kotlin_local_function_calls_belong_to_the_enclosing_function', async () => {
  const file = await extract('run.kt', `
fun run(callback: () -> Unit) {
    fun local(ready: () -> Unit) {
        work()
        callback()
        ready()
        each { found -> found(); deep() }
    }
    fun String.extended() { member() }
    val listener = object : Listener {
        override fun changed() { inherited() }
    }
    local { }
    start()
}
`);
  assert.deepEqual(file.callsByOwner(), [['function', 'run', 1, ['work', 'each', 'deep', 'start']]]);
});

test('kotlin_local_function_withholds_properties_of_the_enclosing_types', async () => {
  const file = await extract('Page.kt', `
class Page(val onOpen: () -> Unit, private var onClose: () -> Unit, plain: () -> Unit) {
    private val onSave: () -> Unit = {}

    companion object {
        val onShared: () -> Unit = {}
    }

    fun refresh() {}

    inner class Row(val onRow: () -> Unit) {
        fun show() {
            fun retry() {
                onOpen()
                onClose()
                onSave()
                onShared()
                onRow()
                plain()
                refresh()
            }
            retry()
        }
    }
}
`);
  assert.deepEqual(file.callsByOwner(), [['method', 'show', 11, ['plain', 'refresh']]]);
});

// The grammar keeps open string templates on a stack of 1,024 and aborts past
// it, far below the nesting limit. A file must not end the program.
test('kotlin_string_templates_past_the_grammar_stack_keep_the_process', async () => {
  for (const levels of [1_024, 1_025, 3_000]) {
    const file = await read('deep.kt',
      `fun deep() { val a = ${'"${'.repeat(levels)}1${'}"'.repeat(levels)} }\nfun after() { b() }\n`);
    assert.deepEqual(file.names('function'), ['deep', 'after'], `${levels}`);
    assert.equal(file.lost, 'retained parse incomplete: [NestedTooDeeply]');
  }
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.kt', 'fun tiny() {}\n', line =>
    ['function', 'region.kt::tiny', 'tiny', 'public', `${line}:0-${line}:13`, 'fun tiny()']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('Box.kt', `package com.example.kit

import java.time.Instant
import kotlin.math.*
import com.example.Side as Edge

const val LIMIT = 8
private var count: Int = load()
val (low, high) = bounds()

@Deprecated("old")
abstract class Box<T>(val side: Side, label: String) : Base<T>(side), Opener {
    @Volatile
    protected var lid: Lid? = null

    constructor(side: Side) : this(side, "")

    @kotlin.jvm.Throws(Jam::class)
    override suspend fun open(name: String, lids: List<Lid>): Edge {
        fun later(done: () -> Unit) { side(); done(); shut() }
        return max(LIMIT, grow(name) { it.size() })
    }

    override fun open(name: String) = this.open(name, emptyList())

    abstract fun shut()

    inner class Hinge
    companion object {
        fun of() = Box(Side())
    }
}

interface Opener : Closeable {
    fun open(name: String): Side?
    fun shut() {}
    class Key {
        external fun turn()
    }
}

@Fast
data class Pair(val a: Int, internal val b: Int) : Two
sealed class Shape : Any() {
    object None : Shape()
}

enum class Role(val rank: Int) {
    ADMIN(1),
    @Deprecated("x")
    USER(2);

    fun all() = values()
    companion object Kit
}

annotation class Fast

@Fast
object Tools : Kit() {
    fun run() { go() }
}

typealias Name = String
fun String.shout(): String = uppercase()
internal fun <R> make(block: () -> R): R { block(); return build<R>() }
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'Box.kt', 'Box.kt', 'public', '0:0-65:0', null],
      ['kotlin_package', 'Box.kt::com.example.kit', 'com.example.kit', 'public', '0:0-0:23', 'package com.example.kit'],
      ['use', 'Box.kt::java.time.Instant', 'java.time.Instant', 'private', '2:0-2:24', 'import java.time.Instant'],
      // The name has neither the star nor the alias.
      ['use', 'Box.kt::kotlin.math', 'kotlin.math', 'private', '3:0-3:20', 'import kotlin.math.*'],
      ['use', 'Box.kt::com.example.Side', 'com.example.Side', 'private', '4:0-4:31', 'import com.example.Side as Edge'],
      // A signature that starts with a modifier gets `val` or `var` in front. It stops at the value,
      // whose calls have no rows.
      ['property', 'Box.kt::LIMIT', 'LIMIT', 'public', '6:0-6:19', 'val const val LIMIT'],
      ['property', 'Box.kt::count', 'count', 'private', '7:0-7:31', 'var private var count: Int'],
      ['property', 'Box.kt::high', 'high', 'public', '8:0-8:26', 'val (low, high)'],
      ['property', 'Box.kt::low', 'low', 'public', '8:0-8:26', 'val (low, high)'],
      ['annotation_usage', 'Box.kt::@Deprecated', 'Deprecated', 'private', '10:0-10:18', '@Deprecated("old")'],
      // The properties of a primary constructor have no rows. A declaration starts below its annotations.
      [
        'class', 'Box.kt::Box', 'Box', 'public', '11:0-31:1',
        '@Deprecated("old")\nabstract class Box<T>(val side: Side, label: String) : Base<T>(side), Opener',
        { attrsLine: 10 },
      ],
      // Only the annotations of classes and functions are nodes, not those of properties, variants and objects.
      [
        'property', 'Box.kt::Box::lid', 'lid', 'pub_super', '13:4-13:34', 'var @Volatile\n    protected var lid: Lid?',
        { attrsLine: 12 },
      ],
      [
        'constructor', 'Box.kt::Box::constructor', 'constructor', 'public', '15:4-15:44',
        'constructor(side: Side) : this(side, "")',
      ],
      ['annotation_usage', 'Box.kt::Box::@Throws', 'Throws', 'private', '17:4-17:34', '@kotlin.jvm.Throws(Jam::class)'],
      [
        'method', 'Box.kt::Box::open', 'open', 'public', '18:4-21:5',
        '@kotlin.jvm.Throws(Jam::class)\n    override suspend fun open(name: String, lids: List<Lid>): Edge',
        { async: true, attrsLine: 17 },
      ],
      ['method', 'Box.kt::Box::open', 'open', 'public', '23:4-23:66', 'override fun open(name: String)'],
      ['abstract_method', 'Box.kt::Box::shut', 'shut', 'public', '25:4-25:23', 'abstract fun shut()'],
      ['inner_class', 'Box.kt::Box::Hinge', 'Hinge', 'public', '27:4-27:21', 'inner class Hinge'],
      // A companion has its first line as its signature.
      ['companion_object', 'Box.kt::Box::Companion', 'Companion', 'public', '28:4-30:5', 'companion object {'],
      ['method', 'Box.kt::Box::Companion::of', 'of', 'public', '29:8-29:30', 'fun of()'],
      // The supertypes of interfaces and sealed classes have no rows.
      ['trait', 'Box.kt::Opener', 'Opener', 'public', '33:0-39:1', 'interface Opener : Closeable'],
      ['abstract_method', 'Box.kt::Opener::open', 'open', 'public', '34:4-34:33', 'fun open(name: String): Side?'],
      ['method', 'Box.kt::Opener::shut', 'shut', 'public', '35:4-35:17', 'fun shut()'],
      ['inner_class', 'Box.kt::Opener::Key', 'Key', 'public', '36:4-38:5', 'class Key'],
      // Below an interface every function without a body is abstract, also an external one.
      ['abstract_method', 'Box.kt::Opener::Key::turn', 'turn', 'public', '37:8-37:27', 'external fun turn()'],
      ['annotation_usage', 'Box.kt::@Fast', 'Fast', 'private', '41:0-41:5', '@Fast'],
      ['data_class', 'Box.kt::Pair', 'Pair', 'public', '42:0-42:54', '@Fast', { attrsLine: 41 }],
      ['sealed_class', 'Box.kt::Shape', 'Shape', 'public', '43:0-45:1', 'sealed class Shape : Any()'],
      ['kotlin_object', 'Box.kt::Shape::None', 'None', 'public', '44:4-44:25', 'object None : Shape()'],
      ['enum', 'Box.kt::Role', 'Role', 'public', '47:0-54:1', 'enum class Role(val rank: Int)'],
      ['enum_variant', 'Box.kt::Role::ADMIN', 'ADMIN', 'public', '48:4-48:12', 'ADMIN(1)'],
      [
        'enum_variant', 'Box.kt::Role::USER', 'USER', 'public', '50:4-50:11', '@Deprecated("x")\n    USER(2)',
        { attrsLine: 49 },
      ],
      ['method', 'Box.kt::Role::all', 'all', 'public', '52:4-52:24', 'fun all()'],
      ['companion_object', 'Box.kt::Role::Kit', 'Kit', 'public', '53:4-53:24', 'companion object Kit'],
      ['class', 'Box.kt::Fast', 'Fast', 'public', '56:0-56:21', 'annotation class Fast'],
      ['kotlin_object', 'Box.kt::Tools', 'Tools', 'public', '59:0-61:1', '@Fast\nobject Tools : Kit()', { attrsLine: 58 }],
      ['method', 'Box.kt::Tools::run', 'run', 'public', '60:4-60:22', 'fun run()'],
      // A type alias has no rows. The receiver of an extension is only in the signature.
      ['function', 'Box.kt::shout', 'shout', 'public', '64:0-64:40', 'fun String.shout(): String'],
      ['function', 'Box.kt::make', 'make', 'pub_crate', '65:0-65:71', 'internal fun <R> make(block: () -> R): R'],
    ],
    edges: [
      ['contains', 'Box.kt', 'Box.kt::com.example.kit', 0],
      ['contains', 'Box.kt', 'Box.kt::java.time.Instant', 2],
      ['contains', 'Box.kt', 'Box.kt::kotlin.math', 3],
      ['contains', 'Box.kt', 'Box.kt::com.example.Side', 4],
      ['contains', 'Box.kt', 'Box.kt::LIMIT', 6],
      ['contains', 'Box.kt', 'Box.kt::count', 7],
      ['contains', 'Box.kt', 'Box.kt::high', 8],
      ['contains', 'Box.kt', 'Box.kt::low', 8],
      ['annotates', 'Box.kt::@Deprecated', 'Box.kt::Box', 10],
      ['contains', 'Box.kt', 'Box.kt::Box', 11],
      ['contains', 'Box.kt::Box', 'Box.kt::Box::lid', 13],
      ['contains', 'Box.kt::Box', 'Box.kt::Box::constructor', 15],
      ['annotates', 'Box.kt::Box::@Throws', 'Box.kt::Box::open@18:4', 17],
      ['contains', 'Box.kt::Box', 'Box.kt::Box::open@18:4', 18],
      ['contains', 'Box.kt::Box', 'Box.kt::Box::open@23:4', 23],
      ['contains', 'Box.kt::Box', 'Box.kt::Box::shut', 25],
      ['contains', 'Box.kt::Box', 'Box.kt::Box::Hinge', 27],
      ['contains', 'Box.kt::Box', 'Box.kt::Box::Companion', 28],
      ['contains', 'Box.kt::Box::Companion', 'Box.kt::Box::Companion::of', 29],
      ['contains', 'Box.kt', 'Box.kt::Opener', 33],
      ['contains', 'Box.kt::Opener', 'Box.kt::Opener::open', 34],
      ['contains', 'Box.kt::Opener', 'Box.kt::Opener::shut', 35],
      ['contains', 'Box.kt::Opener', 'Box.kt::Opener::Key', 36],
      ['contains', 'Box.kt::Opener::Key', 'Box.kt::Opener::Key::turn', 37],
      ['annotates', 'Box.kt::@Fast', 'Box.kt::Pair', 41],
      ['contains', 'Box.kt', 'Box.kt::Pair', 42],
      ['contains', 'Box.kt', 'Box.kt::Shape', 43],
      ['contains', 'Box.kt::Shape', 'Box.kt::Shape::None', 44],
      ['contains', 'Box.kt', 'Box.kt::Role', 47],
      ['contains', 'Box.kt::Role', 'Box.kt::Role::ADMIN', 48],
      ['contains', 'Box.kt::Role', 'Box.kt::Role::USER', 50],
      ['contains', 'Box.kt::Role', 'Box.kt::Role::all', 52],
      ['contains', 'Box.kt::Role', 'Box.kt::Role::Kit', 53],
      ['contains', 'Box.kt', 'Box.kt::Fast', 56],
      ['contains', 'Box.kt', 'Box.kt::Tools', 59],
      ['contains', 'Box.kt::Tools', 'Box.kt::Tools::run', 60],
      ['contains', 'Box.kt', 'Box.kt::shout', 64],
      ['contains', 'Box.kt', 'Box.kt::make', 65],
    ],
    references: [
      ['uses', 'Box.kt::java.time.Instant', 'java.time.Instant', '2:0'],
      ['uses', 'Box.kt::kotlin.math', 'kotlin.math', '3:0'],
      ['uses', 'Box.kt::com.example.Side', 'com.example.Side', '4:0'],
      ['annotates', 'Box.kt::@Deprecated', 'Deprecated', '10:0'],
      // Types are named without their arguments.
      ['extends', 'Box.kt::Box', 'Base', '11:55'],
      ['extends', 'Box.kt::Box', 'Opener', '11:70'],
      ['annotates', 'Box.kt::Box::@Throws', 'Throws', '17:4'],
      // Only parameters and results name types. `String`, `List` and other built-in types are left out.
      ['uses', 'Box.kt::Box::open@18:4', 'Lid', '18:55'],
      ['uses', 'Box.kt::Box::open@18:4', 'Edge', '18:62'],
      // A local function gives its calls to `open`. `side` is a property of Box and `done` a parameter,
      // so those two names are withheld.
      ['calls', 'Box.kt::Box::open@18:4', 'shut', '19:54'],
      ['calls', 'Box.kt::Box::open@18:4', 'max', '20:15'],
      ['calls', 'Box.kt::Box::open@18:4', 'grow', '20:26'],
      ['calls', 'Box.kt::Box::open@18:4', 'it.size', '20:39'],
      ['calls', 'Box.kt::Box::open@23:4', 'this.open', '23:38'],
      ['calls', 'Box.kt::Box::open@23:4', 'emptyList', '23:54'],
      ['calls', 'Box.kt::Box::Companion::of', 'Box', '29:19'],
      ['calls', 'Box.kt::Box::Companion::of', 'Side', '29:23'],
      ['uses', 'Box.kt::Opener::open', 'Side', '34:28'],
      ['annotates', 'Box.kt::@Fast', 'Fast', '41:0'],
      ['extends', 'Box.kt::Pair', 'Two', '42:51'],
      ['extends', 'Box.kt::Shape::None', 'Shape', '44:18'],
      ['calls', 'Box.kt::Role::all', 'values', '52:16'],
      ['extends', 'Box.kt::Tools', 'Kit', '59:15'],
      ['calls', 'Box.kt::Tools::run', 'go', '60:16'],
      ['calls', 'Box.kt::shout', 'uppercase', '64:29'],
      ['uses', 'Box.kt::make', 'R', '65:35'],
      ['uses', 'Box.kt::make', 'R', '65:39'],
      // Outside a local function, a call of a parameter is kept.
      ['calls', 'Box.kt::make', 'block', '65:43'],
      ['calls', 'Box.kt::make', 'build', '65:59'],
    ],
  });
});
