const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, padded } = require('../support.cjs');

const csharp = source => extract('test.cs', source);

test('test_cs_file_node_is_root', async () => {
  const file = await extract('src/Main.cs', 'public class Main {}');
  assert.deepEqual(file.names('file'), ['src/Main.cs']);
});

test('test_cs_namespace', async () => {
  const file = await csharp(`
namespace MyApp.Models
{
    public class User {}
}
`);
  assert.deepEqual(file.names('namespace'), ['MyApp.Models']);
});

test('test_cs_using_directive', async () => {
  const file = await csharp(`
using System;
using System.Collections.Generic;
using System.Linq;

public class Foo {}
`);
  assert.deepEqual(file.names('use'), ['System', 'System.Collections.Generic', 'System.Linq']);
});

test('test_cs_class', async () => {
  const file = await extract('Calculator.cs', `
namespace TestApp
{
    /// <summary>
    /// A simple calculator.
    /// </summary>
    public class Calculator
    {
        public int Add(int a, int b) { return a + b; }
    }
}
`);
  assert.deepEqual(file.all('class').map(node => [node.name, node.visibility]), [['Calculator', 'public']]);
});

test('test_cs_struct', async () => {
  const file = await csharp(`
public struct Point
{
    public int X;
    public int Y;
}
`);
  assert.deepEqual(file.all('struct').map(node => [node.name, node.visibility]), [['Point', 'public']]);
});

test('test_cs_interface', async () => {
  const file = await csharp(`
public interface IDrawable
{
    void Draw();
    double Area();
}
`);
  assert.deepEqual(file.names('interface'), ['IDrawable']);
});

test('test_cs_enum_with_members', async () => {
  const file = await csharp(`
public enum Color
{
    Red,
    Green,
    Blue
}
`);
  assert.deepEqual(file.names('enum'), ['Color']);
  assert.deepEqual(file.names('enum_variant'), ['Red', 'Green', 'Blue']);
});

test('test_cs_constructor', async () => {
  const file = await csharp(`
public class Person
{
    private string _name;
    public Person(string name)
    {
        _name = name;
    }
}
`);
  assert.deepEqual(file.names('constructor'), ['Person']);
});

test('test_cs_property', async () => {
  const file = await csharp(`
public class Config
{
    public string Name { get; set; }
    private int Port { get; set; }
}
`);
  assert.deepEqual(file.all('csharp_property').map(node => [node.name, node.visibility]),
    [['Name', 'public'], ['Port', 'private']]);
});

test('test_cs_field', async () => {
  const file = await csharp(`
public class Config
{
    public static readonly int MaxSize = 1024;
    private string _name;
    internal int _port;
}
`);
  assert.deepEqual(file.all('field').map(node => [node.name, node.visibility]),
    [['MaxSize', 'public'], ['_name', 'private'], ['_port', 'pub_crate']]);
});

test('test_cs_record', async () => {
  const file = await csharp(`
public record Person(string Name, int Age);
`);
  assert.deepEqual(file.all('record').map(node => [node.name, node.visibility]), [['Person', 'public']]);
});

test('test_cs_delegate', async () => {
  const file = await csharp(`
public delegate void EventHandler(object sender, EventArgs e);
`);
  assert.deepEqual(file.all('delegate').map(node => [node.name, node.visibility]), [['EventHandler', 'public']]);
});

test('test_cs_event', async () => {
  const file = await csharp(`
public class Button
{
    public event EventHandler Click;
}
`);
  assert.deepEqual(file.all('event').map(node => [node.name, node.visibility]), [['Click', 'public']]);
});

test('test_cs_attribute', async () => {
  const file = await csharp(`
public class Foo
{
    [Obsolete("Use NewMethod instead")]
    public void OldMethod() {}

    [Serializable]
    public void NewMethod() {}
}
`);
  assert.deepEqual(file.names('annotation_usage'), ['Obsolete', 'Serializable']);
  assert.deepEqual(file.pairs('annotates'), [['Obsolete', 'OldMethod'], ['Serializable', 'NewMethod']]);
});

test('test_cs_attribute_inside_preprocessor_conditional', async () => {
  const file = await csharp(`
public class Foo
{
#if DEBUG
    [Conditional("DEBUG")]
#elif TRACE
    [Traced]
#else
    [Obsolete]
#endif
    public void Log() {}
}
`);
  // Every branch counts, because no symbols are defined here.
  assert.deepEqual(file.pairs('annotates'), [['Conditional', 'Log'], ['Traced', 'Log'], ['Obsolete', 'Log']]);
});

test('test_cs_inheritance', async () => {
  const file = await csharp(`
public interface IAnimal
{
    void Speak();
}

public class Animal
{
    public virtual void Eat() {}
}

public class Dog : Animal, IAnimal
{
    public void Speak() {}
}
`);
  assert.deepEqual(file.refs('extends'), ['Animal']);
  assert.deepEqual(file.refs('implements'), ['IAnimal']);
});

test('test_cs_visibility', async () => {
  const file = await csharp(`
public class Foo
{
    public void PubMethod() {}
    private void PrivMethod() {}
    internal void InternalMethod() {}
    protected void ProtectedMethod() {}
}
`);
  assert.deepEqual(file.all('method').map(node => [node.name, node.visibility]), [
    ['PubMethod', 'public'], ['PrivMethod', 'private'], ['InternalMethod', 'pub_crate'], ['ProtectedMethod', 'pub_super'],
  ]);
});

test('test_cs_async_method', async () => {
  const file = await csharp(`
public class Service
{
    public async Task<string> FetchDataAsync()
    {
        return await Task.FromResult("data");
    }
    public void SyncMethod() {}
}
`);
  assert.deepEqual(file.all('method').map(node => [node.name, node.async]),
    [['FetchDataAsync', true], ['SyncMethod', false]]);
});

test('test_cs_contains_edges', async () => {
  const file = await csharp(`
public class Foo
{
    private int _x;
    public string Name { get; set; }
    public void Bar() {}
}
`);
  assert.deepEqual(file.pairs('contains'), [['test.cs', 'Foo'], ['Foo', '_x'], ['Foo', 'Name'], ['Foo', 'Bar']]);
});

test('test_cs_qualified_names', async () => {
  const file = await extract('src/Service.cs', `
namespace MyApp
{
    public class Service
    {
        public void Run() {}
    }
}
`);
  assert.deepEqual(file.all('method').map(node => node.qualifiedName), ['src/Service.cs::MyApp::Service::Run']);
});

test('csharp_declaration_line_is_past_its_attributes', async () => {
  const file = await extract('Circle.cs', `[Serializable]
public class Circle {
[Obsolete]
private double r;

[Obsolete]
[Pure]
public double Area() { return r; }

#if DEBUG
[Pure]
#endif
public string Name() { return "c"; }
}
`);
  assert.deepEqual(file.all('class', 'field', 'method').map(node => [node.name, node.startLine, node.attrsLine]),
    [['Circle', 1, 0], ['r', 3, 2], ['Area', 7, 5], ['Name', 12, 9]]);
});

test('test_fixture_csharp', async () => {
  const file = await fixture('sample.cs');
  const kinds = {
    namespace: ['SampleApp.Models'],
    use: ['System', 'System.Collections.Generic', 'System.Threading.Tasks'],
    enum: ['LogLevel'],
    record: ['AppConfig'],
    delegate: ['StatusChangedHandler'],
    interface: ['IEntity', 'IRepository'],
    annotation_usage: ['AttributeUsage', 'Cacheable'],
    class: ['CacheableAttribute', 'Entity', 'User'],
    method: [
      'Validate', 'FindByIdAsync', 'GetAllAsync', 'Validate', 'Validate', 'FetchProfileAsync', 'LogAction', 'DistanceTo',
    ],
    constructor: ['CacheableAttribute', 'Entity', 'User', 'Point'],
    csharp_property: [
      'Id', 'Count', 'TtlSeconds', 'Id', 'CreatedAt', 'Name', 'Level', 'IsActive', 'InstanceCount', 'X', 'Y',
    ],
    event: ['StatusChanged'],
    field: ['_email', '_instanceCount'],
    struct: ['Point'],
  };
  for (const [kind, names] of Object.entries(kinds)) assert.deepEqual(file.names(kind), names, kind);
  assert.deepEqual(file.all('field').map(node => node.visibility), ['private', 'private']);
  assert.deepEqual(file.nodes.filter(node => node.visibility === 'pub_crate').map(node => node.name), ['Level']);
  assert.equal(file.node('FetchProfileAsync', 'method').async, true);
  // The first base of a class is its base class, also when it is an interface.
  assert.deepEqual(file.refs('extends'), ['Attribute', 'IEntity', 'Entity']);
  assert.deepEqual(file.calls(), [
    'string.IsNullOrWhiteSpace', '_email.Contains', 'Task.Delay', 'Console.WriteLine', 'StatusChanged?.Invoke',
    'new Dictionary<string, object>', 'Level.ToString', 'Console.WriteLine', 'Math.Sqrt',
  ]);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'public class Tiny {}\n');
  const file = await extract('region.cs', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.cs', 'region.cs', 'public', `0:0-${lines}:0`, null],
      ['class', 'region.cs::Tiny', 'Tiny', 'public', `${lines}:0-${lines}:20`, 'public class Tiny'],
    ],
    edges: [
      ['contains', 'region.cs', 'region.cs::Tiny', lines],
    ],
  });
  file.assertBorrowed();
});

// Every row that a small file has.
test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('Box.cs', `using System;
using static System.Math;
using Alias = System.Collections.Generic.List<int>;

namespace Kit.Boxes
{
    [Serializable]
    [Obsolete("old")]
    public class Box<T> : Base<T>, IOpener where T : Side
    {
        private const int Limit = 8, Floor = 1;
        [NonSerialized]
        protected internal List<Side> sides = Load();
        public event Opened OnOpen, OnShut;
        event Opened Jammed { add { } remove { } }
        [Pure]
        public string Name { get; set; }

        [Inject]
        public Box(Side side) : base(side) { sides = new List<Side>(); }

        [System.Pure]
        public async Task<Side> Open(string name, params int[] rest)
        {
            void Later() { Hidden(); }
            return await Grow(Max(Limit, 1), name?.Trim());
        }

        public Task<Side> Open() => Open("");
        private class Hinge { }
    }

    public interface IOpener : IDisposable { Side Open(string name); }

    [Obsolete]
    internal struct Pair : IEquatable<Pair> { public int A; }

    public record Point(int X, int Y) : Two;

    public enum Lid : byte
    {
        Flat,
        [Obsolete]
        Round = 2,
    }

    public delegate void Opened(object sender);
}
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'Box.cs', 'Box.cs', 'public', '0:0-47:0', null],
      ['use', 'Box.cs::System', 'System', 'private', '0:0-0:13', 'using System;'],
      ['use', 'Box.cs::System.Math', 'System.Math', 'private', '1:0-1:25', 'using static System.Math;'],
      // The name of an alias is all of its text.
      [
        'use', 'Box.cs::Alias = System.Collections.Generic.List<int>', 'Alias = System.Collections.Generic.List<int>',
        'private', '2:0-2:51', 'using Alias = System.Collections.Generic.List<int>;',
      ],
      ['namespace', 'Box.cs::Kit.Boxes', 'Kit.Boxes', 'public', '4:0-47:1', 'namespace Kit.Boxes'],
      // Only the attributes of classes, methods and constructors are nodes, not those of fields, properties,
      // structs and enum members.
      ['annotation_usage', 'Box.cs::Kit.Boxes::@Serializable', 'Serializable', 'public', '6:5-6:17', 'Serializable'],
      ['annotation_usage', 'Box.cs::Kit.Boxes::@Obsolete', 'Obsolete', 'public', '7:5-7:20', 'Obsolete("old")'],
      // A declaration starts below its attributes. Its ID and signature start above them.
      [
        'class', 'Box.cs::Kit.Boxes::Box', 'Box', 'public', '8:4-30:5',
        '[Serializable]\n    [Obsolete("old")]\n    public class Box<T> : Base<T>, IOpener where T : Side',
        { attrsLine: 6 },
      ],
      // Each declarator has the text of the whole declaration.
      // Two nodes of one position are ordered by their IDs.
      [
        'field', 'Box.cs::Kit.Boxes::Box::Floor', 'Floor', 'private', '10:8-10:47',
        'private const int Limit = 8, Floor = 1;',
      ],
      [
        'field', 'Box.cs::Kit.Boxes::Box::Limit', 'Limit', 'private', '10:8-10:47',
        'private const int Limit = 8, Floor = 1;',
      ],
      // The first word of `protected internal` counts. Initial values have no calls.
      [
        'field', 'Box.cs::Kit.Boxes::Box::sides', 'sides', 'pub_super', '12:8-12:53',
        '[NonSerialized]\n        protected internal List<Side> sides = Load();', { attrsLine: 11 },
      ],
      // Of several events in one declaration only the first has a row.
      ['event', 'Box.cs::Kit.Boxes::Box::OnOpen', 'OnOpen', 'public', '13:8-13:43', 'public event Opened OnOpen, OnShut;'],
      [
        'event', 'Box.cs::Kit.Boxes::Box::Jammed', 'Jammed', 'private', '14:8-14:50',
        'event Opened Jammed { add { } remove { } }',
      ],
      // The signature of a property is its type and name.
      ['csharp_property', 'Box.cs::Kit.Boxes::Box::Name', 'Name', 'public', '16:8-16:40', 'string Name', { attrsLine: 15 }],
      ['annotation_usage', 'Box.cs::Kit.Boxes::Box::@Inject', 'Inject', 'public', '18:9-18:15', 'Inject'],
      [
        'constructor', 'Box.cs::Kit.Boxes::Box::Box', 'Box', 'public', '19:8-19:72',
        '[Inject]\n        public Box(Side side) : base(side)', { attrsLine: 18 },
      ],
      ['annotation_usage', 'Box.cs::Kit.Boxes::Box::@System.Pure', 'System.Pure', 'public', '21:9-21:20', 'System.Pure'],
      [
        'method', 'Box.cs::Kit.Boxes::Box::Open', 'Open', 'public', '22:8-26:9',
        '[System.Pure]\n        public async Task<Side> Open(string name, params int[] rest)',
        { async: true, attrsLine: 21 },
      ],
      // An expression body is part of the signature.
      ['method', 'Box.cs::Kit.Boxes::Box::Open', 'Open', 'public', '28:8-28:45', 'public Task<Side> Open() => Open("")'],
      ['inner_class', 'Box.cs::Kit.Boxes::Box::Hinge', 'Hinge', 'private', '29:8-29:31', 'private class Hinge'],
      [
        'interface', 'Box.cs::Kit.Boxes::IOpener', 'IOpener', 'public', '32:4-32:70',
        'public interface IOpener : IDisposable',
      ],
      // Members of an interface are public in C#, but only a modifier counts here.
      ['method', 'Box.cs::Kit.Boxes::IOpener::Open', 'Open', 'private', '32:45-32:68', 'Side Open(string name)'],
      [
        'struct', 'Box.cs::Kit.Boxes::Pair', 'Pair', 'pub_crate', '35:4-35:61',
        '[Obsolete]\n    internal struct Pair : IEquatable<Pair>', { attrsLine: 34 },
      ],
      ['field', 'Box.cs::Kit.Boxes::Pair::A', 'A', 'public', '35:46-35:59', 'public int A;'],
      // The base of a record has no row.
      ['record', 'Box.cs::Kit.Boxes::Point', 'Point', 'public', '37:4-37:44', 'public record Point(int X, int Y) : Two'],
      ['enum', 'Box.cs::Kit.Boxes::Lid', 'Lid', 'public', '39:4-44:5', 'public enum Lid : byte'],
      ['enum_variant', 'Box.cs::Kit.Boxes::Lid::Flat', 'Flat', 'public', '41:8-41:12', 'Flat'],
      [
        'enum_variant', 'Box.cs::Kit.Boxes::Lid::Round', 'Round', 'public', '43:8-43:17',
        '[Obsolete]\n        Round = 2', { attrsLine: 42 },
      ],
      [
        'delegate', 'Box.cs::Kit.Boxes::Opened', 'Opened', 'public', '46:4-46:47',
        'public delegate void Opened(object sender)',
      ],
    ],
    edges: [
      ['contains', 'Box.cs', 'Box.cs::System', 0],
      ['contains', 'Box.cs', 'Box.cs::System.Math', 1],
      ['contains', 'Box.cs', 'Box.cs::Alias = System.Collections.Generic.List<int>', 2],
      ['contains', 'Box.cs', 'Box.cs::Kit.Boxes', 4],
      ['annotates', 'Box.cs::Kit.Boxes::@Serializable', 'Box.cs::Kit.Boxes::Box', 6],
      ['contains', 'Box.cs::Kit.Boxes', 'Box.cs::Kit.Boxes::@Serializable', 6],
      ['annotates', 'Box.cs::Kit.Boxes::@Obsolete', 'Box.cs::Kit.Boxes::Box', 7],
      ['contains', 'Box.cs::Kit.Boxes', 'Box.cs::Kit.Boxes::@Obsolete', 7],
      ['contains', 'Box.cs::Kit.Boxes', 'Box.cs::Kit.Boxes::Box', 8],
      ['contains', 'Box.cs::Kit.Boxes::Box', 'Box.cs::Kit.Boxes::Box::Floor', 10],
      ['contains', 'Box.cs::Kit.Boxes::Box', 'Box.cs::Kit.Boxes::Box::Limit', 10],
      ['contains', 'Box.cs::Kit.Boxes::Box', 'Box.cs::Kit.Boxes::Box::sides', 12],
      ['contains', 'Box.cs::Kit.Boxes::Box', 'Box.cs::Kit.Boxes::Box::OnOpen', 13],
      ['contains', 'Box.cs::Kit.Boxes::Box', 'Box.cs::Kit.Boxes::Box::Jammed', 14],
      ['contains', 'Box.cs::Kit.Boxes::Box', 'Box.cs::Kit.Boxes::Box::Name', 16],
      ['annotates', 'Box.cs::Kit.Boxes::Box::@Inject', 'Box.cs::Kit.Boxes::Box::Box', 18],
      ['contains', 'Box.cs::Kit.Boxes::Box', 'Box.cs::Kit.Boxes::Box::@Inject', 18],
      ['contains', 'Box.cs::Kit.Boxes::Box', 'Box.cs::Kit.Boxes::Box::Box', 19],
      ['annotates', 'Box.cs::Kit.Boxes::Box::@System.Pure', 'Box.cs::Kit.Boxes::Box::Open@22:8', 21],
      ['contains', 'Box.cs::Kit.Boxes::Box', 'Box.cs::Kit.Boxes::Box::@System.Pure', 21],
      ['contains', 'Box.cs::Kit.Boxes::Box', 'Box.cs::Kit.Boxes::Box::Open@22:8', 22],
      ['contains', 'Box.cs::Kit.Boxes::Box', 'Box.cs::Kit.Boxes::Box::Open@28:8', 28],
      ['contains', 'Box.cs::Kit.Boxes::Box', 'Box.cs::Kit.Boxes::Box::Hinge', 29],
      ['contains', 'Box.cs::Kit.Boxes::IOpener', 'Box.cs::Kit.Boxes::IOpener::Open', 32],
      ['contains', 'Box.cs::Kit.Boxes', 'Box.cs::Kit.Boxes::IOpener', 32],
      ['contains', 'Box.cs::Kit.Boxes', 'Box.cs::Kit.Boxes::Pair', 35],
      ['contains', 'Box.cs::Kit.Boxes::Pair', 'Box.cs::Kit.Boxes::Pair::A', 35],
      ['contains', 'Box.cs::Kit.Boxes', 'Box.cs::Kit.Boxes::Point', 37],
      ['contains', 'Box.cs::Kit.Boxes', 'Box.cs::Kit.Boxes::Lid', 39],
      ['contains', 'Box.cs::Kit.Boxes::Lid', 'Box.cs::Kit.Boxes::Lid::Flat', 41],
      ['contains', 'Box.cs::Kit.Boxes::Lid', 'Box.cs::Kit.Boxes::Lid::Round', 43],
      ['contains', 'Box.cs::Kit.Boxes', 'Box.cs::Kit.Boxes::Opened', 46],
    ],
    references: [
      ['uses', 'Box.cs::System', 'System', '0:0'],
      ['uses', 'Box.cs::System.Math', 'System.Math', '1:0'],
      [
        'uses', 'Box.cs::Alias = System.Collections.Generic.List<int>', 'Alias = System.Collections.Generic.List<int>',
        '2:0',
      ],
      // The first base of a class extends it, and the others implement.
      ['extends', 'Box.cs::Kit.Boxes::Box', 'Base<T>', '8:26'],
      ['implements', 'Box.cs::Kit.Boxes::Box', 'IOpener', '8:35'],
      ['calls', 'Box.cs::Kit.Boxes::Box::Box', 'new List<Side>', '19:53'],
      // A local function gives its calls to the method around it.
      ['calls', 'Box.cs::Kit.Boxes::Box::Open@22:8', 'Hidden', '24:27'],
      ['calls', 'Box.cs::Kit.Boxes::Box::Open@22:8', 'Grow', '25:25'],
      ['calls', 'Box.cs::Kit.Boxes::Box::Open@22:8', 'Max', '25:30'],
      ['calls', 'Box.cs::Kit.Boxes::Box::Open@22:8', 'name?.Trim', '25:45'],
      ['calls', 'Box.cs::Kit.Boxes::Box::Open@28:8', 'Open', '28:36'],
      ['implements', 'Box.cs::Kit.Boxes::IOpener', 'IDisposable', '32:31'],
      ['implements', 'Box.cs::Kit.Boxes::Pair', 'IEquatable<Pair>', '35:27'],
    ],
  });
});

test('a namespace without braces holds nothing', async () => {
  const file = await extract('Kit.cs', `namespace Kit;

class Box
{
    void Go() {}
}
`);
  // What follows it belongs to the file, and its qualified names lack the namespace.
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'Kit.cs', 'Kit.cs', 'public', '0:0-5:0', null],
      ['namespace', 'Kit.cs::Kit', 'Kit', 'public', '0:0-0:14', 'namespace Kit'],
      ['class', 'Kit.cs::Box', 'Box', 'private', '2:0-5:1', 'class Box'],
      ['method', 'Kit.cs::Box::Go', 'Go', 'private', '4:4-4:16', 'void Go()'],
    ],
    edges: [
      ['contains', 'Kit.cs', 'Kit.cs::Kit', 0],
      ['contains', 'Kit.cs', 'Kit.cs::Box', 2],
      ['contains', 'Kit.cs::Box', 'Kit.cs::Box::Go', 4],
    ],
  });
});

test('a method outside of types is a function', async () => {
  const file = await extract('Kit.cs', 'namespace Kit { async void Go() { Run(); } }\n');
  assert.deepEqual(file.all('function', 'method').map(node => [node.kind, node.qualifiedName, node.async]),
    [['function', 'Kit.cs::Kit::Go', true]]);
  assert.deepEqual(file.callsByOwner(), [['function', 'Go', 0, ['Run']]]);
});

test('an attribute without a declaration annotates nothing', async () => {
  const file = await extract('Kit.cs', `class Box
{
#if X
    [Pure]
#endif
}
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'Kit.cs', 'Kit.cs', 'public', '0:0-5:0', null],
      ['class', 'Kit.cs::Box', 'Box', 'private', '0:0-5:1', 'class Box'],
      // Unlike an attribute of a declaration, it is private, has a reference and keeps its brackets.
      ['annotation_usage', 'Kit.cs::Box::@Pure', 'Pure', 'private', '3:5-3:9', '[Pure]'],
    ],
    edges: [['contains', 'Kit.cs', 'Kit.cs::Box', 0]],
    references: [['annotates', 'Kit.cs::Box::@Pure', 'Pure', '3:5']],
    lost: ['retained parse incomplete: [SyntaxErrors]; first Error at 3:1'],
  });
});
