//! A sealed graph binds every call site it can and discloses the rest, so a
//! relation answer is complete only when no call site went unbound.

use std::sync::Arc;

use tracedecay_code_index::production::CodeIndexPublishedGenerationV1;
use tracedecay_domain::{RelationEdgeKindV1, SourceSpan, SymbolOccurrenceId};

use crate::cross_file_import_calls::publish_fixture_tree;
use crate::production_orchestration::ActiveControl;
use crate::support::unbound_calls_naming;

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
        !unbound_calls_naming(&self.generation, &[self.symbol(qualified_name)]).is_empty()
    }

    /// Whether `callees(qualified_name)` must disclose call sites it could
    /// not bind.
    fn callees_partial(&self, qualified_name: &str) -> bool {
        let source = self.symbol(qualified_name);
        self.generation
            .unresolved_calls()
            .iter()
            .any(|call| call.from_occurrence == source && call.kind == RelationEdgeKindV1::Calls)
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
    SealedGraph { generation }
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
fn rust_receiver_evidence_does_not_leak_between_resolved_and_unproven_calls() {
    let source = r#"struct Payload {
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
"#;
    let graph = sealed_graph_of(&[("rs/src/lib.rs", source)]);
    let caller = graph.symbol("rs/src/lib.rs::compare");
    let target = graph.symbol("rs/src/lib.rs::Payload::material");

    let calls = graph
        .generation
        .edges()
        .iter()
        .filter(|edge| {
            edge.kind == RelationEdgeKindV1::Calls
                && edge.from_occurrence == caller
                && edge.to_occurrence == target
        })
        .collect::<Vec<_>>();
    assert_eq!(calls.len(), 1);
    let bound = calls[0];

    let gaps = graph
        .generation
        .unresolved_calls()
        .iter()
        .filter(|gap| {
            gap.kind == RelationEdgeKindV1::Calls
                && gap.from_occurrence == caller
                && gap
                    .reference_name
                    .rsplit(['.', ':'])
                    .next()
                    .is_some_and(|member| member == "material")
        })
        .collect::<Vec<_>>();
    assert_eq!(gaps.len(), 1);
    let gap = gaps[0];

    let direct_member =
        source.find("payload.material").expect("typed call site") + "payload.".len();
    let unproven_member =
        source.find("value.material").expect("unproven call site") + "value.".len();
    assert_eq!(bound.evidence_span.start_byte as usize, direct_member);
    assert_eq!(
        bound.evidence_span.end_byte as usize,
        direct_member + "material".len()
    );
    assert_eq!(gap.evidence_span.start_byte as usize, unproven_member);
    assert_eq!(
        gap.evidence_span.end_byte as usize,
        unproven_member + "material".len()
    );
    assert_ne!(bound.evidence_span, gap.evidence_span);
    assert!(graph.callers_partial("rs/src/lib.rs::Payload::material"));
    assert!(graph.callees_partial("rs/src/lib.rs::compare"));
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

#[test]
fn typescript_receiver_proof_requires_the_exact_retained_call_span() {
    // The multiline call retains only the member token as evidence. Its
    // full receiver span must not borrow proof from the adjacent call.
    let source = r#"class Worker { execute() {} }
async function make(): Promise<Worker> { return new Worker(); }
export async function run() {
  const worker = await make();
  worker.execute();
  worker
    .execute();
}
"#;
    let graph = sealed_graph_of(&[("receiver.ts", source)]);
    let caller = graph.symbol("receiver.ts::run");
    let target = graph.symbol("receiver.ts::Worker::execute");
    let calls = graph
        .generation
        .edges()
        .iter()
        .filter(|edge| {
            edge.kind == RelationEdgeKindV1::Calls
                && edge.from_occurrence == caller
                && edge.to_occurrence == target
        })
        .map(|edge| edge.evidence_span)
        .collect::<Vec<_>>();
    let gaps = graph
        .generation
        .unresolved_calls()
        .iter()
        .filter(|gap| gap.kind == RelationEdgeKindV1::Calls && gap.from_occurrence == caller)
        .map(|gap| gap.evidence_span)
        .collect::<Vec<_>>();
    let last_span = |text: &str| {
        let start_byte = source.rfind(text).unwrap() as u64;
        SourceSpan {
            start_byte,
            end_byte: start_byte + text.len() as u64,
        }
    };
    assert_eq!(calls, [last_span("worker.execute")]);
    assert_eq!(gaps, [last_span("execute")]);
    assert_eq!(graph.callers("receiver.ts::make"), ["receiver.ts::run"]);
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
fn typescript_awaited_factories_resolve_return_types_in_the_factory_module() {
    let graph = sealed_graph_of(&[
        ("worker.ts", "export class Worker { execute() {} }\n"),
        ("custom.ts", "export type Promise<T> = { value: T };\n"),
        (
            "factory.ts",
            "import { Worker } from './worker';\n\
             export async function make(): Promise<Worker> { return new Worker(); }\n",
        ),
        (
            "shadow.ts",
            "import { Worker } from './worker';\n\
             import type { Promise } from './custom';\n\
             export function make(): Promise<Worker> { return { value: new Worker() }; }\n",
        ),
        (
            "consumer.ts",
            "import { make as load } from './factory';\n\
             import { make as wrap } from './shadow';\n\
             class Worker { execute() {} }\n\
             export async function run() { const worker = await load(); worker.execute(); }\n\
             export async function check() { const worker = await wrap(); worker.execute(); }\n",
        ),
    ]);
    assert_eq!(graph.callers("factory.ts::make"), ["consumer.ts::run"]);
    assert_eq!(graph.callers("shadow.ts::make"), ["consumer.ts::check"]);
    assert_eq!(
        graph.callers("worker.ts::Worker::execute"),
        ["consumer.ts::run"]
    );
    assert!(graph.callers("consumer.ts::Worker::execute").is_empty());
    assert!(!graph.callees_partial("consumer.ts::run"));
    let check = graph.symbol("consumer.ts::check");
    let gaps = graph
        .generation
        .unresolved_calls()
        .iter()
        .filter(|gap| gap.from_occurrence == check && gap.kind == RelationEdgeKindV1::Calls)
        .map(|gap| gap.reference_name.as_str())
        .collect::<Vec<_>>();
    assert_eq!(gaps, ["worker.execute"]);
}

#[test]
fn typescript_namespace_aliases_follow_local_imports_and_reexports() {
    let graph = sealed_graph_of(&[
        ("tools.ts", "export function sharpen() {}\n"),
        (
            "alias.ts",
            "import * as tools from './tools';\nexport { tools as kit };\n",
        ),
        ("barrel.ts", "export { kit as api } from './alias';\n"),
        ("decoy.ts", "export function missing() {}\n"),
        (
            "consumer.ts",
            "import { api as local } from './barrel';\n\
             import * as all from './barrel';\n\
             export function run() { local.sharpen(); all.api.sharpen(); }\n\
             export function check() { local.missing(); }\n",
        ),
    ]);
    assert_eq!(
        graph.callers("tools.ts::sharpen"),
        ["consumer.ts::run", "consumer.ts::run"]
    );
    assert!(!graph.callees_partial("consumer.ts::run"));
    assert!(graph.callers("decoy.ts::missing").is_empty());
    assert!(graph.callees_partial("consumer.ts::check"));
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
fn rust_same_file_call_binds_both_cfg_definitions() {
    let source = r#"#[cfg(unix)]
fn tick() -> u64 { 1 }
#[cfg(not(unix))]
fn tick() -> u64 { 2 }
pub fn now() -> u64 { tick() }
"#;
    let graph = sealed_graph_of(&[("src/lib.rs", source)]);
    let caller = graph.symbol("src/lib.rs::now");
    let mut targets = graph
        .generation
        .edges()
        .iter()
        .filter(|edge| edge.from_occurrence == caller && edge.kind == RelationEdgeKindV1::Calls)
        .map(|edge| &edge.to_occurrence)
        .collect::<Vec<_>>();
    let mut definitions = graph
        .generation
        .symbols()
        .symbols
        .iter()
        .filter(|symbol| symbol.qualified_name == "src/lib.rs::tick")
        .map(|symbol| &symbol.occurrence)
        .collect::<Vec<_>>();
    assert_eq!(definitions.len(), 2);
    targets.sort_unstable();
    definitions.sort_unstable();
    assert_eq!(targets, definitions);
    assert!(!graph.callees_partial("src/lib.rs::now"));
}

#[test]
fn java_overloads_in_a_sibling_class_leave_the_static_import_available() {
    let graph = sealed_graph_of(&[
        (
            "src/app/Prices.java",
            "package app;\npublic class Prices { public static int quote(int n) { return n; } }\n",
        ),
        (
            "src/app/Cart.java",
            r#"package app;
import static app.Prices.quote;

class Other {
    static int quote(int n) { return n * 2; }
    static long quote(long n) { return n * 3; }
}
public class Cart {
    int total() { return quote(1); }
}
"#,
        ),
    ]);

    let caller = "src/app/Cart.java::Cart::total";
    assert_eq!(
        graph.callers("src/app/Prices.java::Prices::quote"),
        [caller]
    );
    assert!(!graph.callees_partial(caller));
}

#[test]
fn swift_member_call_discloses_a_gap_beside_a_matching_free_function() {
    let source = r#"func lowercased() -> String { return "prefix" }

class Label {
    func render(_ value: String) {}
    func update(text: String) {
        let prefix = lowercased()
        let suffix = text.lowercased()
        self.render(prefix + suffix)
    }
}
"#;
    let graph = sealed_graph_of(&[("Label.swift", source)]);
    let caller = "Label.swift::Label::update";
    assert_eq!(graph.callers("Label.swift::lowercased"), [caller]);
    assert_eq!(graph.callers("Label.swift::Label::render"), [caller]);

    let gaps = graph.generation.unresolved_calls();
    assert_eq!(gaps.len(), 1);
    let gap = &gaps[0];
    assert_eq!(gap.from_occurrence, graph.symbol(caller));
    assert_eq!(gap.kind, RelationEdgeKindV1::Calls);
    assert!(gap.ambiguous_local);
    assert_eq!(gap.reference_name, "lowercased");
    let start_byte = source.find(".lowercased").unwrap() as u64 + 1;
    assert_eq!(
        gap.evidence_span,
        SourceSpan {
            start_byte,
            end_byte: start_byte + "lowercased".len() as u64,
        }
    );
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
    assert!(!unbound_calls_naming(&graph.generation, &scales).is_empty());
    assert!(graph.callees_partial("rb/units.rb::total"));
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
    let target = graph.symbol(qualified_name);
    let symbols = &graph.generation.symbols().symbols;
    let mut sources = graph
        .generation
        .edges()
        .iter()
        .filter(|edge| {
            edge.to_occurrence == target
                && matches!(
                    edge.kind,
                    RelationEdgeKindV1::Calls
                        | RelationEdgeKindV1::Uses
                        | RelationEdgeKindV1::TypeOf
                        | RelationEdgeKindV1::Annotates
                )
        })
        .filter_map(|edge| {
            symbols
                .iter()
                .find(|symbol| symbol.occurrence == edge.from_occurrence)
                .map(|symbol| symbol.qualified_name.clone())
        })
        .collect::<Vec<_>>();
    sources.sort();
    sources
}

/// Every `annotates` relation as `marker -> kind target`, sorted.
fn annotations(graph: &SealedGraph) -> Vec<String> {
    let symbols = &graph.generation.symbols().symbols;
    let row = |occurrence: &SymbolOccurrenceId| {
        symbols
            .iter()
            .find(|symbol| symbol.occurrence == *occurrence)
            .expect("relation endpoint")
    };
    let mut rows = graph
        .generation
        .edges()
        .iter()
        .filter(|edge| edge.kind == RelationEdgeKindV1::Annotates)
        .map(|edge| {
            let (from, to) = (row(&edge.from_occurrence), row(&edge.to_occurrence));
            format!("{} -> {} {}", from.simple_name, to.kind, to.simple_name)
        })
        .collect::<Vec<_>>();
    rows.sort();
    rows
}

#[test]
fn a_marker_annotates_its_declaration_and_never_another_marker() {
    let graph = sealed_graph_of(&[
        (
            "rs/src/lib.rs",
            "#[test]\nfn one() {}\n#[test]\nfn two() {}\n#[test]\nfn three() {}\n#[inline]\nfn four() {}\n",
        ),
        (
            "java/Marked.java",
            "class Marked {\n  @Deprecated void only() {}\n}\n",
        ),
    ]);

    assert_eq!(
        annotations(&graph),
        [
            "Deprecated -> method only",
            "inline -> function four",
            "test -> function one",
            "test -> function three",
            "test -> function two",
        ]
    );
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
fn rust_reexports_preserve_import_sites_and_real_calls() {
    let graph = rust_reexport_graph();

    assert_eq!(
        graph.callers("runtime/src/workflow/schema.rs::install_schema"),
        ["runtime/src/workflow.rs::open", "store/src/lib.rs::start"]
    );
    assert_eq!(
        callers_and_references(&graph, "runtime/src/workflow/schema.rs::install_schema"),
        [
            "runtime/src/lib.rs::workflow",
            "runtime/src/workflow.rs::open",
            "runtime/src/workflow.rs::schema",
            "store/src/lib.rs::start",
        ],
        "raw adjacency retains module-owned re-export sites for dependencies and rename"
    );
}

#[test]
fn python_forwarding_keeps_the_direct_dependency_and_leaf_occurrence() {
    let graph = sealed_graph_of(&[
        ("pkg/leaf.py", "def emit(): return 7\n"),
        ("pkg/__init__.py", "from .leaf import emit as entry\n"),
        (
            "app/use.py",
            "from pkg import entry\ndef launch(): return entry()\n",
        ),
    ]);
    assert_eq!(graph.callers("pkg/leaf.py::emit"), ["app/use.py::launch"]);
    let targets = graph
        .generation
        .import_targets(&ActiveControl)
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(targets.len(), graph.generation.imports().len());
    let (_, target) = graph
        .generation
        .imports()
        .iter()
        .zip(targets)
        .find(|(row, _)| row.logical_path == "app/use.py")
        .unwrap();
    let target = target.expect("forwarded Python import");
    assert_eq!(target.path, Some("pkg/__init__.py"));
    assert_eq!(target.symbol, Some(graph.symbol("pkg/leaf.py::emit")));
}

#[test]
fn go_longest_module_path_beats_the_parent_directory_candidate() {
    let graph = sealed_graph_of(&[
        ("go.mod", "module example.org/root\n"),
        ("nested/go.mod", "module example.org/root/sub\n"),
        ("nested/util/run.go", "package util\nfunc Start() {}\n"),
        ("sub/util/run.go", "package util\nfunc Start() {}\n"),
        (
            "app/use.go",
            "package app\nimport \"example.org/root/sub/util\"\nfunc Launch() { util.Start() }\n",
        ),
    ]);
    assert_eq!(
        graph.callers("nested/util/run.go::Start"),
        ["app/use.go::Launch"]
    );
    assert!(graph.callers("sub/util/run.go::Start").is_empty());
}

#[test]
fn java_named_static_import_wins_but_competing_globs_leave_a_gap() {
    let graph = sealed_graph_of(&[
        (
            "tools/A.java",
            "package tools; public class A { public static void fire() {} }\n",
        ),
        (
            "tools/B.java",
            "package tools; public class B { public static void fire() {} }\n",
        ),
        (
            "app/Call.java",
            "package app; import static tools.A.*; import static tools.B.*; class Call { void clash() { fire(); } }\n",
        ),
        (
            "app/User.java",
            "package app; import static tools.A.fire; import static tools.B.*; class User { void launch() { fire(); } }\n",
        ),
    ]);
    assert_eq!(
        graph.callers("tools/A.java::A::fire"),
        ["app/User.java::User::launch"]
    );
    assert!(graph.callers("tools/B.java::B::fire").is_empty());
    assert!(graph.callees_partial("app/Call.java::Call::clash"));
}

#[test]
fn ruby_require_cycle_excludes_unloaded_constants() {
    let graph = sealed_graph_of(&[
        (
            "app/use.rb",
            "require_relative \"../lib/a\"\ndef launch\n  Tools.emit()\nend\n",
        ),
        ("lib/a.rb", "require_relative \"b\"\n"),
        (
            "lib/b.rb",
            "require_relative \"a\"\nmodule Tools\n  def self.emit()\n  end\nend\n",
        ),
        (
            "other/tools.rb",
            "module Tools\n  def self.emit()\n  end\nend\n",
        ),
    ]);
    assert_eq!(
        graph.callers("lib/b.rb::Tools::emit"),
        ["app/use.rb::launch"]
    );
    assert!(graph.callers("other/tools.rb::Tools::emit").is_empty());
}

#[test]
fn rust_trait_impl_owner_precedes_function_pointer_arguments() {
    let graph = sealed_graph_of(&[
        (
            "src/lib.rs",
            "mod factory;\nmod consumer;\npub struct Builder;\n",
        ),
        (
            "src/factory.rs",
            "use crate::Builder;\nimpl From<fn() -> u8> for Builder { fn from(_: fn() -> u8) -> Self { Builder } }\n",
        ),
        (
            "src/consumer.rs",
            "use crate::Builder;\npub fn create(f: fn() -> u8) -> Builder { Builder::from(f) }\n",
        ),
    ]);
    assert_eq!(
        graph.callers("src/factory.rs::<Builder as From<fn() -> u8>>::from"),
        ["src/consumer.rs::create"]
    );
}
