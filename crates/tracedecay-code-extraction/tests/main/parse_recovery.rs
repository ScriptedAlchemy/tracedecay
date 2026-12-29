//! Exercise the same source, diagnostics and graph that an indexer receives.
use tracedecay_code_extraction::LanguageRegistry;
use tracedecay_code_extraction::incremental::{
    ParseCompleteness, ParseDocumentIdentity, ParseLimits, ParsePartialReason, ParsePoint,
    ParseReport, RetainedParseDocument,
};
use tracedecay_code_extraction::parsed_extraction::{
    SyntaxRecoverySiteKindV1, SyntaxRecoverySiteV1,
};
use tracedecay_domain::test_fixtures::id;
use tracedecay_domain::{EdgeKind, ExtractionResult, NodeKind, RepositoryDirtyStateV1};

const TS: (&str, &str) = ("example.ts", "typescript");
const C: (&str, &str) = ("example.c", "c");
const CPP: (&str, &str) = ("example.cc", "cpp");

fn extract((path, language): (&str, &str), source: &str) -> (ParseReport, ExtractionResult) {
    let identity = ParseDocumentIdentity::Repository {
        project_id: id("project.recovery"),
        repository_id: id("repository.recovery"),
        worktree_id: None,
        reference: None,
        commit: None,
        tree: None,
        dirty: RepositoryDirtyStateV1::Clean,
        logical_path: path.to_owned(),
    };
    let (doc, report) =
        RetainedParseDocument::open(identity, language, source, ParseLimits::default()).unwrap();
    let registry = LanguageRegistry::new();
    let extractor = registry.extractor_for_file(path).unwrap();
    let artifact = doc
        .extract_canonical_artifact(extractor, &report, None)
        .unwrap()
        .artifact;
    assert_eq!(doc.source(), source);
    (report, artifact.result)
}

#[track_caller]
fn complete(file: (&str, &str), source: &str) -> ExtractionResult {
    let (report, result) = extract(file, source);
    assert_eq!(report.completeness, ParseCompleteness::Complete, "{source}");
    assert_eq!(
        report
            .syntax
            .first_unaccounted(&result.nodes)
            .expect("check recovery for a complete parse"),
        None,
        "{source}"
    );
    result
}

#[track_caller]
fn partial(file: (&str, &str), source: &str) -> (SyntaxRecoverySiteV1, ExtractionResult) {
    let (report, result) = extract(file, source);
    assert!(
        matches!(report.completeness, ParseCompleteness::Partial { reasons } if reasons.contains(&ParsePartialReason::SyntaxErrors)),
        "{source}"
    );
    let site = report
        .syntax
        .first_unaccounted(&result.nodes)
        .expect("check recovery for a partial parse")
        .unwrap_or_else(|| panic!("missing diagnostic for {source}"));
    (site, result)
}

#[track_caller]
fn syntax_error(file: (&str, &str), source: &str) -> SyntaxRecoverySiteV1 {
    partial(file, source).0
}

#[track_caller]
fn declaration(result: &ExtractionResult, name: &str, line: u32) {
    assert_eq!(
        result
            .nodes
            .iter()
            .filter(|n| n.name == name && n.start_line == line)
            .count(),
        1,
        "{name} at row {line}"
    );
}

#[track_caller]
fn template(result: &ExtractionResult, start: u32, end: u32, name: &str) {
    assert!(
        result.nodes.iter().any(|n| n.kind == NodeKind::Template
            && (n.start_line, n.end_line) == (start, end)
            && n.name == name),
        "missing template {name} on rows {start}..{end}"
    );
}

#[track_caller]
fn call(result: &ExtractionResult, owner: &str, name: &str, row: u32, column: u32) {
    let declarations = result
        .nodes
        .iter()
        .filter(|node| node.name == owner && (node.start_line..=node.end_line).contains(&row))
        .map(|node| &node.id)
        .collect::<Vec<_>>();
    assert_eq!(
        declarations.len(),
        1,
        "expected a unique {owner} containing row {row}"
    );
    let owners = result
        .unresolved_refs
        .iter()
        .filter(|r| {
            r.reference_kind == EdgeKind::Calls
                && r.reference_name == name
                && (r.line, r.column) == (row, column)
        })
        .map(|r| &r.from_node_id)
        .collect::<Vec<_>>();
    assert_eq!(owners, declarations, "{name} at {row},{column}");
}

const OVERLOADS: &str = "interface P {\n  <A>(r: R): Promise<A>\n  <B>(r: R): Promise<B>\n}\nexport function after() { return run(); }\n";

#[test]
fn generic_signatures_preserve_interface_and_following_function() {
    let exported = concat!(
        "export interface P {\n",
        "  (r: R): Promise<A>\n",
        "  <B>(r: R): Promise<B>\n",
        "  <C>(r: R): Promise<C>\n",
        "  <D>(r: R): Promise<D>\n",
        "}\n",
        "export function after() { return run(); }\n",
    );
    for (source, row) in [
        (OVERLOADS.to_owned(), 4),
        (OVERLOADS.replace('\n', "\r\n"), 4),
        (OVERLOADS.replace("\n  <B>", "\n\t<B>"), 4),
        (OVERLOADS.replace("\n  <B>", "\n\n  <B>"), 5),
        (OVERLOADS.replace("\n  <B>", ";\n  <B>"), 4),
        (exported.to_owned(), 6),
    ] {
        let result = complete(TS, &source);
        declaration(&result, "P", 0);
        declaration(&result, "after", row);
        call(&result, "after", "run", row, 33);
    }
}

#[test]
fn malformed_signatures_are_reported() {
    for source in [
        OVERLOADS.replace("\n  <B>", " <B>"),
        OVERLOADS.replace("R): Promise<B>", "R) Promise<B>"),
        "interface P {\n  <A>(r: R): Promise<A>\n".to_owned(),
    ] {
        syntax_error(TS, &source);
    }
}

#[test]
fn initializer_include_preserves_following_call_with_crlf() {
    let source = concat!(
        "#include \"outside.h\"\r\n",
        "static const struct entry entries[] = {\r\n",
        "\t# \tinclude\t\"data/entries.h\" \t\r\n",
        "};\r\n",
        "int after(void) { return before(); }\r\n",
    );
    let result = complete(C, source);
    declaration(&result, "entries", 1);
    declaration(&result, "after", 4);
    call(&result, "after", "before", 4, 25);
}

#[test]
fn namespace_and_exception_wrappers_preserve_call_owners() {
    let source = "LIB_BEGIN_NAMESPACE
#ifdef FEATURE
LIB_API const std::category& get() noexcept { return readCategory(); }
void run() {
  LIB_TRY { load(); }
  LIB_CATCH(...) { recover(); }
  after();
}
#endif
LIB_END_NAMESPACE
"
    .replace('\n', "\r\n");
    let result = complete(CPP, &source);
    call(&result, "get", "readCategory", 2, 53);
    call(&result, "run", "load", 4, 12);
    call(&result, "run", "recover", 5, 19);
    call(&result, "run", "after", 6, 2);
    assert!(!result.nodes.iter().any(|n| n.name == "LIB_CATCH"));
    let adjacent = complete(
        CPP,
        "LIB_BEGIN_NAMESPACE\nLIB_API const std::category& get() noexcept { return readCategory(); }\nLIB_END_NAMESPACE\n",
    );
    call(&adjacent, "get", "readCategory", 1, 53);
}

#[test]
fn specialization_preserves_following_test_and_its_call() {
    let result = complete(
        CPP,
        "LIB_BEGIN_NAMESPACE
template <> struct box<int> { void print() { write(); } };
LIB_END_NAMESPACE

CASE(suite, example) { verify(); }
",
    );
    declaration(&result, "box<int>", 1);
    call(&result, "print", "write", 1, 45);
    call(&result, "CASE", "verify", 4, 23);
}

#[test]
fn closing_namespace_marker_leaves_static_function_at_its_own_location() {
    let result = complete(
        CPP,
        "LIB_BEGIN_NAMESPACE\nvoid wrapped() { work(); }\nLIB_END_NAMESPACE\nstatic void local() { step(); }\n",
    );
    declaration(&result, "local", 3);
    call(&result, "local", "step", 3, 22);
    assert!(
        result.nodes.iter().any(|node| node.name == "local"
            && node.visibility == tracedecay_domain::Visibility::Private)
    );
}

#[test]
fn later_damage_keeps_the_correct_function_range_and_diagnostic() {
    let source = concat!(
        "LIB_BEGIN_NAMESPACE\n",
        "void wrapped() { work(); }\n",
        "LIB_END_NAMESPACE\n",
        "static void local() { step(); }\n",
        "int broken( {\n",
    );
    let (site, result) = partial(CPP, source);
    assert_eq!(site.start, ParsePoint { row: 4, column: 0 });
    declaration(&result, "local", 3);
    call(&result, "local", "step", 3, 22);
}

#[test]
fn conditional_c_definitions_keep_each_body_and_its_calls() {
    let result = complete(
        C,
        "#ifdef FAST\nint fast(void) { return run(); }\n#else\nint slow(void) { return wait(); }\n#endif\n",
    );
    declaration(&result, "fast", 1);
    declaration(&result, "slow", 3);
    call(&result, "fast", "run", 1, 24);
    call(&result, "slow", "wait", 3, 24);
}

#[test]
fn conditional_header_checks_preserve_branch_declarations() {
    let result = complete(
        CPP,
        "#if V > 1 && LIB_HAS_INCLUDE(<version>)\n#  include <version>\n#endif\nint a;\n",
    );
    declaration(&result, "a", 3);
    let result = complete(
        CPP,
        "#if __has_include(<sys/a-b.h>)\nint b;\n#elif __has_include( <2d> )\nint c;\n#endif\n",
    );
    declaration(&result, "b", 1);
    declaration(&result, "c", 3);
}

#[test]
fn dependent_using_preserves_class_extent() {
    let result = complete(
        CPP,
        "template <typename Alloc, size_t N>\nclass sized : public Alloc {\n public:\n  using typename Alloc::value_type;\n  value_type* get() { return load(); }\n};\n",
    );
    declaration(&result, "sized", 0);
    template(&result, 0, 5, "sized");
    declaration(&result, "get", 4);
    call(&result, "get", "load", 4, 29);
    let result = complete(
        CPP,
        "template <class Base> struct box : Base {\n  using typename Base::value_type;\n};\n",
    );
    declaration(&result, "box", 0);
}

#[test]
fn test_macros_with_keyword_arguments_keep_their_bodies() {
    let result = complete(
        CPP,
        "TEST(suite, enum) { EXPECT_EQ(format(\"{}\", value), \"0\"); }\r\nTEST(suite, class) { check(); }\r\n",
    );
    declaration(&result, "TEST", 0);
    declaration(&result, "TEST", 1);
    call(&result, "TEST", "EXPECT_EQ", 0, 20);
    call(&result, "TEST", "check", 1, 21);
}

#[test]
fn deleted_templates_are_discoverable() {
    let result = complete(
        CPP,
        "namespace adl {\ntemplate <typename, typename Out> void write(Out, foo) = delete;\ntemplate <typename... T> void make(const T&...) = delete;\n}\n",
    );
    declaration(&result, "write", 1);
    declaration(&result, "make", 2);
}

#[test]
fn negated_template_constraint_keeps_operator() {
    let result = complete(
        CPP,
        "struct v {\n  template <typename T, LIB_ENABLE_IF(!is_integer<T>::value)>\n  auto operator()(T) -> bool { return accept(); }\n};\n",
    );
    template(&result, 1, 2, "operator()");
    call(&result, "operator()", "accept", 2, 38);
}

#[test]
fn diagnostic_pragma_preserves_following_test() {
    let result = complete(
        CPP,
        "#if USE_BITINT\nLIB_PRAGMA_CLANG(diagnostic ignored \"-Wbit-int-extension\")\n\nTEST(suite, bitint) { check(); }\n#endif\n",
    );
    call(&result, "TEST", "check", 3, 22);
}

#[test]
fn syntax_errors_preserve_the_unaffected_neighbor_and_its_call() {
    for (file, broken) in [
        (
            C,
            "int entries[] = {\n#include \"entries.h\"\n};\nint broken( {",
        ),
        (
            CPP,
            "LIB_BEGIN_NAMESPACE\nint test() { broken( ; }\nLIB_END_NAMESPACE\n",
        ),
        (
            CPP,
            "struct s : B { using typename B::type; };\nint broken( ;\n",
        ),
    ] {
        let source = format!("int neighbor(void) {{ return keep(); }}\n{broken}");
        let (site, result) = partial(file, &source);
        assert!(site.start.row > 0, "{source}");
        declaration(&result, "neighbor", 0);
        call(&result, "neighbor", "keep", 0, 28);
    }
}

const FOREACH_BODY: &str = "int count(jv keys) {\n  int n = 0;\n  jv_array_foreach(keys, i, key) {\n    n++;\n  }\n  return n;\n}\n";

#[test]
fn statement_macro_inside_a_callable_does_not_hide_a_later_error() {
    let (report, result) = extract(C, FOREACH_BODY);
    declaration(&result, "count", 0);
    assert_eq!(
        report
            .syntax
            .first_unaccounted(&result.nodes)
            .expect("check recovery for the statement macro"),
        None
    );
    let site = syntax_error(C, &format!("{FOREACH_BODY}int broken(int a, {{\n}}\n"));
    assert_eq!(site.kind, SyntaxRecoverySiteKindV1::Error);
    assert_eq!(site.start, ParsePoint { row: 7, column: 0 });
}

#[test]
fn removing_a_callable_exposes_its_missing_terminator_before_a_later_error() {
    let source = concat!(
        "int f(void) { return 1 }\n",
        "int g(void) { return 2 }\n",
        "int broken(int a, {\n}\n",
    );
    let (report, mut result) = extract(C, source);
    declaration(&result, "f", 0);
    declaration(&result, "g", 1);
    let site = report
        .syntax
        .first_unaccounted(&result.nodes)
        .expect("check recovery with both callables")
        .expect("the malformed declaration remains unaccounted");
    assert_eq!(site.kind, SyntaxRecoverySiteKindV1::Error);
    assert_eq!(site.start, ParsePoint { row: 2, column: 0 });

    result.nodes.retain(|node| node.name != "g");
    assert_eq!(
        report
            .syntax
            .first_unaccounted(&result.nodes)
            .expect("check recovery without the second callable"),
        Some(SyntaxRecoverySiteV1 {
            kind: SyntaxRecoverySiteKindV1::Missing {
                token: ";".to_owned(),
            },
            start_byte: 47,
            end_byte: 47,
            start: ParsePoint { row: 1, column: 22 },
        })
    );
}

#[test]
fn mixed_insertions_keep_byte_positions_and_the_first_missing_delimiter() {
    let source = concat!(
        "int f(void) { return 1 }\r\n",
        "void g(void) { emit(\"λ\", 2; }\r\n",
        "int h(void) { return 3 }\r\n",
        "int i(void) { return 4;\r\n",
    );
    let (report, _) = extract(C, source);
    assert_eq!(
        report.syntax.inserted_terminators,
        vec![
            (22, ParsePoint { row: 0, column: 22 }),
            (80, ParsePoint { row: 2, column: 22 }),
        ]
    );
    // Both the missing ')' and the final missing '}' count.
    assert_eq!(report.syntax.unrecovered_sites, 2);
    assert_eq!(
        report.syntax.first_unrecovered,
        Some(SyntaxRecoverySiteV1 {
            kind: SyntaxRecoverySiteKindV1::Missing {
                token: ")".to_owned(),
            },
            start_byte: 53,
            end_byte: 53,
            start: ParsePoint { row: 1, column: 27 },
        })
    );
}

#[test]
fn unowned_terminator_and_truncated_body_report_the_missing_token() {
    for (file, source, token, row, column) in [
        (
            CPP,
            "void helper() {}\nordinary(suite, enum) {\n  helper();\n}\n",
            ";",
            1,
            21,
        ),
        (C, "int f(void) {\n  return 1;\n", "}", 1, 11),
    ] {
        let site = syntax_error(file, source);
        assert_eq!(
            site.kind,
            SyntaxRecoverySiteKindV1::Missing {
                token: token.to_owned()
            }
        );
        assert_eq!(site.start, ParsePoint { row, column });
    }
}

#[test]
fn diagnostic_spans_the_declaration_lost_to_a_syntax_error() {
    let source = "int broken(int a, {\n}\nint after(void) { return 1; }\n";
    let site = syntax_error(C, source);
    assert_eq!(site.kind, SyntaxRecoverySiteKindV1::Error);
    assert_eq!(site.start, ParsePoint { row: 0, column: 0 });
    assert_eq!(site.end_byte, source.trim_end().len());
}

#[test]
fn invalid_initializer_directives_are_reported() {
    for body in [
        "#include <entries.h>\n",
        "#include ENTRIES\n",
        "#define VALUE \"entries.h\"\n",
        "#include \"\"\n",
        "#include L\"entries.h\"\n",
        "#include \"entries.h\n",
        "#include \"entries.h\" \"extra.h\"\n",
        "#include \"entries.h\",\n",
        "#include\n\"entries.h\"\n",
        "1, #include \"entries.h\"\n",
        "\\\n#include \"entries.h\"\n",
    ] {
        let source = format!("int entries[] = {{\n{body}}};\n");
        syntax_error(C, &source);
    }
}

#[test]
fn unsupported_cpp_expressions_are_reported() {
    for source in [
        "#if UNRELATED(<oops>)\nint x;\n#endif\n",
        "#if INCOMPLETE(\nint x;\n#endif\n",
        "ordinary(suite, enum) { run(); }\n",
        "template <typename T, wrong(!x)> void f(T);\n",
        "SOMETHING(diagnostic ignored \"-Wx\")\nint f() { return 1; }\n",
        "#if F(a < b)\nint x = ;\n#endif\n",
        "lib_pragma(diagnostic ignored \"-Wx\")\nint f() { return 1; }\n",
        "int a; LIB_PRAGMA(diagnostic ignored \"-Wx\")\nint b;\n",
        "TEST(suite, enum)\nint b;\n",
        "int* p = delete;\n",
        "int g(int a, F(!b)) {}\n",
        "void f() { TEST(suite, enum) { run(); } }\nint g( ;\n",
    ] {
        syntax_error(CPP, source);
    }
}

#[test]
fn unmatched_wrappers_are_reported() {
    for source in [
        "LIB_BEGIN_NAMESPACE\nvoid test() {}\nOTHER_END_NAMESPACE\n",
        "void f() { LIB_TRY { work(); } OTHER_CATCH(...) {} }",
        "void f() { LIB_TRY { work(); } LIB_CATCH(int) {} }",
        "lib_BEGIN_NAMESPACE\nvoid test() {}\nlib_END_NAMESPACE\n",
        "LIB_BEGIN_NAMESPACE\nvoid test() {}\nLIB_END_NAMESPACE\nreal_function() {}",
        "LIB_API get() { broken( ; }",
        "/*\nLIB_BEGIN_NAMESPACE\n*/\nauto text = R\"(\nLIB_END_NAMESPACE\n)\";\nint bad = ;",
    ] {
        syntax_error(CPP, source);
    }
}
