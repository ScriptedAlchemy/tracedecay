const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, read, readsInPlace } = require('../support.cjs');

const vb = source => extract('test.vb', source);

test('test_vb_interface', async () => {
  const file = await vb(`
Interface ISerializable
    Function ToJson() As String
End Interface
`);
  assert.deepEqual(file.names('interface'), ['ISerializable']);
});

test('test_vb_struct', async () => {
  const file = await vb(`
Structure Point
    Public X As Double
    Public Y As Double
End Structure
`);
  assert.deepEqual(file.names('struct'), ['Point']);
});

test('test_vb_module', async () => {
  const file = await vb(`
Module Helpers
    Sub LogMessage(msg As String)
        Console.WriteLine(msg)
    End Sub
End Module
`);
  assert.deepEqual(file.names('module'), ['Helpers']);
});

test('test_vb_enum_with_variants', async () => {
  const file = await vb(`
Enum LogLevel
    Debug
    Info
    Warning
End Enum
`);
  assert.deepEqual(file.names('enum'), ['LogLevel']);
  assert.deepEqual(file.names('enum_variant'), ['Debug', 'Info', 'Warning']);
});

test('test_vb_methods', async () => {
  const file = await vb(`
Class Foo
    Public Function GetValue() As Integer
        Return 42
    End Function

    Public Sub DoWork()
        Console.WriteLine("working")
    End Sub
End Class
`);
  assert.deepEqual(file.names('method'), ['GetValue', 'DoWork']);
});

test('test_vb_constructor', async () => {
  const file = await vb(`
Class Foo
    Sub New(name As String)
        Console.WriteLine(name)
    End Sub
End Class
`);
  assert.deepEqual(file.names('constructor'), ['New']);
});

test('test_vb_properties', async () => {
  const file = await vb(`
Class Foo
    Public Property Name As String
    Public ReadOnly Property Id As Integer
End Class
`);
  assert.deepEqual(file.names('property'), ['Name', 'Id']);
});

test('test_vb_const', async () => {
  const file = await vb(`
Const MaxConnections As Integer = 100
`);
  assert.deepEqual(file.names('const'), ['MaxConnections']);
});

test('test_vb_method_visibility', async () => {
  const file = await vb(`
Class Foo
    Public Sub PublicMethod()
    End Sub

    Private Sub PrivateMethod()
    End Sub
End Class
`);
  assert.deepEqual(file.all('method').map(node => [node.name, node.visibility]),
    [['PublicMethod', 'public'], ['PrivateMethod', 'private']]);
});

test('test_vb_fields', async () => {
  const file = await vb(`
Class Foo
    Private _value As Integer
End Class
`);
  assert.deepEqual(file.names('field'), ['_value']);
});

test('test_vb_attributes_on_class_and_method', async () => {
  const file = await extract('attr.vb', `
<Serializable>
<Obsolete("message")>
Class MyClass
    <TestMethod>
    Sub DoSomething()
    End Sub
End Class
`);
  assert.deepEqual(file.names('annotation_usage'), ['Serializable', 'Obsolete', 'TestMethod']);
  assert.deepEqual(file.pairs('annotates'),
    [['Serializable', 'MyClass'], ['Obsolete', 'MyClass'], ['TestMethod', 'DoSomething']]);
  assert.deepEqual(file.refs('annotates'), ['Serializable', 'Obsolete', 'TestMethod']);
});

test('a field whose name begins with erializable is a field', async () => {
  const file = await extract('holder.vb',
    'Class Holder\n    Private erializable As Integer\n    Public erializableValue As Integer\nEnd Class\n');
  assert.deepEqual(file.names('field'), ['erializable', 'erializableValue']);
});

test('test_fixture_vbnet', async () => {
  const file = await fixture('sample.vb');
  assert.deepEqual(file.names('file'), ['sample.vb']);
  assert.deepEqual(file.names('use'), ['System', 'System.Collections.Generic']);
  assert.deepEqual(file.names('const'), ['MaxConnections']);
  assert.deepEqual(file.names('enum'), ['LogLevel']);
  assert.deepEqual(file.names('enum_variant'), ['Debug', 'Info', 'Warning', '[Error]']);
  assert.deepEqual(file.names('interface'), ['ISerializable']);
  assert.deepEqual(file.names('class'), ['Base', 'Connection']);
  assert.deepEqual(file.names('struct'), ['Point']);
  assert.deepEqual(file.names('module'), ['Helpers']);
  const children = Object.groupBy(file.pairs('contains'), ([owner]) => owner);
  const members = {
    Base: ['Name', 'New', 'Description', 'Validate'],
    Connection: ['Port', '_connected', 'New', 'Connect', 'Disconnect', 'IsConnected', 'ToJson'],
    Point: ['X', 'Y', 'Distance'],
    Helpers: ['LogMessage'],
  };
  for (const [owner, names] of Object.entries(members)) {
    assert.deepEqual(children[owner].map(([, name]) => name), names, owner);
  }
  assert.deepEqual(file.refs('extends'), ['Base']);
  assert.deepEqual(file.refs('implements'), ['ISerializable']);
  assert.deepEqual(file.calls(), [
    'Me.GetType', 'Debug.Assert', 'String.IsNullOrEmpty', 'MyBase.New', 'Console.WriteLine', 'Math.Sqrt',
    'Console.WriteLine',
  ]);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.vb', 'Class Tiny : End Class\n', line =>
    ['class', 'region.vb::Tiny', 'Tiny', 'public', `${line}:0-${line + 1}:0`, 'Class Tiny : End Class']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('Box.vb', `Imports System
Imports System.IO

<Serializable>
<Obsolete("old")>
' Holds a side.
Public Class Box
    Inherits Base
    Implements IOpener, IDisposable

    Private Shared count As Integer = 0, total As Integer
    Protected lid As Lid
    Friend ReadOnly Property Name As String
    Public Property Size() As Integer
        Get
            Return Measure()
        End Get
    End Property

    Public Event Opened()

    Public Sub New(name As String)
        MyBase.New(name)
    End Sub

    <Pure>
    Protected Function Open(name As String) As Side
        Return Grow(name.Trim(), New Lid())
    End Function

    Function Open() As Side
        Return Open("")
    End Function
End Class

Interface IOpener
    Function Open(name As String) As Side
End Interface

Structure Pair
    Implements IOpener

    Public A As Integer
End Structure

Public Enum Lid
    Flat
    Round = 2
End Enum

Module Tools
    Sub Run()
        Go()
    End Sub
End Module
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'Box.vb', 'Box.vb', 'public', '0:0-54:0', null],
      ['use', 'Box.vb::System', 'System', 'private', '0:0-1:0', 'Imports System'],
      ['use', 'Box.vb::System.IO', 'System.IO', 'private', '1:0-2:0', 'Imports System.IO'],
      // Only the attributes of classes and methods are nodes.
      ['annotation_usage', 'Box.vb::@Serializable', 'Serializable', 'private', '3:1-3:13', '<Serializable>'],
      ['annotation_usage', 'Box.vb::@Obsolete', 'Obsolete', 'private', '4:1-4:16', '<Obsolete("old")>'],
      // The attributes are outside of the class, and no modifier of a type counts.
      // A declaration ends after its last line.
      ['class', 'Box.vb::Box', 'Box', 'public', '6:0-34:0', 'Public Class Box'],
      // The grammar takes the interfaces for fields, which have no rows.
      [
        'field', 'Box.vb::Box::count', 'count', 'private', '10:4-11:0',
        'Private Shared count As Integer = 0, total As Integer',
      ],
      // Each declarator has the text of the whole declaration. Two nodes of one position are ordered by their IDs.
      [
        'field', 'Box.vb::Box::total', 'total', 'private', '10:4-11:0',
        'Private Shared count As Integer = 0, total As Integer',
      ],
      ['field', 'Box.vb::Box::lid', 'lid', 'pub_super', '11:4-12:0', 'Protected lid As Lid'],
      // The signature of a property is its name and type.
      ['property', 'Box.vb::Box::Name', 'Name', 'pub_crate', '12:4-13:0', 'Property Name As String'],
      ['property', 'Box.vb::Box::Size', 'Size', 'public', '13:4-18:0', 'Property Size As Integer'],
      // An event has no row.
      ['constructor', 'Box.vb::Box::New', 'New', 'public', '21:4-24:0', 'Public Sub New(name As String)'],
      // The attribute of a method is its first line, so it takes the place of the signature.
      ['method', 'Box.vb::Box::Open', 'Open', 'pub_super', '25:4-29:0', '<Pure>'],
      ['annotation_usage', 'Box.vb::Box::@Pure', 'Pure', 'private', '25:5-25:9', '<Pure>'],
      ['method', 'Box.vb::Box::Open', 'Open', 'private', '30:4-33:0', 'Function Open() As Side'],
      ['interface', 'Box.vb::IOpener', 'IOpener', 'public', '35:0-38:0', 'Interface IOpener'],
      // Without a modifier a member is private, also in an interface, a structure or a module.
      ['method', 'Box.vb::IOpener::Open', 'Open', 'private', '36:4-37:0', 'Function Open(name As String) As Side'],
      // What a structure implements has no rows.
      ['struct', 'Box.vb::Pair', 'Pair', 'public', '39:0-44:0', 'Structure Pair'],
      ['field', 'Box.vb::Pair::A', 'A', 'public', '42:4-43:0', 'Public A As Integer'],
      // The signature of an enum lacks its modifier.
      ['enum', 'Box.vb::Lid', 'Lid', 'public', '45:0-49:0', 'Enum Lid'],
      ['enum_variant', 'Box.vb::Lid::Flat', 'Flat', 'public', '46:4-47:0', 'Flat'],
      ['enum_variant', 'Box.vb::Lid::Round', 'Round', 'public', '47:4-48:0', 'Round = 2'],
      ['module', 'Box.vb::Tools', 'Tools', 'public', '50:0-55:0', 'Module Tools'],
      ['method', 'Box.vb::Tools::Run', 'Run', 'private', '51:4-54:0', 'Sub Run()'],
    ],
    edges: [
      ['contains', 'Box.vb', 'Box.vb::System', 0],
      ['contains', 'Box.vb', 'Box.vb::System.IO', 1],
      ['annotates', 'Box.vb::@Serializable', 'Box.vb::Box', 3],
      ['annotates', 'Box.vb::@Obsolete', 'Box.vb::Box', 4],
      ['contains', 'Box.vb', 'Box.vb::Box', 6],
      ['contains', 'Box.vb::Box', 'Box.vb::Box::count', 10],
      ['contains', 'Box.vb::Box', 'Box.vb::Box::total', 10],
      ['contains', 'Box.vb::Box', 'Box.vb::Box::lid', 11],
      ['contains', 'Box.vb::Box', 'Box.vb::Box::Name', 12],
      ['contains', 'Box.vb::Box', 'Box.vb::Box::Size', 13],
      ['contains', 'Box.vb::Box', 'Box.vb::Box::New', 21],
      ['annotates', 'Box.vb::Box::@Pure', 'Box.vb::Box::Open@25:4', 25],
      ['contains', 'Box.vb::Box', 'Box.vb::Box::Open@25:4', 25],
      ['contains', 'Box.vb::Box', 'Box.vb::Box::Open@30:4', 30],
      ['contains', 'Box.vb', 'Box.vb::IOpener', 35],
      ['contains', 'Box.vb::IOpener', 'Box.vb::IOpener::Open', 36],
      ['contains', 'Box.vb', 'Box.vb::Pair', 39],
      ['contains', 'Box.vb::Pair', 'Box.vb::Pair::A', 42],
      ['contains', 'Box.vb', 'Box.vb::Lid', 45],
      ['contains', 'Box.vb::Lid', 'Box.vb::Lid::Flat', 46],
      ['contains', 'Box.vb::Lid', 'Box.vb::Lid::Round', 47],
      ['contains', 'Box.vb', 'Box.vb::Tools', 50],
      ['contains', 'Box.vb::Tools', 'Box.vb::Tools::Run', 51],
    ],
    references: [
      ['uses', 'Box.vb::System', 'System', '0:0'],
      ['uses', 'Box.vb::System.IO', 'System.IO', '1:0'],
      ['annotates', 'Box.vb::@Serializable', 'Serializable', '3:1'],
      ['annotates', 'Box.vb::@Obsolete', 'Obsolete', '4:1'],
      // Bases are read from the lines of the class.
      ['extends', 'Box.vb::Box', 'Base', '7:0'],
      ['implements', 'Box.vb::Box', 'IDisposable', '8:0'],
      ['implements', 'Box.vb::Box', 'IOpener', '8:0'],
      // The calls of a property have no rows.
      ['calls', 'Box.vb::Box::New', 'MyBase.New', '22:8'],
      ['annotates', 'Box.vb::Box::@Pure', 'Pure', '25:5'],
      ['calls', 'Box.vb::Box::Open@25:4', 'Grow', '27:15'],
      ['calls', 'Box.vb::Box::Open@25:4', 'name.Trim', '27:20'],
      ['calls', 'Box.vb::Box::Open@30:4', 'Open', '31:15'],
      ['calls', 'Box.vb::Tools::Run', 'Go', '52:8'],
    ],
    lost: [
      // Every class with a base has a syntax error.
      'retained parse incomplete: [SyntaxErrors]; first Error at 8:14',
    ],
  });
});

test('constants outside of types are read from the damaged text', async () => {
  const file = await extract('Kit.vb', `Imports System

Public Const Wide As Integer = 9
Private Const Low As Integer = 1
`);
  assert.deepEqual(file.all('const').map(node => [node.name, node.visibility, node.signature]), [
    ['Wide', 'public', 'Public Const Wide As Integer = 9'],
    ['Low', 'private', 'Private Const Low As Integer = 1'],
  ]);
  const friend = await extract('Kit.vb', 'Friend Const Odd As Integer = 3\n');
  assert.deepEqual(friend.names('const'), []);
});

test('an unfinished base is no field', async () => {
  const file = await extract('Kit.vb', `Class Box
    Inherits
    Private lid As Lid
End Class
Class Lid
    Implements
End Class
`);
  assert.deepEqual(file.names('field'), ['lid']);
});

// Damaged parses are expected here, so these read without requiring a complete one.
const damaged = source => read('Kit.vb', source);

test('a class name keeps its letters outside ASCII', async () => {
  const file = await damaged('Class Café\nEnd Class\n');
  assert.deepEqual(file.names('class'), ['Café']);
});

test('implemented interfaces are relations and not fields', async () => {
  const file = await damaged('Class Box\n  Implements IRun, IStop\nEnd Class\n');
  assert.deepEqual(file.refs('implements'), ['IRun', 'IStop']);
  assert.deepEqual(file.names('field'), []);
});

test('a nested class keeps its base from the outer class', async () => {
  const file = await damaged('Class Outer\n  Class Nested\n    Inherits Base\n  End Class\nEnd Class\n');
  assert.deepEqual(file.names('class'), ['Outer']);
  assert.deepEqual(file.refs('extends'), []);
  assert.deepEqual(file.names('field'), []);
});

test('delegates are declarations', async () => {
  const file = await vb('Public Delegate Sub Handler()\nClass Box\n  Delegate Function Read() As Integer\nEnd Class\n');
  assert.deepEqual(file.names('delegate'), ['Handler', 'Read']);
  assert.deepEqual(file.pairs('contains').filter(([, name]) => name === 'Read'), [['Box', 'Read']]);
});

test('an interface extends its bases', async () => {
  const file = await damaged('Interface Child\n  Inherits Parent, Other\nEnd Interface\n');
  assert.deepEqual(file.refs('extends'), ['Other', 'Parent']);
  assert.deepEqual(file.names('field'), []);
});
