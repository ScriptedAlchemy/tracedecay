use tracedecay_code_extraction::LanguageRegistry;
use tracedecay_code_extraction::graph::*;

#[test]
fn test_extract_derive_macros() {
    let source = r#"
#[derive(Debug, Clone, Serialize)]
pub struct Config { pub name: String }
"#;
    let result = crate::extract("src/config.rs", source).result;
    let derives: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::DerivesMacro)
        .collect();
    let names: Vec<&str> = derives.iter().map(|r| r.reference_name.as_str()).collect();
    assert_eq!(names, ["Clone", "Debug", "Serialize"]);
}

#[test]
fn test_qualified_names() {
    let source = r#"
mod server {
    pub fn handle_request() {}
}
"#;
    let result = crate::extract("src/lib.rs", source).result;
    let fns: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Function)
        .collect();
    assert_eq!(fns.len(), 1);
    assert_eq!(fns[0].qualified_name, "src/lib.rs::server::handle_request");
}

#[test]
fn test_language_registry_dispatches_by_extension() {
    let registry = LanguageRegistry::new();
    let language = |path: &str| registry.extractor_for_file(path).map(|e| e.language_name());
    assert_eq!(language("Main.scala"), Some("Scala"));
    assert_eq!(language("src/com/example/App.scala"), Some("Scala"));
    assert_eq!(language("script.sc"), Some("Scala"));
    assert_eq!(language("style.css"), None);
    assert_eq!(language("README.unknown"), None);
}

/// Every language is linked with its grammar, including those whose own suite
/// a smaller feature set leaves out.
#[test]
fn every_registered_extension_reads_an_empty_file() {
    for extension in LanguageRegistry.supported_extensions() {
        let path = format!("empty.{extension}");
        let (artifact, _) = crate::extractor_for(&path)
            .read(&path, "", 0)
            .unwrap_or_else(|error| panic!("{path}: {error}"));
        assert_eq!(artifact.result.errors, [""; 0], "{path}");
        assert_eq!(artifact.result.nodes[0].kind, NodeKind::File, "{path}");
    }
}

#[cfg(feature = "lang-haskell")]
#[test]
fn haskell_unicode_constructors_and_qualified_imports() {
    let source = "module Demo where\nimport qualified Δ.Tools as T\ndata Ωmega = Done\n";
    let result = crate::extract("Demo.hs", source).result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let names: Vec<_> = result
        .nodes
        .iter()
        .map(|node| (&node.kind, node.name.as_str()))
        .collect();
    assert!(names.contains(&(&NodeKind::Use, "Δ.Tools")), "{names:?}");
    assert!(names.contains(&(&NodeKind::Class, "Ωmega")), "{names:?}");
}
