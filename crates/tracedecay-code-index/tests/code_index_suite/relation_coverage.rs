//! A sealed graph binds every call site it can and discloses the rest, so a
//! relation answer is complete only when no call site went unbound.

use std::collections::BTreeSet;
use std::sync::Arc;

use tracedecay_code_index::graph_projection::{
    CodeGraphInteractiveReader, CodeGraphProjectionError, CodeGraphReadCostMeter,
    CodeGraphSymbolRefV1,
};
use tracedecay_code_index::production::CodeIndexPublishedGenerationV1;
use tracedecay_domain::{RelationEdgeKindV1, SymbolOccurrenceId};
use tracedecay_graph_db::NeverCancelled;

use crate::cross_file_import_calls::publish_fixture_tree;
use crate::typescript_module_resolution::reader;

const EVENTS_TS: &str = r#"export class Logger {
  handle(s: string): number {
    return s.length;
  }
}
export function formatEvent(e: string): string {
  return `[${e}]`;
}
export function processAll(items: string[]): string[] {
  return items.map((item) => formatEvent(item));
}
"#;

const MAIN_TS: &str = r#"import { Logger, formatEvent, processAll } from "./events";
export function runPipeline(): number {
  const logger = new Logger();
  const counts = processAll(["a", "b"]);
  const callback = (s: string) => logger.handle(s);
  return callback("x") + counts.length + formatEvent("y").length;
}
"#;

const SCORING_PY: &str = "class Scorer:\n    def score(self, value):\n        return value * 2\n\n\ndef rank_all(values):\n    return sorted(values)\n";

const APP_PY: &str = "from pkg.scoring import Scorer, rank_all\ndef main_entry():\n    s = Scorer()\n    return s.score(5) + len(rank_all([3, 1, 2]))\n";

const LIB_RS: &str = r#"pub struct Payload {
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
"#;

struct SealedGraph {
    generation: Arc<CodeIndexPublishedGenerationV1>,
    reader: CodeGraphInteractiveReader,
}

impl SealedGraph {
    fn symbol(&self, qualified_name: &str) -> SymbolOccurrenceId {
        self.generation
            .symbols()
            .symbols
            .iter()
            .find(|symbol| symbol.qualified_name == qualified_name)
            .unwrap_or_else(|| panic!("missing symbol {qualified_name}"))
            .occurrence
            .clone()
    }

    fn callers(&self, qualified_name: &str) -> Vec<String> {
        let target = self.symbol(qualified_name);
        let mut callers = self
            .generation
            .edges()
            .iter()
            .filter(|edge| edge.kind == RelationEdgeKindV1::Calls && edge.to_occurrence == target)
            .filter_map(|edge| {
                self.generation
                    .symbols()
                    .symbols
                    .iter()
                    .find(|symbol| symbol.occurrence == edge.from_occurrence)
                    .map(|symbol| symbol.qualified_name.clone())
            })
            .collect::<Vec<_>>();
        callers.sort();
        callers
    }

    /// Whether `callers(qualified_name)` must disclose call sites it could
    /// not bind.
    fn callers_partial(&self, qualified_name: &str) -> bool {
        !self
            .reader
            .unresolved_caller_gaps(
                &[self.symbol(qualified_name)],
                None,
                Arc::new(NeverCancelled),
            )
            .expect("unresolved caller probe")
            .is_empty()
    }

    /// Whether `callees(qualified_name)` must disclose call sites it could
    /// not bind.
    fn callees_partial(&self, qualified_name: &str) -> bool {
        !self
            .reader
            .unresolved_callee_gaps(
                &[
                    CodeGraphSymbolRefV1::for_occurrence(&self.symbol(qualified_name))
                        .expect("symbol graph identity"),
                ],
                Arc::new(NeverCancelled),
            )
            .expect("unresolved callee probe")
            .is_empty()
    }
}

fn sealed_graph() -> SealedGraph {
    sealed_graph_of(&[
        ("ts/src/events.ts", EVENTS_TS),
        ("ts/src/main.ts", MAIN_TS),
        ("py/pkg/__init__.py", ""),
        ("py/pkg/scoring.py", SCORING_PY),
        ("py/pkg/app.py", APP_PY),
        ("rs/src/lib.rs", LIB_RS),
    ])
}

fn sealed_graph_of(files: &[(&str, &str)]) -> SealedGraph {
    let root = tempfile::tempdir().expect("fixture root");
    for (path, source) in files {
        let path = root.path().join(path);
        std::fs::create_dir_all(path.parent().expect("fixture parent")).expect("fixture dir");
        std::fs::write(path, source).expect("fixture source");
    }
    let generation = publish_fixture_tree(root.path(), "relation-coverage");
    let reader = reader(&generation);
    SealedGraph { generation, reader }
}

#[test]
fn rust_self_path_calls_bind_the_enclosing_impl_function() {
    let graph = sealed_graph();
    assert_eq!(
        graph.callers("rs/src/lib.rs::Payload::canonicalize_material"),
        ["rs/src/lib.rs::Payload::new"]
    );
    assert!(!graph.callers_partial("rs/src/lib.rs::Payload::canonicalize_material"));
}

#[test]
fn proved_receivers_bind_while_unbound_receivers_remain_partial() {
    let graph = sealed_graph();

    // A constructor-backed local remains typed inside its captured closure.
    assert_eq!(
        graph.callers("ts/src/events.ts::Logger::handle"),
        ["ts/src/main.ts::runPipeline"]
    );
    assert!(!graph.callers_partial("ts/src/events.ts::Logger::handle"));
    assert_eq!(
        graph.callers("ts/src/events.ts::formatEvent"),
        [
            "ts/src/events.ts::processAll",
            "ts/src/main.ts::runPipeline"
        ]
    );
    assert!(!graph.callers_partial("ts/src/events.ts::formatEvent"));

    // `payload.material()` on an untyped closure parameter binds no edge.
    assert!(graph.callers_partial("rs/src/lib.rs::Payload::material"));
    assert_eq!(
        graph.callers("rs/src/lib.rs::square_area"),
        ["rs/src/lib.rs::areas"]
    );
    assert!(!graph.callers_partial("rs/src/lib.rs::square_area"));

    // `s.score(5)` leaves `main_entry` with a callee the graph cannot list.
    assert!(graph.callees_partial("py/pkg/app.py::main_entry"));
    assert!(!graph.callees_partial("py/pkg/scoring.py::Scorer::score"));
}

#[test]
fn typescript_receiver_edges_keep_lexical_scopes_and_exact_evidence() {
    let source = r#"class Worker { execute() {} static staticOnly() {} }
class Other { execute() {} }
export function run(worker: Worker) {
  worker.execute();
  { const worker = new Other(); worker.execute(); }
  worker.execute();
  (new Worker()).execute();
}
export function unsupported(worker: Worker) { worker.staticOnly(); }
"#;
    let graph = sealed_graph_of(&[("receiver.ts", source)]);
    let caller = graph.symbol("receiver.ts::run");
    let worker = graph.symbol("receiver.ts::Worker::execute");
    let other = graph.symbol("receiver.ts::Other::execute");
    let mut calls = graph
        .generation
        .edges()
        .iter()
        .filter(|edge| {
            edge.kind == RelationEdgeKindV1::Calls
                && edge.from_occurrence == caller
                && (edge.to_occurrence == worker || edge.to_occurrence == other)
        })
        .collect::<Vec<_>>();
    calls.sort_by_key(|edge| edge.evidence_span);
    assert_eq!(calls.len(), 4);
    assert_eq!(
        calls
            .iter()
            .map(|edge| &edge.to_occurrence)
            .collect::<Vec<_>>(),
        [&worker, &other, &worker, &worker]
    );
    assert_eq!(
        calls
            .iter()
            .map(|edge| {
                assert_eq!(
                    edge.authority,
                    tracedecay_domain::EdgeAuthorityV1::NameResolved
                );
                &source
                    [edge.evidence_span.start_byte as usize..edge.evidence_span.end_byte as usize]
            })
            .collect::<Vec<_>>(),
        [
            "worker.execute",
            "worker.execute",
            "worker.execute",
            "execute"
        ]
    );
    assert!(!graph.callers_partial("receiver.ts::Worker::execute"));
    assert!(!graph.callees_partial("receiver.ts::run"));
    assert!(graph.callers("receiver.ts::Worker::staticOnly").is_empty());
    assert!(graph.callees_partial("receiver.ts::unsupported"));
}

const NAMESPACES_TS: &str = r#"export function formatEvent(e: string): string {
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
"#;

#[test]
fn typescript_value_aliases_keep_parameter_types_across_inner_shadows() {
    let source = r#"import { Worker as Real, Other as Different } from './workers';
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
"#;
    let graph = sealed_graph_of(&[
        (
            "workers.ts",
            "export class Worker { execute() {} }\nexport class Other { execute() {} }\n",
        ),
        ("aliases.ts", source),
    ]);
    let run = graph.symbol("aliases.ts::run");
    let worker = graph.symbol("workers.ts::Worker::execute");
    let other = graph.symbol("workers.ts::Other::execute");
    let mut calls = graph
        .generation
        .edges()
        .iter()
        .filter(|edge| {
            edge.kind == RelationEdgeKindV1::Calls
                && edge.from_occurrence == run
                && (edge.to_occurrence == worker || edge.to_occurrence == other)
        })
        .collect::<Vec<_>>();
    calls.sort_by_key(|edge| edge.evidence_span);
    assert_eq!(
        calls
            .iter()
            .map(|edge| &edge.to_occurrence)
            .collect::<Vec<_>>(),
        [&worker, &other, &worker]
    );
    assert_eq!(
        calls
            .iter()
            .map(|edge| {
                assert_eq!(
                    edge.authority,
                    tracedecay_domain::EdgeAuthorityV1::NameResolved
                );
                &source
                    [edge.evidence_span.start_byte as usize..edge.evidence_span.end_byte as usize]
            })
            .collect::<Vec<_>>(),
        ["alias.execute", "inner.execute", "alias.execute"]
    );
    assert!(!graph.callees_partial("aliases.ts::run"));
    for function in ["mutated", "optional", "cyclic", "constructorValue"] {
        let name = format!("aliases.ts::{function}");
        let caller = graph.symbol(&name);
        assert!(
            !graph
                .generation
                .edges()
                .iter()
                .any(|edge| edge.from_occurrence == caller
                    && (edge.to_occurrence == worker || edge.to_occurrence == other)),
            "unsupported alias must not bind an instance method: {function}"
        );
        assert!(
            graph.callees_partial(&name),
            "unsupported alias must disclose a gap: {function}"
        );
    }
}

#[test]
fn javascript_default_parameters_resolve_outer_receivers_before_body_bindings() {
    let source = r#"class Worker { execute() {} }
class Other { execute() {} }
const shared = new Worker();
export function run() {
  const worker = new Worker();
  const callback = function(value = worker) { worker.execute(); };
  const pattern = function({ [worker]: value } = {}) { worker.execute(); };
}
export function parameterScope(value = shared.execute()) { var shared = new Other(); }
"#;
    let graph = sealed_graph_of(&[("defaults.js", source)]);
    assert_eq!(
        graph.callers("defaults.js::Worker::execute"),
        [
            "defaults.js::parameterScope",
            "defaults.js::run",
            "defaults.js::run",
        ]
    );
    assert!(graph.callers("defaults.js::Other::execute").is_empty());
    assert!(!graph.callers_partial("defaults.js::Worker::execute"));
    assert!(!graph.callees_partial("defaults.js::run"));
    assert!(!graph.callees_partial("defaults.js::parameterScope"));
}

#[test]
fn imported_receiver_types_and_factories_do_not_guess_nested_declarations() {
    let graph = sealed_graph_of(&[
        (
            "hidden.ts",
            "export class PublicWorker { execute() {} }\nexport namespace Hidden { export class Worker { execute() {} } export async function make(): Promise<PublicWorker> { return new PublicWorker(); } }\n",
        ),
        (
            "consumer.ts",
            "import { Worker, make } from './hidden';\nexport async function run() { const local = new Worker(); local.execute(); const loaded = await make(); loaded.execute(); }\n",
        ),
    ]);
    for target in [
        "hidden.ts::Hidden::Worker::execute",
        "hidden.ts::PublicWorker::execute",
    ] {
        assert!(
            graph.callers(target).is_empty(),
            "must not invent the import binding: {target}"
        );
        assert!(graph.callers_partial(target));
    }
    assert!(graph.callees_partial("consumer.ts::run"));
}

#[test]
fn typescript_namespace_members_are_symbols_and_bound_callers() {
    let graph = sealed_graph_of(&[("ts/src/events.ts", NAMESPACES_TS)]);

    assert_eq!(
        graph.callers("ts/src/events.ts::formatEvent"),
        [
            "ts/src/events.ts::Dotted::Path::dottedHelper",
            "ts/src/events.ts::Legacy::legacyHelper",
            "ts/src/events.ts::Outer::Inner::deepHelper",
            "ts/src/events.ts::Plain::plainHelper",
        ]
    );
    assert!(!graph.callers_partial("ts/src/events.ts::formatEvent"));
}

const COMPUTED_RECEIVERS_TS: &str = r#"export class Box {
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
"#;

#[test]
fn typescript_calls_on_computed_receivers_make_callers_partial() {
    let graph = sealed_graph_of(&[("ts/src/box.ts", COMPUTED_RECEIVERS_TS)]);

    for method in ["map", "handle", "save"] {
        let target = format!("ts/src/box.ts::Box::{method}");
        assert_eq!(graph.callers(&target), Vec::<String>::new(), "{target}");
        assert!(graph.callers_partial(&target), "{target} callers partial");
    }
    assert_eq!(
        graph.callers("ts/src/box.ts::makeBox"),
        ["ts/src/box.ts::run"]
    );
    assert!(graph.callees_partial("ts/src/box.ts::run"));

    let mut gaps = graph
        .generation
        .unresolved_import_calls()
        .expect("canonical import calls resolve")
        .into_iter()
        .map(|gap| {
            let span = gap.evidence_span.start_byte as usize..gap.evidence_span.end_byte as usize;
            (gap.reference_name, &COMPUTED_RECEIVERS_TS[span])
        })
        .collect::<Vec<_>>();
    gaps.sort();
    assert_eq!(
        gaps,
        [
            ("<computed>.handle".to_owned(), "handle"),
            ("<computed>.map".to_owned(), "map"),
            ("<computed>.save".to_owned(), "save"),
        ]
    );
}

#[test]
fn a_crlf_cargo_manifest_names_its_crate_for_cross_crate_calls() {
    // The declared crate name differs from its directory, so this call must
    // resolve through indexed Cargo.toml evidence, not the directory fallback.
    let graph = sealed_graph_of(&[
        (
            "lib/Cargo.toml",
            "[package]\r\nname = \"crlf-lib\"\r\nversion = \"0.1.0\"\r\n",
        ),
        ("lib/src/lib.rs", "pub fn helper() -> u32 {\n    7\n}\n"),
        (
            "app/Cargo.toml",
            "[package]\nname = \"app\"\nversion = \"0.1.0\"\n",
        ),
        (
            "app/src/main.rs",
            "fn main() {\n    let _ = crlf_lib::helper();\n}\n",
        ),
    ]);

    let package_name = graph
        .generation
        .symbols()
        .symbols
        .iter()
        .find(|symbol| symbol.qualified_name == "lib/Cargo.toml::package::name")
        .expect("the core profile indexes Cargo package identity");
    assert_eq!(
        package_name.signature.as_deref().map(str::trim_end),
        Some("name = \"crlf-lib\"")
    );
    assert_eq!(
        graph.callers("lib/src/lib.rs::helper"),
        ["app/src/main.rs::main"]
    );
    assert!(!graph.callers_partial("lib/src/lib.rs::helper"));
    assert!(!graph.callees_partial("app/src/main.rs::main"));
}

#[test]
fn a_type_path_call_with_two_inherent_candidates_makes_both_callers_partial() {
    let graph = sealed_graph_of(&[
        (
            "rs/src/lib.rs",
            "mod unix;\nmod windows;\n\npub struct Clock;\n\npub fn now() -> u64 {\n    Clock::tick()\n}\n",
        ),
        (
            "rs/src/unix.rs",
            "use crate::Clock;\n\n#[cfg(unix)]\nimpl Clock {\n    pub fn tick() -> u64 {\n        1\n    }\n}\n",
        ),
        (
            "rs/src/windows.rs",
            "use crate::Clock;\n\n#[cfg(windows)]\nimpl Clock {\n    pub fn tick() -> u64 {\n        2\n    }\n}\n",
        ),
    ]);

    for target in [
        "rs/src/unix.rs::Clock::tick",
        "rs/src/windows.rs::Clock::tick",
    ] {
        assert_eq!(graph.callers(target), Vec::<String>::new(), "{target}");
        assert!(graph.callers_partial(target), "{target} callers partial");
    }
    assert!(graph.callees_partial("rs/src/lib.rs::now"));
}

#[test]
fn a_same_file_call_with_two_candidates_makes_both_callers_partial() {
    let graph = sealed_graph_of(&[(
        "rb/units.rb",
        "def scale(x)\n  3\nend\n\ndef scale(x)\n  1\nend\n\ndef total\n  scale(1)\nend\n",
    )]);

    let scales = graph
        .generation
        .symbols()
        .symbols
        .iter()
        .filter(|symbol| symbol.qualified_name == "rb/units.rb::scale")
        .map(|symbol| symbol.occurrence.clone())
        .collect::<Vec<_>>();
    assert_eq!(scales.len(), 2);
    let caller_gaps = graph
        .reader
        .unresolved_caller_gaps(&scales, None, Arc::new(NeverCancelled))
        .expect("unresolved caller probe");
    assert!(!caller_gaps.is_empty());
    assert!(graph.callees_partial("rb/units.rb::total"));
}

#[test]
fn python_scoped_callbacks_and_inherited_methods_keep_token_evidence() {
    let source = r#"from .base import Application as Base
class Web(Base):
    def dispatch(self): return self._find_error_handler()
class Hooks:
    def _fail(self): pass
    clear = pop = _fail
    del _fail
def sort(rows):
    def sort_key(item): return item
    return sorted(rows, key=sort_key)
def unrelated(): return sort_key()
"#;
    let graph = sealed_graph_of(&[
        ("pkg/__init__.py", ""),
        (
            "pkg/base.py",
            "class Application:\n    def _find_error_handler(self): pass\n",
        ),
        ("pkg/web.py", source),
    ]);
    for (owner, target, token, kind) in [
        (
            "Web::dispatch",
            "pkg/base.py::Application::_find_error_handler",
            "_find_error_handler",
            RelationEdgeKindV1::Calls,
        ),
        (
            "Hooks",
            "pkg/web.py::Hooks::_fail",
            "_fail",
            RelationEdgeKindV1::ValueUse,
        ),
        (
            "sort",
            "pkg/web.py::sort::sort_key",
            "sort_key",
            RelationEdgeKindV1::ValueUse,
        ),
    ] {
        let target_id = graph.symbol(target);
        let owner_id = graph.symbol(&format!("pkg/web.py::{owner}"));
        let edges: Vec<_> = graph
            .generation
            .edges()
            .iter()
            .filter(|edge| edge.to_occurrence == target_id && edge.kind == kind)
            .collect();
        assert_eq!(edges.len(), 1, "{target}");
        assert_eq!(edges[0].from_occurrence, owner_id);
        let span = edges[0].evidence_span;
        assert_eq!(
            &source[span.start_byte as usize..span.end_byte as usize],
            token
        );
        if kind == RelationEdgeKindV1::ValueUse {
            assert!(graph.callers(target).is_empty());
        }
    }
}

#[test]
fn python_self_dispatch_marks_only_related_overrides_as_possible_values() {
    let source = r#"class Parameter:
    def parse(self): return self._parse_decls()
    def _parse_decls(self): pass
class Option(Parameter):
    def _parse_decls(self): pass
class Argument(Parameter):
    def _parse_decls(self): pass
class Range:
    def convert(self): return self._clamp(1) or self._clamp(2)
    def _clamp(self, n): pass
class IntRange(Range, int):
    def _clamp(self, n): pass
class FloatRange(Range, float):
    def _clamp(self, n): pass
class Server:
    def run(self): return self._create_socket_and_bind()
    def _create_socket_and_bind(self): pass
class SecureServer(Server):
    def _create_socket_and_bind(self): pass
class Unrelated:
    def _create_socket_and_bind(self): pass
class Idle:
    def _clamp(self, n): pass
class IdleChild(Idle):
    def _clamp(self, n): pass
"#;
    let graph = sealed_graph_of(&[("api.py", source)]);
    for (owner, target, count) in [
        ("Parameter::parse", "Option::_parse_decls", 1),
        ("Parameter::parse", "Argument::_parse_decls", 1),
        ("Range::convert", "IntRange::_clamp", 2),
        ("Range::convert", "FloatRange::_clamp", 2),
        ("Server::run", "SecureServer::_create_socket_and_bind", 1),
        ("Server::run", "Unrelated::_create_socket_and_bind", 0),
        ("Range::convert", "IdleChild::_clamp", 0),
    ] {
        let qualified = format!("api.py::{target}");
        let target_id = graph.symbol(&qualified);
        let owner_id = graph.symbol(&format!("api.py::{owner}"));
        let candidates: Vec<_> = graph
            .generation
            .edges()
            .iter()
            .filter(|edge| {
                edge.to_occurrence == target_id && edge.kind == RelationEdgeKindV1::ValueUse
            })
            .collect();
        assert_eq!(candidates.len(), count, "{target}");
        for edge in candidates {
            assert_eq!(edge.from_occurrence, owner_id);
            assert_eq!(
                edge.authority,
                tracedecay_domain::EdgeAuthorityV1::HeuristicCandidate
            );
            let span = edge.evidence_span;
            assert_eq!(
                &source[span.start_byte as usize..span.end_byte as usize],
                target.rsplit("::").next().unwrap()
            );
        }
        assert!(graph.callers(&qualified).is_empty());
    }
}

#[test]
fn a_same_file_python_call_with_two_candidates_makes_its_callees_partial() {
    let graph = sealed_graph_of(&[(
        "py/units.py",
        "def scale(x):\n    return x\n\ndef scale(x):\n    return x + 1\n\ndef total():\n    return scale(1)\n",
    )]);

    assert!(graph.callees_partial("py/units.py::total"));
}

#[test]
fn locally_ambiguous_definitions_shadow_an_imported_name() {
    let graph = sealed_graph_of(&[
        ("py/pkg/__init__.py", ""),
        ("py/pkg/lib.py", "def scale(x):\n    return x * 2\n"),
        (
            "py/pkg/app.py",
            "from pkg.lib import scale\n\ndef scale(x):\n    return x\n\ndef scale(x):\n    return x + 1\n\ndef total():\n    return scale(1)\n",
        ),
    ]);

    assert_eq!(graph.callers("py/pkg/lib.py::scale"), Vec::<String>::new());
    assert!(graph.callees_partial("py/pkg/app.py::total"));
}

#[test]
fn go_ambiguous_local_calls_disclose_gaps_beside_bound_calls() {
    let graph = sealed_graph_of(&[(
        "go/units.go",
        "package units\n\nfunc scale(x int) int { return x }\nfunc scale(x int) int { return x + 1 }\nfunc known(x int) int { return x * 2 }\nfunc total() int { return scale(1) + known(1) }\n",
    )]);

    assert_eq!(graph.callers("go/units.go::known"), ["go/units.go::total"]);
    assert!(graph.callers_partial("go/units.go::scale"));
    assert!(graph.callees_partial("go/units.go::total"));
}

#[test]
fn typescript_ambiguous_local_calls_do_not_poison_imported_call_resolution() {
    let shadowed = "describe('scope', () => {\n  function scale(x: number) { return x; }\n  function scale(x: number) { return x + 1; }\n  it('shadowed', () => { scale(1); });\n});\n";
    let clear = "export function clear(): number { return scale(1); }\n";
    for functions in [format!("{shadowed}{clear}"), format!("{clear}{shadowed}")] {
        let app = format!("import {{ scale }} from './lib';\n{functions}");
        let graph = sealed_graph_of(&[
            (
                "ts/lib.ts",
                "export function scale(x: number) { return x * 2; }\n",
            ),
            ("ts/app.ts", &app),
        ]);

        assert_eq!(graph.callers("ts/lib.ts::scale"), ["ts/app.ts::clear"]);
        assert!(graph.callees_partial("ts/app.ts::scope::shadowed"));
        assert!(!graph.callees_partial("ts/app.ts::clear"));
    }
}

/// Every symbol the callers surface lists for `qualified_name`: the incoming
/// call and reference relations it reads.
fn callers_and_references(graph: &SealedGraph, qualified_name: &str) -> Vec<String> {
    let mut sources = graph
        .reader
        .callers(
            &[graph.symbol(qualified_name)],
            &[
                RelationEdgeKindV1::Calls,
                RelationEdgeKindV1::Uses,
                RelationEdgeKindV1::TypeOf,
                RelationEdgeKindV1::Annotates,
            ],
            1_000,
            Arc::new(NeverCancelled),
        )
        .expect("caller read")
        .into_iter()
        .flatten()
        .map(|edge| {
            edge.neighbor
                .metadata
                .expect("caller metadata")
                .qualified_name
        })
        .collect::<Vec<_>>();
    sources.sort();
    sources
}

fn rust_reexport_graph() -> SealedGraph {
    sealed_graph_of(&[
        (
            "runtime/Cargo.toml",
            "[package]\nname = \"runtime\"\nversion = \"0.1.0\"\n",
        ),
        (
            "runtime/src/lib.rs",
            "mod workflow;\n\npub use workflow::install_schema;\n",
        ),
        (
            "runtime/src/workflow.rs",
            "mod schema;\n\npub use schema::{SCHEMA_VERSION, install_schema};\n\npub fn open() {\n    install_schema();\n}\n",
        ),
        (
            "runtime/src/workflow/schema.rs",
            "pub const SCHEMA_VERSION: u32 = 1;\n\npub fn install_schema() {}\n",
        ),
        (
            "store/Cargo.toml",
            "[package]\nname = \"store\"\nversion = \"0.1.0\"\n",
        ),
        (
            "store/src/lib.rs",
            "use runtime::install_schema;\n\npub fn start() {\n    install_schema();\n}\n",
        ),
    ])
}

#[test]
fn rust_function_local_impl_calls_are_attributed_without_bare_method_matching() {
    let graph = sealed_graph_of(&[(
        "src/lib.rs",
        "fn helper() {}\nfn outer() { struct Adapter; impl Adapter { fn relay(&self) { helper(); } } }\nfn ignored() { relay(); }",
    )]);
    assert_eq!(
        graph.callers("src/lib.rs::helper"),
        ["src/lib.rs::outer::Adapter::relay"]
    );
    assert!(
        graph
            .callers("src/lib.rs::outer::Adapter::relay")
            .is_empty()
    );
}

#[test]
fn rust_impl_macro_member_binds_as_a_scoped_value_use() {
    let graph = sealed_graph_of(&[(
        "src/de.rs",
        "macro_rules! delegate { ($entry:ident, $member:ident) => { fn $entry(self) { self.$member(); } }; }
struct Reader<T>(T);
impl<T> Reader<T> { fn decode(&self) {} }
trait Decode {}
impl<T> Decode for &mut Reader<T> { delegate!(read, decode); }
fn decode() {}
",
    )]);
    let method_name = "src/de.rs::Reader<T>::decode";
    let sources = |target| {
        graph
            .reader
            .callers(
                &[graph.symbol(target)],
                &[RelationEdgeKindV1::ValueUse],
                100,
                Arc::new(NeverCancelled),
            )
            .expect("value uses")
            .into_iter()
            .flatten()
            .map(|edge| {
                edge.neighbor
                    .metadata
                    .expect("macro invocation metadata")
                    .qualified_name
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(
        sources(method_name),
        ["src/de.rs::<&mut Reader<T> as Decode>::delegate!"]
    );
    assert!(sources("src/de.rs::decode").is_empty());
    assert!(graph.callers(method_name).is_empty());
}

#[test]
fn rust_reexports_preserve_import_sites_and_real_calls() {
    let graph = rust_reexport_graph();

    assert_eq!(
        graph.callers("runtime/src/workflow/schema.rs::install_schema"),
        ["runtime/src/workflow.rs::open", "store/src/lib.rs::start"]
    );
    assert_eq!(
        callers_and_references(&graph, "runtime/src/workflow/schema.rs::install_schema"),
        [
            "runtime/src/workflow.rs::open",
            "runtime/src/workflow.rs::schema",
            "store/src/lib.rs::start",
        ],
        "raw adjacency retains module-owned re-export sites for dependencies and rename"
    );
}

#[test]
fn rust_binary_with_explicit_path_binds_crate_reexport_aliases() {
    let graph = sealed_graph_of(&[
        (
            "Cargo.toml",
            "[package]\nname = \"runner\"\n[[bin]]\nname = \"runner\"\npath = \"tools/core/main.rs\"\n",
        ),
        (
            "tools/core/main.rs",
            "mod flags;\nfn run() { flags::long_help(); flags::long_version(); }",
        ),
        (
            "tools/core/flags/mod.rs",
            "mod help; mod version;\npub(crate) use crate::flags::{help::generate as long_help, version::generate as long_version};\nuse crate::flags::help::unused;",
        ),
        (
            "tools/core/flags/help.rs",
            "pub(crate) fn generate() {}\npub(crate) fn unused() {}",
        ),
        ("tools/core/flags/version.rs", "pub(crate) fn generate() {}"),
        (
            "other/core/main.rs",
            "mod flags;\nfn lookalike() { flags::long_help(); }",
        ),
        ("other/core/flags/mod.rs", "pub(crate) fn long_help() {}"),
    ]);

    for target in [
        "tools/core/flags/help.rs::generate",
        "tools/core/flags/version.rs::generate",
    ] {
        assert_eq!(graph.callers(target), ["tools/core/main.rs::run"]);
    }
    assert!(graph.callers("tools/core/flags/help.rs::unused").is_empty());
}

#[test]
fn rust_caller_keys_preserve_physical_truncation_when_import_owners_are_hidden() {
    let graph = rust_reexport_graph();
    let kinds = [RelationEdgeKindV1::Calls, RelationEdgeKindV1::Uses];
    let constant = CodeGraphSymbolRefV1::for_occurrence(
        &graph.symbol("runtime/src/workflow/schema.rs::SCHEMA_VERSION"),
    )
    .unwrap();
    let cold_cost = CodeGraphReadCostMeter::start();
    assert!(matches!(
        graph.reader.metered(&cold_cost).caller_keys(
            std::slice::from_ref(&constant),
            &kinds,
            1,
            Arc::new(NeverCancelled),
        ),
        Err(CodeGraphProjectionError::Unavailable(_))
    ));
    assert_eq!(
        cold_cost.receipt().catalog_symbols,
        0,
        "caller reads cannot implicitly build a catalog"
    );
    // Callable queries admit the ready generation catalog before traversal.
    graph.reader.files(100, Arc::new(NeverCancelled)).unwrap();
    let physical_window = graph
        .reader
        .relation_keys(
            std::slice::from_ref(&constant),
            &kinds,
            true,
            1,
            Arc::new(NeverCancelled),
        )
        .unwrap();
    assert_eq!(physical_window.per_seed[0].len(), 1);
    assert!(physical_window.truncated);
    let filtered_window = graph
        .reader
        .caller_keys(
            std::slice::from_ref(&constant),
            &kinds,
            1,
            Arc::new(NeverCancelled),
        )
        .unwrap();
    assert!(filtered_window.per_seed[0].is_empty());
    assert!(
        filtered_window.truncated,
        "hidden imports cannot fabricate complete empty callers"
    );
    let complete = graph
        .reader
        .caller_keys(&[constant], &kinds, 2, Arc::new(NeverCancelled))
        .unwrap();
    assert!(complete.per_seed[0].is_empty());
    assert!(!complete.truncated);

    let function = CodeGraphSymbolRefV1::for_occurrence(
        &graph.symbol("runtime/src/workflow/schema.rs::install_schema"),
    )
    .unwrap();
    let raw = graph
        .reader
        .relation_keys(
            std::slice::from_ref(&function),
            &kinds,
            true,
            5,
            Arc::new(NeverCancelled),
        )
        .unwrap();
    assert_eq!(raw.per_seed[0].len(), 3);
    let cost = CodeGraphReadCostMeter::start();
    let callable = graph
        .reader
        .metered(&cost)
        .caller_keys(&[function], &kinds, 5, Arc::new(NeverCancelled))
        .unwrap();
    assert!(!callable.truncated);
    assert_eq!(
        callable.per_seed[0].len(),
        2,
        "only real callers consume the logical result count"
    );
    assert_eq!(
        callable.per_seed[0]
            .iter()
            .map(|key| key.neighbor.clone())
            .collect::<BTreeSet<_>>(),
        ["runtime/src/workflow.rs::open", "store/src/lib.rs::start"]
            .iter()
            .map(|name| { CodeGraphSymbolRefV1::for_occurrence(&graph.symbol(name)).unwrap() })
            .collect::<BTreeSet<_>>()
    );
    let receipt = cost.receipt();
    assert_eq!(
        receipt.point_reads.graph_sealed, 0,
        "import owner kinds come from the admitted catalog, not entity reads"
    );
    assert_eq!(receipt.point_reads.graph_staging, 0);
    assert_eq!(receipt.catalog_symbols, 1);
}

#[test]
fn callable_value_uses_preserve_source_tokens_and_are_not_callers() {
    let sources = [
        (
            "handlers.ts",
            "export function write() {}\nexport function spare() {}\n",
        ),
        (
            "map.tsx",
            "import * as handlers from './handlers';\nimport { spare } from './handlers';\nfunction Card() { return null; }\nexport function mount() { return <Card onClick={handlers.write} />; }\n// spare\n",
        ),
        (
            "options.py",
            "def _parse(value): return value\ndef _spare(value): return value\n",
        ),
        (
            "setup.py",
            "from options import _parse as convert, _spare\nregister(type=convert)\n# register(type=_spare)\n",
        ),
        (
            "src/lib.rs",
            "mod handlers;\nuse crate::handlers::{write as write_one, spare};\nfn main() { [1].into_iter().map(write_one).count(); }\n// spare\n",
        ),
        (
            "src/handlers.rs",
            "pub fn write(n: i32) -> i32 { n }\npub fn spare(n: i32) -> i32 { n }\n",
        ),
    ];
    let graph = sealed_graph_of(&sources);
    for (file, target, token) in [
        ("map.tsx", "handlers.ts::write", "write"),
        ("setup.py", "options.py::_parse", "convert"),
        ("src/lib.rs", "src/handlers.rs::write", "write_one"),
    ] {
        let occurrence = graph.symbol(target);
        let edges = graph
            .generation
            .edges()
            .iter()
            .filter(|edge| {
                edge.to_occurrence == occurrence && edge.kind == RelationEdgeKindV1::ValueUse
            })
            .collect::<Vec<_>>();
        assert_eq!(edges.len(), 1, "{target}: {edges:?}");
        let input = sources.iter().find(|(path, _)| *path == file).unwrap().1;
        let cite = edges[0].evidence_span;
        assert_eq!(
            &input[cite.start_byte as usize..cite.end_byte as usize],
            token
        );
        let callers = graph
            .reader
            .callers(
                &[occurrence],
                &[RelationEdgeKindV1::Calls],
                32,
                Arc::new(NeverCancelled),
            )
            .expect("sealed caller adjacency");
        assert!(callers[0].is_empty(), "{target}: {callers:?}");
        assert!(!graph.callers_partial(target), "{target}");
    }
    assert_eq!(graph.callers("map.tsx::Card"), ["map.tsx::mount"]);
    for unused in [
        "handlers.ts::spare",
        "options.py::_spare",
        "src/handlers.rs::spare",
    ] {
        let occurrence = graph.symbol(unused);
        assert!(
            graph.generation.edges().iter().all(|edge| {
                edge.to_occurrence != occurrence || edge.kind != RelationEdgeKindV1::ValueUse
            }),
            "{unused}"
        );
    }
    let candidates = graph
        .reader
        .unreferenced_symbols(
            None,
            100,
            100,
            &|metadata, _| metadata.simple_name == "spare" || metadata.simple_name == "_spare",
            Arc::new(NeverCancelled),
        )
        .expect("import-only targets remain candidates");
    assert_eq!(candidates.len(), 3, "{candidates:?}");
}

#[test]
fn swift_cross_file_names_are_candidates_only_within_a_single_target() {
    let graph = sealed_graph_of(&[
        (
            "Sources/Kit/Helpers/A.swift",
            "internal func encodeVisible() {}\nprivate func hiddenHelper() {}\nfunc duplicateHelper() {}",
        ),
        ("Sources/Kit/Helpers/B.swift", "func duplicateHelper() {}"),
        (
            "Sources/Kit/Core/Main.swift",
            "func launch() { encodeVisible(); hiddenHelper(); duplicateHelper(); otherModuleHelper() }",
        ),
        (
            "Sources/Other/A.swift",
            "internal func otherModuleHelper() {}",
        ),
    ]);
    let target = "Sources/Kit/Helpers/A.swift::encodeVisible";
    assert_eq!(
        graph.callers(target),
        ["Sources/Kit/Core/Main.swift::launch"]
    );
    let id = graph.symbol(target);
    assert!(
        graph
            .generation
            .edges()
            .iter()
            .any(|edge| edge.to_occurrence == id
                && edge.kind == RelationEdgeKindV1::Calls
                && edge.authority == tracedecay_domain::EdgeAuthorityV1::NameResolved)
    );
    assert!(
        graph
            .callers("Sources/Kit/Helpers/A.swift::hiddenHelper")
            .is_empty()
    );
    assert!(
        graph
            .callers("Sources/Other/A.swift::otherModuleHelper")
            .is_empty()
    );
    for name in ["A", "B"] {
        let target = format!("Sources/Kit/Helpers/{name}.swift::duplicateHelper");
        assert!(graph.callers(&target).is_empty());
        assert!(graph.callers_partial(&target));
    }
}

#[test]
fn framework_route_exports_are_implicit_entrypoints_without_synthetic_calls() {
    let graph = sealed_graph_of(&[
        (
            "rsbuild/src/routes.ts",
            "import { route } from '@react-router/dev/routes'; export default [route('products/:id', 'routes/item.tsx')];",
        ),
        (
            "rsbuild/src/routes/item.tsx",
            "export default function Item() {}\nexport async function clientLoader() {}\nfunction privateHelper() {}\nexport function publicHelper() {}",
        ),
        (
            "vite/app/routes.ts",
            "import { index } from '@react-router/dev/routes'; export default [index('routes/home.tsx')];",
        ),
        (
            "vite/app/routes/home.tsx",
            "function Home() {}\nexport default Home;\nfunction load() {}\nexport { load as loader };\nexport function action() {}\nfunction meta() {}",
        ),
        (
            "vite/app/root.tsx",
            "export default function App() {}\nexport function Layout() {}\nexport function ErrorBoundary() {}",
        ),
        (
            "plain/routes/item.tsx",
            "export default function Unregistered() {}\nexport function loader() {}",
        ),
        (
            "next/src/app/product/[id]/page.tsx",
            "export default function Product() {}\nexport function generateMetadata() {}\nfunction localHelper() {}",
        ),
        (
            "next/src/app/api/revalidate/route.ts",
            "export async function POST() {}\nexport function unrelated() {}",
        ),
        (
            "next/pages/[slug].tsx",
            "export default function Page() {}\nexport function getServerSideProps() {}",
        ),
        (
            "next/src/app/private-helper.ts",
            "export function generateMetadata() {}",
        ),
    ]);
    let dead = graph
        .reader
        .unreferenced_symbols(
            None,
            100,
            1000,
            &|metadata, _| metadata.kind == "function",
            Arc::new(NeverCancelled),
        )
        .expect("scan public and private declarations");
    let names = dead
        .iter()
        .map(|row| row.metadata.as_ref().unwrap().simple_name.as_str())
        .collect::<BTreeSet<_>>();
    assert_eq!(
        names,
        BTreeSet::from([
            "privateHelper",
            "publicHelper",
            "meta",
            "Unregistered",
            "loader",
            "localHelper",
            "unrelated",
            "generateMetadata"
        ])
    );
    for target in [
        "rsbuild/src/routes/item.tsx::Item",
        "vite/app/routes/home.tsx::load",
        "next/src/app/api/revalidate/route.ts::POST",
    ] {
        assert!(graph.callers(target).is_empty());
    }
}

#[test]
fn go_package_callbacks_bind_across_files_without_claiming_an_invocation() {
    let graph = sealed_graph_of(&[
        (
            "handlers/register.go",
            "package handlers\nfunc register() { attach(handler) }\n",
        ),
        ("handlers/impl.go", "package handlers\nfunc handler() {}\n"),
        ("other/impl.go", "package other\nfunc handler() {}\n"),
    ]);
    let target = "handlers/impl.go::handler";
    let id = graph.symbol(target);
    let other = graph.symbol("other/impl.go::handler");
    assert!(
        graph
            .generation
            .edges()
            .iter()
            .any(|edge| edge.to_occurrence == id && edge.kind == RelationEdgeKindV1::ValueUse)
    );
    assert!(
        graph
            .generation
            .edges()
            .iter()
            .all(|edge| edge.to_occurrence != other || edge.kind != RelationEdgeKindV1::ValueUse)
    );
    assert!(graph.callers(target).is_empty());
}
