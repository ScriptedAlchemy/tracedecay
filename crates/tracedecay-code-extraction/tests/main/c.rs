use tracedecay_code_extraction::CExtractor;
use tracedecay_code_extraction::LanguageExtractor;
use tracedecay_domain::*;

// Inlined rather than `mod`: `include!` splices the shared docstring helpers
// into this module's own namespace, so the tests below call them unqualified
// without each extractor module re-declaring the support module.
include!("support/docstrings.rs");
include!("support/edges.rs");

#[test]
fn test_c_file_node_is_root() {
    let source = r#"
int main() {
    return 0;
}
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("test.c", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let files: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::File)
        .collect();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].name, "test.c");
}

#[test]
fn test_c_function_definition() {
    let source = r#"
int add(int a, int b) {
    return a + b;
}
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("math.c", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let fns: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Function)
        .collect();
    assert_eq!(fns.len(), 1);
    assert_eq!(fns[0].name, "add");
    assert!(fns[0].signature.is_some());
    let sig = fns[0].signature.as_ref().unwrap();
    assert!(sig.contains("int add(int a, int b)"), "signature: {}", sig);
}

#[test]
fn test_c_function_declaration_prototype() {
    let source = r#"
int add(int a, int b);
void process(const char *data);
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("math.h", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let fns: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Function)
        .collect();
    assert_eq!(fns.len(), 2, "nodes: {:?}", result.nodes);
    let add_fn = fns.iter().find(|f| f.name == "add").unwrap();
    assert!(add_fn.signature.is_some());
}

#[test]
fn test_c_struct_with_fields() {
    let source = r#"
struct Point {
    int x;
    int y;
    float z;
};
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("point.h", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let structs: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Struct)
        .collect();
    assert_eq!(structs.len(), 1);
    assert_eq!(structs[0].name, "Point");

    let fields: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Field)
        .collect();
    assert_eq!(fields.len(), 3);
    assert!(fields.iter().any(|f| f.name == "x"));
    assert!(fields.iter().any(|f| f.name == "y"));
    assert!(fields.iter().any(|f| f.name == "z"));
}

#[test]
fn test_c_union_with_fields() {
    let source = r#"
union Data {
    int i;
    float f;
};
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("data.h", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let union_node = result
        .nodes
        .iter()
        .find(|n| n.kind == NodeKind::Union && n.name == "Data")
        .expect("should have Data union");

    let fields: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Field)
        .collect();
    assert_eq!(fields.len(), 2, "union should have 2 fields");
    assert!(fields.iter().any(|f| f.name == "i"));
    assert!(fields.iter().any(|f| f.name == "f"));

    let contains_from_union: Vec<_> = result
        .edges
        .iter()
        .filter(|e| e.kind == EdgeKind::Contains && e.source == union_node.id)
        .collect();
    assert_eq!(
        contains_from_union.len(),
        2,
        "Data union should contain 2 fields via Contains edges"
    );
}

#[test]
fn test_c_enum_with_constants() {
    let source = r#"
enum Color {
    RED,
    GREEN,
    BLUE
};
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("color.h", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let enums: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Enum)
        .collect();
    assert_eq!(enums.len(), 1);
    assert_eq!(enums[0].name, "Color");

    let variants: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::EnumVariant)
        .collect();
    assert_eq!(variants.len(), 3);
    assert!(variants.iter().any(|v| v.name == "RED"));
    assert!(variants.iter().any(|v| v.name == "GREEN"));
    assert!(variants.iter().any(|v| v.name == "BLUE"));
}

#[test]
fn test_c_typedef() {
    let source = r#"
typedef unsigned long ulong;
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("types.h", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let typedefs: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Typedef)
        .collect();
    assert_eq!(typedefs.len(), 1);
    assert_eq!(typedefs[0].name, "ulong");
}

#[test]
fn test_c_preprocessor_define() {
    let source = r#"
#define MAX_SIZE 1024
#define PI 3.14159
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("defs.h", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let macros: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::PreprocessorDef)
        .collect();
    assert_eq!(macros.len(), 2);
    assert!(macros.iter().any(|m| m.name == "MAX_SIZE"));
    assert!(macros.iter().any(|m| m.name == "PI"));
}

#[test]
fn test_c_include() {
    let source = r#"
#include <stdio.h>
#include "myheader.h"
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("main.c", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let includes: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Include)
        .collect();
    assert_eq!(includes.len(), 2);
}

#[test]
fn test_c_static_function_private() {
    let source = r#"
static int helper(int x) {
    return x * 2;
}
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("utils.c", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let fns: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Function)
        .collect();
    assert_eq!(fns.len(), 1);
    assert_eq!(fns[0].name, "helper");
    assert_eq!(fns[0].visibility, Visibility::Private);
}

#[test]
fn test_c_non_static_function_pub() {
    let source = r#"
int public_func(void) {
    return 42;
}
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("api.c", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let fns: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Function)
        .collect();
    assert_eq!(fns.len(), 1);
    assert_eq!(fns[0].name, "public_func");
    assert_eq!(fns[0].visibility, Visibility::Pub);
}

/// Every comment style C must lift into a function docstring. The table is a
/// fixed-size array, so it can never iterate empty.
#[test]
fn test_c_docstring_comment_styles() {
    let cases: [(&str, &str, &[&str]); 2] = [
        (
            "block comment",
            r#"
/* Adds two integers together. */
int add(int a, int b) {
    return a + b;
}
"#,
            &["Adds two integers"],
        ),
        (
            "line comment",
            r#"
// Multiplies two numbers.
int mul(int a, int b) {
    return a * b;
}
"#,
            &["Multiplies two numbers"],
        ),
    ];

    for (style, source, expected) in cases {
        let extractor = CExtractor;
        let result = extractor.extract_artifact("math.c", source).result;
        assert_node_docstring(style, &result, NodeKind::Function, None, expected);
    }
}

#[test]
fn test_c_call_site_tracking() {
    let source = r#"
int helper(int x) {
    return x * 2;
}

int main() {
    int result = helper(5);
    printf("Result: %d\n", result);
    return 0;
}
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("main.c", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let call_refs: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::Calls)
        .collect();
    assert_eq!(
        call_refs
            .iter()
            .map(|x| x.reference_name.as_str())
            .collect::<Vec<_>>(),
        ["helper", "printf"]
    );
    assert!(call_refs.iter().any(|r| r.reference_name == "helper"));
    assert!(call_refs.iter().any(|r| r.reference_name == "printf"));
}

#[test]
fn test_c_contains_edges_file_to_function() {
    let source = r#"
void foo() {}
void bar() {}
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("test.c", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    assert_eq!(
        edge_pairs(&result, EdgeKind::Contains),
        [("test.c", "foo"), ("test.c", "bar")]
    );
}

#[test]
fn test_c_shared_root_span_and_changed_region_containment() {
    let source = "int untouched(void) { return 1; }\n\nint edited(void) { return 2; }\n";
    let tree = tracedecay_code_extraction::ts_provider::parse_extractor_source("c", "C", source)
        .expect("parse C source");
    let root = tree.root_node();
    let edited = root
        .children(&mut root.walk())
        .find(|node| {
            node.kind() == "function_definition" && source[node.byte_range()].contains("edited")
        })
        .expect("edited declaration");
    let range = tracedecay_code_extraction::incremental::ParseChangedRange {
        start_byte: edited.start_byte() + 1,
        end_byte: edited.end_byte() - 1,
        start_position: edited.start_position().into(),
        end_position: edited.end_position().into(),
    };

    let full = CExtractor.extract_artifact("root.c", source).result;
    let file = full
        .nodes
        .iter()
        .find(|node| node.kind == NodeKind::File)
        .expect("file root");
    assert_eq!(
        file.id,
        generate_node_id("root.c", &NodeKind::File, "root.c", 0)
    );
    assert_eq!((file.start_line, file.start_column), (0, 0));
    assert_eq!((file.end_line, file.end_column), (2, 0));
    assert_eq!(
        edge_pairs(&full, EdgeKind::Contains),
        [("root.c", "untouched"), ("root.c", "edited")]
    );

    let changed = CExtractor
        .extract_parsed_artifact_prepared(
            "root.c",
            source,
            source,
            &tree,
            tracedecay_code_extraction::parsed_extraction::ParsedExtractionScope::ChangedRegions(
                &[range],
            ),
        )
        .artifact
        .result;
    let changed_file = changed
        .nodes
        .iter()
        .find(|node| node.kind == NodeKind::File)
        .expect("changed delta file root");
    assert_eq!(changed_file.id, file.id);
    assert_eq!(
        (
            changed_file.start_line,
            changed_file.start_column,
            changed_file.end_line,
            changed_file.end_column
        ),
        (
            file.start_line,
            file.start_column,
            file.end_line,
            file.end_column
        )
    );
    assert_eq!(
        edge_pairs(&changed, EdgeKind::Contains),
        [("root.c", "edited")]
    );
}

#[test]
fn test_c_contains_edges_struct_to_field() {
    let source = r#"
struct Rect {
    int width;
    int height;
};
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("rect.h", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let struct_node = result
        .nodes
        .iter()
        .find(|n| n.kind == NodeKind::Struct && n.name == "Rect")
        .expect("should have Rect struct");

    let contains_from_struct: Vec<_> = result
        .edges
        .iter()
        .filter(|e| e.kind == EdgeKind::Contains && e.source == struct_node.id)
        .collect();
    assert_eq!(
        contains_from_struct.len(),
        2,
        "Rect should contain 2 fields"
    );
}

#[test]
fn test_c_function_pointer_typedef() {
    let source = r#"
typedef int (*compare_fn)(const void *, const void *);
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("types.h", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let typedefs: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Typedef)
        .collect();
    assert_eq!(typedefs.len(), 1);
    assert_eq!(typedefs[0].name, "compare_fn");
}

#[test]
fn test_c_typedef_struct() {
    let source = r#"
typedef struct {
    int x;
    int y;
} Point;
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("point.h", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    // Should have a Typedef node for Point
    let typedefs: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Typedef)
        .collect();
    assert_eq!(typedefs.len(), 1, "nodes: {:?}", result.nodes);
    assert_eq!(typedefs[0].name, "Point");

    // Should also have a Struct node
    let structs: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Struct)
        .collect();
    assert_eq!(structs.len(), 1);

    // The struct should have fields
    let fields: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Field)
        .collect();
    assert_eq!(fields.len(), 2);
}

#[test]
fn test_c_enum_with_values() {
    let source = r#"
enum LogLevel {
    LOG_DEBUG = 0,
    LOG_INFO = 1,
    LOG_WARN = 2,
    LOG_ERROR = 3
};
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("log.h", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let variants: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::EnumVariant)
        .collect();
    assert_eq!(variants.len(), 4);
}

#[test]
fn test_c_global_variable_docstring() {
    let source = r#"
/* The global counter for tracking state. */
int global_counter = 0;
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("globals.c", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let statics: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Static)
        .collect();
    assert_eq!(statics.len(), 1);
    let doc = statics[0]
        .docstring
        .as_ref()
        .expect("global variable should have docstring");
    assert!(doc.contains("global counter"), "docstring: {:?}", doc);
}

#[test]
fn test_c_static_global_variable() {
    let source = r#"
static int counter = 0;
"#;
    let extractor = CExtractor;
    let result = extractor.extract_artifact("state.c", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let statics: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Static)
        .collect();
    assert_eq!(statics.len(), 1);
    assert_eq!(statics[0].name, "counter");
    assert_eq!(statics[0].visibility, Visibility::Private);
}

#[test]
fn c_callback_arguments_preserve_sites_and_exclude_shadowed_parameters() {
    let source = "static void done(void) {}\nvoid start(void) { submit(done); submit(&done); }\nvoid other(void (*done)(void)) { submit(done); }\n";
    let result = CExtractor.extract_artifact("callback.c", source).result;
    let uses: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::ValueUse)
        .map(|r| (r.reference_name.as_str(), r.line, r.column))
        .collect();
    assert_eq!(uses, [("done", 1, 26), ("done", 1, 41)]);
}

#[test]
fn c_conditional_callback_assignments_preserve_rhs_tokens_only() {
    let source = r#"#ifndef DISABLED
static void report(void) {}
#if ENABLED
void init(State *s) {
  s->error = report;
  s->debug = &report;
}
#else
void reset(State *s) { s->error = report; }
#endif
#endif
void shadow(State *s, void (*report)(void)) { s->error = report; }
void local(State *s) { Handler report = get(); s->error = report; }
void ignore(State *s) {
  s->error = s->report;
  s->error = choose(report);
  s->bits |= report;
  report = s->error;
#if CHECK(report)
  update();
#endif
}
"#;
    let result = CExtractor.extract_artifact("callbacks.c", source).result;
    let uses = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_name == "report")
        .map(|r| {
            let owner = result
                .nodes
                .iter()
                .find(|n| n.id == r.from_node_id)
                .unwrap();
            (owner.name.as_str(), &r.reference_kind, r.line, r.column)
        })
        .collect::<Vec<_>>();
    assert_eq!(
        uses,
        [
            ("init", &EdgeKind::ValueUse, 4, 13),
            ("init", &EdgeKind::ValueUse, 5, 14),
            ("reset", &EdgeKind::ValueUse, 8, 34),
            ("ignore", &EdgeKind::ValueUse, 15, 20),
        ]
    );
}

#[test]
fn c_split_conditional_headers_keep_only_the_parsed_definition() {
    let source = r#"static void debug_cb(void) {}
#ifdef WIDE
int wide_main(int argc) {
#else
int main(int argc) {
#endif
  set_debug_cb(debug_cb);
  return work(argc);
}
"#;
    let result = CExtractor.extract_artifact("entry.c", source).result;
    let caller = result.nodes.iter().find(|n| n.name == "main").unwrap();
    assert_eq!((caller.start_line, caller.end_line), (4, 8));
    assert!(!result.nodes.iter().any(|n| n.name == "wide_main"));
    let uses = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_name == "debug_cb" || r.reference_name == "work")
        .map(|r| (&r.from_node_id, &r.reference_kind, r.line, r.column))
        .collect::<Vec<_>>();
    assert!(uses.contains(&(&caller.id, &EdgeKind::ValueUse, 6, 15)));
    assert!(uses.contains(&(&caller.id, &EdgeKind::Calls, 7, 9)));
    assert_eq!(uses.len(), 2);
}

#[test]
fn c_global_array_names_come_from_the_declaration() {
    let result = CExtractor
        .extract_artifact(
            "tables.c",
            concat!(
                "struct entry;\n",
                "static const struct entry entries[COUNT] = { initial };\n",
                "int grid[ROWS][COLS];\n",
                "const char *labels[] = { first, second };\n",
            ),
        )
        .result;
    let mut globals = result
        .nodes
        .iter()
        .filter(|node| node.kind == NodeKind::Static)
        .map(|node| node.name.as_str())
        .collect::<Vec<_>>();
    globals.sort_unstable();
    assert_eq!(globals, ["entries", "grid", "labels"]);
    let entries = result
        .nodes
        .iter()
        .find(|node| node.name == "entries")
        .unwrap();
    assert_eq!(entries.visibility, Visibility::Private);
    assert_eq!(
        entries.signature.as_deref(),
        Some("static const struct entry entries[COUNT]")
    );
}
