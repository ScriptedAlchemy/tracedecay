// One graph of sixteen functions, written in six languages with the import
// forms of each (fixtures/cross-file-calls). Every call between files binds
// through its imports, its package or the files it loads. A call on a runtime
// value binds nothing and keeps its reference.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Graph, covered, fixture, open, publish, retain } = require('./support/graph.cjs');

// The calls between functions, by role. The two that go through a local
// `store` value are apart, because no import or package rule reaches them.
const RECEIVER_CALLS = ['main -> add', 'main -> get'];
const IMPORT_CALLS = [
  'main -> summary', 'main -> upgrade', 'main -> area', 'main -> perimeter', 'main -> old_format', 'main -> scale',
  'summary -> format_line', 'summary -> mean', 'format_line -> normalize', 'upgrade -> shim', 'upgrade -> normalize',
  'shim -> legacy_normalize', 'old_format -> legacy_normalize', 'area -> clamp', 'perimeter -> clamp',
  'perimeter -> total', 'add -> normalize', 'get -> normalize', 'mean -> total', 'scale -> clamp',
];

// Where each language keeps the functions, and which files use its utilities.
const LANGUAGES = {
  python: {
    roles: {
      normalize: 'app/util.py::normalize', clamp: 'app/util.py::clamp', legacy_normalize: 'app/legacy.py::normalize',
      old_format: 'app/legacy.py::old_format', shim: 'app/compat.py::shim', upgrade: 'app/compat.py::upgrade',
      area: 'app/shapes.py::area', perimeter: 'app/shapes.py::perimeter', add: 'app/store.py::Store::add',
      get: 'app/store.py::Store::get', format_line: 'app/report.py::format_line', summary: 'app/report.py::summary',
      total: 'app/math.py::total', mean: 'app/math.py::mean', scale: 'app/math.py::scale', main: 'app/main.py::main',
    },
    util: 'app/util.py',
    dependents: ['app/compat.py', 'app/math.py', 'app/report.py', 'app/shapes.py', 'app/store.py'],
    gaps: ['app/gaps.py', 'absent', 'vanish'],
  },
  go: {
    roles: {
      normalize: 'util/util.go::Normalize', clamp: 'util/util.go::Clamp', legacy_normalize: 'legacy/legacy.go::Normalize',
      old_format: 'legacy/legacy.go::OldFormat', shim: 'compat/compat.go::Shim', upgrade: 'compat/compat.go::Upgrade',
      area: 'shapes/shapes.go::Area', perimeter: 'shapes/shapes.go::Perimeter', add: 'store/store.go::Add',
      get: 'store/store.go::Get', format_line: 'report/report.go::FormatLine', summary: 'report/report.go::Summary',
      total: 'mathx/total.go::Total', mean: 'mathx/stats.go::Mean', scale: 'mathx/stats.go::Scale', main: 'main.go::main',
    },
    util: 'util/util.go',
    dependents: ['compat/compat.go', 'mathx/stats.go', 'report/report.go', 'shapes/shapes.go', 'store/store.go'],
    gaps: ['gaps/gaps.go', 'missing.Vanish', 'util.Absent'],
  },
  java: {
    roles: {
      normalize: 'src/app/util/Util.java::Util::normalize', clamp: 'src/app/util/Util.java::Util::clamp',
      legacy_normalize: 'src/app/legacy/Legacy.java::Legacy::normalize',
      old_format: 'src/app/legacy/Legacy.java::Legacy::oldFormat', shim: 'src/app/compat/Compat.java::Compat::shim',
      upgrade: 'src/app/compat/Compat.java::Compat::upgrade', area: 'src/app/shapes/Shapes.java::Shapes::area',
      perimeter: 'src/app/shapes/Shapes.java::Shapes::perimeter', add: 'src/app/store/Store.java::Store::add',
      get: 'src/app/store/Store.java::Store::get', format_line: 'src/app/report/Report.java::Report::formatLine',
      summary: 'src/app/report/Report.java::Report::summary', total: 'src/app/math/MathOps.java::MathOps::total',
      mean: 'src/app/math/Stats.java::Stats::mean', scale: 'src/app/math/MathOps.java::MathOps::scale',
      main: 'src/app/Main.java::Main::main',
    },
    util: 'src/app/util/Util.java',
    dependents: ['src/app/compat/Compat.java', 'src/app/math/MathOps.java', 'src/app/report/Report.java',
      'src/app/shapes/Shapes.java', 'src/app/store/Store.java'],
    gaps: ['src/app/gaps/Gaps.java', 'Util.absent'],
  },
  ruby: {
    roles: {
      normalize: 'lib/util.rb::Util::normalize', clamp: 'lib/util.rb::Util::clamp',
      legacy_normalize: 'lib/legacy.rb::Legacy::normalize', old_format: 'lib/legacy.rb::Legacy::old_format',
      shim: 'lib/compat.rb::Compat::shim', upgrade: 'lib/compat.rb::Compat::upgrade', area: 'lib/shapes.rb::Shapes::area',
      perimeter: 'lib/shapes.rb::Shapes::perimeter', add: 'lib/store.rb::Store::add', get: 'lib/store.rb::Store::get',
      format_line: 'lib/report.rb::Report::format_line', summary: 'lib/report.rb::Report::summary',
      total: 'lib/math_ops.rb::MathOps::total', mean: 'lib/math_ops.rb::MathOps::mean',
      scale: 'lib/math_ops.rb::MathOps::scale', main: 'lib/main.rb::main',
    },
    util: 'lib/util.rb',
    dependents: ['lib/compat.rb', 'lib/math_ops.rb', 'lib/nested.rb', 'lib/report.rb', 'lib/shapes.rb', 'lib/store.rb'],
    gaps: ['lib/gaps.rb', 'Util.absent'],
  },
  // `main.rs` calls through a grouped `use fixture::{...}` inside `println!`.
  rust: {
    roles: {
      normalize: 'src/util.rs::normalize', clamp: 'src/util.rs::clamp', legacy_normalize: 'src/legacy.rs::normalize',
      old_format: 'src/legacy.rs::old_format', shim: 'src/compat.rs::shim', upgrade: 'src/compat.rs::upgrade',
      area: 'src/shapes.rs::area', perimeter: 'src/shapes.rs::perimeter', add: 'src/store.rs::Store::add',
      get: 'src/store.rs::Store::get', format_line: 'src/report.rs::format_line', summary: 'src/report.rs::summary',
      total: 'src/math.rs::total', mean: 'src/math.rs::mean', scale: 'src/math.rs::scale', main: 'src/main.rs::main',
    },
  },
  // A constructor proves the type of `store`, so its two calls bind as well.
  typescript: {
    roles: {
      normalize: 'src/util.ts::normalize', clamp: 'src/util.ts::clamp', legacy_normalize: 'src/legacy.ts::normalize',
      old_format: 'src/legacy.ts::oldFormat', shim: 'src/compat.ts::shim', upgrade: 'src/compat.ts::upgrade',
      area: 'src/shapes.ts::area', perimeter: 'src/shapes.ts::perimeter', add: 'src/store.ts::Store::add',
      get: 'src/store.ts::Store::get', format_line: 'src/report.ts::formatLine', summary: 'src/report.ts::summary',
      total: 'src/math.ts::total', mean: 'src/math.ts::mean', scale: 'src/math.ts::scale', main: 'src/main.ts::main',
    },
    calls: [...IMPORT_CALLS, ...RECEIVER_CALLS],
  },
};

const unique = rows => [...new Set(rows)].sort();

/** Every call between two of the functions in `roles`, by role. */
function roleCalls(graph, roles) {
  const ids = new Map(Object.entries(roles).map(([role, name]) => {
    // A Go `package main` shares its name with `func main`.
    const row = graph.facts.symbols.find(row => row.qualifiedName === name && row.kind !== 'go_package');
    assert.ok(row, 'missing symbol ' + name);
    return [row.id, role];
  }));
  return unique(graph.edges('calls').filter(row => ids.has(row.source) && ids.has(row.target))
    .map(row => `${ids.get(row.source)} -> ${ids.get(row.target)}`));
}

for (const [language, { roles, util, dependents, gaps, calls = IMPORT_CALLS }] of Object.entries(LANGUAGES)) {
  test(`${language} calls bind through every import form of the language`, async t => {
    const graph = await publish(t, fixture('cross-file-calls/' + language));
    assert.deepEqual(roleCalls(graph, roles), [...calls].sort());
    if (!util) return;
    // Callers are complete exactly where every call site is bound.
    for (const role of ['add', 'get']) assert.ok(graph.partial(roles[role]), role);
    for (const role of ['normalize', 'clamp', 'legacy_normalize', 'total', 'shim']) assert.ok(!graph.partial(roles[role]), role);
    assert.deepEqual(graph.dependents(util), [dependents, false]);

    // A missing module or member keeps its reference. Neither it nor a call
    // into an external module binds a project symbol of the same name.
    const [path, ...names] = gaps;
    const own = new Set(graph.facts.symbols.filter(row => row.path === path).map(row => row.id));
    const open = graph.unbound().filter(row => own.has(row.source)).map(row => row.name);
    for (const name of names) assert.ok(open.includes(name), `${name} in ${open}`);
    assert.deepEqual(graph.edges('calls').filter(row => own.has(row.source)), []);
  });
}

test('a Ruby constant names the innermost module that has it', async t => {
  // Inside `module App`, `Tools` is `App::Tools` and `::Util` the outer module.
  const nested = await publish(t, fixture('cross-file-calls/ruby'));
  assert.deepEqual(roleCalls(nested, {
    run: 'lib/nested.rb::App::Runner::run',
    helper: 'lib/nested.rb::App::Tools::helper',
    normalize: 'lib/util.rb::Util::normalize',
  }), ['run -> helper', 'run -> normalize']);

  const before = fixture('ruby-lexical-scopes');
  const caller = before.find(file => file.path === 'lib/caller.rb');
  const engine = open(t);
  const check = async () => {
    const graph = new Graph(await engine.facts(true));
    assert.deepEqual(roleCalls(graph, {
      'caller A': 'lib/caller.rb::A::run',
      'caller B': 'lib/caller.rb::B::run',
      'reversed A': 'lib/reversed.rb::A::run',
      'reversed B': 'lib/reversed.rb::B::run',
      'reversed C': 'lib/reversed.rb::C::run',
      'A::Util': 'lib/a_util.rb::A::Util::call',
      'B::Util': 'lib/b_util.rb::B::Util::call',
    }), ['caller A -> A::Util', 'caller B -> B::Util', 'reversed A -> A::Util', 'reversed B -> B::Util']);
    const reversed = new Set(graph.facts.symbols.filter(row => row.path === 'lib/reversed.rb').map(row => row.id));
    assert.deepEqual(unique(graph.unbound().filter(row => reversed.has(row.source)).map(row => row.name)), ['Util.call']);
  };
  await engine.index(before);
  await check();
  const { generation } = await engine.indexRetained([{ ...caller, source: '\n\n' + caller.source }],
    before.filter(file => file !== caller).map(retain));
  assert.match(generation, /\.00000002\./);
  await check();
});

// Overloads that the number of arguments cannot tell apart leave a gap.
test('a Java call binds the overload that its argument count selects', async t => {
  const graph = await publish(t, fixture('java-overloads'));
  const at = (name, line) => {
    const row = graph.facts.symbols.find(row => row.qualifiedName.endsWith(name) && row.startLine === line);
    assert.ok(row, `missing ${name} at line ${line}`);
    return row;
  };
  const roles = {
    'run': at('Caller::run', 4),
    'notNull(obj)': at('Validate::notNull', 4),
    'notNull(obj, msg)': at('Validate::notNull', 8),
    'check(int)': at('Validate::check', 14),
    'check(String)': at('Validate::check', 16),
    'format(pattern, args...)': at('Validate::format', 18),
    'format(pattern, arg)': at('Validate::format', 22),
    'selfCheck': at('Validate::selfCheck', 26),
  };
  const role = new Map(Object.entries(roles).map(([name, row]) => [row.id, name]));
  const calls = graph.edges('calls').filter(row => role.has(row.source) && role.has(row.target))
    .map(row => `${role.get(row.source)} -> ${role.get(row.target)}`);
  assert.deepEqual(unique(calls), [
    'notNull(obj) -> notNull(obj, msg)',
    'run -> format(pattern, args...)',
    'run -> notNull(obj)',
    'run -> notNull(obj, msg)',
  ]);
  const open = path => unique(graph.unbound().filter(row => graph.rows.get(row.source).path === path).map(row => row.name));
  assert.deepEqual(open('src/app/Caller.java'), ['Validate.check', 'Validate.format']);
  assert.ok(open('src/app/Validate.java').includes('check'));
  for (const [name, partial] of Object.entries({
    'notNull(obj)': false, 'notNull(obj, msg)': false, 'check(int)': true, 'check(String)': true, 'format(pattern, arg)': true,
  })) assert.equal(graph.partial(roles[name]), partial, name);
});

// `uint64(size)` converts, `set()` builds and `drop(guard)` is the prelude's,
// whatever methods the file declares.
test('a bare Go, Python or Rust call never names a method', async t => {
  for (const [path, source, expected] of [
    ['reader.go', 'package zip\n\ntype readBuf []byte\n\nfunc (b *readBuf) uint64() uint64 { return 0 }\n\n' +
      'func size() int { return 1 }\n\nfunc read() uint64 { return uint64(size()) }\n', ['read -> size']],
    ['metadata.py', 'class Meta:\n    def set(self, key):\n        self.check(key)\n\n    def check(self, key):\n' +
      '        return key\n\n\ndef keys():\n    return set()\n\n\ndef use():\n    return keys()\n', ['set -> check', 'use -> keys']],
    ['guard.rs', 'pub struct Guard;\n\nimpl Drop for Guard {\n    fn drop(&mut self) {\n        self.close();\n    }\n}\n\n' +
      'impl Guard {\n    fn close(&self) {}\n}\n\nfn make() -> Guard {\n    Guard\n}\n\nfn hold() {\n' +
      '    let guard = make();\n    drop(guard);\n}\n', ['drop -> close', 'hold -> make']],
  ]) {
    const graph = await publish(t, { [path]: source });
    assert.deepEqual(unique(graph.edges('calls').map(row => `${row.from.name} -> ${row.to.name}`)), expected, path);
  }
});

test('a root Python initializer keeps sibling imports visible without exposing nested package files', async t => {
  const graph = await publish(t, {
    '__init__.py': '# package\n',
    'main.py': 'from ui import draw\nfrom hidden import paint\ndef main():\n    draw()\n    paint()\n',
    'ui.py': 'def draw():\n    pass\n',
    'pkg/__init__.py': '# nested package\n',
    'pkg/hidden.py': 'def paint():\n    pass\n',
  });
  assert.deepEqual(graph.calls(), ['main.py::main -> ui.py::draw']);
});

test('an import or a parameter inside a Python function hides the function of the module', async t => {
  const graph = await publish(t, {
    'app/__init__.py': '',
    'app/pricing.py': `def price(x):
    return x
`,
    'app/shop.py': `def price(x):
    return x

def by_local_import():
    from .pricing import price
    return price(1)

def by_parameter(price):
    return price(2)

def direct():
    return price(3)
`,
  });
  assert.deepEqual(unique(graph.calls()),
    ['app/shop.py::by_local_import -> app/pricing.py::price', 'app/shop.py::direct -> app/shop.py::price']);
});

// A local function has no symbol, so its calls belong to the function around
// it. Nothing else in the file that shares a name with a local function, a
// parameter or a property gains a caller.
const LOCAL_FUNCTIONS = {
  'run.kt': `fun work() {}
fun start() {}
fun local() {}
fun callback() {}

fun run(callback: () -> Unit) {
    fun local() {
        work()
        callback()
    }
    local()
    start()
}
`,
  'run.swift': `func work() {}
func start() {}
func local() {}
func callback() {}

func run(callback: () -> Void) {
    func local() {
        work()
        callback()
    }
    local()
    start()
}
`,
  'Run.scala': `object Run {
  def work(): Unit = {}
  def start(): Unit = {}
  def local(): Unit = {}
  def callback(): Unit = {}

  def run(callback: () => Unit): Unit = {
    def local(): Unit = {
      work()
      callback()
    }
    local()
    start()
  }
}
`,
  'run.php': `<?php
function work() {}
function start() {}
function callback() {}
class Page {
    public function local() {}
    public function close() {}
}

function run() {
    function local($callback) {
        work();
        $callback();
    }
    local('trim');
    close();
    start();
}
`,
  'Page.kt': `fun work() {}
fun start() {}
fun opened() {}
fun saved() {}

class Page(val opened: () -> Unit) {
    val saved: () -> Unit = {}

    fun run() {
        fun local() {
            work()
            opened()
            saved()
        }
        local()
        start()
    }
}
`,
  'Page.swift': `func work() {}
func start() {}
func opened() {}
func saved() {}

class Page {
    let opened: () -> Void = {}
    var saved: () -> Void = {}

    func run() {
        func local() {
            work()
            opened()
            self.saved()
        }
        local()
        start()
    }
}
`,
  'Inherited.swift': `func work() {}
func inherited() {}
class Page: Base {
    func start() {}
    func run() {
        func local() {
            self.inherited()
            // Start work.
            work()
        }
        local()
        x./* member */inherited().inherited()
        self.start()
    }
}
`,
  'Page.scala': `def work(): Unit = {}
def start(): Unit = {}
def opened(): Unit = {}
def saved(): Unit = {}

class Page(opened: () => Unit) {
  val saved: () => Unit = () => ()

  def run(): Unit = {
    def local(): Unit = {
      work()
      opened()
      saved()
    }
    local()
    start()
  }
}
`,
};

for (const [path, source] of Object.entries(LOCAL_FUNCTIONS)) {
  test(`calls of a local function belong to the function around it in ${path}`, async t => {
    const graph = await publish(t, { [path]: source });
    assert.deepEqual(unique(graph.edges('calls').map(row => `${row.from.name} -> ${row.to.name} at ${covered(source, row)}`)),
      ['run -> start at start', 'run -> work at work']);
  });
}
