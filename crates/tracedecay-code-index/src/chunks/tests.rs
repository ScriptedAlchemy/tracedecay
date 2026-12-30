use std::collections::BTreeSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use tracedecay_domain::test_fixtures::id;
use tracedecay_domain::{
    CodeSnapshotFileV1, EdgeAuthorityV1, EdgeKind, LanguageId, RelationEdgeKindV1,
    SnapshotFileDispositionV1, SymbolOccurrenceId,
};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, detected_process_resident_memory_limit_v1,
};

use super::*;
use crate::extract::ParseOutcomeV1;
use crate::languages::{LanguageRegistry, StaticLanguageRegistry};
use crate::production::{
    CodeIndexExecutionControlV1, CodeIndexInterruptionV1, CodeIndexProductionErrorV1,
    UninterruptibleCodeIndexControlV1,
};
use crate::stored::StoredFile;

pub(crate) fn index_with(
    memory: &Arc<ProcessResidentMemoryV1>,
    path: &str,
    language: &str,
    source: &str,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<IndexedFileV1, CodeIndexProductionErrorV1> {
    let registry = StaticLanguageRegistry::try_new().unwrap();
    let descriptor = registry
        .descriptor(&id::<LanguageId>(language))
        .expect("compiled language");
    let file = CodeSnapshotFileV1 {
        file_occurrence_id: id("file.fixture"),
        logical_path: path.to_owned(),
        language: Some(descriptor.language.clone()),
        content_digest: content_digest(source.as_bytes()),
        disposition: SnapshotFileDispositionV1::Present,
    };
    StoredFile::index(
        &id("repo.fixture"),
        &file,
        source,
        descriptor,
        &memory.begin_operation(),
        control,
    )?
    .rows()
}

fn process_memory() -> Arc<ProcessResidentMemoryV1> {
    Arc::new(ProcessResidentMemoryV1::new(
        detected_process_resident_memory_limit_v1(),
    ))
}

pub(crate) fn index_source(path: &str, language: &str, source: &str) -> IndexedFileV1 {
    index_with(
        &process_memory(),
        path,
        language,
        source,
        &UninterruptibleCodeIndexControlV1,
    )
    .expect("indexed file")
}

fn index_rust(path: &str, source: &str) -> IndexedFileV1 {
    index_source(path, "rust", source)
}

/// Each symbol's name and the source it shows, in source order.
fn shown<'s>(file: &IndexedFileV1, source: &'s str) -> Vec<(String, &'s str)> {
    let mut symbols = file.symbols.iter().collect::<Vec<_>>();
    symbols.sort_by_key(|symbol| {
        (
            symbol.span.start_byte,
            std::cmp::Reverse(symbol.span.end_byte),
        )
    });
    symbols
        .into_iter()
        .map(|symbol| {
            let span = symbol.span.start_byte as usize..symbol.span.end_byte as usize;
            (symbol.simple_name.clone(), &source[span])
        })
        .collect()
}

fn owned<'s>(rows: &[(&str, &'s str)]) -> Vec<(String, &'s str)> {
    rows.iter()
        .map(|(name, text)| ((*name).to_owned(), *text))
        .collect()
}

#[test]
fn blank_text_after_a_symbol_is_shown_with_it() {
    let source = "pub fn alpha() {}\n\npub fn beta() {}\n";
    assert_eq!(
        shown(&index_rust("src/lib.rs", source), source),
        owned(&[
            ("alpha", "pub fn alpha() {}\n\n"),
            ("beta", "pub fn beta() {}\n"),
        ])
    );
}

#[test]
fn a_comment_is_shown_with_the_symbol_after_it() {
    let source = "pub fn alpha() {}\n// note\npub fn beta() {}\n";
    assert_eq!(
        shown(&index_rust("src/lib.rs", source), source),
        owned(&[
            ("alpha", "pub fn alpha() {}\n"),
            ("beta", "// note\npub fn beta() {}\n"),
        ])
    );
}

#[test]
fn a_statement_between_symbols_is_shown_with_neither() {
    let source = "pub fn alpha() {}\nuse std::fmt;\npub fn beta() {}\n";
    assert_eq!(
        shown(&index_rust("src/lib.rs", source), source),
        owned(&[
            ("alpha", "pub fn alpha() {}"),
            ("beta", "pub fn beta() {}\n"),
        ])
    );
}

#[test]
fn a_member_is_shown_with_its_attributes() {
    let source =
        "pub enum DomainError {\n    #[error(\"starts late\")]\n    InvalidTimeInterval,\n}\n";
    let file = index_rust("src/lib.rs", source);
    let member = shown(&file, source)
        .into_iter()
        .find(|(name, _)| name == "InvalidTimeInterval")
        .expect("enum variant");
    assert!(member.1.contains("starts late"), "{member:?}");
}

/// A long symbol is planned in overlapping windows or at its members. What it
/// shows must still be the whole declaration.
#[test]
fn an_oversized_symbol_is_shown_whole() {
    let method = |i: usize| {
        let body = "1 + ".repeat(300);
        format!("    pub fn method_{i}() -> usize {{\n        {body}1 // é\n    }}\n")
    };
    let members = (0..80).map(method).collect::<String>();
    let source = format!("impl Big {{\n{members}}}\n");
    assert!(source.len() > 65536);
    let file = index_rust("src/lib.rs", &source);
    let rows = shown(&file, &source);
    assert_eq!(rows.len(), 81);
    assert_eq!(rows[0].1, source);
    for (i, (name, text)) in rows[1..].iter().enumerate() {
        assert_eq!(name, &format!("method_{i}"));
        assert!(
            text.trim_start()
                .starts_with(&format!("pub fn method_{i}()")),
            "{name}"
        );
        assert!(text.trim_end().ends_with('}'), "{name}");
    }

    let body = "total += 1; ".repeat(6000);
    let source = format!("pub fn minified() {{ let mut total = 0; {body}}}\n");
    assert_eq!(
        shown(&index_rust("src/lib.rs", &source), &source),
        owned(&[("minified", source.as_str())])
    );
}

#[test]
fn files_without_declarations_have_no_symbols() {
    for source in ["", "   \n\n\t  \n", "// only a comment\n"] {
        let file = index_rust("src/lib.rs", source);
        assert!(file.symbols.is_empty(), "{source:?}");
        assert_eq!(file.parse_outcome, ParseOutcomeV1::Complete);
        assert!(!file.is_incomplete());
    }
}

/// Answers `false` this many times, then `true`.
pub(crate) struct StopAfter(pub(crate) AtomicUsize);

impl CodeIndexExecutionControlV1 for StopAfter {
    fn is_cancelled(&self) -> bool {
        let left = self.0.load(Ordering::Relaxed);
        self.0.store(left.saturating_sub(1), Ordering::Relaxed);
        left == 0
    }

    fn is_deadline_exceeded(&self) -> bool {
        false
    }
}

/// The enclosing job owns the time limit. Every stage over a long file has to
/// ask it, so a stop arrives within a few dozen declarations.
#[test]
fn a_long_file_asks_whether_to_stop_as_it_goes() {
    let source = "fn a() {}\n".repeat(3_200);
    let polls = |limit: usize| {
        let control = StopAfter(AtomicUsize::new(limit));
        let result = index_with(&process_memory(), "src/long.rs", "rust", &source, &control);
        (
            result.map(|_| ()),
            limit - control.0.load(Ordering::Relaxed),
        )
    };
    let (finished, asked) = polls(usize::MAX);
    finished.expect("an admitted file finishes");
    // Planning reads 3,200 declarations and emits two pieces for each.
    assert!(asked >= 3_200 / 64 + 6_400 / 64, "asked {asked} times");
    for limit in [0, 10, 60, asked - 1] {
        assert!(
            matches!(
                polls(limit).0,
                Err(CodeIndexProductionErrorV1::Interrupted(
                    CodeIndexInterruptionV1::Cancelled
                ))
            ),
            "{limit}"
        );
    }
}

/// Two same-line methods share kind, name, and start line; the parser must
/// still hand this path distinct endpoints so each `Contains`/`Calls`
/// relation binds to its own symbol instead of abstaining or cross-binding.
#[test]
fn same_line_symbols_bind_relations_to_their_own_occurrence() {
    let compact = "struct A; struct B; fn alpha() {} fn beta() {} impl A { fn run() { alpha(); } } impl B { fn run() { beta(); } }\n";
    let formatted = "struct A;\nstruct B;\nfn alpha() {}\nfn beta() {}\nimpl A {\n    fn run() {\n        alpha();\n    }\n}\nimpl B {\n    fn run() {\n        beta();\n    }\n}\n";

    let index = |source: &str| index_rust("src/lib.rs", source);
    let relations = |artifacts: &IndexedFileV1| {
        let name_of = |occurrence: &SymbolOccurrenceId| {
            artifacts
                .symbols
                .iter()
                .find(|symbol| &symbol.occurrence == occurrence)
                .map(|symbol| symbol.qualified_name.clone())
                .expect("edge endpoint names an indexed symbol")
        };
        artifacts
            .edges
            .iter()
            .map(|edge| {
                (
                    edge.kind,
                    name_of(&edge.from_occurrence),
                    name_of(&edge.to_occurrence),
                )
            })
            .collect::<BTreeSet<_>>()
    };

    let artifacts = index(compact);
    let runs = artifacts
        .symbols
        .iter()
        .filter(|symbol| symbol.kind == "method")
        .map(|symbol| symbol.qualified_name.as_str())
        .collect::<BTreeSet<_>>();
    assert_eq!(
        runs,
        BTreeSet::from(["src/lib.rs::A::run", "src/lib.rs::B::run"])
    );
    let expected = BTreeSet::from([
        (
            RelationEdgeKindV1::Contains,
            "src/lib.rs::A".to_owned(),
            "src/lib.rs::A::run".to_owned(),
        ),
        (
            RelationEdgeKindV1::Contains,
            "src/lib.rs::B".to_owned(),
            "src/lib.rs::B::run".to_owned(),
        ),
        (
            RelationEdgeKindV1::Calls,
            "src/lib.rs::A::run".to_owned(),
            "src/lib.rs::alpha".to_owned(),
        ),
        (
            RelationEdgeKindV1::Calls,
            "src/lib.rs::B::run".to_owned(),
            "src/lib.rs::beta".to_owned(),
        ),
    ]);
    let actual = relations(&artifacts);
    assert!(
        actual.is_superset(&expected),
        "missing relations: {:?}",
        expected.difference(&actual).collect::<Vec<_>>()
    );
    assert!(
        !actual.contains(&(
            RelationEdgeKindV1::Calls,
            "src/lib.rs::A::run".to_owned(),
            "src/lib.rs::beta".to_owned(),
        )),
        "A::run must not be cross-bound to beta"
    );
    // The file node is not a symbol row, so its `Contains` edges always
    // abstain; every symbol-to-symbol edge must bind.
    let symbol_abstentions = artifacts
        .edge_abstentions
        .iter()
        .filter(|abstention| !abstention.source_node_id.starts_with("file:"))
        .collect::<Vec<_>>();
    assert!(
        symbol_abstentions.is_empty(),
        "same-line naming must not produce missing-endpoint abstentions: {symbol_abstentions:?}"
    );

    // Reformatting onto separate lines changes extraction-local ids but
    // neither the relations nor the declared logical symbol identities.
    let reformatted = index(formatted);
    assert_eq!(relations(&reformatted), actual);
    let identities = |artifacts: &IndexedFileV1| {
        artifacts
            .symbols
            .iter()
            .map(|symbol| (symbol.qualified_name.clone(), symbol.identity.clone()))
            .collect::<BTreeSet<_>>()
    };
    assert_eq!(identities(&reformatted), identities(&artifacts));
}

/// The graph-rebuild refresh batch is one no-call function per file.
/// File-rooted `Contains` edges abstain because the file node is not a
/// symbol row, and primitive `u32` refs have no import or glob, so the
/// sealed relation census is empty. A same-file call still binds, so an
/// empty edge list is that fixture's shape rather than a dead emitter.
#[test]
fn no_call_refresh_probe_seals_zero_relation_edges() {
    let index = |source: &str| index_rust("src/refresh_batch/file_0000.rs", source);

    let probe = "pub fn refresh_probe_0000_000(input: u32) -> u32 { input + 0 }\n";
    let artifacts = index(probe);
    assert_eq!(artifacts.symbols.len(), 1, "{:?}", artifacts.symbols);
    assert!(
        artifacts.edges.is_empty(),
        "no-call probe must not seal relation edges: {:?}",
        artifacts.edges
    );
    assert!(
        artifacts.edge_abstentions.iter().all(|abstention| {
            abstention.reason == CodeIndexEdgeAbstentionReasonV1::MissingSymbolEndpoint
                && abstention.kind == EdgeKind::Contains
                && abstention.source_node_id.starts_with("file:")
        }),
        "file Contains must abstain, not vanish: {:?}",
        artifacts.edge_abstentions
    );
    assert!(
        !artifacts.edge_abstentions.is_empty(),
        "the file node still emits a Contains edge that the census drops"
    );
    assert!(
        artifacts
            .unresolved_references
            .iter()
            .all(|reference| reference.reference_name == "u32"
                && matches!(
                    reference.kind,
                    RelationEdgeKindV1::TypeOf | RelationEdgeKindV1::Returns
                )),
        "primitive type refs stay unresolved, not edges: {:?}",
        artifacts.unresolved_references
    );

    let calling = "pub fn caller() -> u32 { refresh_probe_0000_000(1) }\n\
                   pub fn refresh_probe_0000_000(input: u32) -> u32 { input + 0 }\n";
    let calling = index(calling);
    assert!(
        calling
            .edges
            .iter()
            .any(|edge| edge.kind == RelationEdgeKindV1::Calls),
        "a same-file call must still seal, so the empty probe is not a dead path: {:?}",
        calling.edges
    );
}

#[test]
fn resolved_calls_keep_each_parser_observed_invocation_span() {
    let source = "pub fn target() {}\npub fn caller() {\n    let _label = \"λ\"; target();\n    target();\n}\n";
    let artifacts = index_rust("src/lib.rs", source);
    let occurrence = |name: &str| {
        artifacts
            .symbols
            .iter()
            .find(|symbol| symbol.simple_name == name)
            .unwrap_or_else(|| panic!("{name} symbol"))
            .occurrence
            .clone()
    };
    let caller = occurrence("caller");
    let target = occurrence("target");
    let calls = artifacts
        .edges
        .iter()
        .filter(|edge| {
            edge.from_occurrence == caller
                && edge.to_occurrence == target
                && edge.kind == RelationEdgeKindV1::Calls
        })
        .collect::<Vec<_>>();

    assert_eq!(calls.len(), 2);
    assert_eq!(
        calls
            .iter()
            .map(|edge| {
                &source
                    [edge.evidence_span.start_byte as usize..edge.evidence_span.end_byte as usize]
            })
            .collect::<Vec<_>>(),
        ["target", "target"]
    );
    assert_ne!(calls[0].evidence_span, calls[1].evidence_span);
}

#[test]
fn bare_receiver_method_call_does_not_invent_a_same_file_caller() {
    let source = concat!(
        "fn prepare(value: i32) {}\n",
        "fn push(value: i32) {}\n",
        "\n",
        "struct Rows;\n",
        "impl Rows {\n",
        "    fn len(&self) -> usize { 0 }\n",
        "    fn measure(&self) -> usize { self.len() }\n",
        "}\n",
        "trait Span {}\n",
        "impl Span for Rows {\n",
        "    fn wide(&self) -> usize { self.len() }\n",
        "}\n",
        "\n",
        "fn caller(items: Vec<i32>, rows: Rows) {\n",
        "    let foreign = make();\n",
        "    foreign.prepare(1);\n",
        "    items.push(1);\n",
        "    prepare(1);\n",
        "    push(1);\n",
        "    rows.len();\n",
        "}\n",
        "fn make() -> Vec<i32> { Vec::new() }\n",
    );
    let artifacts = index_rust("src/lib.rs", source);
    let qualified = |occurrence: &SymbolOccurrenceId| {
        artifacts
            .symbols
            .iter()
            .find(|symbol| &symbol.occurrence == occurrence)
            .map_or("<missing>", |symbol| symbol.qualified_name.as_str())
    };
    let mut calls = artifacts
        .edges
        .iter()
        .filter(|edge| edge.kind == RelationEdgeKindV1::Calls)
        .map(|edge| {
            (
                qualified(&edge.from_occurrence).to_owned(),
                qualified(&edge.to_occurrence).to_owned(),
            )
        })
        .collect::<Vec<_>>();
    calls.sort();

    assert_eq!(
        calls,
        vec![
            (
                "src/lib.rs::<Rows as Span>::wide".to_owned(),
                "src/lib.rs::Rows::len".to_owned(),
            ),
            (
                "src/lib.rs::Rows::measure".to_owned(),
                "src/lib.rs::Rows::len".to_owned(),
            ),
            (
                "src/lib.rs::caller".to_owned(),
                "src/lib.rs::Rows::len".to_owned(),
            ),
            (
                "src/lib.rs::caller".to_owned(),
                "src/lib.rs::make".to_owned(),
            ),
            (
                "src/lib.rs::caller".to_owned(),
                "src/lib.rs::prepare".to_owned(),
            ),
            (
                "src/lib.rs::caller".to_owned(),
                "src/lib.rs::push".to_owned()
            ),
        ],
        "a bare receiver must not add a same-file caller; self and typed \
         bindings still bind: {calls:?}"
    );
}

/// Same-file Calls edges for one file, as `(caller, callee)` short names.
fn same_file_calls(path: &str, language: &str, source: &str) -> Vec<(String, String)> {
    let artifacts = index_source(path, language, source);
    let name = |occurrence: &SymbolOccurrenceId| {
        artifacts
            .symbols
            .iter()
            .find(|symbol| &symbol.occurrence == occurrence)
            .and_then(|symbol| symbol.qualified_name.rsplit("::").next())
            .unwrap_or("<missing>")
            .to_owned()
    };
    let mut calls = artifacts
        .edges
        .iter()
        .filter(|edge| edge.kind == RelationEdgeKindV1::Calls)
        .map(|edge| (name(&edge.from_occurrence), name(&edge.to_occurrence)))
        .collect::<Vec<_>>();
    calls.sort();
    calls
}

/// A parameter, local or import that binds a bare name hides the
/// file-level function of that name, so the call stays unresolved.
#[test]
fn go_bare_call_hidden_by_a_local_binding_does_not_bind_the_file_function() {
    let source = concat!(
        "package p\n",
        "\n",
        "func double(n int) int { return n * 2 }\n",
        "\n",
        "func byParam(double func(int) int) int { return double(1) }\n",
        "\n",
        "func byLocal() int {\n",
        "\tdouble := func(n int) int { return n }\n",
        "\treturn double(2)\n",
        "}\n",
        "\n",
        "func byVar() int {\n",
        "\tvar double = func(n int) int { return n }\n",
        "\treturn double(3)\n",
        "}\n",
        "\n",
        "func byRange(fs []func(int) int) {\n",
        "\tfor _, double := range fs {\n",
        "\t\tdouble(4)\n",
        "\t}\n",
        "}\n",
        "\n",
        "func byClosureParam() {\n",
        "\tapply(func(double func(int) int) { double(5) })\n",
        "}\n",
        "\n",
        "type T struct{}\n",
        "\n",
        "func (t T) byMethodParam(double func(int) int) int { return double(6) }\n",
        "\n",
        "func (t T) direct() int { return double(7) }\n",
        "\n",
        "func apply(f func(func(int) int)) {}\n",
        "\n",
        "func plain(other func(int) int) int { return double(other(8)) }\n",
    );
    assert_eq!(
        same_file_calls("p/p.go", "go", source),
        vec![
            ("byClosureParam".to_owned(), "apply".to_owned()),
            ("direct".to_owned(), "double".to_owned()),
            ("plain".to_owned(), "double".to_owned()),
        ],
    );
}

#[test]
fn python_bare_call_hidden_by_a_local_binding_does_not_bind_the_file_function() {
    let source = concat!(
        "def price(x):\n",
        "    return x\n",
        "\n",
        "def by_parameter(price):\n",
        "    return price(1)\n",
        "\n",
        "def by_local_import():\n",
        "    from other import price\n",
        "    return price(2)\n",
        "\n",
        "def by_aliased_import():\n",
        "    from other import cost as price\n",
        "    return price(3)\n",
        "\n",
        "def by_assignment():\n",
        "    price = other.make()\n",
        "    return price(4)\n",
        "\n",
        "def by_loop(fs):\n",
        "    for price in fs:\n",
        "        price(5)\n",
        "\n",
        "def by_lambda():\n",
        "    return lambda price: price(6)\n",
        "\n",
        "class Shop:\n",
        "    def by_method_parameter(self, price):\n",
        "        return price(7)\n",
        "\n",
        "    def direct(self):\n",
        "        return price(8)\n",
        "\n",
        "def plain(other):\n",
        "    return price(other(9))\n",
        "\n",
        "def import_of_another_name():\n",
        "    from other import cost\n",
        "    return price(cost(10))\n",
    );
    assert_eq!(
        same_file_calls("p.py", "python", source),
        vec![
            ("direct".to_owned(), "price".to_owned()),
            ("import_of_another_name".to_owned(), "price".to_owned()),
            ("plain".to_owned(), "price".to_owned()),
        ],
    );
}

#[test]
fn dotted_chain_references_keep_distinct_method_token_spans() {
    let source = "fn nested(builder: &WalkBuilder) { builder.repeat().repeat(); }\n";
    let artifacts = index_rust("src/lib.rs", source);
    let receiver_sites = artifacts
        .unresolved_references
        .iter()
        .filter(|reference| reference.reference_name.contains('.'))
        .map(|reference| reference.evidence_span)
        .collect::<BTreeSet<_>>();
    assert_eq!(
        receiver_sites.len(),
        2,
        "inner and outer calls are distinct sites"
    );
    for span in receiver_sites {
        assert_eq!(
            &source[span.start_byte as usize..span.end_byte as usize],
            "repeat"
        );
    }
}

#[test]
fn a_local_constructor_call_does_not_hide_an_imported_one() {
    let source = "import { Imported } from './other';\nclass Local {}\nfunction make() { new Imported(); new Local(); }\n";
    let artifacts = index_source("use.ts", "typescript", source);
    let sites = artifacts
        .unresolved_references
        .iter()
        .map(|reference| {
            let span = reference.evidence_span;
            &source[span.start_byte as usize..span.end_byte as usize]
        })
        .collect::<Vec<_>>();
    assert_eq!(sites, ["Imported"]);
}

#[test]
fn rust_receiver_member_identity_survives_trivia() {
    for source in [
        "fn caller(args: &Args) { args.walk_builder()?.\n build(); }\n",
        "fn caller(args: &Args) { args.walk_builder()?. /* comment */ build(); }\n",
        "fn caller(args: &Args) { args.walk_builder()?. /* decoy.unused */ build::<u8>(); }\n",
    ] {
        let artifacts = index_rust("src/lib.rs", source);
        let member = artifacts
            .unresolved_references
            .iter()
            .find(|reference| reference.reference_name.ends_with(".build"))
            .expect("parser-observed member identity");
        assert_eq!(
            &source
                [member.evidence_span.start_byte as usize..member.evidence_span.end_byte as usize],
            "build"
        );
    }
}

#[test]
fn trait_bound_method_call_binds_the_trait_callee() {
    let source = concat!(
        "pub trait Processor {\n",
        "    fn process(&self, input: u32) -> u32;\n",
        "    fn via_self(&self, input: u32) -> u32 { self.process(input) }\n",
        "}\n",
        "pub trait Other { fn process(&self, input: u32) -> u32; }\n",
        "pub struct Doubler;\n",
        "impl Doubler { fn kick(&self, input: u32) -> u32 { self.process(input) } }\n",
        "impl Processor for Doubler { fn process(&self, input: u32) -> u32 { input * 2 } }\n",
        "pub fn via_dyn(processor: &dyn Processor, input: u32) -> u32 { processor.process(input) }\n",
        "pub fn via_impl(processor: impl Processor + 'static, input: u32) -> u32 { processor.process(input) }\n",
        "pub fn via_bound<T: Processor>(processor: &T, input: u32) -> u32 { processor.process(input) }\n",
        "pub fn via_where<T>(processor: &T, input: u32) -> u32 where T: Processor { processor.process(input) }\n",
        "pub fn ambiguous<T: Processor + Other>(processor: &T, input: u32) -> u32 { processor.process(input) }\n",
    );
    let artifacts = index_rust("src/lib.rs", source);
    let qualified = |occurrence: &SymbolOccurrenceId| {
        artifacts
            .symbols
            .iter()
            .find(|symbol| &symbol.occurrence == occurrence)
            .map_or("<missing>", |symbol| symbol.qualified_name.as_str())
    };
    let mut calls = artifacts
        .edges
        .iter()
        .filter(|edge| edge.kind == RelationEdgeKindV1::Calls)
        .map(|edge| {
            (
                qualified(&edge.from_occurrence).to_owned(),
                qualified(&edge.to_occurrence).to_owned(),
            )
        })
        .collect::<Vec<_>>();
    calls.sort();

    let trait_method = "src/lib.rs::Processor::process";
    let impl_method = "src/lib.rs::<Doubler as Processor>::process";
    assert_eq!(
        calls,
        vec![
            (
                "src/lib.rs::Doubler::kick".to_owned(),
                impl_method.to_owned()
            ),
            (
                "src/lib.rs::Processor::via_self".to_owned(),
                trait_method.to_owned()
            ),
            ("src/lib.rs::via_bound".to_owned(), trait_method.to_owned()),
            ("src/lib.rs::via_dyn".to_owned(), trait_method.to_owned()),
            ("src/lib.rs::via_impl".to_owned(), trait_method.to_owned()),
            ("src/lib.rs::via_where".to_owned(), trait_method.to_owned()),
        ],
        "a unique trait bound is the callee; two bounds and a bare method name are not: {calls:?}"
    );
}

#[test]
fn self_call_inside_an_inline_module_binds_the_module_scoped_method() {
    let source = concat!(
        "mod inner {\n",
        "    pub struct Rows;\n",
        "    trait Wide { fn wide(&self) -> usize; }\n",
        "    impl Wide for Rows {\n",
        "        fn wide(&self) -> usize { 1 }\n",
        "    }\n",
        "    impl Rows {\n",
        "        fn len(&self) -> usize { 0 }\n",
        "        fn measure(&self) -> usize { self.len() + self.wide() }\n",
        "    }\n",
        "}\n",
    );
    let artifacts = index_rust("src/lib.rs", source);
    let qualified = |occurrence: &SymbolOccurrenceId| {
        artifacts
            .symbols
            .iter()
            .find(|symbol| &symbol.occurrence == occurrence)
            .map_or("<missing>", |symbol| symbol.qualified_name.as_str())
    };
    let mut calls = artifacts
        .edges
        .iter()
        .filter(|edge| edge.kind == RelationEdgeKindV1::Calls)
        .map(|edge| {
            (
                qualified(&edge.from_occurrence).to_owned(),
                qualified(&edge.to_occurrence).to_owned(),
            )
        })
        .collect::<Vec<_>>();
    calls.sort();

    assert_eq!(
        calls,
        vec![
            (
                "src/lib.rs::inner::Rows::measure".to_owned(),
                "src/lib.rs::inner::<Rows as Wide>::wide".to_owned(),
            ),
            (
                "src/lib.rs::inner::Rows::measure".to_owned(),
                "src/lib.rs::inner::Rows::len".to_owned(),
            ),
        ],
        "`self` must name the module-scoped receiver type so same-file \
         resolution still binds: {calls:?}"
    );
    let retained_calls = artifacts
        .unresolved_references
        .iter()
        .filter(|reference| reference.kind == RelationEdgeKindV1::Calls)
        .collect::<Vec<_>>();
    assert!(
        retained_calls.is_empty(),
        "a same-file self call must not be retained as cross-file: \
         {retained_calls:?}"
    );
}

#[test]
fn type_path_call_binds_unique_trait_impl_method() {
    let source = concat!(
        "struct WalkEventIter;\n",
        "struct WalkDir;\n",
        "impl From<WalkDir> for WalkEventIter {\n",
        "    fn from(it: WalkDir) -> WalkEventIter { WalkEventIter }\n",
        "}\n",
        "fn build(wd: WalkDir) {\n",
        "    let _ = WalkEventIter::from(wd);\n",
        "}\n",
    );
    let artifacts = index_rust("src/walk.rs", source);
    let from_method = artifacts
        .symbols
        .iter()
        .find(|symbol| {
            symbol.qualified_name == "src/walk.rs::<WalkEventIter as From<WalkDir>>::from"
        })
        .expect("UFCS From::from method");
    let build = artifacts
        .symbols
        .iter()
        .find(|symbol| symbol.qualified_name == "src/walk.rs::build")
        .expect("build function");
    assert!(
        artifacts.edges.iter().any(|edge| {
            edge.from_occurrence == build.occurrence
                && edge.to_occurrence == from_method.occurrence
                && edge.kind == RelationEdgeKindV1::Calls
                && edge.authority == EdgeAuthorityV1::SyntaxExact
        }),
        "WalkEventIter::from must bind to <WalkEventIter as From<WalkDir>>::from"
    );
    assert!(
        !artifacts
            .unresolved_references
            .iter()
            .any(|reference| { reference.reference_name == "WalkEventIter::from" }),
        "type-path call must resolve same-file rather than remain for sealing"
    );
}

#[test]
fn type_path_alias_does_not_steal_inherent_method() {
    let source = concat!(
        "struct Builder;\n",
        "trait First { fn build(&self); }\n",
        "impl Builder {\n",
        "    fn build(&self) {}\n",
        "}\n",
        "impl First for Builder {\n",
        "    fn build(&self) {}\n",
        "}\n",
        "fn assemble() {\n",
        "    Builder::build(&Builder);\n",
        "}\n",
    );
    let artifacts = index_rust("src/lib.rs", source);
    let inherent = artifacts
        .symbols
        .iter()
        .find(|symbol| symbol.qualified_name == "src/lib.rs::Builder::build")
        .expect("inherent Builder::build");
    let trait_impl = artifacts
        .symbols
        .iter()
        .find(|symbol| symbol.qualified_name == "src/lib.rs::<Builder as First>::build")
        .expect("trait-impl build");
    let assemble = artifacts
        .symbols
        .iter()
        .find(|symbol| symbol.qualified_name == "src/lib.rs::assemble")
        .expect("assemble");
    assert!(
        artifacts.edges.iter().any(|edge| {
            edge.from_occurrence == assemble.occurrence
                && edge.to_occurrence == inherent.occurrence
                && edge.kind == RelationEdgeKindV1::Calls
        }),
        "Builder::build must keep the inherent method when both exist"
    );
    assert!(
        artifacts.edges.iter().all(|edge| {
            edge.from_occurrence != assemble.occurrence
                || edge.to_occurrence != trait_impl.occurrence
                || edge.kind != RelationEdgeKindV1::Calls
        }),
        "trait-impl alias must not steal the inherent type-path binding"
    );
}

#[test]
fn field_type_resolves_to_declaration_when_an_impl_has_the_same_name() {
    let source = concat!(
        "pub trait Processor { fn process(&self, value: i32) -> i32; }\n",
        "pub struct Doubler;\n",
        "impl Processor for Doubler {\n",
        "    fn process(&self, value: i32) -> i32 { value * 2 }\n",
        "}\n",
        "pub struct Holder { pub processor: Doubler }\n",
    );
    let artifacts = index_rust("src/lib.rs", source);
    let holder_field = artifacts
        .symbols
        .iter()
        .find(|symbol| symbol.simple_name == "processor")
        .expect("Holder::processor field");
    let doubler = artifacts
        .symbols
        .iter()
        .find(|symbol| symbol.simple_name == "Doubler" && symbol.kind == "struct")
        .expect("Doubler struct");
    assert!(
        artifacts
            .symbols
            .iter()
            .any(|symbol| symbol.simple_name == "Doubler" && symbol.kind == "impl"),
        "fixture must reproduce the same-name implementation candidate"
    );

    let type_edges = artifacts
        .edges
        .iter()
        .filter(|edge| {
            edge.from_occurrence == holder_field.occurrence
                && edge.kind == RelationEdgeKindV1::TypeOf
        })
        .collect::<Vec<_>>();
    assert_eq!(type_edges.len(), 1, "field type must resolve exactly once");
    assert_eq!(type_edges[0].to_occurrence, doubler.occurrence);
    assert_eq!(
        &source[type_edges[0].evidence_span.start_byte as usize
            ..type_edges[0].evidence_span.end_byte as usize],
        "Doubler"
    );
}

/// #1199: a qualified reference whose namespace is not defined in the file
/// must stay unresolved even when the file defines a symbol with the same
/// short name. Extraction runs for real here: the hand-built rows in the
/// sibling tests cannot show whether the extractor also emits a bare
/// `Result` duplicate that would bind the local type through `by_name`.
#[test]
fn a_foreign_namespace_never_binds_a_local_homonym_through_extraction() {
    let source = concat!(
        "use std::fmt;\n",
        "\n",
        "pub struct Result;\n",
        "\n",
        "pub fn render(f: &mut fmt::Formatter<'_>) -> fmt::Result {\n",
        "    write!(f, \"rendered\")\n",
        "}\n",
    );
    let file = index_rust("src/lib.rs", source);
    let local = file
        .symbols
        .iter()
        .find(|symbol| symbol.simple_name == "Result")
        .expect("the fixture defines a local Result");
    assert!(
        !file
            .edges
            .iter()
            .any(|edge| edge.to_occurrence == local.occurrence),
        "fmt::Result bound the file's own Result: {:?}",
        file.edges
    );
    let retained = &file.unresolved_references;
    assert!(
        !retained
            .iter()
            .any(|reference| reference.reference_name == "Result"),
        "a namespace miss must not be retained under its short name: {retained:?}"
    );
}
