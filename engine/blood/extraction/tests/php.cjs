const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, readsInPlace } = require('../support.cjs');

test('test_php_function', async () => {
  const file = await extract('math.php', `<?php
function add(int $a, int $b): int {
    return $a + $b;
}
`);
  assert.deepEqual(file.names('function'), ['add']);
});

test('test_php_class_with_methods', async () => {
  const file = await extract('user.php', `<?php
class User {
    private string $name;

    public function __construct(string $name) {
        $this->name = $name;
    }

    public function getName(): string {
        return $this->name;
    }

    private function validate(): bool {
        return true;
    }
}
`);
  assert.deepEqual(file.names('class'), ['User']);
  assert.deepEqual(file.all('field', 'method').map(node => [node.kind, node.name, node.visibility]), [
    ['field', 'name', 'private'],
    ['method', '__construct', 'public'],
    ['method', 'getName', 'public'],
    ['method', 'validate', 'private'],
  ]);
  assert.deepEqual(file.members('User'),
    ['name', '__construct', 'getName', 'validate']);
});

test('test_php_interface', async () => {
  const file = await extract('loggable.php', `<?php
interface Loggable {
    public function log(string $message): void;
}
`);
  assert.deepEqual(file.names('trait'), ['Loggable'], 'an interface is a trait');
});

test('test_php_trait_declaration', async () => {
  const file = await extract('timestamps.php', `<?php
trait Timestamps {
    public function createdAt(): string {
        return $this->created;
    }
}
`);
  assert.deepEqual(file.names('trait'), ['Timestamps']);
});

test('test_php_namespace', async () => {
  const file = await extract('item.php', String.raw`<?php
namespace App\Models;

class Item {}
`);
  assert.deepEqual(file.names('module'), [String.raw`App\Models`]);
});

test('test_php_enum', async () => {
  const file = await extract('status.php', `<?php
enum Status {
    case Active;
    case Inactive;
    case Pending;
}
`);
  assert.deepEqual(file.names('enum'), ['Status']);
  assert.deepEqual(file.names('enum_variant'), ['Active', 'Inactive', 'Pending']);
});

test('test_php_trait_use_inside_class', async () => {
  const file = await extract('service.php', `<?php
trait Logger {
    public function log(): void {}
}
class Service {
    use Logger;
    public function run(): void {}
}
`);
  assert.deepEqual(file.names('use'), ['Logger']);
});

test('test_php_constructor_as_method', async () => {
  const file = await extract('widget.php', `<?php
class Widget {
    public function __construct(private string $name) {}
}
`);
  file.node('__construct', 'method');
});

test('test_php_attributes_on_function_and_class', async () => {
  const file = await extract('attr.php', `<?php
#[Route('/api')]
#[Deprecated]
function hello() {}

#[Override]
class MyController {
    #[AllowDynamicProperties]
    public function handle() { dispatch(); }
}
`);
  assert.deepEqual(file.names('annotation_usage'), ['Route', 'Deprecated', 'Override', 'AllowDynamicProperties']);
  assert.deepEqual(file.pairs('annotates'), [
    ['Route', 'hello'], ['Deprecated', 'hello'], ['Override', 'MyController'], ['AllowDynamicProperties', 'handle'],
  ]);
  assert.ok(file.calls(file.node('handle')).includes('dispatch'));
  assert.equal(file.refs('annotates').length, 4);
});

test('test_php_empty_source', async () => {
  const file = await extract('empty.php', '<?php\n');
  assert.deepEqual(file.names('file'), ['empty.php']);
});

test('php_nested_function_calls_belong_to_the_enclosing_function', async () => {
  const file = await extract('run.php', `<?php
function run() {
    if (ready()) {
        function local($callback) {
            work();
            $callback();
            function deeper() {
                deep();
            }
        }
    }
    Local('trim');
    deeper();
    start();
}

class Page {
    public function open() {
        function retry() {
            refresh();
        }
        retry();
    }
}
`);
  // A local function hides calls of its name. A variable callee keeps its `$`, so it names no function.
  for (const name of ['run', 'open']) assert.equal(file.nodes.filter(node => node.name === name).length, 1);
  assert.deepEqual(file.calls(file.node('run')), ['ready', 'work', '$callback', 'deep', 'start']);
  assert.deepEqual(file.calls(file.node('open')), ['refresh']);
});

test('test_fixture_php', async () => {
  const file = await fixture('sample.php');
  assert.deepEqual(file.names('file'), ['sample.php']);
  assert.deepEqual(file.names('module'), [String.raw`App\Http`]);
  // Namespace imports come first. The `use` declarations in class bodies name traits.
  assert.deepEqual(file.names('use'), [
    String.raw`Psr\Log\LoggerInterface`, String.raw`App\Contracts\Connectable`, 'RuntimeException',
    'Timestamps', 'Loggable',
  ]);
  assert.deepEqual(file.refs('implements'), ['ConnectionInterface']);
  assert.deepEqual(file.names('trait'), ['ConnectionInterface', 'Timestamps', 'Loggable']);
  assert.deepEqual(file.names('class'), ['Connection', 'Pool']);
  assert.deepEqual(file.members('Connection'), [
    'Timestamps', 'host', 'port', 'connected', '__construct', 'connect', 'disconnect', 'validatePort',
  ]);
  assert.deepEqual(file.names('enum'), ['ConnectionState']);
  assert.deepEqual(file.names('field'), ['connectedAt', 'host', 'port', 'connected', 'size']);
  assert.deepEqual(file.nodes.filter(node => node.visibility === 'private' && node.kind !== 'use').map(node => node.name),
    ['connectedAt', 'port', 'connected', 'validatePort', 'size']);
  assert.deepEqual(file.refs('extends'), ['Connection']);
  assert.deepEqual(file.calls(),
    ['error_log', 'log_message', 'log_message', 'markConnected', '__construct', 'log', 'connect']);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.php', '<?php function tiny() {}\n', line =>
    ['function', 'region.php::tiny', 'tiny', 'public', `${line}:6-${line}:24`, 'function tiny()']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.php', String.raw`<?php
namespace App\Kit;

use App\Base;

const LIMIT = 3, OTHER = 4;

#[Attribute(1)]
abstract class Box extends Base implements Shape
{
    use Sized, \App\Named;
    const SIDE = 1;
    #[Column]
    protected ?int $side = 1, $more;
    public $open;

    #[Pure, Late\Slow(2)]
    private function area(int $by = 1): int
    {
        function nested() { deep(); }
        Nested();
        class Hidden { function show() { hide(); } }
        $this->grow($by);
        self::make();
        return Util\nested($by) + $callback();
    }

    abstract public function shape();
}

interface Shape extends Other { const KIND = 'k'; public function shape(); }
trait Sized { private int $size; function size() {} }
enum Suit: string implements Shape { case Hearts = 'H'; const Wild = 1; public function label() {} }

if (true) { function late() { return grow(new Box()); } }
run();

namespace Last { class Box {} }
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.php', 'kit/kit.php', 'public', '0:0-37:0', null],
      // A namespace without braces holds nothing.
      ['module', String.raw`kit/kit.php::App\Kit`, String.raw`App\Kit`, 'public', '1:0-1:18', String.raw`namespace App\Kit`],
      ['use', String.raw`kit/kit.php::App\Base`, String.raw`App\Base`, 'private', '3:0-3:13', String.raw`use App\Base;`],
      ['const', 'kit/kit.php::LIMIT', 'LIMIT', 'public', '5:6-5:15', 'LIMIT = 3'],
      ['const', 'kit/kit.php::OTHER', 'OTHER', 'public', '5:17-5:26', 'OTHER = 4'],
      ['class', 'kit/kit.php::Box', 'Box', 'public', '7:0-28:1',
        '#[Attribute(1)]\nabstract class Box extends Base implements Shape'],
      // An attribute is part of the text of its declaration and a node beside it.
      ['annotation_usage', 'kit/kit.php::@Attribute', 'Attribute', 'private', '7:2-7:14', '#[Attribute(1)]'],
      ['use', String.raw`kit/kit.php::Box::\App\Named`, String.raw`\App\Named`, 'private', '10:4-10:26',
        String.raw`use Sized, \App\Named;`],
      ['use', 'kit/kit.php::Box::Sized', 'Sized', 'private', '10:4-10:26', String.raw`use Sized, \App\Named;`],
      ['const', 'kit/kit.php::Box::SIDE', 'SIDE', 'public', '11:10-11:18', 'SIDE = 1'],
      // The attribute of two properties comes once for each of them, under one ID.
      ['annotation_usage', 'kit/kit.php::Box::@Column', 'Column', 'private', '12:6-12:12', '#[Column]'],
      ['annotation_usage', 'kit/kit.php::Box::@Column', 'Column', 'private', '12:6-12:12', '#[Column]'],
      ['field', 'kit/kit.php::Box::side', 'side', 'private', '13:19-13:28', '#[Column]\n    protected ?int $side = 1, $more;'],
      ['field', 'kit/kit.php::Box::more', 'more', 'private', '13:30-13:35', '#[Column]\n    protected ?int $side = 1, $more;'],
      ['field', 'kit/kit.php::Box::open', 'open', 'public', '14:11-14:16', 'public $open;'],
      ['method', 'kit/kit.php::Box::area', 'area', 'private', '16:4-25:5',
        '#[Pure, Late\\Slow(2)]\n    private function area(int $by = 1): int'],
      ['annotation_usage', 'kit/kit.php::Box::@Pure', 'Pure', 'private', '16:6-16:10', '#[Pure]'],
      ['annotation_usage', String.raw`kit/kit.php::Box::@Late\Slow`, String.raw`Late\Slow`, 'private', '16:12-16:24',
        String.raw`#[Late\Slow(2)]`],
      ['method', 'kit/kit.php::Box::shape', 'shape', 'public', '27:4-27:37', 'abstract public function shape();'],
      ['trait', 'kit/kit.php::Shape', 'Shape', 'public', '30:0-30:76', 'interface Shape'],
      ['const', 'kit/kit.php::Shape::KIND', 'KIND', 'public', '30:38-30:48', "KIND = 'k'"],
      ['method', 'kit/kit.php::Shape::shape', 'shape', 'public', '30:50-30:74', 'public function shape();'],
      ['trait', 'kit/kit.php::Sized', 'Sized', 'public', '31:0-31:53', 'trait Sized'],
      ['field', 'kit/kit.php::Sized::size', 'size', 'private', '31:26-31:31', 'private int $size;'],
      ['method', 'kit/kit.php::Sized::size', 'size', 'public', '31:33-31:51', 'function size()'],
      ['enum', 'kit/kit.php::Suit', 'Suit', 'public', '32:0-32:100', 'enum Suit'],
      ['enum_variant', 'kit/kit.php::Suit::Hearts', 'Hearts', 'public', '32:37-32:55', "case Hearts = 'H';"],
      ['const', 'kit/kit.php::Suit::Wild', 'Wild', 'public', '32:62-32:70', 'Wild = 1'],
      ['method', 'kit/kit.php::Suit::label', 'label', 'public', '32:72-32:98', 'public function label()'],
      ['function', 'kit/kit.php::late', 'late', 'public', '34:12-34:55', 'function late()'],
      // A namespace with braces holds its declarations.
      ['module', 'kit/kit.php::Last', 'Last', 'public', '37:0-37:31', 'namespace Last'],
      ['class', 'kit/kit.php::Last::Box', 'Box', 'public', '37:17-37:29', 'class Box'],
    ],
    edges: [
      ['contains', 'kit/kit.php', String.raw`kit/kit.php::App\Kit`, 1],
      ['contains', 'kit/kit.php', String.raw`kit/kit.php::App\Base`, 3],
      ['contains', 'kit/kit.php', 'kit/kit.php::OTHER', 5],
      ['contains', 'kit/kit.php', 'kit/kit.php::LIMIT', 5],
      ['annotates', 'kit/kit.php::@Attribute', 'kit/kit.php::Box', 7],
      ['contains', 'kit/kit.php', 'kit/kit.php::Box', 7],
      ['contains', 'kit/kit.php::Box', String.raw`kit/kit.php::Box::\App\Named`, 10],
      ['contains', 'kit/kit.php::Box', 'kit/kit.php::Box::Sized', 10],
      ['contains', 'kit/kit.php::Box', 'kit/kit.php::Box::SIDE', 11],
      ['annotates', 'kit/kit.php::Box::@Column@12:6', 'kit/kit.php::Box::more', 12],
      ['annotates', 'kit/kit.php::Box::@Column@12:6', 'kit/kit.php::Box::side', 12],
      ['contains', 'kit/kit.php::Box', 'kit/kit.php::Box::more', 13],
      ['contains', 'kit/kit.php::Box', 'kit/kit.php::Box::side', 13],
      ['contains', 'kit/kit.php::Box', 'kit/kit.php::Box::open', 14],
      ['annotates', String.raw`kit/kit.php::Box::@Late\Slow`, 'kit/kit.php::Box::area', 16],
      ['annotates', 'kit/kit.php::Box::@Pure', 'kit/kit.php::Box::area', 16],
      ['contains', 'kit/kit.php::Box', 'kit/kit.php::Box::area', 16],
      ['contains', 'kit/kit.php::Box', 'kit/kit.php::Box::shape', 27],
      ['contains', 'kit/kit.php', 'kit/kit.php::Shape', 30],
      ['contains', 'kit/kit.php::Shape', 'kit/kit.php::Shape::KIND', 30],
      ['contains', 'kit/kit.php::Shape', 'kit/kit.php::Shape::shape', 30],
      ['contains', 'kit/kit.php', 'kit/kit.php::Sized', 31],
      ['contains', 'kit/kit.php::Sized', 'kit/kit.php::Sized::size@31:26', 31],
      ['contains', 'kit/kit.php::Sized', 'kit/kit.php::Sized::size@31:33', 31],
      ['contains', 'kit/kit.php::Suit', 'kit/kit.php::Suit::Wild', 32],
      ['contains', 'kit/kit.php::Suit', 'kit/kit.php::Suit::Hearts', 32],
      ['contains', 'kit/kit.php::Suit', 'kit/kit.php::Suit::label', 32],
      ['contains', 'kit/kit.php', 'kit/kit.php::Suit', 32],
      ['contains', 'kit/kit.php', 'kit/kit.php::late', 34],
      ['contains', 'kit/kit.php', 'kit/kit.php::Last', 37],
      ['contains', 'kit/kit.php::Last', 'kit/kit.php::Last::Box', 37],
    ],
    references: [
      ['uses', String.raw`kit/kit.php::App\Base`, String.raw`App\Base`, '3:0'],
      ['annotates', 'kit/kit.php::@Attribute', 'Attribute', '7:2'],
      // What an interface extends has no reference.
      ['extends', 'kit/kit.php::Box', 'Base', '8:19'],
      ['implements', 'kit/kit.php::Box', 'Shape', '8:43'],
      ['uses', String.raw`kit/kit.php::Box::\App\Named`, String.raw`\App\Named`, '10:4'],
      ['uses', 'kit/kit.php::Box::Sized', 'Sized', '10:4'],
      ['annotates', 'kit/kit.php::Box::@Column@12:6', 'Column', '12:6'],
      ['annotates', 'kit/kit.php::Box::@Column@12:6', 'Column', '12:6'],
      ['annotates', 'kit/kit.php::Box::@Pure', 'Pure', '16:6'],
      ['annotates', String.raw`kit/kit.php::Box::@Late\Slow`, String.raw`Late\Slow`, '16:12'],
      // `nested` is local, so a call by its bare name in any case has no row. A class in a body is skipped.
      // `new` has no row either.
      ['calls', 'kit/kit.php::Box::area', 'deep', '19:28'],
      ['calls', 'kit/kit.php::Box::area', 'grow', '22:8'],
      ['calls', 'kit/kit.php::Box::area', 'make', '23:8'],
      ['calls', 'kit/kit.php::Box::area', String.raw`Util\nested`, '24:15'],
      ['calls', 'kit/kit.php::Box::area', '$callback', '24:34'],
      ['implements', 'kit/kit.php::Suit', 'Shape', '32:29'],
      ['calls', 'kit/kit.php::late', 'grow', '34:37'],
    ],
  });
});

test('php_namespace_imports_and_member_calls', async () => {
  const file = await extract('app.php', String.raw`<?php
use Lib\X;
use Lib\Y as Z;
use function Lib\help;
use Lib\Deep\{A, B as C, Sub\D as E};

function run($x) {
    $x->first();
    $x?->second();
    X::third();
}
`);
  const imports = [
    String.raw`Lib\X`, String.raw`Lib\Y`, String.raw`Lib\help`,
    String.raw`Lib\Deep\A`, String.raw`Lib\Deep\B`, String.raw`Lib\Deep\Sub\D`,
  ];
  assert.deepEqual(file.names('use').sort(), [...imports].sort());
  assert.deepEqual(file.refs('uses').sort(), [...imports].sort());
  assert.deepEqual(file.calls(file.node('run')), ['first', 'second', 'third']);
});

test('php_relative_names_and_interfaces', async () => {
  const file = await extract('bases.php', String.raw`<?php
class X extends namespace\Y implements I, \Lib\J, namespace\K {
    use namespace\T;
}
`);
  assert.deepEqual(file.refs('extends'), [String.raw`namespace\Y`]);
  assert.deepEqual(file.refs('implements'), ['I', String.raw`\Lib\J`, String.raw`namespace\K`]);
  assert.deepEqual(file.refs('uses'), [String.raw`namespace\T`]);
});
