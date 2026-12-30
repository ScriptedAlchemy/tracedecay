// An index binds every call site that it can and keeps the reference at each
// site that it cannot, so a relation answer is never silently complete.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { covered, publish } = require('./support/graph.cjs');

const MIXED = {
  'ts/src/events.ts': `export class Logger {
  handle(s: string): number {
    return s.length;
  }
}
export function formatEvent(e: string): string {
  return \`[\${e}]\`;
}
export function processAll(items: string[]): string[] {
  return items.map((item) => formatEvent(item));
}
`,
  'ts/src/main.ts': `import { Logger, formatEvent, processAll } from "./events";
export function runPipeline(): number {
  const logger = new Logger();
  const counts = processAll(["a", "b"]);
  const callback = (s: string) => logger.handle(s);
  return callback("x") + counts.length + formatEvent("y").length;
}
`,
  'py/pkg/__init__.py': '',
  'py/pkg/scoring.py': `class Scorer:
    def score(self, value):
        return value * 2


def rank_all(values):
    return sorted(values)
`,
  'py/pkg/app.py': `from pkg.scoring import Scorer, rank_all
def main_entry():
    s = Scorer()
    return s.score(5) + len(rank_all([3, 1, 2]))
`,
  'rs/src/lib.rs': `pub struct Payload {
    material: String,
}

impl Payload {
    fn canonicalize_material(raw: &str) -> String {
        raw.trim().to_owned()
    }

    pub fn new(raw: &str) -> Self {
        let material = Self::canonicalize_material(raw);
        Self { material }
    }

    pub fn material(&self) -> &str {
        &self.material
    }
}

pub fn describe(all: &[Payload]) -> usize {
    all.iter().map(|payload| payload.material().len()).sum()
}

pub fn square_area(side: f64) -> f64 {
    side * side
}

pub fn areas(sides: &[f64]) -> Vec<f64> {
    sides.iter().map(|side| square_area(*side)).collect()
}
`,
};

/** The source text and target of each call from `caller` to one of `targets`, all bound by name, in source order. */
function sites(graph, source, caller, targets) {
  return graph.edges('calls').filter(row => row.from.qualifiedName === caller && targets.includes(row.to.qualifiedName))
    .sort((a, b) => a.startByte - b.startByte)
    .map(row => {
      assert.equal(row.authority, 'name_resolved');
      return [covered(source, row), row.to.qualifiedName];
    });
}

const span = ({ startByte, endByte }) => [startByte, endByte];

test('proved receivers bind while calls on unproved ones stay open', async t => {
  const graph = await publish(t, MIXED);
  const [events, main] = ['ts/src/events.ts::', 'ts/src/main.ts::'];
  // A local made by a constructor keeps its type inside the closure.
  assert.deepEqual(graph.callers(events + 'Logger::handle'), [main + 'runPipeline']);
  assert.ok(!graph.partial(events + 'Logger::handle'));
  assert.deepEqual(graph.callers(events + 'formatEvent'), [events + 'processAll', main + 'runPipeline']);
  assert.ok(!graph.partial(events + 'formatEvent'));

  const rust = 'rs/src/lib.rs::';
  assert.deepEqual(graph.callers(rust + 'Payload::canonicalize_material'), [rust + 'Payload::new']);
  assert.ok(!graph.partial(rust + 'Payload::canonicalize_material'));
  // `payload.material()` has a closure parameter without a type.
  assert.ok(graph.partial(rust + 'Payload::material'));
  assert.deepEqual(graph.callers(rust + 'square_area'), [rust + 'areas']);
  assert.ok(!graph.partial(rust + 'square_area'));

  // `s.score(5)` has a target that the graph cannot list.
  assert.equal(graph.open('py/pkg/app.py::main_entry', 'score').length, 1);
  assert.deepEqual(graph.open('py/pkg/app.py::main_entry', 'rank_all'), []);
});

test('a proved Rust receiver lends nothing to an unproved one beside it', async t => {
  const source = `struct Payload {
    material: String,
}

impl Payload {
    fn material(&self) -> &str {
        &self.material
    }
}

pub fn compare(payload: &Payload, values: &[Payload]) -> usize {
    let direct = payload.material().len();
    let nested = values.iter().map(|value| value.material().len()).sum::<usize>();
    direct + nested
}
`;
  const graph = await publish(t, { 'rs/src/lib.rs': source });
  const member = receiver => {
    const start = source.indexOf(receiver + '.material') + receiver.length + 1;
    return [start, start + 'material'.length];
  };
  const [caller, target] = ['rs/src/lib.rs::compare', 'rs/src/lib.rs::Payload::material'];
  // A field has the same name.
  assert.deepEqual(graph.callers(graph.symbol(target, 'method')), [caller]);
  assert.deepEqual(graph.edges('calls').filter(row => row.to.qualifiedName === target).map(span), [member('payload')]);
  assert.deepEqual(graph.open(caller, 'material').map(span), [member('value')]);
  assert.ok(graph.partial(target));
});

test('TypeScript receivers keep their lexical scopes and exact evidence', async t => {
  const source = `class Worker { execute() {} static staticOnly() {} }
class Other { execute() {} }
export function run(worker: Worker) {
  worker.execute();
  { const worker = new Other(); worker.execute(); }
  worker.execute();
  (new Worker()).execute();
}
export function unsupported(worker: Worker) { worker.staticOnly(); }
`;
  const graph = await publish(t, { 'receiver.ts': source });
  const [worker, other] = ['receiver.ts::Worker::execute', 'receiver.ts::Other::execute'];
  assert.deepEqual(sites(graph, source, 'receiver.ts::run', [worker, other]),
    [['worker.execute', worker], ['worker.execute', other], ['worker.execute', worker], ['execute', worker]]);
  assert.ok(!graph.partial(worker));
  assert.deepEqual(graph.open('receiver.ts::run', 'execute'), []);
  assert.deepEqual(graph.callers('receiver.ts::Worker::staticOnly'), []);
  assert.equal(graph.open('receiver.ts::unsupported', 'staticOnly').length, 1);
});

test('a receiver is proved only at the exact span of its call', async t => {
  // The call over two lines keeps only its member as evidence. It must not
  // borrow proof from the call before it.
  const source = `class Worker { execute() {} }
async function make(): Promise<Worker> { return new Worker(); }
export async function run() {
  const worker = await make();
  worker.execute();
  worker
    .execute();
}
`;
  const graph = await publish(t, { 'receiver.ts': source });
  const last = text => [source.lastIndexOf(text), source.lastIndexOf(text) + text.length];
  const calls = graph.edges('calls').filter(row => row.to.qualifiedName === 'receiver.ts::Worker::execute');
  assert.deepEqual(calls.map(span), [last('worker.execute')]);
  assert.deepEqual(graph.open('receiver.ts::run', 'execute').map(span), [last('execute')]);
  assert.deepEqual(graph.callers('receiver.ts::make'), ['receiver.ts::run']);
});

test('an alias keeps the type of its parameter across inner shadows', async t => {
  const source = `import { Worker as Real, Other as Different } from './workers';
export function run<T extends Real = Real>(worker: Real) {
  const first = worker;
  const alias = (first);
  { const worker = new Different(); alias.execute(); const inner = worker; inner.execute(); }
  alias.execute();
}
export function mutated(worker: Real, replacement: Real) { const alias = worker; worker = replacement; alias.execute(); }
export function optional(worker?: Real) { const alias = worker; alias.execute(); }
export function cyclic() { const alias = next; const next = alias; alias.execute(); }
export function constructorValue() { const alias = Real; alias.execute(); }
`;
  const graph = await publish(t, {
    'workers.ts': 'export class Worker { execute() {} }\nexport class Other { execute() {} }\n',
    'aliases.ts': source,
  });
  const targets = ['workers.ts::Worker::execute', 'workers.ts::Other::execute'];
  const [worker, other] = targets;
  assert.deepEqual(sites(graph, source, 'aliases.ts::run', targets),
    [['alias.execute', worker], ['inner.execute', other], ['alias.execute', worker]]);
  assert.deepEqual(graph.open('aliases.ts::run', 'execute'), []);
  for (const name of ['mutated', 'optional', 'cyclic', 'constructorValue']) {
    assert.deepEqual(sites(graph, source, 'aliases.ts::' + name, targets), [], name);
    assert.equal(graph.open('aliases.ts::' + name, 'execute').length, 1, name);
  }
});

test('a default parameter sees outer receivers before the bindings of its body', async t => {
  const graph = await publish(t, {
    'defaults.js': `class Worker { execute() {} }
class Other { execute() {} }
const shared = new Worker();
export function run() {
  const worker = new Worker();
  const callback = function(value = worker) { worker.execute(); };
  const pattern = function({ [worker]: value } = {}) { worker.execute(); };
}
export function parameterScope(value = shared.execute()) { var shared = new Other(); }
`,
  });
  assert.deepEqual(graph.callers('defaults.js::Worker::execute'),
    ['defaults.js::parameterScope', 'defaults.js::run', 'defaults.js::run']);
  assert.deepEqual(graph.callers('defaults.js::Other::execute'), []);
  assert.ok(!graph.partial('defaults.js::Worker::execute'));
});

test('an awaited factory resolves its return type in its own module', async t => {
  const graph = await publish(t, {
    'worker.ts': 'export class Worker { execute() {} }\n',
    'custom.ts': 'export type Promise<T> = { value: T };\n',
    'factory.ts': `import { Worker } from './worker';
export async function make(): Promise<Worker> { return new Worker(); }
`,
    'shadow.ts': `import { Worker } from './worker';
import type { Promise } from './custom';
export function make(): Promise<Worker> { return { value: new Worker() }; }
`,
    'consumer.ts': `import { make as load } from './factory';
import { make as wrap } from './shadow';
class Worker { execute() {} }
export async function run() { const worker = await load(); worker.execute(); }
export async function check() { const worker = await wrap(); worker.execute(); }
`,
  });
  assert.deepEqual(graph.callers('factory.ts::make'), ['consumer.ts::run']);
  assert.deepEqual(graph.callers('shadow.ts::make'), ['consumer.ts::check']);
  assert.deepEqual(graph.callers('worker.ts::Worker::execute'), ['consumer.ts::run']);
  assert.deepEqual(graph.callers('consumer.ts::Worker::execute'), []);
  assert.deepEqual(graph.open('consumer.ts::run', 'execute'), []);
  assert.equal(graph.open('consumer.ts::check', 'execute').length, 1);
});

test('a namespace alias follows local imports and re-exports', async t => {
  const graph = await publish(t, {
    'tools.ts': 'export function sharpen() {}\n',
    'alias.ts': `import * as tools from './tools';
export { tools as kit };
`,
    'barrel.ts': 'export { kit as api } from \'./alias\';\n',
    'decoy.ts': 'export function missing() {}\n',
    'consumer.ts': `import { api as local } from './barrel';
import * as all from './barrel';
export function run() { local.sharpen(); all.api.sharpen(); }
export function check() { local.missing(); }
`,
  });
  assert.deepEqual(graph.callers('tools.ts::sharpen'), ['consumer.ts::run', 'consumer.ts::run']);
  assert.deepEqual(graph.open('consumer.ts::run', 'sharpen'), []);
  assert.deepEqual(graph.callers('decoy.ts::missing'), []);
  assert.equal(graph.open('consumer.ts::check', 'missing').length, 1);
});

test('an import does not guess a nested declaration of its name', async t => {
  const graph = await publish(t, {
    'hidden.ts': `export class PublicWorker { execute() {} }
export namespace Hidden { export class Worker { execute() {} } export async function make(): Promise<PublicWorker> { return new PublicWorker(); } }
`,
    'consumer.ts': `import { Worker, make } from './hidden';
export async function run() { const local = new Worker(); local.execute(); const loaded = await make(); loaded.execute(); }
`,
  });
  for (const target of ['hidden.ts::Hidden::Worker::execute', 'hidden.ts::PublicWorker::execute']) {
    assert.deepEqual(graph.callers(target), [], target);
    assert.ok(graph.partial(target), target);
  }
  assert.ok(graph.open('consumer.ts::run', 'execute').length > 0);
});

test('members of a TypeScript namespace are symbols that call', async t => {
  const graph = await publish(t, { 'ts/src/events.ts': `export function formatEvent(e: string): string {
  return e.trim();
}

namespace Plain {
  export function plainHelper(): string {
    return formatEvent("plain");
  }
}

export namespace Outer {
  export namespace Inner {
    export function deepHelper(x: number): string {
      return formatEvent(String(x));
    }
  }
}

module Legacy {
  export function legacyHelper(): string {
    return formatEvent("legacy");
  }
}

namespace Dotted.Path {
  export function dottedHelper(): string {
    return formatEvent("dotted");
  }
}
` });
  const path = 'ts/src/events.ts::';
  assert.deepEqual(graph.callers(path + 'formatEvent'),
    ['Dotted::Path::dottedHelper', 'Legacy::legacyHelper', 'Outer::Inner::deepHelper', 'Plain::plainHelper'].map(name => path + name));
  assert.ok(!graph.partial(path + 'formatEvent'));
});

test('a call on a computed receiver leaves the callers of its member partial', async t => {
  const source = `export class Box {
  map(n: number): number {
    return n;
  }
  handle(): void {}
  save(): void {}
}

export function makeBox(): Box {
  return new Box();
}

export function run(rows: Box[]): number[] {
  makeBox().handle();
  rows[0].save();
  return [1, 2].map((n) => n + 1);
}
`;
  const graph = await publish(t, { 'ts/src/box.ts': source });
  for (const name of ['map', 'handle', 'save']) {
    assert.deepEqual(graph.callers('ts/src/box.ts::Box::' + name), [], name);
    assert.ok(graph.partial('ts/src/box.ts::Box::' + name), name);
  }
  assert.deepEqual(graph.callers('ts/src/box.ts::makeBox'), ['ts/src/box.ts::run']);
  assert.deepEqual(graph.unbound().filter(row => row.name.startsWith('<computed>.')).map(row => [row.name, covered(source, row)]).sort(),
    [['<computed>.handle', 'handle'], ['<computed>.map', 'map'], ['<computed>.save', 'save']]);
});

test('a manifest with CRLF names its crate for calls from another one', async t => {
  // The crate is not named like its directory, so only the manifest can tell.
  const graph = await publish(t, {
    'lib/Cargo.toml': '[package]\r\nname = "crlf-lib"\r\nversion = "0.1.0"\r\n',
    'lib/src/lib.rs': `pub fn helper() -> u32 {
    7
}
`,
    'app/Cargo.toml': `[package]
name = "app"
version = "0.1.0"
`,
    'app/src/main.rs': `fn main() {
    let _ = crlf_lib::helper();
}
`,
  });
  assert.equal(graph.symbol('lib/Cargo.toml::package::name').signature.trimEnd(), 'name = "crlf-lib"');
  assert.deepEqual(graph.callers('lib/src/lib.rs::helper'), ['app/src/main.rs::main']);
  assert.ok(!graph.partial('lib/src/lib.rs::helper'));
});

test('a type path call with two inherent candidates leaves both partial', async t => {
  const graph = await publish(t, {
    'rs/src/lib.rs': `mod unix;
mod windows;

pub struct Clock;

pub fn now() -> u64 {
    Clock::tick()
}
`,
    'rs/src/unix.rs': `use crate::Clock;

#[cfg(unix)]
impl Clock {
    pub fn tick() -> u64 {
        1
    }
}
`,
    'rs/src/windows.rs': `use crate::Clock;

#[cfg(windows)]
impl Clock {
    pub fn tick() -> u64 {
        2
    }
}
`,
  });
  for (const target of ['rs/src/unix.rs::Clock::tick', 'rs/src/windows.rs::Clock::tick']) {
    assert.deepEqual(graph.callers(target), [], target);
    assert.ok(graph.partial(target), target);
  }
  assert.equal(graph.open('rs/src/lib.rs::now', 'tick').length, 1);
});

test('a call in the same file binds both cfg definitions', async t => {
  const graph = await publish(t, { 'src/lib.rs': `#[cfg(unix)]
fn tick() -> u64 { 1 }
#[cfg(not(unix))]
fn tick() -> u64 { 2 }
pub fn now() -> u64 { tick() }
` });
  const definitions = graph.facts.symbols.filter(row => row.qualifiedName === 'src/lib.rs::tick').map(row => row.id);
  assert.equal(definitions.length, 2);
  const targets = graph.edges('calls').filter(row => row.from.qualifiedName === 'src/lib.rs::now').map(row => row.target);
  assert.deepEqual(targets.sort(), definitions.sort());
  assert.deepEqual(graph.open('src/lib.rs::now', 'tick'), []);
});

test('Java overloads in a sibling class leave the static import available', async t => {
  const graph = await publish(t, {
    'src/app/Prices.java': `package app;
public class Prices { public static int quote(int n) { return n; } }
`,
    'src/app/Cart.java': `package app;
import static app.Prices.quote;

class Other {
    static int quote(int n) { return n * 2; }
    static long quote(long n) { return n * 3; }
}
public class Cart {
    int total() { return quote(1); }
}
`,
  });
  const caller = 'src/app/Cart.java::Cart::total';
  assert.deepEqual(graph.callers('src/app/Prices.java::Prices::quote'), [caller]);
  assert.deepEqual(graph.open(caller, 'quote'), []);
});

test('a Swift member call stays open beside a function of its name', async t => {
  const source = `func lowercased() -> String { return "prefix" }

class Label {
    func render(_ value: String) {}
    func update(text: String) {
        let prefix = lowercased()
        let suffix = text.lowercased()
        self.render(prefix + suffix)
    }
}
`;
  const graph = await publish(t, { 'Label.swift': source });
  const caller = 'Label.swift::Label::update';
  assert.deepEqual(graph.callers('Label.swift::lowercased'), [caller]);
  assert.deepEqual(graph.callers('Label.swift::Label::render'), [caller]);
  const start = source.indexOf('.lowercased') + 1;
  assert.deepEqual(graph.open(caller, 'lowercased').map(span), [[start, start + 'lowercased'.length]]);
});

test('a call with two candidates in its file binds neither', async t => {
  const ruby = await publish(t, {
    'rb/units.rb': `def scale(x)
  3
end

def scale(x)
  1
end

def total
  scale(1)
end
`,
  });
  assert.equal(ruby.facts.symbols.filter(row => row.qualifiedName === 'rb/units.rb::scale').length, 2);
  assert.ok(ruby.partial('rb/units.rb::scale'));
  assert.equal(ruby.open('rb/units.rb::total', 'scale').length, 1);

  const python = await publish(t, {
    'py/units.py': `def scale(x):
    return x

def scale(x):
    return x + 1

def total():
    return scale(1)
`,
  });
  assert.equal(python.open('py/units.py::total', 'scale').length, 1);

  const go = await publish(t, {
    'go/units.go': `package units

func scale(x int) int { return x }
func scale(x int) int { return x + 1 }
func known(x int) int { return x * 2 }
func total() int { return scale(1) + known(1) }
`,
  });
  assert.deepEqual(go.callers('go/units.go::known'), ['go/units.go::total']);
  assert.ok(go.partial('go/units.go::scale'));
  assert.equal(go.open('go/units.go::total', 'scale').length, 1);
  assert.deepEqual(go.open('go/units.go::total', 'known'), []);
});

test('two local definitions hide an imported name', async t => {
  const graph = await publish(t, {
    'py/pkg/__init__.py': '',
    'py/pkg/lib.py': `def scale(x):
    return x * 2
`,
    'py/pkg/app.py': `from pkg.lib import scale

def scale(x):
    return x

def scale(x):
    return x + 1

def total():
    return scale(1)
`,
  });
  assert.deepEqual(graph.callers('py/pkg/lib.py::scale'), []);
  assert.equal(graph.open('py/pkg/app.py::total', 'scale').length, 1);
});

test('two definitions in one scope leave the import to the others', async t => {
  const shadowed = "describe('scope', () => {\n  function scale(x: number) { return x; }\n" +
    "  function scale(x: number) { return x + 1; }\n  it('shadowed', () => { scale(1); });\n});\n";
  const clear = 'export function clear(): number { return scale(1); }\n';
  for (const functions of [shadowed + clear, clear + shadowed]) {
    const graph = await publish(t, {
      'ts/lib.ts': 'export function scale(x: number) { return x * 2; }\n',
      'ts/app.ts': "import { scale } from './lib';\n" + functions,
    });
    assert.deepEqual(graph.callers('ts/lib.ts::scale'), ['ts/app.ts::clear']);
    assert.equal(graph.open('ts/app.ts::scope::shadowed', 'scale').length, 1);
    assert.deepEqual(graph.open('ts/app.ts::clear', 'scale'), []);
  }
});

test('a marker annotates its declaration and never another marker', async t => {
  const graph = await publish(t, {
    'rs/src/lib.rs': `#[test]
fn one() {}
#[test]
fn two() {}
#[test]
fn three() {}
#[inline]
fn four() {}
`,
    'java/Marked.java': `class Marked {
  @Deprecated void only() {}
}
`,
  });
  assert.deepEqual(graph.edges('annotates').map(row => `${row.from.name} -> ${row.to.kind} ${row.to.name}`).sort(), [
    'Deprecated -> method only',
    'inline -> function four',
    'test -> function one',
    'test -> function three',
    'test -> function two',
  ]);
});

test('Rust re-exports keep their import sites beside the real calls', async t => {
  const graph = await publish(t, {
    'runtime/Cargo.toml': `[package]
name = "runtime"
version = "0.1.0"
`,
    'runtime/src/lib.rs': `mod workflow;

pub use workflow::install_schema;
`,
    'runtime/src/workflow.rs': `mod schema;

pub use schema::{SCHEMA_VERSION, install_schema};

pub fn open() {
    install_schema();
}
`,
    'runtime/src/workflow/schema.rs': `pub const SCHEMA_VERSION: u32 = 1;

pub fn install_schema() {}
`,
    'store/Cargo.toml': `[package]
name = "store"
version = "0.1.0"
`,
    'store/src/lib.rs': `use runtime::install_schema;

pub fn start() {
    install_schema();
}
`,
  });
  const target = 'runtime/src/workflow/schema.rs::install_schema';
  assert.deepEqual(graph.callers(target), ['runtime/src/workflow.rs::open', 'store/src/lib.rs::start']);
  // Dependencies and renames need the sites that the modules own.
  const named = graph.edges().filter(row => row.to.qualifiedName === target && ['calls', 'uses', 'type_of', 'annotates'].includes(row.kind));
  assert.deepEqual(named.map(row => row.from.qualifiedName).sort(), [
    'runtime/src/lib.rs::workflow',
    'runtime/src/workflow.rs::open',
    'runtime/src/workflow.rs::schema',
    'store/src/lib.rs::start',
  ]);
});

test('a forwarded Python import names its direct module and the leaf symbol', async t => {
  const graph = await publish(t, {
    'pkg/leaf.py': 'def emit(): return 7\n',
    'pkg/__init__.py': 'from .leaf import emit as entry\n',
    'app/use.py': `from pkg import entry
def launch(): return entry()
`,
  });
  assert.deepEqual(graph.callers('pkg/leaf.py::emit'), ['app/use.py::launch']);
  const [row] = graph.facts.imports.filter(row => row.path === 'app/use.py');
  assert.deepEqual([row.targetPath, row.targetSymbol], ['pkg/__init__.py', graph.symbol('pkg/leaf.py::emit').id]);
});

test('the longest Go module path wins over a directory of the parent', async t => {
  const graph = await publish(t, {
    'go.mod': 'module example.org/root\n',
    'nested/go.mod': 'module example.org/root/sub\n',
    'nested/util/run.go': `package util
func Start() {}
`,
    'sub/util/run.go': `package util
func Start() {}
`,
    'app/use.go': `package app
import "example.org/root/sub/util"
func Launch() { util.Start() }
`,
  });
  assert.deepEqual(graph.callers('nested/util/run.go::Start'), ['app/use.go::Launch']);
  assert.deepEqual(graph.callers('sub/util/run.go::Start'), []);
});

test('a named static import wins, and two globs leave a gap', async t => {
  const graph = await publish(t, {
    'tools/A.java': 'package tools; public class A { public static void fire() {} }\n',
    'tools/B.java': 'package tools; public class B { public static void fire() {} }\n',
    'app/Call.java': 'package app; import static tools.A.*; import static tools.B.*; class Call { void clash() { fire(); } }\n',
    'app/User.java': 'package app; import static tools.A.fire; import static tools.B.*; class User { void launch() { fire(); } }\n',
  });
  assert.deepEqual(graph.callers('tools/A.java::A::fire'), ['app/User.java::User::launch']);
  assert.deepEqual(graph.callers('tools/B.java::B::fire'), []);
  assert.equal(graph.open('app/Call.java::Call::clash', 'fire').length, 1);
});

test('a Ruby constant from a file that nothing loads stays unbound', async t => {
  const graph = await publish(t, {
    'app/use.rb': `require_relative "../lib/a"
def launch
  Tools.emit()
end
`,
    'lib/a.rb': 'require_relative "b"\n',
    'lib/b.rb': `require_relative "a"
module Tools
  def self.emit()
  end
end
`,
    'other/tools.rb': `module Tools
  def self.emit()
  end
end
`,
  });
  assert.deepEqual(graph.callers('lib/b.rb::Tools::emit'), ['app/use.rb::launch']);
  assert.deepEqual(graph.callers('other/tools.rb::Tools::emit'), []);
});

test('a Ruby call on a receiver is no recursion', async t => {
  // `fact(n - 1)` recurses. `x.clamp(lo, hi)` calls the method of `x`.
  const graph = await publish(t, {
    'lib/util.rb': `module Util
  def self.clamp(x, lo, hi)
    x.clamp(lo, hi)
  end

  def self.fact(n)
    n <= 1 ? 1 : n * fact(n - 1)
  end
end
`,
  });
  assert.deepEqual(graph.calls(), ['lib/util.rb::Util::fact -> lib/util.rb::Util::fact']);
});

test('a trait impl keeps its owner beside function pointer arguments', async t => {
  const graph = await publish(t, {
    'src/lib.rs': `mod factory;
mod consumer;
pub struct Builder;
`,
    'src/factory.rs': `use crate::Builder;
impl From<fn() -> u8> for Builder { fn from(_: fn() -> u8) -> Self { Builder } }
`,
    'src/consumer.rs': `use crate::Builder;
pub fn create(f: fn() -> u8) -> Builder { Builder::from(f) }
`,
  });
  assert.deepEqual(graph.callers('src/factory.rs::<Builder as From<fn() -> u8>>::from'), ['src/consumer.rs::create']);
});
