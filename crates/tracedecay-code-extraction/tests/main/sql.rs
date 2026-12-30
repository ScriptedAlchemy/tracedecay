use tracedecay_code_extraction::{LanguageExtractor, SqlExtractor};
use tracedecay_domain::NodeKind;

#[test]
fn ddl_declarations_keep_the_local_name_and_qualified_signature() {
    let source = "CREATE TABLE app.users (id INT);\nDROP TABLE app.users;\n";
    let result = SqlExtractor
        .extract_artifact("migration.sql", source)
        .result;
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    let objects: Vec<_> = result
        .nodes
        .iter()
        .filter(|node| node.kind == NodeKind::Class)
        .map(|node| {
            (
                node.name.as_str(),
                node.start_line,
                node.signature.as_deref(),
            )
        })
        .collect();
    assert_eq!(
        objects,
        [
            ("users", 0, Some("CREATE TABLE app.users (id INT)")),
            ("users", 1, Some("DROP TABLE app.users"))
        ]
    );
}
