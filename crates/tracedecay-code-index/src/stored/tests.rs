use std::sync::atomic::{AtomicUsize, Ordering};

use tracedecay_domain::test_fixtures::{id, repeated_sha256_text as digest};
use tracedecay_domain::{CodeSnapshotFileV1, SnapshotFileDispositionV1};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, detected_process_resident_memory_limit_v1,
};

use super::*;
use crate::chunks::index_file;
use crate::extract::{ExtractedCodeFileV1, TreeSitterExtractor};
use crate::intake::content_digest;
use crate::languages::{LanguageRegistry, StaticLanguageRegistry};
use crate::production::{
    CodeIndexInterruptionV1, UninterruptibleCodeIndexControlV1, parse_for_indexing,
};

/// Index `source` as a Rust file after `change` has edited its parser rows.
fn index_rust(
    path: &str,
    source: &str,
    change: impl FnOnce(&mut ExtractedCodeFileV1),
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<IndexedFileV1, CodeIndexProductionErrorV1> {
    let registry = StaticLanguageRegistry::try_new().unwrap();
    let descriptor = registry.descriptor(&id::<LanguageId>("rust")).unwrap();
    let file = CodeSnapshotFileV1 {
        file_occurrence_id: id(&format!("file.{}", path.replace('/', "."))),
        logical_path: path.to_owned(),
        language: Some(descriptor.language.clone()),
        content_digest: content_digest(source.as_bytes()),
        disposition: SnapshotFileDispositionV1::Present,
    };
    let memory = Arc::new(ProcessResidentMemoryV1::new(
        detected_process_resident_memory_limit_v1(),
    ));
    let mut extraction = parse_for_indexing(
        &TreeSitterExtractor::new(),
        &file,
        source,
        descriptor,
        &memory.begin_operation(),
        &UninterruptibleCodeIndexControlV1,
    )?;
    change(&mut extraction);
    let repository = id("repo.fixture");
    index_file(&repository, &file, source, extraction, descriptor, control)
}

fn span(start_byte: u64, end_byte: u64) -> SourceSpan {
    SourceSpan {
        start_byte,
        end_byte,
    }
}

fn go_name(package: &str, name: &str) -> GoTypeTokenV1 {
    GoTypeTokenV1::Qualified {
        package: package.into(),
        name: name.into(),
    }
}

/// Two symbols and a row of every kind. No column repeats its neighbor's value.
fn every_row() -> IndexedFileV1 {
    let [get, item] = ["sym.a", "sym.b"].map(id::<SymbolOccurrenceId>);
    let symbol = |at: &SymbolOccurrenceId, names: [&str; 4], signature: Option<&str>| {
        LineageSymbolRecordV1 {
            occurrence: at.clone(),
            identity: id(&digest(if signature.is_some() { 'a' } else { 'b' })),
            qualified_name: names[0].into(),
            simple_name: names[1].into(),
            kind: names[2].into(),
            visibility: names[3].into(),
            line_span: if signature.is_some() { 3 } else { 1 },
            start_line: if signature.is_some() { 4 } else { 9 },
            signature: signature.map(Into::into),
            is_async: signature.is_some(),
            span: if signature.is_some() {
                span(10, 20)
            } else {
                span(30, 40)
            },
        }
    };
    let edge = |from: &SymbolOccurrenceId, to: &SymbolOccurrenceId, kind, authority, at| {
        CanonicalRelationEdgeV1 {
            from_occurrence: from.clone(),
            to_occurrence: to.clone(),
            kind,
            authority,
            evidence_span: at,
        }
    };
    let abstention = |source: &str, target: &str, kind, reason| CodeIndexEdgeAbstentionV1 {
        source_node_id: source.into(),
        target_node_id: target.into(),
        kind,
        reason,
    };
    let import = CodeIndexImportEvidenceV1 {
        logical_path: "src/a.go".into(),
        module_specifier: "./x".into(),
        imported_name: Some("A".into()),
        local_name: Some("B".into()),
        is_public: true,
        reexport_scope: None,
        is_glob: false,
        namespace: ImportNamespaceV1::Value,
        module_kind: ImportModuleKindV1::ProjectRelative,
        span: span(41, 42),
    };
    let method = |name: &str, params, results| GoMethodSignatureV1 {
        name: name.into(),
        params,
        results,
    };
    let go = |at: &SymbolOccurrenceId, span, row| CodeIndexGoMethodSetRowV1 {
        occurrence: at.clone(),
        span,
        row,
    };
    let typed = |at: &SymbolOccurrenceId, row| CodeIndexTypeScriptTypeRowV1 {
        occurrence: at.clone(),
        row,
    };
    let receiver = |span, receiver| TypeScriptTypeRowV1::ReceiverCall { span, receiver };
    IndexedFileV1 {
        logical_path: "src/a.go".into(),
        file_occurrence_id: id("file.a"),
        content_digest: id(&digest('d')),
        language: id("go"),
        parse_outcome: ParseOutcomeV1::Partial {
            reason: "2 errors".into(),
        },
        truncated: true,
        symbols: [
            symbol(
                &get,
                ["a::Get", "Get", "method", "public"],
                Some("func Get()"),
            ),
            symbol(&item, ["a::Item", "Item", "struct", "private"], None),
        ]
        .map(Arc::new)
        .into(),
        edges: vec![
            edge(
                &get,
                &item,
                RelationEdgeKindV1::Calls,
                EdgeAuthorityV1::SyntaxExact,
                span(11, 12),
            ),
            edge(
                &item,
                &get,
                RelationEdgeKindV1::Receives,
                EdgeAuthorityV1::NameResolved,
                span(31, 32),
            ),
        ],
        edge_abstentions: vec![
            abstention(
                "n1",
                "n2",
                EdgeKind::Calls,
                CodeIndexEdgeAbstentionReasonV1::MissingSymbolEndpoint,
            ),
            abstention(
                "n3",
                "n4",
                EdgeKind::DerivesMacro,
                CodeIndexEdgeAbstentionReasonV1::UnsupportedRelationKind,
            ),
        ],
        imports: vec![
            import.clone(),
            CodeIndexImportEvidenceV1 {
                module_specifier: "m".into(),
                imported_name: Some("*".into()),
                local_name: None,
                is_public: false,
                reexport_scope: Some(ImportReexportScopeV1::Module("a::b".into())),
                is_glob: true,
                namespace: ImportNamespaceV1::Type,
                module_kind: ImportModuleKindV1::BareModule,
                span: span(43, 44),
                ..import.clone()
            },
            CodeIndexImportEvidenceV1 {
                module_specifier: "s".into(),
                imported_name: None,
                local_name: None,
                is_public: false,
                namespace: ImportNamespaceV1::SideEffect,
                module_kind: ImportModuleKindV1::BareModule,
                span: span(45, 46),
                ..import
            },
        ],
        unresolved_references: vec![
            CodeIndexUnresolvedReferenceV1 {
                from_occurrence: get.clone(),
                reference_name: "go".into(),
                kind: RelationEdgeKindV1::Calls,
                evidence_span: span(13, 14),
                unmodeled_import: Some(UnmodeledImportShapeV1::InlineModuleGlob),
                argument_count: Some(3),
                ambiguous_local: false,
            },
            CodeIndexUnresolvedReferenceV1 {
                from_occurrence: item.clone(),
                reference_name: "Base".into(),
                kind: RelationEdgeKindV1::Extends,
                evidence_span: span(33, 34),
                unmodeled_import: None,
                argument_count: None,
                ambiguous_local: true,
            },
        ],
        callable_arities: vec![CodeIndexCallableArityV1 {
            occurrence: get.clone(),
            arity: CallableArityV1 {
                parameters: 2,
                variadic: true,
            },
        }],
        go_method_sets: vec![
            go(
                &get,
                span(10, 20),
                GoMethodSetRowV1::Receiver {
                    type_name: "Cache".into(),
                    method: method(
                        "Get",
                        vec![vec![
                            GoTypeTokenV1::Text("*".into()),
                            go_name("io", "Reader"),
                        ]],
                        vec![
                            vec![GoTypeTokenV1::Local("Item".into())],
                            vec![GoTypeTokenV1::Text("error".into())],
                        ],
                    ),
                    generic: true,
                },
            ),
            go(
                &get,
                span(10, 20),
                GoMethodSetRowV1::InterfaceMethod {
                    method: method("Close", Vec::new(), Vec::new()),
                },
            ),
            go(
                &item,
                span(30, 40),
                GoMethodSetRowV1::Embeds {
                    embedded: vec![go_name("io", "Closer")],
                },
            ),
            go(&item, span(30, 40), GoMethodSetRowV1::GenericInterface),
            go(&item, span(30, 40), GoMethodSetRowV1::EmptyInterface),
            go(&item, span(30, 40), GoMethodSetRowV1::NamedType),
            go(
                &item,
                span(30, 40),
                GoMethodSetRowV1::Promotes {
                    embedded: vec![GoTypeTokenV1::Local("Base".into())],
                },
            ),
            go(
                &item,
                span(30, 40),
                GoMethodSetRowV1::Field {
                    name: "size".into(),
                },
            ),
        ],
        typescript_types: vec![
            typed(&get, TypeScriptTypeRowV1::InstanceMethod),
            typed(
                &get,
                TypeScriptTypeRowV1::CallableReturn {
                    name: "Item".into(),
                    promise: true,
                },
            ),
            typed(
                &get,
                receiver(
                    span(13, 14),
                    TypeScriptReceiverV1::Named {
                        name: "Cache".into(),
                        constructor: true,
                    },
                ),
            ),
            typed(
                &item,
                receiver(
                    span(33, 34),
                    TypeScriptReceiverV1::AwaitedFactory {
                        name: "load".into(),
                    },
                ),
            ),
            typed(
                &item,
                receiver(
                    span(35, 36),
                    TypeScriptReceiverV1::ModuleExport {
                        module_specifier: "./m".into(),
                        imported_name: "run".into(),
                    },
                ),
            ),
        ],
        stored: Arc::default(),
    }
}

const TEXT: &str = concat!(
    "src/a.gofile.asha256:ddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    "dgo2 errorssym.asha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "aaaa::GetGetmethodpublicfunc Get()sym.bsha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "bbbbbbbbbbbbbbbbbbbbbbbbbba::ItemItemstructprivaten1n2n3n4./xABm*a::bsgoBaseGetCache",
    "*ioReaderItemerrorCloseioCloserBasesizeItemCacheload./mrun",
);

#[rustfmt::skip]
const WORDS: &[u64] = &[
    0, 8, 8, 6, 14, 71, 85, 2, 4, 87, 8, 1,
    2,
    95, 5, 100, 71, 171, 6, 177, 3, 180, 6, 186, 6, 192, 10, 3, 4, 1, 10, 20,
    202, 5, 207, 71, 278, 7, 285, 4, 289, 6, 295, 7, u64::MAX, 0, 1, 9, 0, 30, 40,
    2,
    0, 1, 1, 1, 11, 12,
    1, 0, 256, 2, 31, 32,
    2,
    302, 2, 304, 2, 8, 0,
    306, 2, 308, 2, 101, 1,
    3,
    310, 3, 313, 1, 314, 1, 315, 0, 0, 0, 1, 0, 1, 41, 42,
    315, 1, 316, 1, u64::MAX, 0, 317, 4, 5, 1, 0, 1, 0, 43, 44,
    321, 1, u64::MAX, 0, u64::MAX, 0, 322, 0, 0, 2, 0, 0, 0, 45, 46,
    2,
    0, 322, 2, 1, 13, 14, 2, 3, 0,
    1, 324, 4, 32, 33, 34, 0, u64::MAX, 1,
    1,
    0, 2, 1,
    8,
    0, 10, 20, 94, 1, 1, 328, 3, 331, 5, 336, 18, 0, 21,
    0, 10, 20, 95, 0, 0, 354, 5, 359, 0, 359, 0, 21, 21,
    1, 30, 40, 97, 0, 1, 359, 0, 359, 0, 359, 8, 21, 27,
    1, 30, 40, 93, 0, 0, 367, 0, 367, 0, 367, 0, 27, 27,
    1, 30, 40, 92, 0, 0, 367, 0, 367, 0, 367, 0, 27, 27,
    1, 30, 40, 91, 0, 0, 367, 0, 367, 0, 367, 0, 27, 27,
    1, 30, 40, 96, 0, 1, 367, 0, 367, 0, 367, 4, 27, 33,
    1, 30, 40, 90, 0, 0, 371, 4, 375, 0, 375, 0, 33, 33,
    33, 1, 0, 1, 3, 3, 9, 0, 0, 9, 2, 0, 13, 0, 0, 13, 1, 0, 18, 0, 0, 18, 3, 2, 8, 0, 0, 8, 2, 0, 4, 0, 0, 4,
    5,
    0, 109, 0, 375, 0, 375, 0, 0, 0,
    0, 110, 1, 375, 4, 379, 0, 0, 0,
    0, 111, 1, 379, 5, 384, 0, 13, 14,
    1, 112, 0, 384, 4, 388, 0, 33, 34,
    1, 113, 0, 388, 3, 391, 3, 35, 36,
];

/// file_bridge_tests.blood writes the same words from the same rows.
#[test]
fn every_column_is_read_where_blood_writes_it() {
    let read = |words: &[u64]| {
        let words = words.iter();
        Columns { text: TEXT, words }.file(Arc::default())
    };
    assert_eq!(read(WORDS), Some(every_row()));
    assert_eq!(read(&WORDS[..WORDS.len() - 1]), None);
    assert_eq!(read(&[WORDS, &[0]].concat()), None);
}

fn whole_file(path: &str, source: &str) -> IndexedFileV1 {
    index_rust(path, source, |_| {}, &UninterruptibleCodeIndexControlV1).unwrap()
}

/// Cancels at the check after this many.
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

#[test]
fn a_stopped_or_refused_file_reports_why() {
    let source = "use std::fmt::Debug;\nfn a() {}\n";
    for checks in [0, 1, 2] {
        let stopped = index_rust(
            "src/lib.rs",
            source,
            |_| {},
            &StopAfter(AtomicUsize::new(checks)),
        );
        assert!(matches!(
            stopped,
            Err(CodeIndexProductionErrorV1::Interrupted(
                CodeIndexInterruptionV1::Cancelled
            ))
        ));
    }
    let unnamed = |parsed: &mut ExtractedCodeFileV1| {
        parsed.artifact.imports[0].module_specifier.clear();
    };
    let refused = index_rust(
        "src/lib.rs",
        source,
        unnamed,
        &UninterruptibleCodeIndexControlV1,
    )
    .unwrap_err();
    assert!(
        refused
            .to_string()
            .contains("file evidence is not canonical: import_empty_path_or_specifier"),
        "{refused}"
    );
}

#[test]
fn a_generation_keeps_its_files_after_their_owner_releases_them() {
    let source = "use crate::util::c;\nuse std::io::Write;\nfn a() { b(); c(); }\nfn b() {}\n";
    let [file, util] = [("src/lib.rs", source), ("src/util.rs", "pub fn c() {}\n")]
        .map(|(path, source)| whole_file(path, source));
    assert!(file.stored.bytes() > source.len());
    let row = |name: &str| {
        let mut names = file.symbols.iter().map(|symbol| &symbol.simple_name);
        names.position(|symbol| symbol == name).unwrap()
    };
    let (a, b) = (row("a"), row("b"));
    let files = [Arc::new(file), Arc::new(util)];
    let rows = |rows: &[FileRow]| {
        let rows = rows.iter().map(|at| (at.file(), at.row()));
        rows.collect::<Vec<_>>()
    };
    let order = order_symbols(&files, 3).unwrap();
    let mut sorted = rows(&order);
    let place = |at| rows(&order).iter().position(|&row| row == at).unwrap();
    let [a, b, c] = [(0, a), (0, b), (1, 0)].map(place);
    sorted.sort_unstable();
    assert_eq!(sorted, [(0, 0), (0, 1), (1, 0)]);
    // A table of another length is not the order of these files.
    assert!(order_symbols(&files, 2).is_err());
    let mut decided = 0;
    let sealed = StoredGeneration::seal("generation.a", &files, &order, &mut |step| {
        decided += usize::from(matches!(step, SealStep::File));
        Ok(())
    })
    .unwrap();
    assert_eq!(decided, files.len());
    drop(files);
    assert!(sealed.bytes() > 0 && sealed.handle() != 0);
    let (edges, imports) = sealed
        .read(|tables| {
            let edges = tables.edges.iter();
            let edges = edges.map(|edge| (edge.ends(), edge.kind(), edge.authority(), edge.span()));
            (edges.collect::<Vec<_>>(), rows(tables.imports))
        })
        .unwrap();
    assert_eq!(imports, [(0, 0), (0, 1)]);
    let mut expected = [
        (
            [a, b],
            RelationEdgeKindV1::Calls,
            EdgeAuthorityV1::SyntaxExact,
            span(49, 50),
        ),
        (
            [a, c],
            RelationEdgeKindV1::Calls,
            EdgeAuthorityV1::NameResolved,
            span(54, 55),
        ),
    ];
    expected.sort_by_key(|edge| edge.0);
    assert_eq!(edges, expected);
    let panic = std::panic::catch_unwind(AssertUnwindSafe(|| {
        sealed.read::<()>(|_| panic!("reader stopped"))
    }))
    .unwrap_err();
    assert_eq!(panic.downcast_ref::<&str>(), Some(&"reader stopped"));
    // The handle still answers after a reader unwound.
    assert_eq!(sealed.read(|tables| tables.edges.len()).unwrap(), 2);
}

#[test]
fn a_refusal_ends_sealing_and_is_the_error() {
    let files = [Arc::new(whole_file(
        "src/lib.rs",
        "fn a() { b(); }\nfn b() {}\n",
    ))];
    let order = order_symbols(&files, 2).unwrap();
    let seal = |limit: u64, asks: &mut Vec<u64>| {
        StoredGeneration::seal("generation.a", &files, &order, &mut |step| {
            let SealStep::Hold(bytes) = step else {
                return Ok(());
            };
            asks.push(bytes);
            if bytes <= limit {
                return Ok(());
            }
            Err(CodeIndexProductionErrorV1::ResidentMemoryRefused(
                "stage budget".into(),
            ))
        })
    };
    let mut asks = Vec::new();
    seal(u64::MAX, &mut asks).unwrap();
    let peak = asks.iter().copied().max().unwrap();
    assert!(seal(peak, &mut Vec::new()).is_ok());
    let refused = asks.iter().position(|&bytes| bytes == peak).unwrap();
    let mut asks = Vec::new();
    assert!(matches!(
        seal(peak - 1, &mut asks),
        Err(CodeIndexProductionErrorV1::ResidentMemoryRefused(text)) if text == "stage budget"
    ));
    // Nothing is asked again after the refusal.
    assert_eq!(asks.len(), refused + 1);
    let panic = StoredGeneration::seal("generation.a", &files, &order, &mut |_| panic!("stop"));
    assert!(matches!(
        panic,
        Err(CodeIndexProductionErrorV1::Contract(_))
    ));
}
