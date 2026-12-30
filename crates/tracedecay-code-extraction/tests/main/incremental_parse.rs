use std::borrow::Cow;

#[cfg(feature = "lang-clojure")]
use tracedecay_code_extraction::ClojureExtractor;
use tracedecay_code_extraction::incremental::{
    ParseError, ParsePartialReason, ParsePoint, ParsedFile, parse_and_extract,
};
use tracedecay_code_extraction::{
    ExtractionArtifactV1, ImportNamespaceV1, LanguageExtractor, PythonExtractor, RustExtractor,
    TypeScriptExtractor, TypeScriptReceiverV1, TypeScriptTypeRowV1, ts_provider,
};
use tracedecay_domain::NodeKind;
use tree_sitter::Tree;

fn parse(source: &str) -> ParsedFile {
    parse_and_extract(&RustExtractor, "rust", "src/lib.rs", source, &|| true).expect("parse")
}

/// An extractor whose grammar key or mask is wrong. Nothing reaches its rows.
struct Scripted {
    key: &'static str,
    mask: Result<&'static str, ParseError>,
}

impl LanguageExtractor for Scripted {
    fn language_name(&self) -> &str {
        "Scripted"
    }

    fn extensions(&self) -> &[&str] {
        &[]
    }

    fn grammar_key(&self, _: &str) -> Result<String, ParseError> {
        Ok(self.key.to_owned())
    }

    fn prepare_parse_source<'a>(&self, _: &'a str) -> Result<Cow<'a, str>, ParseError> {
        self.mask.clone().map(Cow::Borrowed)
    }

    fn extract_parsed_artifact_prepared(
        &self,
        _: &str,
        _: &str,
        _: &str,
        _: &Tree,
    ) -> ExtractionArtifactV1 {
        panic!("a refused parse has no rows")
    }
}

#[test]
fn every_refusal_keeps_its_type_and_reaches_no_extractor() {
    let run = |key, mask, admitted: &dyn Fn() -> bool| {
        parse_and_extract(
            &Scripted { key, mask },
            "scripted",
            "a.x",
            "fn a() {}",
            admitted,
        )
        .err()
    };
    assert_eq!(
        run("not-a-language", Ok("fn a() {}"), &|| true),
        Some(ParseError::UnsupportedLanguage {
            language_id: "scripted".to_owned()
        })
    );
    for mask in ["fn a()", "fn\na() {}"] {
        assert_eq!(
            run("rust", Ok(mask), &|| true),
            Some(ParseError::PreparedSourceShapeMismatch)
        );
    }
    assert_eq!(
        run("rust", Ok("fn a() {}"), &|| panic!("admission failed")),
        Some(ParseError::AdmissionFailed)
    );
    let refused = ParseError::GrammarFitFailed { status: 0, trap: 7 };
    assert_eq!(run("rust", Err(refused.clone()), &|| true), Some(refused));
    assert_eq!(
        run("rust", Ok("fn a() {}"), &|| false),
        Some(ParseError::TimedOut)
    );
}

#[test]
fn typescript_module_bindings_decide_receiver_proof() {
    let source = "import { Generic as Other } from './custom';\nclass Worker { execute() {} }\nasync function factory(): Promise<Worker> { return new Worker(); }\nfunction run() { const worker = new Worker(); worker.execute(); }\nfunction mutate() { return 1; }\n";
    let proof = |source: &str| {
        let rows = TypeScriptExtractor
            .extract_artifact("src/imports.ts", source)
            .typescript_types;
        let promised = rows.iter().any(|row| {
            matches!(
                &row.row,
                TypeScriptTypeRowV1::CallableReturn { promise: true, .. }
            )
        });
        let received = rows
            .iter()
            .any(|row| matches!(&row.row, TypeScriptTypeRowV1::ReceiverCall { .. }));
        (promised, received)
    };
    assert_eq!(proof(source), (true, true));
    assert!(!proof(&source.replace("as Other", "as Promise")).0);
    assert!(!proof(&source.replace("return 1;", "Worker = Other;")).1);
}

#[test]
fn dynamic_imports_keep_only_literal_module_paths() {
    let imports = |source: &str| {
        TypeScriptExtractor
            .extract_artifact("src/imports.ts", source)
            .imports
    };
    let source = "beforeAll(async () => { exports.app = await import('./page'); });\n";
    let rows = imports(source);
    let [row] = rows.as_slice() else {
        panic!("expected one module dependency");
    };
    assert_eq!(row.module_specifier, "./page");
    assert_eq!(row.namespace, ImportNamespaceV1::SideEffect);
    assert_eq!(
        &source[row.span.start_byte as usize..row.span.end_byte as usize],
        "import('./page')"
    );
    let computed =
        "export function load() { router.import('./page'); return import(`./${page}`); }\n";
    assert!(imports(computed).is_empty());
}

#[test]
fn typescript_alias_initializers_name_or_remove_the_receiver() {
    let source = "import { Worker, Other } from './workers';\nfunction run(first: Worker, second: Other) { const local = first; const alias = local; alias.execute(); }\n";
    let extract = |source: &str| TypeScriptExtractor.extract_artifact("src/imports.ts", source);
    let receivers = |artifact: &ExtractionArtifactV1| {
        artifact
            .typescript_types
            .iter()
            .filter_map(|row| match &row.row {
                TypeScriptTypeRowV1::ReceiverCall { receiver, .. } => Some(receiver.clone()),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    let named = |name: &str| TypeScriptReceiverV1::Named {
        name: name.to_owned(),
        constructor: false,
    };
    assert_eq!(receivers(&extract(source)), [named("Worker")]);
    let other = source.replace("local = first", "local = second");
    assert_eq!(receivers(&extract(&other)), [named("Other")]);
    let mutable = extract(&other.replace("const local", "let local"));
    assert!(receivers(&mutable).is_empty());
    assert!(
        mutable
            .result
            .unresolved_refs
            .iter()
            .any(|reference| reference.reference_name == "alias.execute")
    );
}

#[test]
fn the_file_root_spans_every_line_ending_shape() {
    for source in [
        "",
        "fn a() -> u32 { 1 }",
        "fn a() -> u32 { 1 }\n",
        "fn a() -> u32 { 1 }\n\n\n",
        "fn a() -> u32 { 1 }\r\nfn b() {}\r\n",
        "fn a() -> u32 { 1 } // é界\nfn b() {}",
    ] {
        let parsed = parse(source);
        assert!(parsed.incomplete.is_empty(), "{source:?}");
        let root = parsed
            .artifact
            .result
            .nodes
            .iter()
            .find(|node| node.kind == NodeKind::File)
            .expect("file root row");
        assert_eq!(
            root.end_line,
            source.lines().count().saturating_sub(1) as u32,
            "{source:?}"
        );
    }
}

#[test]
fn inserted_terminator_inside_a_callable_keeps_parse_partial_and_coverage_whole() {
    let parsed = parse("fn main() {\n    let x = 1\n    let y = 2;\n}\n");
    assert_eq!(parsed.incomplete, [ParsePartialReason::SyntaxErrors]);
    assert_eq!(
        parsed.syntax.inserted_terminators,
        [(25, ParsePoint { row: 1, column: 13 })]
    );
    assert_eq!(parsed.syntax.unrecovered_sites, 0);
    assert_eq!(
        parsed
            .syntax
            .first_unaccounted(&parsed.artifact.result.nodes)
            .expect("check recovery inside the extracted function"),
        None
    );
}

#[test]
fn inserted_terminator_outside_any_callable_stays_unaccounted() {
    let parsed = parse("const X: u8 = 1\nfn after() {}\n");
    let site = parsed
        .syntax
        .first_unaccounted(&parsed.artifact.result.nodes)
        .expect("check recovery of the top-level constant")
        .expect("top-level terminator has no callable owner");
    assert_eq!(site.start, ParsePoint { row: 0, column: 15 });
    assert_eq!((site.start_byte, site.end_byte), (15, 15));
}

#[cfg(feature = "lang-clojure")]
#[test]
fn clojure_sibling_declarations_own_their_calls() {
    let source = "(defn hello [] 1)\n(defn greet \"Greeting\" [] (hello))\n";
    let result = ClojureExtractor
        .extract_artifact("example.clj", source)
        .result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let greet = result
        .nodes
        .iter()
        .find(|node| node.name == "greet")
        .unwrap();
    let calls = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_name == "hello")
        .collect::<Vec<_>>();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].from_node_id, greet.id);
}

#[test]
fn python_parameters_shadow_module_imports_in_calls() {
    let source = "import dep as ns\nfrom utils import helper as h\nif enabled: import plugin as p\ndef changed(ns, h, p): return ns.new(), h.get(), p.run(), visible()\n";
    let result = PythonExtractor.extract_artifact("sample.py", source).result;
    assert!(result.errors.is_empty());
    let owner = result.nodes.iter().find(|n| n.name == "changed").unwrap();
    let calls = result
        .unresolved_refs
        .iter()
        .filter(|r| r.from_node_id == owner.id)
        .map(|r| r.reference_name.as_str())
        .collect::<Vec<_>>();
    assert_eq!(calls, ["visible"]);
}

#[test]
fn local_python_imports_do_not_hide_calls_in_sibling_functions() {
    let source = "def helper(): import dep as p\nclass C: import pkg as q\ndef f(p, q): return p.run(), q.get()\n";
    let full = PythonExtractor.extract_artifact("example.py", source);
    assert_eq!(full.imports.len(), 2);
    assert!(full.result.errors.is_empty());
    let owner = full.result.nodes.iter().find(|n| n.name == "f").unwrap();
    let calls = full
        .result
        .unresolved_refs
        .iter()
        .filter(|r| r.from_node_id == owner.id)
        .map(|r| r.reference_name.as_str())
        .collect::<Vec<_>>();
    assert_eq!(calls, ["p.run", "q.get"]);
}

#[cfg(feature = "lang-protobuf")]
#[test]
fn stale_protobuf_identifier_cannot_publish_rows() {
    let before = "syntax = \"proto3\"; message A {}/*12345é*/";
    let after = "syntax = \"proto3\"; /*12345é*/message B {}";
    let tree = ts_provider::parse_extractor_source("protobuf", "Protobuf", before).unwrap();
    assert_eq!(before.len(), after.len());
    let parsed = tracedecay_code_extraction::ProtoExtractor.extract_parsed_artifact_prepared(
        "api.proto",
        after,
        after,
        &tree,
    );
    assert!(parsed.result.nodes.is_empty());
    assert_eq!(parsed.result.errors.len(), 1);
}

#[cfg(feature = "lang-markdown")]
#[test]
fn markdown_keeps_reference_order_and_resolves_definitions() {
    let source = "[ref][r]\n\n[direct](b.rs)\n\n[r]: a.rs\n";
    let read = |text| {
        let parsed = parse_and_extract(
            &tracedecay_code_extraction::MarkdownExtractor,
            "markdown",
            "doc.md",
            text,
            &|| true,
        )
        .unwrap();
        assert!(parsed.artifact.result.errors.is_empty());
        parsed
            .artifact
            .result
            .edges
            .into_iter()
            .map(|e| (e.line, e.target))
            .collect::<Vec<_>>()
    };
    let file = |path| tracedecay_domain::generate_node_id(path, &NodeKind::File, path, 0);
    assert_eq!(
        read(source),
        [(Some(0), file("a.rs")), (Some(2), file("b.rs"))]
    );
    assert_eq!(
        read(&source.replace("a.rs", "c.rs")),
        [(Some(0), file("c.rs")), (Some(2), file("b.rs"))]
    );
}

#[test]
fn rust_safe_modifiers_preserve_foreign_signatures_and_byte_offsets() {
    let source = concat!(
        "// 界\r\nunsafe extern \"C\" {\r\n",
        "    pub safe /* ok */ fn read_count() -> i32;\r\n",
        "    safe fn reset();\r\n",
        "    pub safe static LIMIT: i32;\r\n",
        "}\r\nfn call() { reset(); }\r\n",
    );
    let parsed = parse(source);
    assert!(parsed.incomplete.is_empty(), "{:?}", parsed.incomplete);
    assert!(parsed.artifact.result.errors.is_empty());
    let tree = ts_provider::parse_extractor_source("rust", "Rust", source).unwrap();
    let start = source.find("read_count").unwrap();
    let name = tree
        .root_node()
        .named_descendant_for_byte_range(start, start + 10)
        .unwrap();
    assert_eq!(name.kind(), "identifier");
    assert_eq!(&source[name.byte_range()], "read_count");
    assert_eq!(name.start_position().row, 2);
}

#[test]
fn rust_safe_modifier_recovery_leaves_other_errors_visible() {
    for source in [
        "extern \"C\" { safe fn wrong_block(); }",
        "pub safe fn outside() {}",
        "unsafe extern \"C\" { pub typo fn wrong_word(); }",
        "unsafe extern \"C\" { pub safe fn valid(); } fn unfinished(",
    ] {
        let parsed = parse(source);
        assert!(
            parsed
                .incomplete
                .contains(&ParsePartialReason::SyntaxErrors),
            "{source}"
        );
    }
}
