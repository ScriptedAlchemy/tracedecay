const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, read } = require('../support.cjs');

const named = (name, constructor) => ({ by: 'named', name, constructor });
const factory = name => ({ by: 'factory', name });

/** `[owner, callee, receiver]` of every call whose receiver is known, in order. */
function receivers(file, source) {
  const bytes = Buffer.from(source);
  return file.types.filter(row => row.kind === 'receiver').map(({ node, kind, startByte, endByte, ...receiver }) =>
    [file.owner(node).name, bytes.toString('utf8', startByte, endByte), receiver]);
}

/** `[owner, type, whether it is a promise]` of every callable with a known result. */
const returned = file => file.types.filter(row => row.kind === 'returns')
  .map(({ node, name, promise }) => [file.owner(node).name, name, promise]);

test('typed destructured parameters bind callback calls at their lexical use', async () => {
  const source = `interface Props { onClose(): void; onOpen(): void }
export function Panel({ onClose, onOpen: open }: Props) {
  return <Stage onBack={() => onClose()} onPick={() => open()} />;
}
function shadowed({ onClose }: Props) {
  return (onClose: () => void) => onClose();
}
function reassigned({ onClose }: Props) {
  onClose = () => {};
  onClose();
}
function fallback({ onClose = () => {} }: Props) { onClose(); }
`;
  const file = await extract('view.tsx', source);
  assert.deepEqual(receivers(file, source), [
    ['Panel', 'onClose', { by: 'property', name: 'Props', property: 'onClose' }],
    ['Panel', 'open', { by: 'property', name: 'Props', property: 'onOpen' }],
  ]);
  assert.deepEqual(file.calls(file.node('Panel')), ['Stage', 'onClose', 'open']);
});

test('receiver_types_bind_stable_scopes_and_reject_rebinding', async () => {
  const source = `import { Worker as Real, createWorker as acquire } from './workers';
export async function consume(param: Real, values: any[]) {
  const local = new Real();
  local.execute();
  param.execute();
  const loaded = await acquire();
  loaded.execute();
  { const local = values[0]; local.execute(); }
  let mutable: Real = new Real();
  mutable = values[0];
  mutable.execute();
}
function loopWrite(worker: Real, values: any[]) {
  for (worker of values) {}
  worker.execute();
}
function varWrite(worker: Real, value: any) {
  if (value) { var worker = value; }
  worker.execute();
}
function shadowed<Real>(worker: Real) { worker.execute(); }
const recursive = function Real() { const worker = new Real(); worker.execute(); };
const expression = class Real { method() { const worker = new Real(); worker.execute(); } };
class Methods {
  constructor() {}
  static execute() {}
  get value() { return 1; }
  instance() {}
}
`;
  const file = await extract('receivers.ts', source);
  // The body of a named expression stays visible, but its own name shadows the imported class.
  for (const owner of ['recursive', 'expression']) assert.ok(file.calls(file.node(owner)).includes('worker.execute'), owner);
  assert.deepEqual(receivers(file, source), [
    ['consume', 'local.execute', named('Real', true)],
    ['consume', 'param.execute', named('Real', false)],
    ['consume', 'loaded.execute', factory('acquire')],
  ]);
  // A constructor, a static member and a getter are not instance methods.
  assert.deepEqual(file.types.filter(row => row.kind === 'instance_method').map(row => file.owner(row.node).name), ['instance']);
});

test('receiver_writes_follow_their_lexical_binding', async () => {
  const source = `import { Worker as Real } from './workers';
const worker = new Real();
let assigned: Real = new Real();
function unrelated() { let worker = 0; worker = 1; }
function unrelatedParameter(worker: number) { worker++; }
function unrelatedVar() { worker = 1; var worker = 0; }
function unrelatedPattern() { let { worker } = { worker: 0 }; ({ worker } = { worker: 1 }); }
function unrelatedConstructor() { let Real = 0; Real++; }
function defaultWrite(value = (assigned = new Real())) { var assigned; }
export function moduleReceiver() { worker.execute(); }
export function blockReceiver() {
  const local = new Real();
  { let local = 0; local++; }
  local.execute();
}
export function parameterReceiver(worker: Real) {
  function shadow(worker: number) { worker++; }
  worker.execute();
}
export function captured(receiver: Real) {
  function mutate() { receiver = new Real(); }
  receiver.execute();
}
export function capturedPattern(receiver: Real) {
  const mutate = () => { ({ value: receiver } = { value: new Real() }); };
  receiver.execute();
}
export function defaultCapture() { assigned.execute(); }
`;
  const file = await extract('writes.ts', source);
  // Writes to a shadow keep the proof, and captured writes end it.
  assert.deepEqual(receivers(file, source).sort(), [
    ['blockReceiver', 'local.execute', named('Real', true)],
    ['moduleReceiver', 'worker.execute', named('Real', true)],
    ['parameterReceiver', 'worker.execute', named('Real', false)],
  ]);
  for (const [owner, call] of [
    ['captured', 'receiver.execute'], ['capturedPattern', 'receiver.execute'], ['defaultCapture', 'assigned.execute'],
  ]) assert.ok(file.calls(file.node(owner)).includes(call), `${owner} keeps the unresolved call`);
});

test('declared_factory_returns_require_an_unshadowed_native_promise', async () => {
  const source = `class Worker {}
export async function valid(): Promise<Worker> { return new Worker(); }
function generic<Promise>(): Promise<Worker> { throw 1; }
function union(): Promise<Worker | undefined> { throw 1; }
`;
  assert.deepEqual(returned(await read('returns.ts', source)), [['valid', 'Worker', true]]);
  assert.deepEqual(returned(await read('returns.ts', `import { Promise } from './custom';\n${source}`)), []);
});

test('immutable_receiver_aliases_keep_declaration_scope_and_parameter_types', async () => {
  const source = `import { Worker as Real, makeWorker as acquire } from './workers';
export function bounded<T extends Real = Real>(worker: Real) {
  const first = worker;
  const alias = (first);
  { const worker = {}; alias.execute(); }
}
export function constructed() { const worker = new Real(); const alias = worker; alias.execute(); }
export async function awaited() { const worker = await acquire(); const alias = worker; alias.execute(); }
function mutated(worker: Real, replacement: Real) { const alias = worker; worker = replacement; alias.execute(); }
function mutableAlias(worker: Real) { let alias = worker; alias.execute(); }
function optional(worker?: Real) { const alias = worker; alias.execute(); }
function untyped(worker) { const alias = worker; alias.execute(); }
function constructorValue() { const alias = Real; alias.execute(); }
function shadowed<Real>(worker: Real) { const alias = worker; alias.execute(); }
function cyclic() { const alias = next; const next = alias; alias.execute(); }
`;
  const file = await extract('aliases.ts', source);
  assert.deepEqual(receivers(file, source).sort(), [
    ['awaited', 'alias.execute', factory('acquire')],
    ['bounded', 'alias.execute', named('Real', false)],
    ['constructed', 'alias.execute', named('Real', true)],
  ]);
  for (const owner of ['mutated', 'mutableAlias', 'optional', 'untyped', 'constructorValue', 'shadowed', 'cyclic']) {
    assert.ok(file.calls(file.node(owner)).includes('alias.execute'), `${owner} keeps a visible call`);
  }
});

test('javascript_parameter_defaults_and_property_keys_do_not_declare_receiver_names', async () => {
  const source = `class Worker { execute() {} }
class Other { execute() {} }
const shared = new Worker();
export function run() {
  const worker = new Worker();
  const callback = function(value = worker) { worker.execute(); };
  const pattern = function({ [worker]: value } = {}) { worker.execute(); };
}
export function parameterScope(value = shared.execute()) { var shared = new Other(); }
`;
  const file = await extract('defaults.js', source);
  assert.deepEqual(receivers(file, source).sort(), [
    ['parameterScope', 'shared.execute', named('Worker', true)],
    ['run', 'worker.execute', named('Worker', true)],
    ['run', 'worker.execute', named('Worker', true)],
  ]);
});

test('test_ts_file_node_is_root', async () => {
  const file = await extract('test.ts', 'function main() {}');
  assert.deepEqual(file.all('file').map(node => [node.name, node.visibility]), [['test.ts', 'public']]);
});

/** `[name, visibility]` of the nodes of these kinds, in order. */
const visible = (file, ...kinds) => file.all(...kinds).map(node => [node.name, node.visibility]);

test('test_ts_exported_function_is_pub', async () => {
  const file = await extract('greet.ts', `
export function greet(name: string): string {
    return "Hello, " + name;
}

function internal(): void {}
`);
  assert.deepEqual(visible(file, 'function'), [['greet', 'public'], ['internal', 'private']]);
});

test('test_ts_anonymous_generator_method_does_not_panic', async () => {
  const file = await extract('anonymous-generator-method.ts', `
class C {
    *() {}
}
`);
  assert.deepEqual(file.names('method'), ['<anonymous>']);
});

test('test_ts_empty_decorator_name_does_not_panic', async () => {
  const file = await extract('empty-decorator.ts', `
@(() => {})
class C {}
`);
  assert.deepEqual(file.names('class'), ['C']);
});

test('test_ts_arrow_function', async () => {
  const file = await extract('arrow.ts', `
const add = (a: number, b: number): number => a + b;

export const multiply = (a: number, b: number) => {
    return a * b;
};
`);
  assert.deepEqual(visible(file, 'arrow_function'), [['add', 'private'], ['multiply', 'public']]);
});

test('test_ts_class_with_methods', async () => {
  const file = await extract('class.ts', `
export class MyClass {
    private name: string;
    public age: number;

    constructor(name: string) {
        this.name = name;
    }

    getName(): string {
        return this.name;
    }

    private helper(): void {}
}
`);
  assert.deepEqual(visible(file, 'class'), [['MyClass', 'public']]);
  // A member without a modifier is public.
  assert.deepEqual(visible(file, 'method'), [['getName', 'public'], ['helper', 'private']]);
  assert.equal(file.all('constructor').length, 1);
  assert.deepEqual(visible(file, 'field'), [['name', 'private'], ['age', 'public']]);
  assert.deepEqual(file.members('MyClass').sort(),
    ['age', 'constructor', 'getName', 'helper', 'name']);
});

test('test_ts_interface', async () => {
  const file = await extract('iface.ts', `
export interface Printable {
    print(): void;
    toString(): string;
}
`);
  assert.deepEqual(visible(file, 'interface'), [['Printable', 'public']]);
  assert.deepEqual(file.names('method'), ['print', 'toString']);
});

test('test_ts_enum', async () => {
  const file = await extract('color.ts', `
export enum Color {
    Red,
    Green,
    Blue
}
`);
  assert.deepEqual(visible(file, 'enum'), [['Color', 'public']]);
  assert.deepEqual(file.names('enum_variant'), ['Red', 'Green', 'Blue']);
});

test('test_ts_import_export', async () => {
  const file = await extract('imports.ts', `
import { foo, bar } from './utils';
import * as path from 'path';
`);
  assert.deepEqual(file.names('use'), ['./utils', 'path']);
  assert.deepEqual(file.refs('uses'), ['./utils', 'path']);
});

test('test_ts_import_type_does_not_pollute_unresolved_refs_with_dependency_candidates', async () => {
  const file = await extract('imports.ts',
    `
import type { Foo, Bar as Baz } from "pkg";
import { localThing } from "./local";
`);
  assert.deepEqual(file.refs('uses'), ['pkg', './local']);
});

test('test_ts_async_function', async () => {
  const file = await extract('async.ts', `
export async function fetchData(url: string): Promise<string> {
    const response = await fetch(url);
    return response.text();
}

function syncHelper(): void {}
`);
  assert.equal(file.node('fetchData', 'function').async, true);
  assert.equal(file.node('syncHelper', 'function').async, false);
});

test('test_ts_decorator', async () => {
  const file = await extract('service.ts', `
@Injectable()
class Service {
    getData(): string { return "data"; }
}
`);
  assert.deepEqual(file.names('decorator'), ['Injectable']);
  assert.deepEqual(file.names('class'), ['Service']);
  assert.deepEqual(file.pairs('annotates'), [['Injectable', 'Service']]);
});

test('test_ts_field_decorator_annotates_the_field', async () => {
  const file = await extract('card.ts', `
class Card {
    @Input() name: string;
}
`);
  assert.deepEqual(file.pairs('annotates'), [['Input', 'name']]);
  assert.deepEqual(file.callsByOwner(), [['field', 'name', 2, ['Input']]]);
});

test('test_ts_namespace', async () => {
  const file = await extract('ns.ts', `
namespace MyNamespace {
    export function inner(): void {}
}
`);
  assert.deepEqual(file.names('namespace'), ['MyNamespace']);
  // The namespace exports the function.
  assert.deepEqual(visible(file, 'function'), [['inner', 'public']]);
});

test('test_ts_exported_nested_and_module_namespaces', async () => {
  const file = await extract('ns.ts', `
export namespace Outer {
    function hidden(): void {}
    export namespace Inner {
        export function deep(): void {}
    }
}
module Legacy {
    export function old(): void {}
}
namespace A.B {
    export function dotted(): void {}
}
`);
  assert.deepEqual(file.all('function').map(node => [node.qualifiedName, node.visibility]).sort(), [
    ['ns.ts::A::B::dotted', 'public'],
    ['ns.ts::Legacy::old', 'public'],
    ['ns.ts::Outer::Inner::deep', 'public'],
    ['ns.ts::Outer::hidden', 'private'],
  ]);
});

test('test_ts_call_site_tracking', async () => {
  const file = await extract('calls.ts', `
function greet(name: string): void {
    console.log("Hello", name);
}

function main(): void {
    greet("world");
}
`);
  assert.deepEqual(file.calls(), ['console.log', 'greet']);
});

test('test_ts_type_alias', async () => {
  const file = await extract('types.ts', `
export type StringOrNum = string | number;
type ID = string;
`);
  assert.deepEqual(visible(file, 'type_alias'), [['StringOrNum', 'public'], ['ID', 'private']]);
});

test('test_ts_class_extends_implements', async () => {
  const file = await extract('inherit.ts', `
interface Printable {
    print(): void;
}

class Base {}

export class Child extends Base implements Printable {
    print(): void {}
}
`);
  assert.deepEqual(file.refs('extends'), ['Base']);
  assert.deepEqual(file.refs('implements'), ['Printable']);
});

test('test_ts_contains_edges', async () => {
  const file = await extract('edges.ts', `
function foo(): void {}
`);
  assert.deepEqual(file.nodes.map(node => [node.kind, node.name]), [['file', 'edges.ts'], ['function', 'foo']]);
  assert.deepEqual(file.pairs('contains'), [['edges.ts', 'foo']]);
});

test('test_js_file_uses_js_grammar', async () => {
  const file = await extract('test.js', `
/** Adds two numbers */
function add(a, b) {
    return a + b;
}

export default class Foo {
    bar() { return 1; }
}
`);
  assert.deepEqual(file.names('function'), ['add']);
  assert.deepEqual(visible(file, 'class'), [['Foo', 'public']]);
  assert.deepEqual(file.names('method'), ['bar']);
});

test('test_ts_jsx_file', async () => {
  const file = await extract('app.jsx', `
import React from 'react';

export function App() {
    return <div>Hello</div>;
}
`);
  assert.deepEqual(file.names('function'), ['App']);
});

test('test_ts_tsx_file', async () => {
  const file = await extract('greeting.tsx', `
import React from 'react';

interface Props {
    name: string;
}

export const Greeting: React.FC<Props> = ({ name }) => {
    return <div>Hello, {name}</div>;
};
`);
  assert.deepEqual(file.names('interface'), ['Props']);
  assert.deepEqual(visible(file, 'arrow_function'), [['Greeting', 'public']]);
});

test('test_js_commonjs_exports_are_public_consts', async () => {
  const babel = await extract('babel.config.js', `
module.exports = {
  presets: ["@babel/preset-env", "@babel/preset-react"],
  plugins: ["@babel/plugin-transform-runtime"]
};
`);
  assert.deepEqual(visible(babel, 'const'), [['module.exports', 'public']]);
  // An export of a plain object needs no block for the module.
  assert.deepEqual(babel.names('init_block'), []);
  const members = await extract('named-exports.js', `
exports.presets = ["@babel/preset-env"];
module.exports.plugins = [];
`);
  assert.deepEqual(members.names('const'), ['exports.presets', 'module.exports.plugins']);
  const comments = await extract('scratch.js', '// leftover scratch, no declarations\n');
  assert.deepEqual(comments.names('const'), [], 'a comment exports nothing');
});

test('test_ts_const_declaration', async () => {
  const file = await extract('consts.ts', `
export const MAX_SIZE = 1024;
const SECRET = "hidden";
`);
  assert.deepEqual(visible(file, 'const'), [['MAX_SIZE', 'public'], ['SECRET', 'private']]);
});

test('test_ts_async_arrow_function', async () => {
  const file = await extract('async_arrow.ts', `
const fetchData = async (url: string) => {
    return await fetch(url);
};
`);
  assert.deepEqual(file.all('arrow_function').map(node => [node.name, node.async]), [['fetchData', true]]);
});

// Calls of a test framework.

test('test_ts_describe_it_creates_function_named_by_title_with_calls', async () => {
  const file = await extract('math.test.ts', `
import { add } from "./math";

describe('math', () => {
  describe('add', () => {
    it('adds two numbers', () => {
      const result = add(1, 2);
    });
  });
});
`);
  // The callback owns its calls, not the suite around it.
  assert.deepEqual(file.callsByOwner(), [['function', 'adds two numbers', 5, ['add']]]);
  assert.deepEqual(file.pairs('contains'), [
    ['math.test.ts', './math'], ['math.test.ts', 'math'], ['math', 'add'], ['add', 'adds two numbers'],
    ['adds two numbers', 'result'],
  ]);
  assert.deepEqual(visible(file, 'function'), [['math', 'public'], ['add', 'public'], ['adds two numbers', 'public']]);
});

test('test_ts_helper_inside_describe_is_extracted', async () => {
  const file = await extract('s.test.ts', `
describe('suite', () => {
  function makeUser(name: string) {
    return build(name);
  }
  it('uses helper', () => {
    const u = makeUser('a');
  });
});
`);
  // The suite does not count the calls of a helper that is declared in it.
  assert.deepEqual(file.callsByOwner(), [['function', 'makeUser', 2, ['build']], ['function', 'uses helper', 5, ['makeUser']]]);
  assert.deepEqual(file.names('function'), ['suite', 'makeUser', 'uses helper']);
});

test('test_ts_test_modifiers_and_titles', async () => {
  const file = await extract('mods.test.ts', `
describe('mods', () => {
  it.only('focused', () => { focused(); });
  test.skip('skipped', () => { skipped(); });
  it.each([1, 2])('param', (n) => { paramd(n); });
  test.each([1])('curried')('curried title', () => { curriedFn(); });
  it('async case', async () => { await asyncFn(); });
  it('expr body', () => exprCall());
});
`);
  assert.deepEqual(file.all('function').map(node => [node.name, node.async, file.calls(node)]), [
    ['mods', false, []],
    ['focused', false, ['focused']],
    ['skipped', false, ['skipped']],
    ['param', false, ['paramd']],
    // The title of a curried call is in its second list of arguments.
    ['curried title', false, ['curriedFn']],
    ['async case', true, ['asyncFn']],
    ['expr body', false, ['exprCall']],
  ]);
});

test('test_ts_it_todo_has_no_callback_but_creates_node', async () => {
  const file = await extract('todo.test.ts', `
describe('todos', () => {
  it.todo('later');
});
`);
  assert.deepEqual(file.names('function'), ['todos', 'later']);
  assert.deepEqual(file.calls(), []);
});

test('test_ts_function_expression_callback_and_template_title', async () => {
  const file = await extract('fnexpr.test.ts', `
describe('fnexpr', function () {
  it(\`templated \${'x'} title\`, function () { fromFnExpr(); });
});
`);
  // The title loses its backticks and keeps its substitution.
  assert.deepEqual(file.names('function'), ['fnexpr', "templated ${'x'} title"]);
  assert.deepEqual(file.calls(file.node("templated ${'x'} title")), ['fromFnExpr']);
});

test('test_ts_expression_bodied_arrow_extracts_calls', async () => {
  const file = await extract('compute.ts', `
export const compute = (x: number) => transform(x);
`);
  assert.deepEqual(file.calls(file.node('compute', 'arrow_function')), ['transform']);
});

test('test_ts_empty_test_title_uses_anonymous_placeholder', async () => {
  const file = await extract('integration/fs-routes-test.ts', `
import { add } from "./math";

test.describe("", () => {
  test("adds", () => {
    add(1, 2);
  });
});
`);
  assert.deepEqual(file.names('function'), ['<anonymous>', 'adds']);
  // A suite without a title contains its tests like any other.
  assert.deepEqual(file.pairs('contains'),
    [[file.path, './math'], [file.path, '<anonymous>'], ['<anonymous>', 'adds']]);
  assert.deepEqual(file.calls(file.node('adds')), ['add']);
});

test('test_jsx_calls_in_callbacks_fields_and_initializers_keep_their_owner', async () => {
  const file = await extract('list.jsx', `
var registry = createRegistry();

export function List({ rows }) {
  return <ul>{rows.map((row) => <Row key={row.id} onPick={() => pick(row)} />)}</ul>;
}

class Panel {
  onClose = () => close();
}

function outer() {
  function inner() {
    helperCall();
  }
  inner();
}
`);
  const calls = name => file.calls(file.node(name));
  assert.deepEqual(calls('registry'), ['createRegistry']);
  assert.deepEqual(calls('List'), ['rows.map', 'Row', 'pick']);
  assert.deepEqual(calls('onClose'), ['close']);
  // `inner` is a local binding and not the symbol of that name.
  assert.deepEqual(calls('outer'), ['helperCall']);
});

test('test_module_scope_calls_belong_to_module_init_blocks_and_declarations', async () => {
  const file = await extract('main.tsx', `import { render } from "./render";

createRoot(document.body).render(<App />);

if (import.meta.env.DEV) {
  enableDevtools();
}

export default defineConfig({ plugins: [react()] });

@Component({ selector: "panel" })
abstract class Panel {
  static {
    register(Panel);
  }
  abstract draw(): void;
  @memo()
  paint(size = defaultSize()) {
    paintAll(size);
  }
}

enum Size {
  Small = compute(),
}

namespace Setup {
  configure();
}

describe("panel", () => {
  it("paints", () => {
    expect(paint()).toBe(true);
  });
});

function helper(options = defaults()) {
  return work(options);
}

export = createApi();
`);
  assert.deepEqual(file.callsByOwner(), [
    ['init_block', '<module>', 2, ['createRoot', 'createRoot(document.body).render', 'App']],
    ['init_block', '<module>', 4, ['enableDevtools']],
    ['init_block', '<module>', 8, ['defineConfig', 'react']],
    ['class', 'Panel', 11, ['Component', 'register', 'memo']],
    ['method', 'paint', 17, ['defaultSize', 'paintAll']],
    ['enum', 'Size', 22, ['compute']],
    ['namespace', 'Setup', 26, ['configure']],
    ['function', 'paints', 31, ['expect', 'expect(paint()).toBe', 'paint']],
    ['function', 'helper', 36, ['defaults', 'work']],
    ['init_block', '<module>', 40, ['createApi']],
  ]);
});

test('typescript_declaration_line_is_past_its_decorators', async () => {
  const file = await extract('circle.ts', `@Component({})
class Circle {
@Input()
r = 1;

@Memo()
@Trace()
area(): number { return this.r; }

name(): string { return "c"; }
}
`);
  const members = file.nodes.filter(node => ['Circle', 'r', 'area', 'name'].includes(node.name) && node.kind !== 'decorator');
  // The decorators of a method are its siblings. Those of a class and of a field are part of the declaration.
  assert.deepEqual(members.map(node => [node.name, node.startLine, node.attrsLine]), [
    ['Circle', 1, 0], ['r', 3, 2], ['area', 7, 7], ['name', 9, 9],
  ]);
});

test('test_ts_typed_parameter_is_a_uses_site', async () => {
  const file = await extract('JsonpTemplatePlugin.ts', `
import type { Compiler } from './Compiler';
export default class JsonpTemplatePlugin {
    apply(compiler: Compiler) {
        compiler.run();
    }
}
`);
  assert.deepEqual(file.refs('uses', file.node('apply')), ['Compiler']);
  assert.deepEqual(file.refs('uses'), ['./Compiler', 'Compiler']);
});

test('test_ts_new_expression_inside_owning_class_is_a_calls_site', async () => {
  const file = await extract('packages/core/src/rspack-plugin/plugin.ts',
    `
export class RsdoctorRspackPlugin {
  registerChildCompiler() {
    const childPlugin = new RsdoctorRspackPlugin({});
    return childPlugin;
  }
}
`);
  assert.deepEqual(file.calls(file.node('registerChildCompiler')), ['RsdoctorRspackPlugin']);
});

test('test_ts_new_expression_is_a_calls_site', async () => {
  const file = await extract('factory.ts', `
export class URLImportPlugin {}

export function build() {
    return new URLImportPlugin();
}
`);
  assert.deepEqual(file.calls(file.node('build')), ['URLImportPlugin']);
});

test('test_js_module_scope_new_expression_is_a_calls_site', async () => {
  const file = await extract('manual/webpack/webpackConfigFactory.js', `
const URLImportPlugin = require("../../webpack");
module.exports = (siteId) => {
  return new URLImportPlugin({ manifestName: \`website-\${siteId}\` });
};
`);
  assert.deepEqual(file.calls(), ['require', 'URLImportPlugin']);
});

test('callable_bindings_require_function_expressions_or_a_known_constructor', async () => {
  const file = await extract('policy.ts', `
import * as Fx from "effect/Effect";
import { Effect as Runtime } from "effect";
import * as Other from "./other";
import type * as Types from "effect/Effect";
export const plan = Fx.fn("plan")(function* () { return yield* read(); });
export const rank = Runtime.fn(() => 42);
export const direct = function() { return 42; };
export const generator = function*() { yield 1; };
export const arbitrary = Other.fn("label")(function* () { yield 1; });
export const typeOnly = Types.fn(() => 1);
export const value = Fx.gen(function* () { yield 1; });
export const result = Fx.fn("label")(123);
export let mutable = Fx.fn(() => 1);
`);
  assert.deepEqual(['plan', 'rank', 'direct', 'generator'].map(name => file.node(name).kind), Array(4).fill('function'));
  assert.deepEqual(['arbitrary', 'typeOnly', 'value', 'result'].map(name => file.node(name).kind), Array(4).fill('const'));
  assert.equal(file.node('mutable').kind, 'var');
});

// An import row without `relative` names a bare module.

const relative = { relative: true };
const forwarded = { relative: true, public: true };

/** Every import row of a file, complete, as `everything` writes it. */
const imports = file => file.everything().imports ?? [];

test('parser_import_rows_do_not_collapse_grouped_multiline_type_bindings', async () => {
  const file = await extract('src/features/use-models.ts',
    `import type {
  Foo,
  Bar as Baz,
} from "../models";
`);
  // One statement is one node, and its bindings are only import rows.
  assert.deepEqual(file.nodes.map(node => [node.kind, node.name]), [['file', 'src/features/use-models.ts'], ['use', '../models']]);
  assert.deepEqual(imports(file), [
    ['../models', 'Foo', 'Foo', 'type', '16-19', '1:2', relative],
    ['../models', 'Bar', 'Baz', 'type', '23-33', '2:2', relative],
  ]);
});

test('import_rows_do_not_disappear_from_parsed_artifact', async () => {
  const file = await extract('src/parsed.ts', 'import type { Foo } from "pkg";\n');
  assert.deepEqual(imports(file), [['pkg', 'Foo', 'Foo', 'type', '14-17', '0:14']]);
});

test('parser_import_rows_do_not_promote_per_specifier_type_bindings_to_value', async () => {
  const file = await extract('src/consumer.ts',
    'import { type Foo, Bar as Baz } from "@scope/pkg";\n');
  assert.deepEqual(imports(file), [
    ['@scope/pkg', 'Foo', 'Foo', 'type', '9-17', '0:9'],
    ['@scope/pkg', 'Bar', 'Baz', 'value', '19-29', '0:19'],
  ]);
});

test('parser_import_rows_do_not_conflate_value_and_side_effect_namespaces', async () => {
  const file = await extract('src/bootstrap.ts',
    `import { run as execute } from "runner";
import "reflect-metadata";
`);
  assert.deepEqual(imports(file), [
    ['runner', 'run', 'execute', 'value', '9-23', '0:9'],
    ['reflect-metadata', null, null, 'side_effect', '41-67', '1:0'],
  ]);
});

test('parser_import_rows_do_not_classify_external_modules_as_project_relative', async () => {
  const file = await extract('src/module-kinds.ts',
    `import type { Local } from "./local";
import type { External } from "@scope/pkg";
`);
  assert.deepEqual(imports(file), [
    ['./local', 'Local', 'Local', 'type', '14-19', '0:14', relative],
    ['@scope/pkg', 'External', 'External', 'type', '52-60', '1:14'],
  ]);
});

test('bare_module_rows_do_not_claim_package_or_ignored_source_resolution', async () => {
  const file = await extract('src/bare-modules.ts',
    `import type { SvelteAlias } from "$lib/types";
import type { TsAlias } from "@/types";
import type { BuiltinType } from "node:fs";
import type { UrlType } from "https://example.invalid/types.ts";
import type { ScopedPackage } from "@scope/pkg";
`);
  assert.deepEqual(file.imports.map(row => [row.module, row.relative]), [
    ['$lib/types', false], ['@/types', false], ['node:fs', false], ['https://example.invalid/types.ts', false],
    ['@scope/pkg', false],
  ]);
});

// `export … from` binds nothing in the file. Each forwarded name is a public row whose local name is the exported
// one, so that a walk through a barrel can go on. `export { local }` forwards through the file itself.
test('reexport_statements_are_public_import_evidence', async () => {
  const file = await extract('packages/shared/src/index.ts', `export * from "./format";
export { sum as add, type Shape } from "./math";
export * as ns from "./ns";
import { local } from "./local";
export { local };
`);
  assert.deepEqual(imports(file), [
    ['./format', '*', null, 'value', '0-25', '0:0', { ...forwarded, glob: true }],
    ['./math', 'sum', 'add', 'value', '35-45', '1:9', forwarded],
    ['./math', 'Shape', 'Shape', 'type', '47-57', '1:21', forwarded],
    ['./ns', '*', 'ns', 'value', '82-89', '2:7', forwarded],
    ['./local', 'local', 'local', 'value', '112-117', '3:9', relative],
    ['./index.ts', 'local', 'local', 'value', '145-150', '4:9', forwarded],
  ]);
  // Statements with a clause are nodes of their own.
  assert.deepEqual(file.all('export').map(node => node.signature), [
    'export { sum as add, type Shape } from "./math";', 'export { local };',
  ]);
});

test('local_and_default_exports_forward_through_the_module_itself', async () => {
  for (const [source, ...expected] of [
    ['export default function greet(): void {}\n', ['greet', 'default', 'value']],
    ['export default class Greeter {}\n', ['Greeter', 'default', 'value']],
    ['export default interface Shape {}\n', ['Shape', 'default', 'type']],
    ['function farewell(): void {}\nexport default farewell;\n', ['farewell', 'default', 'value']],
    ['function impl(): void {}\ntype T = string;\nexport { impl as default, type T };\n',
      ['impl', 'default', 'value'], ['T', 'T', 'type']],
    // An anonymous default or an expression names no binding.
    ['export default function (): void {}\n'],
    ['export default () => 1;\n'],
    ['export default { a: 1 };\n'],
    // An exported declaration binds its own name and forwards nothing.
    ['export function plain(): void {}\n'],
  ]) {
    const file = await extract('apps/web/src/defaults/greet.ts', source);
    assert.deepEqual(imports(file).map(([module, imported, local, space, , , flags]) => [module, imported, local, space, flags]),
      expected.map(row => ['./greet.ts', ...row, forwarded]), source);
  }
});

// Without this row `new X()` could not bind across files.
test('require_assignment_is_a_default_import_row', async () => {
  const file = await extract('manual/webpack/webpackConfigFactory.js', 'const URLImportPlugin = require("../../webpack");\n');
  assert.deepEqual(imports(file), [['../../webpack', 'default', 'URLImportPlugin', 'value', '6-21', '0:6', relative]]);
});

// A row for the file would let every function in it claim a name that only one body sees.
test('require_outside_module_scope_emits_no_import_row', async () => {
  for (const source of [
    `describe('loads', () => {
  const Plugin = require('./plugin');
  new Plugin();
});
`,
    `namespace inner {
  const Plugin = require('./plugin');
  export function build() { return new Plugin(); }
}
`,
  ]) assert.deepEqual((await extract('factory.test.ts', source)).imports, [], source);
});

test('test_requires_resolve_only_the_bound_call', async () => {
  const source = `
        test("first", () => {
            const { run } = require("./a")
            expect(run(1)).toBe(2)
            { const run = () => 3; run() }
        })
        test("second", () => { const { run: exec } = require("./b"); exec(2) })
        test("other", () => { run(1) })
        test("shadow", (require) => { const { run } = require("./c"); run(1) })
        test("path", () => { const { run } = require(path); run(1) })
        test("mutable", () => { let { run } = require("./c"); run(1) })
        test("reassigned", () => { const { run } = require("./d"); run = other; run(1) })
        test("early", () => { run(1); const { run } = require("./e") })
    `;
  const file = await extract('spec.test.ts', source);
  assert.deepEqual(file.imports.map(row => [row.module, row.local, row.space]), ['./a', './b', './d', './e'].map(module =>
    [module, null, 'side_effect']));
  assert.deepEqual(receivers(file, source).sort(), [
    ['first', 'run', { by: 'module', name: './a', imported: 'run' }],
    ['second', 'exec', { by: 'module', name: './b', imported: 'run' }],
  ]);
});

test('awaited_literal_imports_bind_the_calls_in_their_scope', async () => {
  const source = `
    async function first() {
      const { run } = await import("./a")
      run(1)
      { const run = () => 3; run() }
      return () => run(2)
    }
    async function second() { const { run: exec, "odd-name": odd } = await import('./b'); exec(2); odd() }
    async function space() { const mod = await import("./c"); mod.run(1); (await import("./d")).stop() }
    async function other() { run(1) }
    async function path(name) { const { run } = await import(name); run(1) }
    async function pending() { const { run } = import("./e"); run(1) }
    async function mutable() { let { run } = await import("./e"); run(1) }
    async function reassigned() { const { run } = await import("./e"); run = other; run(1) }
    async function early() { run(1); const { run } = await import("./e") }
    async function twice() { const { run } = await import("./e"); const { run } = await import("./f"); run(1) }
    async function fallback() { const { run = other, ...rest } = await import("./e"); run(1); rest.run() }
    async function parameter(mod) { mod.run(1) }
`;
  const file = await extract('src/lazy.ts', source);
  const module = (name, imported = 'run') => ({ by: 'module', name, imported });
  const sorted = rows => rows.map(row => JSON.stringify(row)).sort();
  assert.deepEqual(sorted(receivers(file, source)), sorted([
    ['first', 'run', module('./a')], ['first', 'run', module('./a')],
    ['second', 'exec', module('./b')], ['second', 'odd', module('./b', 'odd-name')],
    ['space', 'mod.run', module('./c')], ['space', 'stop', module('./d', 'stop')],
  ]));
  // A row for the file would let every function in it claim a name that only one body sees.
  assert.deepEqual(file.imports.filter(row => row.local !== null), []);
});

test('awaited_imports_at_module_scope_reach_later_functions', async () => {
  const source = 'const { run } = await import("./a");\nconst mod = await import("./b");\n' +
    'export function use() { run(1); mod.stop(); }\nexport const now = run(2);\nfunction own(run) { run(3); }\n';
  assert.deepEqual(receivers(await extract('src/top.mjs', source), source).map(row => JSON.stringify(row)).sort(), [
    ['now', 'run', { by: 'module', name: './a', imported: 'run' }],
    ['use', 'mod.stop', { by: 'module', name: './b', imported: 'stop' }],
    ['use', 'run', { by: 'module', name: './a', imported: 'run' }],
  ].map(row => JSON.stringify(row)));
});

// Runs every small program of a grammar and compares the calls that reach the module with the calls that extraction
// binds to it. The program is the oracle, so no rule about scopes is stated twice.
test('awaited_imports_agree_with_running_every_small_program', async () => {
  const BIND = 'const { run } = await load("./a");', RENAMED = 'const { stop: run } = await load("./a");';
  const SPACE = 'const mod = await load("./a");', OWN = 'const run = own;', CALL = 'try { run(#) } catch {}', MEMBER = 'try { mod.run(#) } catch {}';
  const items = [BIND, RENAMED, SPACE, OWN, CALL, MEMBER];
  const lists = (from, length) => length === 0 ? [[]] : [[], ...from.flatMap(item => lists(from, length - 1).map(rest => [item, ...rest]))];
  const distinct = rows => [...new Map(rows.map(row => [JSON.stringify(row), row])).values()];
  const inner = distinct(lists(items, 2)).filter(list => list.some(item => item === CALL || item === MEMBER));
  const nested = inner.flatMap(list => [`{ ${list.join(' ')} }`, `await (async () => { ${list.join(' ')} })();`]);
  const programs = distinct(lists([...items, '@'], 3)).filter(list => list.filter(item => item === '@').length < 2)
    .flatMap(list => list.includes('@') ? nested.map(block => list.map(item => item === '@' ? block : item)) : [list]);

  let checked = 0, bound = 0;
  const check = async list => {
    let sites = 0;
    const body = list.join(' ').replaceAll('#', () => ++sites);
    if (!sites) return;
    const reached = new Set();
    const own = () => {}, run = site => { reached.add(site); };
    let program;
    try {
      program = new Function('load', 'own', `return (async () => { ${body} })()`);
    } catch { return; } // The language refuses a name that is declared twice.
    await program(async () => ({ run, stop: run }), own);
    const source = `async function main() { ${body.replaceAll('await load(', 'await import(')} }\n`;
    const file = await extract('src/main.mjs', source);
    const bytes = Buffer.from(source);
    const found = file.types.filter(row => row.kind === 'receiver' && row.by === 'module')
      .map(row => Number(/^\((\d+)/.exec(bytes.toString('utf8', row.endByte))[1])).sort((a, b) => a - b);
    assert.deepEqual(found, [...reached].sort((a, b) => a - b), source);
    checked += 1;
    bound += found.length;
  };
  for (let at = 0; at < programs.length; at += 256) await Promise.all(programs.slice(at, at + 256).map(check));
  assert.deepEqual([checked, bound], [4118, 1610], 'every program of the grammar was read');
});

test('require_destructure_is_a_named_import_row', async () => {
  const file = await extract('factory.js', 'const { URLImportPlugin: Plugin } = require("./webpack");\n');
  assert.deepEqual(imports(file), [['./webpack', 'URLImportPlugin', 'Plugin', 'value', '8-31', '0:8', relative]]);
});

test('module_exports_assignment_is_a_default_export_row', async () => {
  const file = await extract('src/webpack/index.js', `class URLImportPlugin {}
module.exports = URLImportPlugin;
`);
  assert.deepEqual(imports(file), [['./index.js', 'URLImportPlugin', 'default', 'value', '42-57', '1:17', forwarded]]);
});

test('member_exports_assignments_are_named_export_rows', async () => {
  const file = await extract('src/plugin.js', `class Internal {}
exports.Plugin = Internal;
module.exports.Factory = Internal;
`);
  assert.deepEqual(imports(file), [
    ['./plugin.js', 'Internal', 'Plugin', 'value', '35-43', '1:17', forwarded],
    ['./plugin.js', 'Internal', 'Factory', 'value', '70-78', '2:25', forwarded],
  ]);
});

test('dynamic_imports_keep_only_literal_module_paths', async () => {
  const source = 'beforeAll(async () => { exports.app = await import(\'./page\'); });\n';
  const [row, ...others] = (await read('src/imports.ts', source)).imports;
  assert.deepEqual([row.module, row.space, others], ['./page', 'side_effect', []]);
  assert.equal(source.slice(row.startByte, row.endByte), "import('./page')");
  const computed = 'export function load() { router.import(\'./page\'); return import(`./${page}`); }\n';
  assert.deepEqual((await read('src/imports.ts', computed)).imports, []);
});

test('typescript_module_bindings_decide_receiver_proof', async () => {
  const source = `import { Generic as Other } from './custom';
class Worker { execute() {} }
async function factory(): Promise<Worker> { return new Worker(); }
function run() { const worker = new Worker(); worker.execute(); }
function mutate() { return 1; }
`;
  const proof = async source => {
    const { types } = await read('src/imports.ts', source);
    return [types.some(row => row.kind === 'returns' && row.promise), types.some(row => row.kind === 'receiver')];
  };
  assert.deepEqual(await proof(source), [true, true]);
  // An import of the name `Promise` ends the first proof, and a write to the class ends the second.
  assert.deepEqual(await proof(source.replaceAll('as Other', 'as Promise')), [false, true]);
  assert.deepEqual(await proof(source.replaceAll('return 1;', 'Worker = Other;')), [false, false]);
});

test('typescript_alias_initializers_name_or_remove_the_receiver', async () => {
  const source = `import { Worker, Other } from './workers';
function run(first: Worker, second: Other) { const local = first; const alias = local; alias.execute(); }
`;
  const known = async source => receivers(await read('src/imports.ts', source), source);
  assert.deepEqual(await known(source), [['run', 'alias.execute', named('Worker', false)]]);
  const other = source.replaceAll('local = first', 'local = second');
  assert.deepEqual(await known(other), [['run', 'alias.execute', named('Other', false)]]);
  const mutable = other.replaceAll('const local', 'let local');
  assert.deepEqual(await known(mutable), []);
  assert.ok((await read('src/imports.ts', mutable)).calls().includes('alias.execute'));
});

// Module names in string literals.

/** The module that `require(literal)` names, or the error of the literal. */
async function decode(literal) {
  const file = await read('input.ts', `const value = require(${literal});`);
  if (file.errors.length === 0) return file.imports[0]?.module;
  assert.deepEqual(file.imports, [], literal);
  const [error, ...others] = file.errors;
  assert.deepEqual(others, [], literal);
  assert.ok(error.startsWith('TypeScript import literal at 1:23: '), error);
  return { error: error.slice(35) };
}

test('parser_literals_decode_escapes_and_unicode_as_values', async () => {
  for (const [literal, expected] of [
    [String.raw`"./es\x63aped"`, './escaped'],
    [String.raw`'./\u0063afé'`, './café'],
    [String.raw`'./quo\'ted'`, "./quo'ted"],
    [String.raw`"./back\\slash"`, './back\\slash'],
    [String.raw`"./\uD83D\uDE80"`, './🚀'],
    ['`./\\u{1F680}-lazy`', './🚀-lazy'],
    [String.raw`"./\u{D83D}\u{DE80}"`, './🚀'],
    [String.raw`"\0x"`, '\0x'],
    [String.raw`"\b\t\n\v\f\r"`, '\b\t\n\v\f\r'],
    [String.raw`"\q\/\$"`, 'q/$'],
  ]) assert.equal(await decode(literal), expected, literal);
});

test('parser_literals_cook_line_continuations_and_template_newlines', async () => {
  for (const newline of ['\n', '\r\n', '\r', '\u2028', '\u2029']) {
    assert.equal(await decode(`'./line\\${newline}continued'`), './linecontinued', JSON.stringify(newline));
  }
  assert.equal(await decode('`first\r\nsecond\rthird`'), 'first\nsecond\nthird');
  assert.equal(await decode('`\\${name}`'), '${name}');
});

test('substitutions_and_empty_literals_name_no_module_and_invalid_values_have_coverage_errors', async () => {
  // A substitution and an empty text name no module, so they import nothing.
  for (const literal of ['`./${name}`', "''", '``']) assert.equal(await decode(literal), undefined, literal);
  const surrogate = 'string literal contains an unpaired UTF-16 surrogate';
  const legacy = 'legacy octal and decimal string escapes are unsupported';
  for (const [literal, error] of [
    [String.raw`'./\uD800'`, surrogate], [String.raw`'./\uDC00'`, surrogate],
    [String.raw`'./\u{110000}'`, 'Unicode string escape exceeds the code point range'],
    [String.raw`'./\056legacy'`, legacy], [String.raw`'./\08legacy'`, legacy], [String.raw`'./\09legacy'`, legacy],
    [String.raw`'./\8legacy'`, legacy], [String.raw`'./\9legacy'`, legacy],
  ]) assert.deepEqual(await decode(literal), { error }, literal);
});

// Uses and calls.

test('unfinished_namespace_keeps_existing_owners_and_reference_order', async () => {
  const file = await extract('edit.ts', `export function keep() { emit(); }
import { render } from './view';
function draw(x: Widget) { render(x); }
namespace Pending`);
  assert.deepEqual(file.nodes.map(node => [node.kind, node.name, node.signature]).slice(1), [
    ['function', 'keep', 'function keep()'], ['use', './view', "import { render } from './view';"],
    ['function', 'draw', 'function draw(x: Widget)'], ['namespace', 'Pending', null],
  ]);
  assert.deepEqual(file.references.map(row => row.name), ['emit', './view', 'Widget', 'render']);
});

test('a_declaration_walk_finds_every_declaration_and_records_no_calls', async () => {
  const source = `
import { run } from './run';
export const schema = z.object({ id: z.string() });
export class Store { read(id: string): Row { return this.rows.get(id); } rows = new Map(); }
export function outer() { function inner() { run(); } return inner(); }
interface Row { id: string; load(): void }
namespace Inner { run(); export const nested = () => run(); }
describe('a suite', () => { it('a case', () => { run(schema); }); });
run(schema);
`;
  const walked = await extract('a.ts', source, { declarations: true });
  const full = await extract('a.ts', source);
  const names = file => file.nodes.map(node => [node.startLine, node.name, node.kind]).sort();
  assert.deepEqual(names(walked), names(full));
  assert.ok(walked.references.length < full.references.length);
  // The calls of module statements are read, because a statement gets a node of its own only if it calls something.
  assert.deepEqual(walked.callsByOwner(), [['init_block', '<module>', 8, ['run']]]);
});

test('callbacks_and_dispatch_tables_are_uses_without_call_claims', async () => {
  const file = await read('view.tsx', `
import { compare as byId } from './order';
import type { Absent } from './types';
const handlers = { render, layout: arrange, renderKey: 'render' };
function draw(rows, override) {
    rows.sort(byId).map(render);
    const layout = override ?? arrange;
    return <Button onClick={render} />;
}
function render() {}
const arrange = () => {};
function shadow(render, rows) { rows.map(render); }
function other(rows) { rows.map(unknown); rows.map(Absent); }
`);
  assert.deepEqual(file.refs('uses').sort(),
    ['./order', './types', 'arrange', 'arrange', 'byId', 'render', 'render', 'render']);
  assert.deepEqual(file.calls().filter(name => ['render', 'arrange', 'byId'].includes(name)), []);
});

test('only direct typed parameter properties emit calls from a nested pattern', async () => {
  const source = `
function f({ left: left, right: right, nested: [deep], ...rest }: Props) {
    left(); right(); deep(); rest(); live();
}
`;
  const file = await extract('bindings.ts', source);
  assert.deepEqual(file.calls(file.node('f')), ['left', 'right', 'live']);
  assert.deepEqual(receivers(file, source), [
    ['f', 'left', { by: 'property', name: 'Props', property: 'left' }],
    ['f', 'right', { by: 'property', name: 'Props', property: 'right' }],
  ]);
});

test('typescript_extraction_filters_shadowed_references_and_keeps_legitimate_nested_calls', async () => {
  const file = await extract('shadowing.ts',
    `
function shadowedCalls() {
  retained(shadowedValue(nestedCall()));
  const shadowedValue = 1;
  shadowedValue();
  const café = 1;
  café();
  const { first: first, nested: [second], ...rest } = input;
  first();
  second();
  rest();
}

function legitimateCalls(value: Worker) {
  retained(helper(nestedCall()));
  helper();
  value.run();
}

function retained() {}
function helper() {}
function nestedCall() {}
`);
  assert.deepEqual(file.calls(file.node('shadowedCalls')).sort(), ['nestedCall', 'retained']);
  assert.deepEqual(file.calls(file.node('legitimateCalls')).sort(), ['helper', 'helper', 'nestedCall', 'retained', 'value.run']);
});

test('every_link_of_a_call_chain_keeps_its_own_callee', async () => {
  const file = await extract('chain.ts', 'function f() { é().b().c(); }\n');
  assert.deepEqual(file.calls().sort(), ['é', 'é().b', 'é().b().c']);
});

test('typescript_same_line_methods_and_fields_stay_distinct', async () => {
  const file = await extract('test.ts', `class A { run() { alpha(); } x = 1; } class B { run() { beta(); } x = 2; } function alpha() {} function beta() {}
`);
  assert.equal(new Set(file.nodes.map(node => node.id)).size, file.nodes.length, 'two nodes share an ID');
  assert.equal(file.all('field').filter(node => node.name === 'x').length, 2);
  const path = id => file.owner(id).qualifiedName;
  assert.deepEqual(file.references.filter(row => row.kind === 'calls').map(row => [path(row.source), row.name]),
    [['test.ts::A::run', 'alpha'], ['test.ts::B::run', 'beta']]);
  const contains = file.edges.filter(edge => edge.kind === 'contains').map(edge => [path(edge.source), path(edge.target)]);
  assert.deepEqual(contains.filter(([owner]) => owner !== 'test.ts').sort(), [
    ['test.ts::A', 'test.ts::A::run'], ['test.ts::A', 'test.ts::A::x'],
    ['test.ts::B', 'test.ts::B::run'], ['test.ts::B', 'test.ts::B::x'],
  ]);
});

// Scopes are indexed once. The visits are the nodes that the lookups read.

/** Visits for `size` and for twice as much, which must stay in proportion. One site read 11 to 28 nodes. */
async function assertLinear(visits, size) {
  const [small, large] = [await visits(size), await visits(2 * size)];
  assert.ok(small > 0);
  assert.ok(large <= small * 3, `${size} sites read ${small} nodes, and twice as many read ${large}`);
  assert.ok(small <= size * 60, `${size} sites read ${small} nodes`);
}

const WORKER = 'class Worker { push(value: number) {} }\nexport function collect() { ';

test('repeated_receiver_scope_walks_grow_with_source_size', async () => {
  for (const written of [false, true]) await assertLinear(async calls => {
    const file = await extract('repeated.ts', WORKER +
      (written ? 'let receiver: Worker = new Worker(); ' : 'const receiver = new Worker(); ') +
      'if (true) { receiver.push(1); }'.repeat(calls) + (written ? 'receiver = new Worker();' : '') + '}\n');
    assert.equal(file.references.filter(row => row.name === 'receiver.push').length, calls);
    // One write anywhere in the scope refuses every proof.
    assert.equal(file.types.filter(row => row.kind === 'receiver').length, written ? 0 : calls);
    return file.visits;
  }, 128);
});

test('module_scope_walks_are_shared_by_every_declaration', () => assertLinear(async count => {
  const source = Array.from({ length: count }, (_, i) =>
    `export const row${i} = z.lazy(() => row${i});\nexport function f${i}(): Row { return z.row(); }\n`).join('');
  return (await read('declarations.ts', source)).visits;
}, 64));

test('distinct_receiver_scope_walks_grow_with_source_size', async () => {
  for (const written of [false, true]) await assertLinear(async calls => {
    const sites = Array.from({ length: calls }, (_, i) => written && i === 0
      ? 'let receiver0: Worker = new Worker(); receiver0.push(1);'
      : `const receiver${i} = new Worker(); receiver${i}.push(1);`);
    const file = await extract('distinct.ts', `${WORKER}${sites.join('')}${written ? 'receiver0 = new Worker();' : ''}}\n`);
    assert.equal(file.references.filter(row => row.name.endsWith('.push')).length, calls);
    // A write to one name keeps the proof of the others.
    assert.equal(file.types.filter(row => row.kind === 'receiver').length, calls - (written ? 1 : 0));
    return file.visits;
  }, 128);
});

test('cached_receiver_scope_keeps_call_site_order_and_inner_shadows', async () => {
  const source = `class Worker { push() {} }
function run() { receiver.push(); const receiver = new Worker(); receiver.push(); { const receiver = unknownValue; receiver.push(); } receiver.push(); }`;
  const file = await extract('scopes.ts', source);
  const calls = [...source.matchAll(/receiver\.push/g)].map(match => match.index);
  assert.equal(calls.length, 4);
  assert.deepEqual(file.types.filter(row => row.kind === 'receiver').map(row => row.startByte), [calls[1], calls[3]]);
});

// Repairs of the parser.

test('generic calls with import type queries keep the runtime call and original positions', async () => {
  for (const path of ['example.ts', 'example.tsx']) {
    for (const comma of ['', ',']) {
      const source = `function run() { return rs.requireActual<typeof import("./a")>(\r\n  "./a"${comma}\r\n); }\r\n` +
        `function next() { return pick<typeof  import("./b").default>("b"${comma}); }`;
      const file = await read(path, source);
      assert.equal(file.lost, null, source);
      assert.deepEqual(file.imports, [], source);
      assert.deepEqual(file.references.filter(row => row.kind === 'calls')
        .map(row => [file.owner(row.source).name, row.name, row.line, row.column]),
        [['run', 'rs.requireActual', 0, 24], ['next', 'pick', 3, 25]], source);
    }
    for (const args of ['"a",,', '"a",,x', '"a",+']) {
      const malformed = `function broken() { pick<typeof import("./a")>(${args}); }`;
      assert.notEqual((await read(path, malformed)).lost, null, malformed);
    }
    const runtime = await read(path, 'function load(x) { return x < typeof import("./live") > (x); }');
    assert.deepEqual(runtime.imports.map(row => row.module), ['./live']);
    assert.deepEqual(runtime.references.filter(row => row.kind === 'calls'), []);
  }
});

const overloads = 'interface P {\n  <A>(r: R): Promise<A>\n  <B>(r: R): Promise<B>\n}\nexport function after() { return run(); }\n';

test('generic_signatures_preserve_interface_and_following_function', async () => {
  const exported = 'export interface P {\n  (r: R): Promise<A>\n  <B>(r: R): Promise<B>\n  <C>(r: R): Promise<C>\n' +
    '  <D>(r: R): Promise<D>\n}\nexport function after() { return run(); }\n';
  for (const [source, line] of [
    [overloads, 4], [overloads.replaceAll('\n', '\r\n'), 4], [overloads.replaceAll('\n  <B>', '\n\t<B>'), 4],
    [overloads.replaceAll('\n  <B>', '\n\n  <B>'), 5], [overloads.replaceAll('\n  <B>', ';\n  <B>'), 4], [exported, 6],
  ]) {
    const file = await read('example.ts', source);
    assert.equal(file.lost, null, source);
    assert.deepEqual(file.nodes.slice(1).map(node => [node.kind, node.name, node.startLine]),
      [['interface', 'P', 0], ['function', 'after', line]], source);
    assert.deepEqual(file.references.map(row => [file.owner(row.source).name, row.kind, row.name, row.line, row.column]),
      [['after', 'calls', 'run', line, 33]], source);
  }
});

test('malformed_signatures_are_reported', async () => {
  // Without a repair the interface ends after its first signature.
  for (const source of [
    overloads.replaceAll('\n  <B>', ' <B>'), overloads.replaceAll('R): Promise<B>', 'R) Promise<B>'),
    'interface P {\n  <A>(r: R): Promise<A>\n',
  ]) {
    assert.equal((await read('example.ts', source)).lost,
      'retained parse incomplete: [SyntaxErrors]; first Missing { token: "}" } at 2:24', source);
  }
});

test('a_repair_needs_a_plain_result_on_both_signatures', async () => {
  // A type predicate is a valid result, but the repair does not take it.
  const file = await read('example.ts', overloads.replaceAll('R): Promise<B>', 'R): r is B'));
  assert.equal(file.lost, 'retained parse incomplete: [SyntaxErrors]; first Missing { token: "}" } at 2:24');
});

test('typescript_hot_walk_owns_only_signature_prefixes', async () => {
  const body = `  acc = (acc ^ 251) >>> 0; // ${'x'.repeat(960)}\n`.repeat(640);
  const file = await extract('hot.ts', `/** Hot fixture: tiny header, huge body. */
export function hotPath(seed: number): number {
  let acc = seed;
${body}  return acc;
}

/** Arrow companion with the same huge body. */
export const hotArrow = (seed: number): number => {
  let acc = seed;
${body}  return acc;
};

export const hotExpr = (seed: number): string => "${'x'.repeat(200_000)}";

export type MarkerAlias = number;
`);
  assert.deepEqual(file.nodes.slice(1).map(node => [node.kind, node.name, node.signature]), [
    ['function', 'hotPath', 'function hotPath(seed: number): number'],
    ['arrow_function', 'hotArrow', 'hotArrow = (seed: number): number =>'],
    ['arrow_function', 'hotExpr', 'hotExpr = (seed: number): string =>'],
    ['type_alias', 'MarkerAlias', 'type MarkerAlias = number;'],
  ]);
  // The 1280 statements took 1,997,232 bytes, whatever their text. A copy of the string alone adds 200,000.
  file.assertBorrowed(2_100_000);
});

test('test_fixture_typescript', async () => {
  const file = await fixture('sample.ts');
  assert.deepEqual(file.names('file'), ['sample.ts']);
  assert.deepEqual(file.names('use'), ['events', 'path']);
  assert.deepEqual(file.names('const'), ['MAX_RETRIES']);
  assert.deepEqual(file.names('type_alias'), ['UserId']);
  assert.deepEqual(file.names('interface'), ['IUser']);
  assert.deepEqual(file.names('enum'), ['Role']);
  assert.deepEqual(file.names('function'), ['log', 'LogMethod', 'validate']);
  assert.equal(file.node('UserService', 'class').visibility, 'public');
  assert.deepEqual(file.members('UserService'),
    ['id', 'name', '_cache', 'settings', 'constructor', 'getDisplayName', 'fetchProfile', 'resetCache']);
  assert.deepEqual(file.names('method'), ['getDisplayName', 'getDisplayName', 'fetchProfile', 'resetCache', 'addToken']);
  assert.equal(file.node('fetchProfile', 'method').async, true);
  assert.deepEqual(file.names('arrow_function'), ['createUser']);
  assert.deepEqual(file.calls(), ['console.log', 'Map', 'super', 'fetch', 'response.json', 'this._cache.set', 'log',
    'this._cache.clear', 'UserService', 'this.tokens.push']);
  assert.deepEqual(file.refs('extends'), ['EventEmitter']);
  assert.deepEqual(file.refs('implements'), ['IUser']);
});

test('test_fixture_javascript', async () => {
  const file = await fixture('sample.js');
  assert.deepEqual(file.names('class'), ['Handler', 'JsonHandler']);
  assert.deepEqual(file.all('function').map(node => [node.name, node.async]), [['fetchData', true]]);
  assert.deepEqual(file.names('arrow_function'), ['double']);
});

test('test_ts_unknown_language_key_surfaces_parse_error', async () => {
  // A path selects the parser, so a file that no parser takes has a reason and no rows.
  await assert.rejects(read('test.definitely-not-registered', 'const value = 1;'),
    { message: 'no parser takes test.definitely-not-registered' });
});

// Rules, each with the smallest source that shows it.

/** The calls and uses of a source, without the modules that its imports name. */
async function sites(path, source) {
  const file = await extract(path, source);
  const modules = file.names('use');
  return file.references.filter(row => row.kind === 'calls' || (row.kind === 'uses' && !modules.includes(row.name)))
    .map(row => row.name);
}

test('bindings_hide_calls_only_where_they_are_visible', async () => {
  for (const [path, source, expected] of [
    ['a.ts', 'function f(list) { for (const step of list) step(); }', []],
    ['a.ts', 'function f() { try { go(); } catch (failed) { failed(); } }', ['go']],
    ['a.ts', 'const f = step => step();', []],
    ['a.js', 'function f(step = 1) { step(); }', []],
    // Each block of a class hides its own calls. The next one starts anew.
    ['a.ts', 'class C { static { const run = 1; run(); } static { run(); } }', ['run']],
    // In a test only the bindings of imported names hide calls.
    ['a.ts', "import { run } from './run';\ntest('t', () => { const local = make(); local(); { const run = 1; run(); } });",
      ['make', 'local']],
    // A function in a namespace is no value of the module.
    ['a.ts', 'namespace N { export function inner() {} }\nfunction outer() {}\nfunction f() { use(inner, outer); }',
      ['use', 'outer']],
    // An arrow with a block gives the calls of the block alone, unlike a function.
    ['a.ts', 'const f = (a = g()) => { h(); };', ['h']],
    ['a.ts', 'function f(a = g()) { h(); }', ['g', 'h']],
  ]) assert.deepEqual(await sites(path, source), expected, source);
});

test('a_module_statement_is_a_node_only_for_its_visible_calls', async () => {
  const hidden = await extract('a.ts', '{ const run = 1; run(); }\n');
  assert.deepEqual(hidden.names('init_block'), []);
  const file = await extract('a.ts', 'enable({\n  a: 1,\n});\n');
  assert.deepEqual(file.all('init_block').map(node => [node.name, node.signature, node.endLine]), [['<module>', 'enable({', 2]]);
});

test('signatures_end_at_the_body', async () => {
  for (const [source, signature] of [
    ['function f(a: { b: number }): { c: number } { return a; }', 'function f(a: { b: number }): { c: number }'],
    ['const f = () => /* why */ g();', 'f = () =>'],
  ]) assert.equal((await extract('a.ts', source)).node('f').signature, signature);
});

test('a_namespace_is_private_unless_exported', async () => {
  const file = await extract('a.ts', 'namespace Hidden {}\nexport namespace Shown {}\n');
  assert.deepEqual(visible(file, 'namespace'), [['Hidden', 'private'], ['Shown', 'public']]);
});

test('built_in_types_are_no_references', async () => {
  const file = await extract('a.ts', 'const a: bigint = 1n;\nfunction f(b: bigint | Real, c: string) {}\n');
  assert.deepEqual(file.references.map(row => [row.kind, row.name]), [['uses', 'Real']]);
});

test('import_names_can_be_strings_and_typeof_imports_are_types', async () => {
  const names = async (path, source) => imports(await extract(path, source)).map(([module, imported, local, space]) =>
    [module, imported, local, space]);
  assert.deepEqual(await names('a.ts', "import typeof A from 'a';\nimport { typeof B, C } from 'b';\n"),
    [['a', 'default', 'A', 'type'], ['b', 'B', 'B', 'type'], ['b', 'C', 'C', 'value']]);
  assert.deepEqual(await names('a.ts', "import { 'a-b' as c } from './x';\nexport { c as 'd-e' } from './x';\n"),
    [['./x', 'a-b', 'c', 'value'], ['./x', 'c', 'd-e', 'value']]);
  assert.deepEqual(await names('a.js', "const a = require(/* why */ './x');\nconst b = other('./y');\n"),
    [['./x', 'default', 'a', 'value']]);
});

test('damaged_literals_name_no_module', async () => {
  for (const literal of ['`./a${}`', String.raw`'./\u{zz}a'`]) {
    const file = await read('a.ts', `const a = require(${literal});\n`);
    assert.deepEqual([file.imports, file.errors],
      [[], ['TypeScript import literal at 1:19: string literal contains syntax errors']], literal);
  }
});

test('test_titles_are_cut_and_default_to_the_call', async () => {
  const long = await extract('a.ts', `test('${'é'.repeat(130)}', () => {});\n`);
  // A title and a signature keep 120 characters.
  assert.deepEqual(long.all('function').map(node => [node.name, node.signature]), [['é'.repeat(120), `test('${'é'.repeat(114)}`]]);
  const untitled = await extract('a.ts', 'test.only(() => { run(); });\n');
  assert.deepEqual(untitled.callsByOwner(), [['function', 'test', 0, ['run']]]);
});

test('receiver_proofs_need_one_visible_unwritten_binding', async () => {
  const real = 'class Real { run() {} }\n';
  const value = named('Real', true);
  for (const [path, source, ...expected] of [
    ['a.ts', 'const a = new Real(); const a = new Real(); a.run();'],
    ['a.ts', "const a = new Real(); a.count = 1; a['x'] = 2; a.run();", ['<module>', 'a.run', value]],
    ['a.ts', 'function f(a: Real) { a++; a.run(); }'],
    ['a.ts', 'function f() { var a: Real = new Real(); a.run(); }'],
    ['a.ts', 'const a = new Real(); a?.run();'],
    // The proof of a longer receiver stands at the property.
    ['a.ts', 'const a = new Real(); (a).run();', ['<module>', 'run', value]],
    ['a.ts', 'function f(a: lib.Real) { a.run(); }', ['f', 'a.run', named('lib.Real', false)]],
    ['a.ts', 'const a = new Real(); const f = a => a.run();'],
    ['a.js', 'const a = new Real(); function f(a) { a.run(); }'],
    ['a.ts', "test('t', () => { const { run, other = run() } = require('./a'); });"],
  ]) assert.deepEqual(receivers(await read(path, real + source), real + source), expected, source);
  for (const source of ['function f(): Promise<Real, Real> {}', "import * as Promise from './p';\nfunction f(): Promise<Real> {}"]) {
    assert.deepEqual(returned(await extract('a.ts', real + source)), [], source);
  }
});

test('ambient_and_unnamed_declarations_have_no_nodes', async () => {
  for (const source of [
    'declare function f(a: Real): void;', 'declare const x: Real;', "declare module 'm' { export function g(): void; }",
    'export default class { run() {} }',
  ]) assert.deepEqual((await extract('a.ts', source)).nodes.map(node => node.kind), ['file'], source);
  // Only the last of several overloads has a body.
  const overloaded = await extract('a.ts', 'function f(a: A): A;\nfunction f(a) { return a; }\n');
  assert.deepEqual(overloaded.all('function').map(node => [node.name, node.startLine]), [['f', 1]]);
  const abstract = await extract('a.ts', 'abstract class A { abstract run(): void; abstract size: number; }\n');
  assert.deepEqual(abstract.nodes.slice(1).map(node => [node.kind, node.name]), [['class', 'A'], ['field', 'size']]);
});

test('a TypeScript file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.ts', `import Base, { type Shape, Frame as Box } from './base';
import * as Fx from 'effect/Effect';
import type { Side as Edge } from 'sides';
import fs = require('node:fs');
import './setup';
export * from './all';
export * as parts from './parts';
export { Box as Crate, type Shape };

export const limit: Shape.Size = 8;
let count = 0, spare: Box | string;
const grow = async (by: number, ...more: Edge[]): Promise<Box> => { return make(by ?? count); };
export const plan = Fx.fn('plan')(function* () { yield* open(); });

export type Side = 'left' | 'right';

export enum Mode { Fast, Slow = pick() }

export interface Opener<T> extends Base.Part, Shape<T> {
  open(name: string): Side;
  readonly size: number;
}

@Sealed(rule())
abstract class Kit extends Base implements Opener<Side>, lib.Closer {
  @Input()
  protected label: string = name();
  static #total = 1;
  private constructor(readonly box: Box) { super(box); }
  get size() { return 1; }
  set size(to: number) {}
  open(name: string): Side;
  @Memo() open(name: string, mode?: Mode): Side { return this.box.open(name); }
  static { Kit.register(); }
}

export namespace Tools.Deep {
  function helper() { inner(); }
  helper();
}

export default function* walk(kit: Kit) { const box = new Box(); box.open(); yield kit; }

if (count) { start(count, grow); }
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.ts', 'kit/kit.ts', 'public', '0:0-43:0', null],
      ['use', 'kit/kit.ts::./base', './base', 'private', '0:0-0:56', "import Base, { type Shape, Frame as Box } from './base';"],
      ['use', 'kit/kit.ts::effect/Effect', 'effect/Effect', 'private', '1:0-1:36', "import * as Fx from 'effect/Effect';"],
      ['use', 'kit/kit.ts::sides', 'sides', 'private', '2:0-2:42', "import type { Side as Edge } from 'sides';"],
      ['use', 'kit/kit.ts::node:fs', 'node:fs', 'private', '3:0-3:31', "import fs = require('node:fs');"],
      ['use', 'kit/kit.ts::./setup', './setup', 'private', '4:0-4:17', "import './setup';"],
      ['export', 'kit/kit.ts::export', 'export', 'public', '7:0-7:36', 'export { Box as Crate, type Shape };'],
      ['const', 'kit/kit.ts::limit', 'limit', 'public', '9:13-9:34', 'limit: Shape.Size = 8'],
      ['var', 'kit/kit.ts::count', 'count', 'private', '10:4-10:13', 'count = 0'],
      ['var', 'kit/kit.ts::spare', 'spare', 'private', '10:15-10:34', 'spare: Box | string'],
      ['arrow_function', 'kit/kit.ts::grow', 'grow', 'private', '11:6-11:95', 'grow = async (by: number, ...more: Edge[]): Promise<Box> =>', { async: true }],
      ['function', 'kit/kit.ts::plan', 'plan', 'public', '12:13-12:66', "plan = Fx.fn('plan')(function* () { yield* open(); })"],
      ['type_alias', 'kit/kit.ts::Side', 'Side', 'public', '14:7-14:36', "type Side = 'left' | 'right';"],
      ['enum', 'kit/kit.ts::Mode', 'Mode', 'public', '16:7-16:40', 'enum Mode'],
      // A member with a value has no node.
      ['enum_variant', 'kit/kit.ts::Mode::Fast', 'Fast', 'public', '16:19-16:23', null],
      ['interface', 'kit/kit.ts::Opener', 'Opener', 'public', '18:7-21:1', 'interface Opener<T> extends Base.Part, Shape<T>'],
      ['method', 'kit/kit.ts::Opener::open', 'open', 'public', '19:2-19:26', 'open(name: string): Side'],
      ['decorator', 'kit/kit.ts::@Sealed', 'Sealed', 'private', '23:0-23:15', '@Sealed(rule())'],
      ['class', 'kit/kit.ts::Kit', 'Kit', 'private', '24:0-34:1', '@Sealed(rule())\nabstract class Kit extends Base implements Opener<Side>, lib.Closer', { attrsLine: 23 }],
      ['decorator', 'kit/kit.ts::Kit::@Input', 'Input', 'private', '25:2-25:10', '@Input()'],
      ['field', 'kit/kit.ts::Kit::label', 'label', 'pub_super', '26:2-26:34', '@Input()\n  protected label: string = name()', { attrsLine: 25 }],
      // A private name is not read as a name.
      ['field', 'kit/kit.ts::Kit::<anonymous>', '<anonymous>', 'public', '27:2-27:19', 'static #total = 1'],
      ['constructor', 'kit/kit.ts::Kit::constructor', 'constructor', 'private', '28:2-28:56', 'private constructor(readonly box: Box)'],
      ['method', 'kit/kit.ts::Kit::size', 'size', 'public', '29:2-29:26', 'get size()'],
      ['method', 'kit/kit.ts::Kit::size', 'size', 'public', '30:2-30:25', 'set size(to: number)'],
      ['method', 'kit/kit.ts::Kit::open', 'open', 'public', '32:10-32:79', 'open(name: string, mode?: Mode): Side'],
      ['namespace', 'kit/kit.ts::Tools::Deep', 'Tools::Deep', 'public', '36:7-39:1', 'namespace Tools.Deep'],
      ['function', 'kit/kit.ts::Tools::Deep::helper', 'helper', 'private', '37:2-37:32', 'function helper()'],
      ['function', 'kit/kit.ts::walk', 'walk', 'public', '41:15-41:89', 'function* walk(kit: Kit)'],
      ['init_block', 'kit/kit.ts::<module>', '<module>', 'private', '43:0-43:34', 'if (count) { start(count, grow); }'],
    ],
    edges: [
      ['contains', 'kit/kit.ts', 'kit/kit.ts::./base', 0],
      ['contains', 'kit/kit.ts', 'kit/kit.ts::effect/Effect', 1],
      ['contains', 'kit/kit.ts', 'kit/kit.ts::sides', 2],
      ['contains', 'kit/kit.ts', 'kit/kit.ts::node:fs', 3],
      ['contains', 'kit/kit.ts', 'kit/kit.ts::./setup', 4],
      ['contains', 'kit/kit.ts', 'kit/kit.ts::export', 7],
      ['contains', 'kit/kit.ts', 'kit/kit.ts::limit', 9],
      ['contains', 'kit/kit.ts', 'kit/kit.ts::count', 10],
      ['contains', 'kit/kit.ts', 'kit/kit.ts::spare', 10],
      ['contains', 'kit/kit.ts', 'kit/kit.ts::grow', 11],
      ['contains', 'kit/kit.ts', 'kit/kit.ts::plan', 12],
      ['contains', 'kit/kit.ts', 'kit/kit.ts::Side', 14],
      ['contains', 'kit/kit.ts::Mode', 'kit/kit.ts::Mode::Fast', 16],
      ['contains', 'kit/kit.ts', 'kit/kit.ts::Mode', 16],
      ['contains', 'kit/kit.ts', 'kit/kit.ts::Opener', 18],
      ['contains', 'kit/kit.ts::Opener', 'kit/kit.ts::Opener::open', 19],
      ['annotates', 'kit/kit.ts::@Sealed', 'kit/kit.ts::Kit', 23],
      ['contains', 'kit/kit.ts', 'kit/kit.ts::Kit', 24],
      ['annotates', 'kit/kit.ts::Kit::@Input', 'kit/kit.ts::Kit::label', 25],
      ['contains', 'kit/kit.ts::Kit', 'kit/kit.ts::Kit::label', 26],
      ['contains', 'kit/kit.ts::Kit', 'kit/kit.ts::Kit::<anonymous>', 27],
      ['contains', 'kit/kit.ts::Kit', 'kit/kit.ts::Kit::constructor', 28],
      ['contains', 'kit/kit.ts::Kit', 'kit/kit.ts::Kit::size@29:2', 29],
      ['contains', 'kit/kit.ts::Kit', 'kit/kit.ts::Kit::size@30:2', 30],
      ['contains', 'kit/kit.ts::Kit', 'kit/kit.ts::Kit::open', 32],
      ['contains', 'kit/kit.ts', 'kit/kit.ts::Tools::Deep', 36],
      ['contains', 'kit/kit.ts::Tools::Deep', 'kit/kit.ts::Tools::Deep::helper', 37],
      ['contains', 'kit/kit.ts', 'kit/kit.ts::walk', 41],
      ['contains', 'kit/kit.ts', 'kit/kit.ts::<module>', 43],
    ],
    references: [
      ['uses', 'kit/kit.ts::./base', './base', '0:0'],
      ['uses', 'kit/kit.ts::effect/Effect', 'effect/Effect', '1:0'],
      ['uses', 'kit/kit.ts::sides', 'sides', '2:0'],
      ['uses', 'kit/kit.ts::node:fs', 'node:fs', '3:0'],
      ['uses', 'kit/kit.ts::./setup', './setup', '4:0'],
      ['type_of', 'kit/kit.ts::limit', 'Size', '9:26'],
      ['type_of', 'kit/kit.ts::spare', 'Box', '10:22'],
      ['uses', 'kit/kit.ts::grow', 'Edge', '11:41'],
      ['uses', 'kit/kit.ts::grow', 'Promise', '11:50'],
      ['uses', 'kit/kit.ts::grow', 'Box', '11:58'],
      ['calls', 'kit/kit.ts::grow', 'make', '11:75'],
      ['calls', 'kit/kit.ts::plan', 'Fx.fn', '12:20'],
      ['calls', 'kit/kit.ts::plan', "Fx.fn('plan')", '12:20'],
      ['calls', 'kit/kit.ts::plan', 'open', '12:56'],
      ['calls', 'kit/kit.ts::Mode', 'pick', '16:32'],
      ['extends', 'kit/kit.ts::Opener', 'Base::Part', '18:35'],
      ['extends', 'kit/kit.ts::Opener', 'Shape', '18:46'],
      ['calls', 'kit/kit.ts::Kit', 'Sealed', '23:1'],
      ['calls', 'kit/kit.ts::Kit', 'rule', '23:8'],
      ['extends', 'kit/kit.ts::Kit', 'Base', '24:19'],
      ['implements', 'kit/kit.ts::Kit', 'Opener', '24:43'],
      ['implements', 'kit/kit.ts::Kit', 'lib::Closer', '24:57'],
      ['calls', 'kit/kit.ts::Kit::label', 'Input', '25:3'],
      ['calls', 'kit/kit.ts::Kit::label', 'name', '26:28'],
      ['uses', 'kit/kit.ts::Kit::constructor', 'Box', '28:36'],
      ['calls', 'kit/kit.ts::Kit::constructor', 'super', '28:43'],
      ['calls', 'kit/kit.ts::Kit', 'Memo', '32:3'],
      ['uses', 'kit/kit.ts::Kit::open', 'Mode', '32:36'],
      ['uses', 'kit/kit.ts::Kit::open', 'Side', '32:43'],
      ['calls', 'kit/kit.ts::Kit::open', 'this.box.open', '32:57'],
      ['calls', 'kit/kit.ts::Kit', 'Kit.register', '33:11'],
      ['calls', 'kit/kit.ts::Tools::Deep::helper', 'inner', '37:22'],
      ['calls', 'kit/kit.ts::Tools::Deep', 'helper', '38:2'],
      ['uses', 'kit/kit.ts::walk', 'Kit', '41:35'],
      ['calls', 'kit/kit.ts::walk', 'Box', '41:58'],
      ['calls', 'kit/kit.ts::walk', 'box.open', '41:65'],
      ['calls', 'kit/kit.ts::<module>', 'start', '43:13'],
      ['uses', 'kit/kit.ts::<module>', 'grow', '43:26'],
    ],
    imports: [
      ['./base', 'default', 'Base', 'value', '7-11', '0:7', { relative: true }],
      ['./base', 'Shape', 'Shape', 'type', '15-25', '0:15', { relative: true }],
      ['./base', 'Frame', 'Box', 'value', '27-39', '0:27', { relative: true }],
      ['effect/Effect', '*', 'Fx', 'value', '64-71', '1:7'],
      ['sides', 'Side', 'Edge', 'type', '108-120', '2:14'],
      ['node:fs', 'default', 'fs', 'value', '144-146', '3:7'],
      ['./setup', null, null, 'side_effect', '169-186', '4:0', { relative: true }],
      ['./all', '*', null, 'value', '187-209', '5:0', { relative: true, public: true, glob: true }],
      ['./parts', '*', 'parts', 'value', '217-227', '6:7', { relative: true, public: true }],
      ['./kit.ts', 'Box', 'Crate', 'value', '253-265', '7:9', { relative: true, public: true }],
      ['./kit.ts', 'Shape', 'Shape', 'type', '267-277', '7:23', { relative: true, public: true }],
      ['./kit.ts', 'walk', 'default', 'value', '1220-1224', '41:25', { relative: true, public: true }],
    ],
    types: [
      ['kit/kit.ts::grow', { kind: 'returns', name: 'Box', promise: true }],
      ['kit/kit.ts::walk', { kind: 'receiver', by: 'named', name: 'Box', constructor: true, startByte: 1260, endByte: 1268 }],
      ['kit/kit.ts::Kit::open', { kind: 'instance_method' }],
      ['kit/kit.ts::Kit::open', { kind: 'returns', name: 'Side', promise: false }],
      ['kit/kit.ts::Opener::open', { kind: 'instance_method' }],
      ['kit/kit.ts::Opener::open', { kind: 'returns', name: 'Side', promise: false }],
    ],
  });
});

test('a JavaScript test file has these rows and no others', async () => {
  const file = await extract('kit/view.test.jsx', `const { render, make: build } = require('./view');
const { screen } = require('testing');
const load = () => import('./lazy');

class Panel extends Base {
  title = label();
  draw() { return <Row.Cell on={render}><Button />{list.map(load)}</Row.Cell>; }
}

describe.each([1])('panel %s', async function () {
  const { mount } = require('./mount');
  const kept = mount(<Panel />);
  let spare;
  class Local { run() { inside(); } }
  it.todo('is closed');
  test("opens", () => screen(kept));
});

exports.draw = render;
module.exports = class Exported {};
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/view.test.jsx', 'kit/view.test.jsx', 'public', '0:0-19:0', null],
      // A pattern has no name.
      ['const', 'kit/view.test.jsx::<anonymous>', '<anonymous>', 'private', '0:6-0:49', "{ render, make: build } = require('./view')"],
      ['const', 'kit/view.test.jsx::<anonymous>', '<anonymous>', 'private', '1:6-1:37', "{ screen } = require('testing')"],
      ['arrow_function', 'kit/view.test.jsx::load', 'load', 'private', '2:6-2:35', 'load = () =>'],
      // The base class of a JavaScript class is not a reference.
      ['class', 'kit/view.test.jsx::Panel', 'Panel', 'private', '4:0-7:1', 'class Panel extends Base'],
      ['field', 'kit/view.test.jsx::Panel::title', 'title', 'public', '5:2-5:17', 'title = label()'],
      ['method', 'kit/view.test.jsx::Panel::draw', 'draw', 'public', '6:2-6:80', 'draw()'],
      ['function', 'kit/view.test.jsx::panel %s', 'panel %s', 'public', '9:0-16:2', "describe.each([1])('panel %s', async function () {", { async: true }],
      ['const', 'kit/view.test.jsx::panel %s::<anonymous>', '<anonymous>', 'private', '10:8-10:38', "{ mount } = require('./mount')"],
      ['const', 'kit/view.test.jsx::panel %s::kept', 'kept', 'private', '11:8-11:31', 'kept = mount(<Panel />)'],
      ['var', 'kit/view.test.jsx::panel %s::spare', 'spare', 'private', '12:6-12:11', 'spare'],
      ['class', 'kit/view.test.jsx::panel %s::Local', 'Local', 'private', '13:2-13:37', 'class Local'],
      ['method', 'kit/view.test.jsx::panel %s::Local::run', 'run', 'public', '13:16-13:35', 'run()'],
      ['function', 'kit/view.test.jsx::panel %s::is closed', 'is closed', 'public', '14:2-14:22', "it.todo('is closed')"],
      ['function', 'kit/view.test.jsx::panel %s::opens', 'opens', 'public', '15:2-15:35', 'test("opens", () => screen(kept))'],
      ['const', 'kit/view.test.jsx::exports.draw', 'exports.draw', 'public', '18:0-18:21', 'exports.draw = render'],
      ['const', 'kit/view.test.jsx::module.exports', 'module.exports', 'public', '19:0-19:34', 'module.exports = class Exported {}'],
    ],
    edges: [
      ['contains', 'kit/view.test.jsx', 'kit/view.test.jsx::<anonymous>@0:6', 0],
      ['contains', 'kit/view.test.jsx', 'kit/view.test.jsx::<anonymous>@1:6', 1],
      ['contains', 'kit/view.test.jsx', 'kit/view.test.jsx::load', 2],
      ['contains', 'kit/view.test.jsx', 'kit/view.test.jsx::Panel', 4],
      ['contains', 'kit/view.test.jsx::Panel', 'kit/view.test.jsx::Panel::title', 5],
      ['contains', 'kit/view.test.jsx::Panel', 'kit/view.test.jsx::Panel::draw', 6],
      ['contains', 'kit/view.test.jsx', 'kit/view.test.jsx::panel %s', 9],
      ['contains', 'kit/view.test.jsx::panel %s', 'kit/view.test.jsx::panel %s::<anonymous>', 10],
      ['contains', 'kit/view.test.jsx::panel %s', 'kit/view.test.jsx::panel %s::kept', 11],
      ['contains', 'kit/view.test.jsx::panel %s', 'kit/view.test.jsx::panel %s::spare', 12],
      ['contains', 'kit/view.test.jsx::panel %s::Local', 'kit/view.test.jsx::panel %s::Local::run', 13],
      ['contains', 'kit/view.test.jsx::panel %s', 'kit/view.test.jsx::panel %s::Local', 13],
      ['contains', 'kit/view.test.jsx::panel %s', 'kit/view.test.jsx::panel %s::is closed', 14],
      ['contains', 'kit/view.test.jsx::panel %s', 'kit/view.test.jsx::panel %s::opens', 15],
      ['contains', 'kit/view.test.jsx', 'kit/view.test.jsx::exports.draw', 18],
      ['contains', 'kit/view.test.jsx', 'kit/view.test.jsx::module.exports', 19],
    ],
    references: [
      ['calls', 'kit/view.test.jsx::<anonymous>@0:6', 'require', '0:32'],
      ['calls', 'kit/view.test.jsx::<anonymous>@1:6', 'require', '1:19'],
      ['calls', 'kit/view.test.jsx::Panel::title', 'label', '5:10'],
      ['calls', 'kit/view.test.jsx::Panel::draw', 'Row.Cell', '6:19'],
      ['uses', 'kit/view.test.jsx::Panel::draw', 'render', '6:32'],
      ['calls', 'kit/view.test.jsx::Panel::draw', 'Button', '6:41'],
      ['calls', 'kit/view.test.jsx::Panel::draw', 'list.map', '6:51'],
      ['uses', 'kit/view.test.jsx::Panel::draw', 'load', '6:60'],
      ['calls', 'kit/view.test.jsx::panel %s', 'require', '10:20'],
      ['calls', 'kit/view.test.jsx::panel %s', 'mount', '11:15'],
      ['calls', 'kit/view.test.jsx::panel %s', 'Panel', '11:22'],
      ['calls', 'kit/view.test.jsx::panel %s::Local::run', 'inside', '13:24'],
      ['calls', 'kit/view.test.jsx::panel %s::opens', 'screen', '15:22'],
    ],
    imports: [
      ['./view', 'render', 'render', 'value', '8-14', '0:8', { relative: true }],
      ['./view', 'make', 'build', 'value', '16-27', '0:16', { relative: true }],
      ['testing', 'screen', 'screen', 'value', '59-65', '1:8'],
      ['./lazy', null, null, 'side_effect', '109-125', '2:19', { relative: true }],
      ['./mount', null, null, 'side_effect', '329-347', '10:20', { relative: true }],
      ['./view.test.jsx', 'render', 'draw', 'value', '514-520', '18:15', { relative: true, public: true }],
      ['./view.test.jsx', 'Exported', 'default', 'value', '539-556', '19:17', { relative: true, public: true }],
    ],
    types: [
      ['kit/view.test.jsx::panel %s', { kind: 'receiver', by: 'module', name: './mount', imported: 'mount', startByte: 364, endByte: 369 }],
      ['kit/view.test.jsx::panel %s::Local::run', { kind: 'instance_method' }],
      ['kit/view.test.jsx::Panel::draw', { kind: 'instance_method' }],
    ],
  });
});

test('module_member_functions_are_methods_and_this_names_their_owner', async () => {
  const source = `var res = Object.create(proto);
module.exports = res;
res.status = function status (code) {
  this.statusCode = code;
  return this;
};
res.sendStatus = function sendStatus (code) {
  this.status(code);
  const later = () => this.send(code);
  setImmediate(function () { this.status(500); });
  return { reply() { this.status(1); } };
};
res.contentType = res.type = function contentType (type) { return this.set('Content-Type', type); };
function View (name) { this.path = this.lookup(name); }
View.prototype.render = function render (options) { return this.lookup(options); };
exports.helper = function helper () { return this.status(2); };
class Panel {
  static make() { return this.build(); }
  size = () => this.measure();
  draw() { this.measure(); }
}
`;
  const file = await extract('response.js', source);
  // Each member is a method of its object, and its body's calls are its own.
  const methods = ['status', 'sendStatus', 'contentType', 'render'];
  assert.deepEqual(file.callsByOwner().filter(([kind, name]) => kind === 'method' && methods.includes(name)), [
    ['method', 'sendStatus', 6, ['this.status', 'this.send', 'setImmediate', 'this.status', 'this.status']],
    ['method', 'contentType', 12, ['this.set']],
    ['method', 'render', 14, ['this.lookup']],
  ]);
  assert.ok(file.callsByOwner().every(([kind, , , calls]) => kind !== 'init_block' || calls.every(call => !call.startsWith('this.'))));
  assert.deepEqual(file.all('method').map(node => [node.name, node.qualifiedName]), [
    ['status', 'response.js::res::status'],
    ['sendStatus', 'response.js::res::sendStatus'],
    ['contentType', 'response.js::res::contentType'],
    ['render', 'response.js::View::render'],
    ['make', 'response.js::Panel::make'],
    ['draw', 'response.js::Panel::draw'],
  ]);
  // Only a \`this\` that the owner's own function or an arrow in it sees names the owner.
  const sorted = rows => rows.map(row => JSON.stringify(row)).sort();
  assert.deepEqual(sorted(receivers(file, source).filter(([, , receiver]) => receiver.this)), sorted([
    ['contentType', 'this.set', { by: 'named', name: 'res', constructor: false, this: true }],
    ['sendStatus', 'this.status', { by: 'named', name: 'res', constructor: false, this: true }],
    ['sendStatus', 'this.send', { by: 'named', name: 'res', constructor: false, this: true }],
    ['draw', 'this.measure', { by: 'named', name: 'Panel', constructor: false, this: true }],
    ['View', 'this.lookup', { by: 'named', name: 'View', constructor: false, this: true }],
    ['render', 'this.lookup', { by: 'named', name: 'View', constructor: false, this: true }],
  ]));
  // CommonJS exports keep their rows.
  assert.deepEqual(file.names('const'), ['module.exports', 'exports.helper']);
});
