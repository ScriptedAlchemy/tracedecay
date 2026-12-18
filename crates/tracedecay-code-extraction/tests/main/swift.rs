use tracedecay_code_extraction::LanguageExtractor;
use tracedecay_code_extraction::SwiftExtractor;
use tracedecay_domain::*;

include!("support/edges.rs");

#[test]
fn test_swift_extract_imports() {
    let source = r#"import Foundation
import UIKit
"#;
    let extractor = SwiftExtractor;
    let result = extractor.extract_artifact("sample.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let uses: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Use)
        .collect();
    assert_eq!(uses.len(), 2);
    assert!(uses.iter().any(|n| n.name == "Foundation"));
    assert!(uses.iter().any(|n| n.name == "UIKit"));
}

#[test]
fn test_swift_extract_class() {
    let source = r#"/// Base class.
class Base {
    let name: String

    init(name: String) {
        self.name = name
    }

    func description() -> String {
        return name
    }
}
"#;
    let extractor = SwiftExtractor;
    let result = extractor.extract_artifact("base.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let classes: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Class)
        .collect();
    assert_eq!(classes.len(), 1);
    assert_eq!(classes[0].name, "Base");
    assert!(
        classes[0]
            .docstring
            .as_ref()
            .unwrap()
            .contains("Base class"),
        "docstring: {:?}",
        classes[0].docstring
    );
}

#[test]
fn test_swift_class_inheritance() {
    let source = r#"class Base {}
class Connection: Base {}
"#;
    let extractor = SwiftExtractor;
    let result = extractor.extract_artifact("conn.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let extends: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::Extends)
        .collect();
    assert_eq!(
        extends
            .iter()
            .map(|x| x.reference_name.as_str())
            .collect::<Vec<_>>(),
        ["Base"]
    );
    assert!(
        extends.iter().any(|r| r.reference_name == "Base"),
        "expected Extends ref to Base"
    );
}

#[test]
fn test_swift_function_vs_method() {
    let source = r#"func topLevel() {}

class Foo {
    func method() {}
}
"#;
    let extractor = SwiftExtractor;
    let result = extractor.extract_artifact("funcs.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let fns: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Function)
        .collect();
    assert_eq!(fns.len(), 1);
    assert_eq!(fns[0].name, "topLevel");

    let methods: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Method)
        .collect();
    assert_eq!(methods.len(), 1);
    assert_eq!(methods[0].name, "method");
}

#[test]
fn test_swift_struct_with_fields_and_methods() {
    let source = r#"struct Point {
    let x: Double
    let y: Double

    func distance(to other: Point) -> Double {
        return 0.0
    }
}
"#;
    let extractor = SwiftExtractor;
    let result = extractor.extract_artifact("point.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let structs: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Struct)
        .collect();
    assert_eq!(structs.len(), 1);
    assert_eq!(structs[0].name, "Point");

    let props: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Property)
        .collect();
    assert_eq!(
        props.iter().map(|x| x.name.as_str()).collect::<Vec<_>>(),
        ["x", "y"]
    );

    let methods: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Method)
        .collect();
    assert_eq!(methods.len(), 1);
    assert_eq!(methods[0].name, "distance");
}

#[test]
fn test_swift_enum_with_variants() {
    let source = r#"enum LogLevel {
    case debug
    case info
    case warning
    case error
}
"#;
    let extractor = SwiftExtractor;
    let result = extractor.extract_artifact("log.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let enums: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Enum)
        .collect();
    assert_eq!(enums.len(), 1);
    assert_eq!(enums[0].name, "LogLevel");

    let variants: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::EnumVariant)
        .collect();
    assert_eq!(variants.len(), 4);
    assert!(variants.iter().any(|v| v.name == "debug"));
    assert!(variants.iter().any(|v| v.name == "info"));
    assert!(variants.iter().any(|v| v.name == "warning"));
    assert!(variants.iter().any(|v| v.name == "error"));
}

#[test]
fn test_swift_protocol_as_interface() {
    let source = r#"/// Serializable protocol.
protocol Serializable {
    func toJson() -> [String: Any]
    func toJsonString() -> String
}
"#;
    let extractor = SwiftExtractor;
    let result = extractor.extract_artifact("proto.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let ifaces: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Interface)
        .collect();
    assert_eq!(ifaces.len(), 1);
    assert_eq!(ifaces[0].name, "Serializable");
    assert!(
        ifaces[0]
            .docstring
            .as_ref()
            .unwrap()
            .contains("Serializable"),
        "protocol should have docstring"
    );

    // Protocol functions should be methods.
    let methods: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Method)
        .map(|n| n.name.as_str())
        .collect();
    assert_eq!(methods, ["toJson", "toJsonString"]);
}

#[test]
fn test_swift_extension() {
    let source = r#"extension String {
    func toSlug() -> String {
        return lowercased()
    }
}
"#;
    let extractor = SwiftExtractor;
    let result = extractor.extract_artifact("ext.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let exts: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Extension)
        .collect();
    assert_eq!(exts.len(), 1);
    assert_eq!(exts[0].name, "String");

    let methods: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Method)
        .collect();
    assert_eq!(methods.len(), 1);
    assert_eq!(methods[0].name, "toSlug");
}

#[test]
fn test_swift_constructor() {
    let source = r#"class Foo {
    init(name: String) {}
}
"#;
    let extractor = SwiftExtractor;
    let result = extractor.extract_artifact("foo.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let ctors: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Constructor)
        .collect();
    assert_eq!(ctors.len(), 1);
    assert_eq!(ctors[0].name, "init");
}

#[test]
fn test_swift_call_sites() {
    let source = r#"func greet() {
    print("hello")
}

func main() {
    greet()
}
"#;
    let extractor = SwiftExtractor;
    let result = extractor.extract_artifact("main.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let call_refs: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::Calls)
        .collect();
    assert!(
        call_refs.iter().any(|r| r.reference_name == "print"),
        "should find print call"
    );
    assert!(
        call_refs.iter().any(|r| r.reference_name == "greet"),
        "should find greet call"
    );
}

#[test]
fn test_swift_docstrings() {
    let source = r#"/// Initializes the system.
func setup() {}
"#;
    let extractor = SwiftExtractor;
    let result = extractor.extract_artifact("doc.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let fns: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Function)
        .collect();
    assert_eq!(fns.len(), 1);
    assert!(
        fns[0]
            .docstring
            .as_ref()
            .unwrap()
            .contains("Initializes the system"),
        "docstring: {:?}",
        fns[0].docstring
    );
}

#[test]
fn test_swift_contains_edges() {
    let source = r#"class Foo {
    let bar: Int

    func baz() {}
}
"#;
    let extractor = SwiftExtractor;
    let result = extractor.extract_artifact("foo.swift", source).result;
    assert_eq!(
        edge_pairs(&result, EdgeKind::Contains),
        [("foo.swift", "Foo"), ("Foo", "bar"), ("Foo", "baz")]
    );
}

#[test]
fn test_swift_typealias() {
    let source = r#"typealias CompletionHandler = (Bool) -> Void
"#;
    let extractor = SwiftExtractor;
    let result = extractor.extract_artifact("alias.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let aliases: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::TypeAlias)
        .collect();
    assert_eq!(aliases.len(), 1);
    assert_eq!(aliases[0].name, "CompletionHandler");
}

#[test]
fn test_swift_top_level_const() {
    let source = r#"let maxConnections = 100
"#;
    let extractor = SwiftExtractor;
    let result = extractor.extract_artifact("const.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let consts: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Const)
        .collect();
    assert_eq!(consts.len(), 1);
    assert_eq!(consts[0].name, "maxConnections");
}

#[test]
fn test_swift_visibility_private() {
    let source = r#"class Foo {
    private func secret() {}
    func public_method() {}
}
"#;
    let extractor = SwiftExtractor;
    let result = extractor.extract_artifact("vis.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let secret = result
        .nodes
        .iter()
        .find(|n| n.name == "secret")
        .expect("secret method not found");
    assert_eq!(secret.visibility, Visibility::Private);

    let public_method = result
        .nodes
        .iter()
        .find(|n| n.name == "public_method")
        .expect("public_method not found");
    assert_eq!(public_method.visibility, Visibility::Pub);
}

#[test]
fn test_swift_async_function() {
    let source = r#"class Conn {
    func connect() async throws {
        print("connecting")
    }
}
"#;
    let extractor = SwiftExtractor;
    let result = extractor.extract_artifact("async.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let connect = result
        .nodes
        .iter()
        .find(|n| n.name == "connect")
        .expect("connect method not found");
    assert!(connect.is_async, "connect should be async");
}

#[test]
fn test_swift_annotation_extraction() {
    let source = r#"
@objc class MyController {
    @discardableResult
    func doWork() -> Bool {
        return true
    }

    @available(iOS 13, *)
    func newFeature() {
        print("new")
    }
}
"#;
    let extractor = SwiftExtractor;
    let result = extractor.extract_artifact("attrs.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let annots: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::AnnotationUsage)
        .collect();

    let annot_names: Vec<&str> = annots.iter().map(|a| a.name.as_str()).collect();
    assert_eq!(annot_names, ["objc", "discardableResult", "available"]);
    assert_eq!(
        edge_pairs(&result, EdgeKind::Annotates),
        [
            ("objc", "MyController"),
            ("discardableResult", "doWork"),
            ("available", "newFeature")
        ]
    );
    let annot_refs: Vec<&str> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::Annotates)
        .map(|r| r.reference_name.as_str())
        .collect();
    assert_eq!(annot_refs, ["objc", "discardableResult", "available"]);
}

/// The source text a reference's recorded `line`/`column` points at.
fn swift_site<'a>(source: &'a str, reference: &UnresolvedRef) -> &'a str {
    let line = source
        .lines()
        .nth(reference.line as usize)
        .expect("reference line exists");
    &line[reference.column as usize..]
}

fn swift_call_refs<'a>(result: &'a ExtractionResult, name: &str) -> Vec<&'a UnresolvedRef> {
    result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::Calls && r.reference_name == name)
        .collect()
}

fn swift_owner<'a>(result: &'a ExtractionResult, reference: &UnresolvedRef) -> &'a Node {
    result
        .nodes
        .iter()
        .find(|n| n.id == reference.from_node_id)
        .expect("reference owner is an extracted node")
}

#[test]
fn test_swift_file_scope_calls_have_module_owner() {
    // A `main.swift` script: `usedSwift()` and `run()` execute at file scope,
    // `insideFunction()` inside `run`, and `unusedSwift` is never called.
    let source = r#"private func unusedSwift() {}
private func usedSwift() {}
private func insideFunction() {}
func run() { insideFunction() }
usedSwift()
run()
"#;
    let result = SwiftExtractor.extract_artifact("main.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    for (name, line) in [("usedSwift", 4), ("run", 5)] {
        let calls = swift_call_refs(&result, name);
        assert_eq!(calls.len(), 1, "{name}: {calls:?}");
        let owner = swift_owner(&result, calls[0]);
        assert_eq!(owner.kind, NodeKind::InitBlock, "{name} owner");
        assert_eq!(owner.name, "<module>");
        assert_eq!(owner.start_line, line);
        assert_eq!(calls[0].line, line);
        assert!(swift_site(source, calls[0]).starts_with(name));
        // The init block hangs off the file, like a Java static initializer.
        let file = result
            .nodes
            .iter()
            .find(|n| n.kind == NodeKind::File)
            .expect("file node");
        assert!(
            result.edges.iter().any(|e| e.kind == EdgeKind::Contains
                && e.source == file.id
                && e.target == owner.id),
            "{name}: file contains its module owner"
        );
    }

    // A call inside a function is still owned by that function.
    let inner = swift_call_refs(&result, "insideFunction");
    assert_eq!(inner.len(), 1);
    assert_eq!(swift_owner(&result, inner[0]).name, "run");
    // Declaring a function is not calling it.
    assert!(swift_call_refs(&result, "unusedSwift").is_empty());
    assert_eq!(
        result
            .nodes
            .iter()
            .filter(|n| n.kind == NodeKind::InitBlock)
            .count(),
        2,
        "one owner per statement that calls something"
    );
}

#[test]
fn test_swift_file_scope_without_calls_adds_no_module_owner() {
    // Declarations, imports, comments, string text, and call-free statements
    // own nothing; mentioning a name is not calling it.
    let source = r#"import Foundation

// unused()
/* alsoUnused() */
let text = "unused()"
var counter = 0
counter += 1
func unused() {}
struct Holder {
    func method() {}
}
extension Holder {
    func extra() {}
}
"#;
    let result = SwiftExtractor.extract_artifact("lib.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    assert!(
        result.nodes.iter().all(|n| n.kind != NodeKind::InitBlock),
        "no call, no module owner: {:?}",
        result.nodes.iter().map(|n| &n.name).collect::<Vec<_>>()
    );
    assert!(
        result
            .unresolved_refs
            .iter()
            .all(|r| r.reference_kind != EdgeKind::Calls),
        "refs: {:?}",
        result.unresolved_refs
    );
}

#[test]
fn test_swift_file_scope_control_flow_calls_and_initializers() {
    // A top-level statement owns the calls of its nested blocks; a top-level
    // initializer is run by its own constant, not by a module owner.
    let source = r#"let configured = build()
if enabled {
    start()
} else {
    stop()
}
for item in items {
    visit(item)
}
func build() -> Int { 1 }
func start() {}
func stop() {}
func visit(_ item: Int) {}
"#;
    let result = SwiftExtractor.extract_artifact("main.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    for name in ["start", "stop", "visit"] {
        let calls = swift_call_refs(&result, name);
        assert_eq!(calls.len(), 1, "{name}: {calls:?}");
        assert_eq!(swift_owner(&result, calls[0]).kind, NodeKind::InitBlock);
    }
    let build = swift_call_refs(&result, "build");
    assert_eq!(build.len(), 1);
    let owner = swift_owner(&result, build[0]);
    assert_eq!(
        (owner.kind.clone(), owner.name.as_str()),
        (NodeKind::Const, "configured")
    );
}

#[test]
fn test_swift_property_initializer_and_accessor_calls_are_owned() {
    let source = r#"struct Config {
    var size = defaultSize()
    var label: String {
        format(size)
    }
    func defaultSize() -> Int { 1 }
    func format(_ value: Int) -> String { "" }
}
"#;
    let result = SwiftExtractor
        .extract_artifact("config.swift", source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let initializer = swift_call_refs(&result, "defaultSize");
    assert_eq!(initializer.len(), 1);
    let owner = swift_owner(&result, initializer[0]);
    assert_eq!(
        (owner.kind.clone(), owner.name.as_str()),
        (NodeKind::Property, "size")
    );
    let accessor = swift_call_refs(&result, "format");
    assert_eq!(accessor.len(), 1);
    assert_eq!(swift_owner(&result, accessor[0]).name, "label");
}

#[test]
fn test_swift_member_call_sites_point_at_the_member_token() {
    // Minimized from swift-argument-parser's `zshEscaped`: the inner call's
    // receiver is `self`, so a site at the call's start never read
    // `zshEscapingSingleQuotes` and the sealed edge lost its line.
    let source = r#"extension String {
  fileprivate func zshEscapingSingleQuotes() -> String { self }
  fileprivate func zshEscapingMetacharacters() -> String { self }
  fileprivate func zshEscaped() -> String {
    self.zshEscapingSingleQuotes().zshEscapingMetacharacters()
  }
}
"#;
    let result = SwiftExtractor.extract_artifact("Zsh.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    for name in ["zshEscapingSingleQuotes", "zshEscapingMetacharacters"] {
        let calls = swift_call_refs(&result, name);
        assert_eq!(calls.len(), 1, "{name}: {calls:?}");
        assert_eq!(calls[0].line, 4, "{name}");
        assert!(
            swift_site(source, calls[0]).starts_with(name),
            "{name} site: {}",
            swift_site(source, calls[0])
        );
        assert_eq!(swift_owner(&result, calls[0]).name, "zshEscaped");
    }
}

#[test]
fn test_swift_multiline_chain_call_sites_use_their_own_line() {
    let source = r#"struct S {
    func first() -> S { self }
    func second() -> S { self }
    func run() {
        first()
            .second()
    }
}
"#;
    let result = SwiftExtractor
        .extract_artifact("Chain.swift", source)
        .result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let first = swift_call_refs(&result, "first");
    let second = swift_call_refs(&result, "second");
    assert_eq!((first.len(), second.len()), (1, 1));
    assert_eq!(first[0].line, 4);
    assert_eq!(second[0].line, 5);
    assert!(swift_site(source, first[0]).starts_with("first"));
    assert!(swift_site(source, second[0]).starts_with("second"));
}

#[test]
fn test_swift_call_sites_ignore_strings_and_comments() {
    // Calls spelled inside a string literal or a comment are text, not calls.
    let source = r#"func outer() {
    let note = "ghost()"
    // phantom()
    real()
}
func real() {}
"#;
    let result = SwiftExtractor.extract_artifact("lib.swift", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let calls: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::Calls)
        .map(|r| r.reference_name.as_str())
        .collect();
    assert_eq!(calls, ["real"]);
}
