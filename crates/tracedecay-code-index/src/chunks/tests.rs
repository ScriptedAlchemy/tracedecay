use std::collections::BTreeSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use tracedecay_code_extraction::{
    CallableArityV1, ExtractedCallableArityV1, ExtractedGoMethodSetRowV1,
    ExtractedTypeScriptTypeRowV1, GoMethodSetRowV1, TypeScriptReceiverV1, TypeScriptTypeRowV1,
};
use tracedecay_domain::test_fixtures::{id, repeated_sha256_text as digest};
use tracedecay_domain::{EdgeAuthorityV1, LanguageId, SnapshotFileDispositionV1, UnresolvedRef};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, detected_process_resident_memory_limit_v1,
};

use super::file_resolution::FileInputs;
use super::spans::line_offsets;
use super::*;
use crate::extract::{ParseOutcomeV1, TreeSitterExtractor};
use crate::languages::{LanguageRegistry, StaticLanguageRegistry};
use crate::production::{
    CodeIndexInterruptionV1, UninterruptibleCodeIndexControlV1, parse_for_indexing,
};

fn index_with(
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
    let memory = Arc::new(ProcessResidentMemoryV1::new(
        detected_process_resident_memory_limit_v1(),
    ));
    let extraction = parse_for_indexing(
        &TreeSitterExtractor::new(),
        &file,
        source,
        descriptor,
        &memory.begin_operation(),
        &UninterruptibleCodeIndexControlV1,
    )?;
    index_file(
        &id("repo.fixture"),
        &file,
        source,
        extraction,
        descriptor,
        control,
    )
}

fn index_source(path: &str, language: &str, source: &str) -> IndexedFileV1 {
    index_with(path, language, source, &UninterruptibleCodeIndexControlV1).expect("indexed file")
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
struct StopAfter(AtomicUsize);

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
        let result = index_with("src/long.rs", "rust", &source, &control);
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

/// The parser decides these rows, so a bad one is refused before anything can
/// search or show it.
#[test]
fn damaged_parser_rows_are_refused_by_the_rule_they_break() {
    let source = "use std::fmt::Debug;\nuse std::io::Write;\nfn run() { go(); }\n";
    let file = index_rust("src/lib.rs", source);
    assert_eq!(file.imports.len(), 2);
    assert_eq!(file.unresolved_references.len(), 1);
    assert_eq!(file.validate(source.len()), Ok(()));
    type Damage = fn(&mut IndexedFileV1);
    let cases: [(Damage, FileRefusalV1); 9] = [
        (|f| f.imports.reverse(), FileRefusalV1::ImportUnordered),
        (
            |f| f.imports[0].module_specifier.clear(),
            FileRefusalV1::ImportEmptyPathOrSpecifier,
        ),
        (
            |f| f.imports[0].span.end_byte = f.imports[0].span.start_byte,
            FileRefusalV1::ImportEmptySourceSpan,
        ),
        (
            |f| f.imports[0].local_name = Some(String::new()),
            FileRefusalV1::ImportEmptyBindingName,
        ),
        (
            |f| f.imports[0].local_name = None,
            FileRefusalV1::ImportNamespaceMismatch,
        ),
        (
            |f| f.imports[0].logical_path = "src/other.rs".to_owned(),
            FileRefusalV1::ImportForeignFile,
        ),
        (
            |f| f.imports[1].span.end_byte = u64::MAX,
            FileRefusalV1::ImportExceedsFileExtent,
        ),
        (
            |f| f.unresolved_references[0].reference_name.clear(),
            FileRefusalV1::UnresolvedReferenceEmptyName,
        ),
        (
            |f| f.unresolved_references[0].from_occurrence = id("symbol.unknown"),
            FileRefusalV1::UnresolvedReferenceMissingAnchor,
        ),
    ];
    for (damage, refusal) in cases {
        let mut damaged = file.clone();
        damage(&mut damaged);
        assert_eq!(
            damaged.validate(source.len()),
            Err(ChunkingFailureV1::Refused(refusal))
        );
    }
}

fn fixture_function_row(
    source: &str,
    node_id: &str,
    occurrence: &str,
    qualified_name: &str,
    identity_byte: char,
    span: SourceSpan,
) -> SymbolRow {
    let start = span.start_byte as usize;
    let end = span.end_byte as usize;
    SymbolRow {
        node_id: node_id.to_owned(),
        span,
        name: qualified_name
            .rsplit("::")
            .next()
            .unwrap_or(qualified_name)
            .to_owned(),
        qualified_name: qualified_name.to_owned(),
        kind: "function".to_owned(),
        visibility: "private".to_owned(),
        line_span: source[start..end].lines().count() as u32,
        start_line: source[..start].matches('\n').count() as u32,
        signature: None,
        is_async: false,
        parent: None,
        identity: id(&digest(identity_byte)),
        occurrence: SymbolOccurrenceId::new(occurrence).expect("valid fixture symbol occurrence"),
    }
}

#[test]
fn canonical_relation_edges_bind_node_ids_sort_and_record_abstentions() {
    let source = "\n".repeat(20) + "abcdefghij";
    let symbols = vec![
        fixture_function_row(
            &source,
            "node.alpha",
            "sym.zeta",
            "crate::alpha",
            'a',
            SourceSpan {
                start_byte: 20,
                end_byte: 30,
            },
        ),
        fixture_function_row(
            &source,
            "node.beta",
            "sym.alpha",
            "crate::beta",
            'b',
            SourceSpan {
                start_byte: 4,
                end_byte: 9,
            },
        ),
        fixture_function_row(
            &source,
            "node.gamma",
            "sym.middle",
            "crate::gamma",
            'c',
            SourceSpan {
                start_byte: 10,
                end_byte: 19,
            },
        ),
    ];
    let raw_edges = vec![
        Edge {
            source: "node.alpha".to_owned(),
            target: "node.beta".to_owned(),
            kind: EdgeKind::Calls,
            line: Some(20),
        },
        Edge {
            source: "node.beta".to_owned(),
            target: "node.gamma".to_owned(),
            kind: EdgeKind::Uses,
            line: Some(4),
        },
        Edge {
            source: "node.alpha".to_owned(),
            target: "node.missing".to_owned(),
            kind: EdgeKind::Calls,
            line: None,
        },
        Edge {
            source: "node.alpha".to_owned(),
            target: "node.beta".to_owned(),
            kind: EdgeKind::Receives,
            line: None,
        },
        Edge {
            source: "node.alpha".to_owned(),
            target: "node.beta".to_owned(),
            kind: EdgeKind::DerivesMacro,
            line: None,
        },
    ];

    let graph = resolve_file_references(
        "rust",
        &source,
        &line_offsets(&source).unwrap(),
        &symbols,
        FileInputs {
            edges: &raw_edges,
            ..Default::default()
        },
    )
    .unwrap();
    let edges = graph.edges;
    let abstentions = graph.edge_abstentions;

    assert_eq!(edges.len(), 3);
    assert_eq!(edges[0].from_occurrence.as_str(), "sym.alpha");
    assert_eq!(edges[0].to_occurrence.as_str(), "sym.middle");
    assert_eq!(edges[0].kind, RelationEdgeKindV1::Uses);
    assert_eq!(edges[0].authority, EdgeAuthorityV1::SyntaxExact);
    assert_eq!(
        edges[0].evidence_span,
        SourceSpan {
            start_byte: 4,
            end_byte: 9,
        }
    );
    assert_eq!(edges[1].from_occurrence.as_str(), "sym.zeta");
    assert_eq!(edges[1].to_occurrence.as_str(), "sym.alpha");
    assert_eq!(edges[1].kind, RelationEdgeKindV1::Calls);
    assert_eq!(edges[2].from_occurrence.as_str(), "sym.zeta");
    assert_eq!(edges[2].to_occurrence.as_str(), "sym.alpha");
    assert_eq!(edges[2].kind, RelationEdgeKindV1::Receives);

    assert_eq!(abstentions.len(), 2);
    let missing_endpoint = abstentions
        .iter()
        .find(|abstention| abstention.target_node_id == "node.missing")
        .expect("missing endpoint abstention");
    assert!(matches!(
        &missing_endpoint.reason,
        CodeIndexEdgeAbstentionReasonV1::MissingSymbolEndpoint
    ));
    assert_eq!(missing_endpoint.kind, EdgeKind::Calls);
    let unsupported_kind = abstentions
        .iter()
        .find(|abstention| abstention.kind == EdgeKind::DerivesMacro)
        .expect("unsupported kind abstention");
    assert!(matches!(
        &unsupported_kind.reason,
        CodeIndexEdgeAbstentionReasonV1::UnsupportedRelationKind
    ));
}

#[test]
fn duplicate_node_ids_abstain_before_kind_checks_and_drop_metadata() {
    let source = "type A struct{}";
    let span = SourceSpan {
        start_byte: 0,
        end_byte: source.len() as u64,
    };
    let symbols = [
        fixture_function_row(source, "dup", "sym.first", "first", 'a', span),
        fixture_function_row(source, "dup", "sym.second", "second", 'b', span),
        fixture_function_row(source, "unique", "sym.unique", "A", 'c', span),
    ];
    let edges = [
        Edge {
            source: "unique".into(),
            target: "dup".into(),
            kind: EdgeKind::DerivesMacro,
            line: None,
        },
        Edge {
            source: "dup".into(),
            target: "unique".into(),
            kind: EdgeKind::Calls,
            line: None,
        },
    ];
    let go_type = |node: &str| ExtractedGoMethodSetRowV1 {
        node_id: node.into(),
        row: GoMethodSetRowV1::NamedType,
    };
    let graph = resolve_file_references(
        "go",
        source,
        &[0],
        &symbols,
        FileInputs {
            edges: &edges,
            go_method_sets: &[
                go_type("unique"),
                go_type("dup"),
                go_type("missing"),
                go_type("unique"),
            ],
            callable_arities: &[ExtractedCallableArityV1 {
                node_id: "dup".into(),
                arity: CallableArityV1 {
                    parameters: 1,
                    variadic: false,
                },
            }],
            typescript_types: &[ExtractedTypeScriptTypeRowV1 {
                node_id: "dup".into(),
                row: TypeScriptTypeRowV1::InstanceMethod,
            }],
            ..Default::default()
        },
    )
    .unwrap();
    assert!(graph.edges.is_empty());
    assert_eq!(
        graph
            .edge_abstentions
            .iter()
            .map(|row| (
                row.source_node_id.as_str(),
                row.target_node_id.as_str(),
                row.kind,
                row.reason,
            ))
            .collect::<Vec<_>>(),
        [
            (
                "dup",
                "unique",
                EdgeKind::Calls,
                CodeIndexEdgeAbstentionReasonV1::MissingSymbolEndpoint
            ),
            (
                "unique",
                "dup",
                EdgeKind::DerivesMacro,
                CodeIndexEdgeAbstentionReasonV1::MissingSymbolEndpoint
            ),
        ]
    );
    assert!(graph.callable_arities.is_empty());
    assert!(graph.typescript_types.is_empty());
    let named = CodeIndexGoMethodSetRowV1 {
        occurrence: symbols[2].occurrence.clone(),
        span,
        row: GoMethodSetRowV1::NamedType,
    };
    assert_eq!(graph.go_method_sets, [named.clone(), named]);
}

#[test]
fn last_arity_selects_the_java_overload_before_merging_syntax_edges() {
    let source = "work(1)";
    let span = SourceSpan {
        start_byte: 0,
        end_byte: source.len() as u64,
    };
    let symbols = [
        fixture_function_row(source, "caller", "sym.caller", "run", 'a', span),
        fixture_function_row(source, "varargs", "sym.varargs", "work", 'b', span),
        fixture_function_row(source, "fixed", "sym.fixed", "work", 'c', span),
    ];
    let arity = |node: &str, parameters, variadic| ExtractedCallableArityV1 {
        node_id: node.into(),
        arity: CallableArityV1 {
            parameters,
            variadic,
        },
    };
    let graph = resolve_file_references(
        "java",
        source,
        &[0],
        &symbols,
        FileInputs {
            callable_arities: &[
                arity("varargs", 3, false),
                arity("varargs", 2, true),
                arity("fixed", 2, false),
            ],
            unresolved: &[UnresolvedRef {
                from_node_id: "caller".into(),
                reference_name: "work".into(),
                reference_kind: EdgeKind::Calls,
                line: 0,
                column: 0,
                file_path: "Worker.java".into(),
                unmodeled_import: None,
                argument_count: Some(1),
            }],
            edges: &[Edge {
                source: "fixed".into(),
                target: "caller".into(),
                kind: EdgeKind::Uses,
                line: None,
            }],
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        graph
            .callable_arities
            .iter()
            .map(|row| (
                row.occurrence.as_str(),
                row.arity.parameters,
                row.arity.variadic,
            ))
            .collect::<Vec<_>>(),
        [("sym.fixed", 2, false), ("sym.varargs", 2, true)]
    );
    assert!(graph.unresolved_references.is_empty());
    assert_eq!(
        graph
            .edges
            .iter()
            .map(|edge| (
                edge.from_occurrence.as_str(),
                edge.to_occurrence.as_str(),
                edge.kind,
            ))
            .collect::<Vec<_>>(),
        [
            ("sym.caller", "sym.varargs", RelationEdgeKindV1::Calls),
            ("sym.fixed", "sym.caller", RelationEdgeKindV1::Uses),
        ]
    );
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

fn named_receiver(node: &str, span: SourceSpan) -> ExtractedTypeScriptTypeRowV1 {
    ExtractedTypeScriptTypeRowV1 {
        node_id: node.into(),
        row: TypeScriptTypeRowV1::ReceiverCall {
            span,
            receiver: TypeScriptReceiverV1::Named {
                name: "Worker".into(),
                constructor: false,
            },
        },
    }
}

#[test]
fn only_unresolved_calls_keep_receivers_in_type_order() {
    let source = "work()";
    let span = SourceSpan {
        start_byte: 0,
        end_byte: 4,
    };
    let bound = fixture_function_row(source, "bound", "sym.bound", "work", 'a', span);
    let open = fixture_function_row(source, "open", "sym.open", "other", 'b', span);
    let reference = |node: &str, name: &str, kind| UnresolvedRef {
        from_node_id: node.into(),
        reference_name: name.into(),
        reference_kind: kind,
        line: 0,
        column: 0,
        file_path: "src/main.ts".into(),
        unmodeled_import: None,
        argument_count: None,
    };
    let references = [
        reference("open", "Worker::work", EdgeKind::Calls),
        reference("bound", "work", EdgeKind::Calls),
        reference("bound", "Worker::work", EdgeKind::Uses),
    ];
    let matching = named_receiver("open", span);
    let types = [
        matching.clone(),
        named_receiver("bound", span),
        ExtractedTypeScriptTypeRowV1 {
            node_id: "bound".into(),
            row: TypeScriptTypeRowV1::InstanceMethod,
        },
        named_receiver("absent", span),
        named_receiver(
            "open",
            SourceSpan {
                start_byte: 1,
                ..span
            },
        ),
        matching.clone(),
    ];
    let symbols = [bound, open];
    let graph = resolve_file_references(
        "typescript",
        source,
        &[0],
        &symbols,
        FileInputs {
            unresolved: &references,
            typescript_types: &types,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(graph.edges.len(), 1);
    assert_eq!(
        graph
            .unresolved_references
            .iter()
            .map(|r| (r.from_occurrence.as_str(), r.kind))
            .collect::<Vec<_>>(),
        [
            ("sym.open", RelationEdgeKindV1::Calls),
            ("sym.bound", RelationEdgeKindV1::Uses)
        ]
    );
    assert_eq!(
        graph.typescript_types,
        [
            CodeIndexTypeScriptTypeRowV1 {
                occurrence: symbols[0].occurrence.clone(),
                row: TypeScriptTypeRowV1::InstanceMethod,
            },
            CodeIndexTypeScriptTypeRowV1 {
                occurrence: symbols[1].occurrence.clone(),
                row: matching.row,
            },
        ]
    );
}

#[test]
fn only_an_in_scope_module_export_prevents_a_local_call_binding() {
    let source = "work()";
    let site = SourceSpan {
        start_byte: 0,
        end_byte: 4,
    };
    let reference = UnresolvedRef {
        from_node_id: "caller".into(),
        reference_name: "work".into(),
        reference_kind: EdgeKind::Calls,
        line: 0,
        column: 0,
        file_path: "src/main.ts".into(),
        unmodeled_import: None,
        argument_count: None,
    };
    let receiver = ExtractedTypeScriptTypeRowV1 {
        node_id: "binding".into(),
        row: TypeScriptTypeRowV1::ReceiverCall {
            span: site,
            receiver: TypeScriptReceiverV1::ModuleExport {
                module_specifier: "./worker".into(),
                imported_name: "work".into(),
            },
        },
    };
    let resolve = |binding_span| {
        let symbols = [
            fixture_function_row(source, "caller", "sym.run", "run", 'a', site),
            fixture_function_row(source, "binding", "sym.run", "run", 'a', binding_span),
            fixture_function_row(source, "local", "sym.work", "work", 'b', site),
        ];
        resolve_file_references(
            "typescript",
            source,
            &[0],
            &symbols,
            FileInputs {
                unresolved: std::slice::from_ref(&reference),
                typescript_types: std::slice::from_ref(&receiver),
                ..Default::default()
            },
        )
        .unwrap()
    };
    let outside = resolve(SourceSpan {
        start_byte: 1,
        ..site
    });
    assert_eq!(outside.edges.len(), 1);
    assert_eq!(outside.edges[0].to_occurrence.as_str(), "sym.work");
    assert!(outside.unresolved_references.is_empty());
    assert!(outside.typescript_types.is_empty());

    let scoped = resolve(site);
    assert!(scoped.edges.is_empty());
    assert_eq!(scoped.unresolved_references.len(), 1);
    assert_eq!(scoped.unresolved_references[0].evidence_span, site);
    assert_eq!(scoped.typescript_types.len(), 1);
    assert_eq!(scoped.typescript_types[0].row, receiver.row);
}

#[test]
fn reversed_receiver_span_rejects_the_file_graph() {
    let source = "work()";
    let span = SourceSpan {
        start_byte: 0,
        end_byte: 4,
    };
    let caller = fixture_function_row(source, "node", "sym.work", "work", 'a', span);
    let rows = [
        named_receiver("node", span),
        named_receiver(
            "node",
            SourceSpan {
                start_byte: 4,
                end_byte: 0,
            },
        ),
    ];
    assert!(matches!(
        resolve_file_references(
            "typescript",
            source,
            &[0],
            &[caller],
            FileInputs {
                typescript_types: &rows,
                ..Default::default()
            },
        ),
        Err(ChunkingFailureV1::Contract(_))
    ));
}

#[test]
fn dotted_duplicate_covers_only_an_exact_site_even_without_a_recursive_edge() {
    let source = "fn work() { item.work(); }";
    let enclosing = SourceSpan {
        start_byte: 0,
        end_byte: source.len() as u64,
    };
    let caller = fixture_function_row(source, "node.work", "sym.work", "work", 'a', enclosing);
    let reference = |name: &str, column| UnresolvedRef {
        from_node_id: caller.node_id.clone(),
        reference_name: name.to_owned(),
        reference_kind: EdgeKind::Calls,
        line: 0,
        column,
        file_path: "src/lib.rs".to_owned(),
        unmodeled_import: None,
        argument_count: None,
    };
    let exact = source.rfind("work").unwrap() as u32;
    let references = [
        reference("item.work", exact),
        reference("work", exact),
        reference("item.work", 0),
        reference("work", 0),
    ];

    let graph = resolve_file_references(
        "rust",
        source,
        &[0],
        &[caller],
        FileInputs {
            unresolved: &references,
            ..Default::default()
        },
    )
    .unwrap();
    let edges = graph.edges;
    let retained = graph.unresolved_references;

    assert!(edges.is_empty());
    assert_eq!(retained.len(), 1);
    assert_eq!(retained[0].reference_name, "item.work");
    assert_eq!(retained[0].evidence_span, enclosing);
}

#[test]
fn qualified_reference_siblings_keep_their_exact_token_spans() {
    let source = "pub fn caller() { crate::target(); }\n";
    let caller = fixture_function_row(
        source,
        "node.caller",
        "sym.caller",
        "caller",
        'a',
        SourceSpan {
            start_byte: 0,
            end_byte: source.len() as u64,
        },
    );
    let site = source.find("crate::target").unwrap() as u32;
    let references = [
        UnresolvedRef {
            from_node_id: caller.node_id.clone(),
            reference_name: "crate::target".to_owned(),
            reference_kind: EdgeKind::Calls,
            line: 0,
            column: site,
            file_path: "src/lib.rs".to_owned(),
            unmodeled_import: None,
            argument_count: None,
        },
        UnresolvedRef {
            from_node_id: caller.node_id.clone(),
            reference_name: "target".to_owned(),
            reference_kind: EdgeKind::Calls,
            line: 0,
            column: site,
            file_path: "src/lib.rs".to_owned(),
            unmodeled_import: None,
            argument_count: None,
        },
    ];

    let graph = resolve_file_references(
        "rust",
        source,
        &line_offsets(source).unwrap(),
        &[caller],
        FileInputs {
            unresolved: &references,
            ..Default::default()
        },
    )
    .unwrap();
    let resolved = graph.edges;
    let retained = graph.unresolved_references;

    assert!(resolved.is_empty());
    assert_eq!(retained.len(), 2);
    assert_eq!(
        retained
            .iter()
            .map(|reference| {
                &source[reference.evidence_span.start_byte as usize
                    ..reference.evidence_span.end_byte as usize]
            })
            .collect::<Vec<_>>(),
        ["crate::target", "target"]
    );
}

#[test]
fn implements_reference_rejects_leaf_symbol_target_but_keeps_trait_target() {
    let source = "pub struct Implementor;\npub enum Token { Default }\npub trait Default {}\nimpl Default for Implementor {}\n";
    let implementor = fixture_function_row(
        source,
        "node.implementor",
        "sym.implementor",
        "Implementor",
        'c',
        SourceSpan {
            start_byte: 0,
            end_byte: 23,
        },
    );
    let mut enum_variant = fixture_function_row(
        source,
        "node.variant.default",
        "sym.variant.default",
        "Token::Default",
        'd',
        SourceSpan {
            start_byte: 42,
            end_byte: 49,
        },
    );
    enum_variant.kind = "enum_variant".to_owned();
    let mut trait_target = fixture_function_row(
        source,
        "node.trait.default",
        "sym.trait.default",
        "Default",
        'e',
        SourceSpan {
            start_byte: 62,
            end_byte: 69,
        },
    );
    trait_target.kind = "trait".to_owned();
    let reference = UnresolvedRef {
        from_node_id: "node.implementor".to_owned(),
        reference_name: "Default".to_owned(),
        reference_kind: EdgeKind::Implements,
        line: 3,
        column: 5,
        file_path: "src/lib.rs".to_owned(),
        unmodeled_import: None,
        argument_count: None,
    };
    let trait_occurrence = trait_target.occurrence.clone();

    let graph = resolve_file_references(
        "rust",
        source,
        &line_offsets(source).unwrap(),
        &[implementor, enum_variant, trait_target],
        FileInputs {
            unresolved: &[reference],
            ..Default::default()
        },
    )
    .unwrap();
    let resolved = graph.edges;
    let retained = graph.unresolved_references;
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0].kind, RelationEdgeKindV1::Implements);
    assert_eq!(resolved[0].to_occurrence, trait_occurrence);
    assert!(
        retained.is_empty(),
        "a same-file-resolved reference must not also be retained: {retained:?}"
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

#[test]
fn qualified_reference_selects_its_namespace_and_bare_name_stays_ambiguous() {
    let source = "namespace left { interface Base {} }\nnamespace right { interface Base {} }\ninterface Child extends right::Base {}\n";
    let mut left = fixture_function_row(
        source,
        "node.left.base",
        "sym.left.base",
        "src/settings.ts::left::Base",
        'a',
        SourceSpan {
            start_byte: 27,
            end_byte: 31,
        },
    );
    left.kind = "interface".to_owned();
    let mut right = fixture_function_row(
        source,
        "node.right.base",
        "sym.right.base",
        "src/settings.ts::right::Base",
        'b',
        SourceSpan {
            start_byte: 65,
            end_byte: 69,
        },
    );
    right.kind = "interface".to_owned();
    let mut child = fixture_function_row(
        source,
        "node.child",
        "sym.child",
        "src/settings.ts::Child",
        'c',
        SourceSpan {
            start_byte: 75,
            end_byte: 113,
        },
    );
    child.kind = "interface".to_owned();
    let reference = UnresolvedRef {
        from_node_id: "node.child".to_owned(),
        reference_name: "right::Base".to_owned(),
        reference_kind: EdgeKind::Extends,
        line: 2,
        column: 24,
        file_path: "src/settings.ts".to_owned(),
        unmodeled_import: None,
        argument_count: None,
    };

    let right_occurrence = right.occurrence.clone();
    let symbols = [child, left, right];
    let graph = resolve_file_references(
        "rust",
        source,
        &line_offsets(source).unwrap(),
        &symbols,
        FileInputs {
            unresolved: std::slice::from_ref(&reference),
            ..Default::default()
        },
    )
    .unwrap();
    let resolved = graph.edges;
    let retained = graph.unresolved_references;
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0].to_occurrence, right_occurrence);
    assert!(retained.is_empty());

    let missing_namespace = UnresolvedRef {
        reference_name: "other::Base".to_owned(),
        ..reference.clone()
    };
    let graph = resolve_file_references(
        "rust",
        source,
        &line_offsets(source).unwrap(),
        &symbols[..2],
        FileInputs {
            unresolved: &[missing_namespace],
            ..Default::default()
        },
    )
    .unwrap();
    let resolved = graph.edges;
    assert!(
        resolved.is_empty(),
        "an explicit missing namespace must not bind a unique local short name"
    );

    let ambiguous = UnresolvedRef {
        reference_name: "Base".to_owned(),
        ..reference
    };
    let graph = resolve_file_references(
        "rust",
        source,
        &line_offsets(source).unwrap(),
        &symbols,
        FileInputs {
            unresolved: &[ambiguous],
            ..Default::default()
        },
    )
    .unwrap();
    let resolved = graph.edges;
    let retained = graph.unresolved_references;
    assert!(resolved.is_empty());
    assert_eq!(
        retained
            .iter()
            .map(|reference| reference.reference_name.as_str())
            .collect::<Vec<_>>(),
        ["Base"],
        "an ambiguous bare name stays a retained reference, not a silent drop"
    );
}
