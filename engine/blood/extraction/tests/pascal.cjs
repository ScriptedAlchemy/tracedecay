const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, readsInPlace } = require('../support.cjs');

const pascal = source => extract('test.pas', source);

/** A unit whose interface section holds `text`. */
const unit = (text, implementation = '') =>
  pascal(`unit Test;\n\ninterface\n\n${text}\n\nimplementation\n\n${implementation}end.`);

test('test_fixture_pascal', async () => {
  const file = await fixture('sample.pas');
  assert.deepEqual(file.names('pascal_unit'), ['SampleUnit']);
  assert.deepEqual(file.names('use'), ['SysUtils', 'Classes']);
  assert.deepEqual(file.names('const'), ['MaxRetries', 'AppName']);
  assert.deepEqual(file.names('pascal_record'), ['TPoint']);
  assert.deepEqual(file.names('interface'), ['ISerializable']);
  assert.deepEqual(file.names('class'), ['TEntity', 'TUser']);
  assert.deepEqual(file.members('TEntity'),
    ['FId', 'FCreatedAt', 'GetId', 'Create', 'Destroy', 'Validate', 'Id', 'CreatedAt']);
  assert.deepEqual(file.names('function'),
    ['ToJSON', 'GetId', 'Validate', 'Validate', 'ToJSON', 'FetchProfile', 'PointDistance']);
  assert.deepEqual(file.names('procedure'), ['LogAction', 'LogMessage']);
  assert.deepEqual(file.names('property'), ['Id', 'CreatedAt', 'Name', 'Level']);
  assert.deepEqual(file.members('TPoint'), ['X', 'Y']);
  assert.deepEqual(file.all('field').filter(node => node.visibility === 'private').map(node => node.name),
    ['FId', 'FCreatedAt', 'FName', 'FEmail', 'FLevel']);
});

test('test_pascal_program_declaration', async () => {
  const file = await pascal('program HelloWorld;\nbegin\nend.');
  assert.deepEqual(file.all('pascal_program').map(node => [node.name, node.signature]), [['HelloWorld', 'program HelloWorld']]);
});

test('test_pascal_program_contains_edge', async () => {
  const file = await pascal('program HelloWorld;\nbegin\nend.');
  assert.deepEqual(file.pairs('contains'), [['test.pas', 'HelloWorld']]);
  assert.deepEqual(file.nodes.map(node => node.kind), ['file', 'pascal_program']);
});

test('test_pascal_unit_declaration', async () => {
  const file = await pascal('unit MyUnit;\n\ninterface\n\nimplementation\n\nend.');
  assert.deepEqual(file.all('pascal_unit').map(node => [node.name, node.signature]), [['MyUnit', 'unit MyUnit']]);
});

test('test_pascal_uses_in_implementation', async () => {
  const file = await pascal('unit Test;\n\ninterface\n\nuses SysUtils;\n\nimplementation\n\nuses Math;\n\nend.');
  assert.deepEqual(file.names('use'), ['SysUtils', 'Math']);
});

test('test_pascal_uses_unresolved_refs', async () => {
  const file = await unit('uses SysUtils;');
  assert.deepEqual(file.refs('uses'), ['SysUtils']);
});

test('test_pascal_function_extraction', async () => {
  const file = await pascal(`program Test;

function Add(a, b: Integer): Integer;
begin
  Result := a + b;
end;

begin
end.`);
  assert.deepEqual(file.all('function').map(node => [node.name, node.signature]),
    [['Add', 'function Add(a, b: Integer): Integer']]);
});

test('test_pascal_procedure_extraction', async () => {
  const file = await pascal(`program Test;

procedure PrintHello;
begin
  WriteLn('Hello');
end;

begin
end.`);
  assert.deepEqual(file.names('procedure'), ['PrintHello']);
});

test('test_pascal_class_extends', async () => {
  const file = await unit('type\n  TMyClass = class(TObject)\n  end;');
  assert.deepEqual(file.refs('extends', file.node('TMyClass')), ['TObject']);
});

test('test_pascal_record_fields', async () => {
  const file = await unit('type\n  TPoint = record\n    X: Integer;\n    Y: Integer;\n  end;');
  assert.deepEqual(file.names('field'), ['X', 'Y']);
});

const OPENER = 'type\n  IMyInterface = interface\n    procedure DoSomething;\n    function GetValue: Integer;\n  end;';

test('test_pascal_interface_type_extraction', async () => {
  const file = await unit(OPENER);
  assert.deepEqual(file.names('interface'), ['IMyInterface']);
});

test('test_pascal_interface_methods', async () => {
  const file = await unit(OPENER);
  assert.deepEqual(file.names('procedure'), ['DoSomething']);
  assert.deepEqual(file.names('function'), ['GetValue']);
});

test('test_pascal_class_method_declarations', async () => {
  const file = await unit('type\n  TMyClass = class\n  public\n    procedure DoSomething;\n    function GetName: string;\n  end;');
  assert.deepEqual(file.names('procedure'), ['DoSomething']);
  assert.deepEqual(file.names('function'), ['GetName']);
});

test('test_pascal_constructor_extraction', async () => {
  const file = await unit('type\n  TMyClass = class\n  public\n    constructor Create;\n  end;',
    'constructor TMyClass.Create;\nbegin\nend;\n\n');
  // The declaration and the body.
  assert.deepEqual(file.names('constructor'), ['Create', 'Create']);
});

test('test_pascal_destructor_extraction', async () => {
  const file = await unit('type\n  TMyClass = class\n  public\n    destructor Destroy; override;\n  end;',
    'destructor TMyClass.Destroy;\nbegin\n  inherited;\nend;\n\n');
  assert.deepEqual(file.names('method'), ['Destroy', 'Destroy']);
});

test('test_pascal_type_alias_extraction', async () => {
  const file = await unit('type\n  TMyInteger = Integer;');
  assert.deepEqual(file.names('type_alias'), ['TMyInteger']);
});

test('test_pascal_const_extraction', async () => {
  const file = await unit('const\n  MAX_VALUE = 100;\n  PI_APPROX = 3.14;');
  assert.deepEqual(file.names('const'), ['MAX_VALUE', 'PI_APPROX']);
});

test('test_pascal_var_extraction', async () => {
  const file = await unit('var\n  GlobalVar: Integer;');
  assert.deepEqual(file.names('static'), ['GlobalVar']);
});

test('test_pascal_property_extraction', async () => {
  const file = await unit(`type
  TMyClass = class
  private
    FName: string;
  public
    property Name: string read FName write FName;
  end;`);
  assert.deepEqual(file.all('property').map(node => [node.name, node.visibility]), [['Name', 'public']]);
});

test('test_pascal_visibility_public', async () => {
  const file = await unit('type\n  TMyClass = class\n  public\n    procedure PubMethod;\n  end;');
  assert.equal(file.node('PubMethod').visibility, 'public');
});

test('test_pascal_visibility_private', async () => {
  const file = await unit('type\n  TMyClass = class\n  private\n    FField: Integer;\n  end;');
  assert.equal(file.node('FField').visibility, 'private');
});

test('test_pascal_visibility_protected', async () => {
  const file = await unit('type\n  TMyClass = class\n  protected\n    procedure ProtMethod;\n  end;');
  assert.equal(file.node('ProtMethod').visibility, 'pub_super');
});

test('test_pascal_call_site_tracking', async () => {
  const file = await pascal(`program Test;

procedure DoSomething;
begin
  WriteLn('Hello');
  DoOtherThing;
end;

begin
end.`);
  assert.deepEqual(file.calls(file.node('DoSomething')), ['WriteLn', 'DoOtherThing']);
});

const CLASS = 'type\n  TMyClass = class\n  public\n    procedure DoSomething;\n  end;';

test('test_pascal_contains_edges', async () => {
  const file = await unit(CLASS);
  assert.deepEqual(file.nodes.map(node => [node.kind, node.name]),
    [['file', 'test.pas'], ['pascal_unit', 'Test'], ['class', 'TMyClass'], ['procedure', 'DoSomething']]);
  assert.deepEqual(file.pairs('contains'), [['test.pas', 'Test'], ['Test', 'TMyClass'], ['TMyClass', 'DoSomething']]);
});

test('test_pascal_record_contains_fields', async () => {
  const file = await unit('type\n  TPoint = record\n    X: Integer;\n    Y: Integer;\n  end;');
  assert.deepEqual(file.names('pascal_record'), ['TPoint']);
  assert.deepEqual(file.members('TPoint'), ['X', 'Y']);
});

test('test_pascal_implementation_method', async () => {
  const file = await unit(CLASS, "procedure TMyClass.DoSomething;\nbegin\n  WriteLn('Hello');\nend;\n\n");
  // The body of a method is a method. Its declaration stays a procedure.
  assert.deepEqual(file.names('method'), ['DoSomething']);
});

test('test_pascal_implementation_method_receives_class', async () => {
  const file = await unit(CLASS, 'procedure TMyClass.DoSomething;\nbegin\nend;\n\n');
  assert.deepEqual(file.refs('receives', file.node('DoSomething', 'method')), ['TMyClass']);
});

test('test_pascal_comprehensive_unit', async () => {
  const file = await pascal(`unit MyUnit;

interface

uses SysUtils, Classes;

type
  TMyClass = class(TObject)
  private
    FName: string;
  public
    constructor Create(const AName: string);
    destructor Destroy; override;
    procedure DoSomething;
    function GetName: string;
    property Name: string read FName write FName;
  end;

  TMyRecord = record
    X: Integer;
    Y: Integer;
  end;

  TMyAlias = Integer;

const
  MAX_VALUE = 100;

var
  GlobalVar: Integer;

implementation

uses Math;

constructor TMyClass.Create(const AName: string);
begin
  inherited Create;
  FName := AName;
end;

destructor TMyClass.Destroy;
begin
  inherited;
end;

procedure TMyClass.DoSomething;
begin
  WriteLn(FName);
end;

function TMyClass.GetName: string;
begin
  Result := FName;
end;

end.`);
  assert.deepEqual(file.names('file'), ['test.pas']);
  assert.deepEqual(file.names('use'), ['SysUtils', 'Classes', 'Math']);
  const kinds = { TMyClass: 'class', TMyRecord: 'pascal_record', TMyAlias: 'type_alias', MAX_VALUE: 'const',
    GlobalVar: 'static', Name: 'property', FName: 'field', MyUnit: 'pascal_unit' };
  for (const [name, kind] of Object.entries(kinds)) assert.equal(file.node(name).kind, kind, name);
  assert.deepEqual(file.pairs('contains'), [
    ['test.pas', 'MyUnit'], ['MyUnit', 'SysUtils'], ['MyUnit', 'Classes'], ['MyUnit', 'TMyClass'],
    ...['FName', 'Create', 'Destroy', 'DoSomething', 'GetName', 'Name'].map(name => ['TMyClass', name]),
    ['MyUnit', 'TMyRecord'], ['TMyRecord', 'X'], ['TMyRecord', 'Y'],
    ...['TMyAlias', 'MAX_VALUE', 'GlobalVar', 'Math', 'Create', 'Destroy', 'DoSomething', 'GetName'].map(name => ['MyUnit', name]),
  ]);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.pas', 'program Tiny; begin end.\n', line =>
    ['pascal_program', 'region.pas::Tiny', 'Tiny', 'public', `${line}:0-${line}:24`, 'program Tiny']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit.pas', `unit Kit;

interface

uses SysUtils, Kit.Shapes;

const
  Limit = 8;

type
  TSide = Integer;

  TPair = record
    Left, Right: TSide;
  end;

  IOpener = interface
    procedure Open;
    function IsOpen: Boolean;
  end;

  TBase = class
  end;

  TBox = class(TBase, IOpener)
    FId: Integer;
  private
    FWidth: Integer;
  protected
    procedure Check; virtual;
  public
    constructor Create(AWidth: Integer); overload;
    constructor Create; overload;
    destructor Destroy; override;
    function Area: Integer;
    property Width: Integer read FWidth;
  end;

var
  Count: Integer;

implementation

uses Math;

const
  Hidden = 1;

constructor TBox.Create(AWidth: Integer);
begin
  inherited Create;
  FWidth := Max(AWidth, Scale(1));
  Check;
end;

destructor TBox.Destroy;
begin
  inherited;
end;

function TBox.Area: Integer;
begin
  Result := FWidth * FWidth;
  if Result > Limit then exit;
end;

procedure Log(const Text: string);
begin
  WriteLn(Text);
  Flush;
  Exit;
end;

end.
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.pas', 'kit.pas', 'public', '0:0-73:0', null],
      ['pascal_unit', 'kit.pas::Kit', 'Kit', 'public', '0:0-73:4', 'unit Kit'],
      ['use', 'kit.pas::Kit::SysUtils', 'SysUtils', 'private', '4:5-4:13', 'uses SysUtils'],
      // A unit name with dots is cut to its first part.
      ['use', 'kit.pas::Kit::Kit', 'Kit', 'private', '4:15-4:25', 'uses Kit'],
      ['const', 'kit.pas::Kit::Limit', 'Limit', 'public', '7:2-7:12', 'Limit = 8'],
      ['type_alias', 'kit.pas::Kit::TSide', 'TSide', 'public', '10:2-10:18', 'TSide = Integer'],
      ['pascal_record', 'kit.pas::Kit::TPair', 'TPair', 'public', '12:2-14:6', 'TPair = record'],
      // Of several names in one line only the first has a row.
      ['field', 'kit.pas::Kit::TPair::Left', 'Left', 'public', '13:4-13:23', 'Left, Right: TSide'],
      ['interface', 'kit.pas::Kit::IOpener', 'IOpener', 'public', '16:2-19:6', 'IOpener = interface'],
      ['procedure', 'kit.pas::Kit::IOpener::Open', 'Open', 'public', '17:4-17:19', 'procedure Open'],
      ['function', 'kit.pas::Kit::IOpener::IsOpen', 'IsOpen', 'public', '18:4-18:29', 'function IsOpen: Boolean'],
      ['class', 'kit.pas::Kit::TBase', 'TBase', 'public', '21:2-22:6', 'TBase = class'],
      // Of the bases only the first is kept.
      ['class', 'kit.pas::Kit::TBox', 'TBox', 'public', '24:2-36:6', 'TBox = class(TBase)'],
      // Members before the first section are public.
      ['field', 'kit.pas::Kit::TBox::FId', 'FId', 'public', '25:4-25:17', 'FId: Integer'],
      ['field', 'kit.pas::Kit::TBox::FWidth', 'FWidth', 'private', '27:4-27:20', 'FWidth: Integer'],
      // A protected member.
      ['procedure', 'kit.pas::Kit::TBox::Check', 'Check', 'pub_super', '29:4-29:29', 'procedure Check; virtual'],
      ['constructor', 'kit.pas::Kit::TBox::Create', 'Create', 'public', '31:4-31:50', 'constructor Create(AWidth: Integer); overload'],
      ['constructor', 'kit.pas::Kit::TBox::Create', 'Create', 'public', '32:4-32:33', 'constructor Create; overload'],
      ['method', 'kit.pas::Kit::TBox::Destroy', 'Destroy', 'public', '33:4-33:33', 'destructor Destroy; override'],
      ['function', 'kit.pas::Kit::TBox::Area', 'Area', 'public', '34:4-34:27', 'function Area: Integer'],
      ['property', 'kit.pas::Kit::TBox::Width', 'Width', 'public', '35:4-35:40', 'property Width: Integer read FWidth'],
      ['static', 'kit.pas::Kit::Count', 'Count', 'public', '39:2-39:17', 'Count: Integer'],
      ['use', 'kit.pas::Kit::Math', 'Math', 'private', '43:5-43:9', 'uses Math'],
      ['const', 'kit.pas::Kit::Hidden', 'Hidden', 'private', '46:2-46:13', 'Hidden = 1'],
      // Bodies below `implementation` are private and stand beside the class.
      ['constructor', 'kit.pas::Kit::Create', 'Create', 'private', '48:0-53:4', 'constructor TBox.Create(AWidth: Integer)'],
      ['method', 'kit.pas::Kit::Destroy', 'Destroy', 'private', '55:0-58:4', 'destructor TBox.Destroy'],
      ['method', 'kit.pas::Kit::Area', 'Area', 'private', '60:0-64:4', 'function TBox.Area: Integer'],
      ['procedure', 'kit.pas::Kit::Log', 'Log', 'private', '66:0-71:4', 'procedure Log(const Text: string)'],
    ],
    edges: [
      ['contains', 'kit.pas', 'kit.pas::Kit', 0],
      ['contains', 'kit.pas::Kit', 'kit.pas::Kit::Kit', 4],
      ['contains', 'kit.pas::Kit', 'kit.pas::Kit::SysUtils', 4],
      ['contains', 'kit.pas::Kit', 'kit.pas::Kit::Limit', 7],
      ['contains', 'kit.pas::Kit', 'kit.pas::Kit::TSide', 10],
      ['contains', 'kit.pas::Kit', 'kit.pas::Kit::TPair', 12],
      ['contains', 'kit.pas::Kit::TPair', 'kit.pas::Kit::TPair::Left', 13],
      ['contains', 'kit.pas::Kit', 'kit.pas::Kit::IOpener', 16],
      ['contains', 'kit.pas::Kit::IOpener', 'kit.pas::Kit::IOpener::Open', 17],
      ['contains', 'kit.pas::Kit::IOpener', 'kit.pas::Kit::IOpener::IsOpen', 18],
      ['contains', 'kit.pas::Kit', 'kit.pas::Kit::TBase', 21],
      ['contains', 'kit.pas::Kit', 'kit.pas::Kit::TBox', 24],
      ['contains', 'kit.pas::Kit::TBox', 'kit.pas::Kit::TBox::FId', 25],
      ['contains', 'kit.pas::Kit::TBox', 'kit.pas::Kit::TBox::FWidth', 27],
      ['contains', 'kit.pas::Kit::TBox', 'kit.pas::Kit::TBox::Check', 29],
      ['contains', 'kit.pas::Kit::TBox', 'kit.pas::Kit::TBox::Create@31:4', 31],
      ['contains', 'kit.pas::Kit::TBox', 'kit.pas::Kit::TBox::Create@32:4', 32],
      ['contains', 'kit.pas::Kit::TBox', 'kit.pas::Kit::TBox::Destroy', 33],
      ['contains', 'kit.pas::Kit::TBox', 'kit.pas::Kit::TBox::Area', 34],
      ['contains', 'kit.pas::Kit::TBox', 'kit.pas::Kit::TBox::Width', 35],
      ['contains', 'kit.pas::Kit', 'kit.pas::Kit::Count', 39],
      ['contains', 'kit.pas::Kit', 'kit.pas::Kit::Math', 43],
      ['contains', 'kit.pas::Kit', 'kit.pas::Kit::Hidden', 46],
      ['contains', 'kit.pas::Kit', 'kit.pas::Kit::Create', 48],
      ['contains', 'kit.pas::Kit', 'kit.pas::Kit::Destroy', 55],
      ['contains', 'kit.pas::Kit', 'kit.pas::Kit::Area', 60],
      ['contains', 'kit.pas::Kit', 'kit.pas::Kit::Log', 66],
    ],
    references: [
      ['uses', 'kit.pas::Kit::SysUtils', 'SysUtils', '4:5'],
      ['uses', 'kit.pas::Kit::Kit', 'Kit', '4:15'],
      ['extends', 'kit.pas::Kit::TBox', 'TBase', '24:15'],
      ['uses', 'kit.pas::Kit::Math', 'Math', '43:5'],
      ['receives', 'kit.pas::Kit::Create', 'TBox', '48:0'],
      ['calls', 'kit.pas::Kit::Create', 'Max', '51:12'],
      ['calls', 'kit.pas::Kit::Create', 'Scale', '51:24'],
      ['calls', 'kit.pas::Kit::Create', 'Check', '52:2'],
      ['receives', 'kit.pas::Kit::Destroy', 'TBox', '55:0'],
      ['receives', 'kit.pas::Kit::Area', 'TBox', '60:0'],
      ['calls', 'kit.pas::Kit::Log', 'WriteLn', '68:2'],
      ['calls', 'kit.pas::Kit::Log', 'Flush', '69:2'],
    ],
  });
});

test('control words call nothing in any case', async () => {
  const file = await pascal('program A; procedure P; begin Exit; EXIT(1); Break; Continue; Halt; end; begin end.');
  assert.deepEqual(file.calls(), ['Halt']);
});

test('published ends the access restriction before it', async () => {
  const file = await pascal('program P; type T = class private x: Integer; published y: Integer; end; begin end.');
  assert.deepEqual(file.all('field').map(node => [node.name, node.visibility]), [['x', 'private'], ['y', 'public']]);
});

test('a class constant is a member of its class', async () => {
  const file = await pascal('program P; type T = class const K = 1; private const L = 2; end; begin end.');
  assert.deepEqual(file.all('const').map(node => [node.name, node.visibility]), [['K', 'public'], ['L', 'private']]);
  assert.deepEqual(file.members('T'), ['K', 'L']);
});

test('a qualified or generic method states its innermost class', async () => {
  const file = await pascal('program P; procedure A.B.Run; begin end; procedure Node<T>.Walk; begin end; begin end.');
  assert.deepEqual(file.names('method'), ['Run', 'Walk']);
  assert.deepEqual(file.refs('receives'), ['B', 'Node']);
});

test('procedure constants stay private to their owner without capturing calls', async () => {
  const file = await pascal('program P; procedure Q; const B=1; begin Run; end; begin end.');
  assert.deepEqual(file.all('const').map(node => [node.qualifiedName, node.visibility]),
    [['test.pas::P::Q::B', 'private']]);
  assert.deepEqual(file.calls(file.node('Q')), ['Run']);
});
