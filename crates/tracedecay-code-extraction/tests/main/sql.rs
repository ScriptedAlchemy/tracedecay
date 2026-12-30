use tracedecay_code_extraction::{
    ExtractedSchemaFactV1, LanguageExtractor, SchemaEvidenceIssueV1, SchemaEvidenceStatusV1,
    SqlExtractor, SqlSchemaActionV1, SqlSchemaObjectKindV1,
};

#[test]
fn schema_evidence_retains_qualified_ddl_in_statement_order() {
    let source = "CREATE TABLE app.users (id INT);\n\
ALTER TABLE app.users ADD COLUMN email TEXT;\n\
DROP TABLE app.legacy;\n\
CREATE VIEW app.active_users AS SELECT id FROM app.users;\n\
ALTER VIEW app.active_users RENAME TO enabled_users;\n\
DROP VIEW app.enabled_users;\n\
CREATE FUNCTION app.user_count() RETURNS INT AS 'SELECT 1' LANGUAGE SQL;\n\
DROP FUNCTION app.user_count();\n";
    let artifact = SqlExtractor.extract_artifact("migrations/001_users.sql", source);
    let evidence = artifact.schema_evidence.expect("SQL schema evidence");
    assert_eq!(
        evidence.status,
        SchemaEvidenceStatusV1::Partial,
        "{evidence:#?}"
    );
    assert_eq!(evidence.issues, vec![SchemaEvidenceIssueV1::ParseError]);

    let changes = evidence
        .facts
        .iter()
        .filter_map(|fact| match fact {
            ExtractedSchemaFactV1::SqlObjectChange {
                statement_order,
                action,
                object_kind,
                qualified_name,
                span,
            } => Some((
                *statement_order,
                *action,
                *object_kind,
                qualified_name.as_str(),
                &source[span.start_byte as usize..span.end_byte as usize],
            )),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(
        changes
            .iter()
            .map(|(order, action, kind, name, _)| (*order, *action, *kind, *name))
            .collect::<Vec<_>>(),
        vec![
            (
                0,
                SqlSchemaActionV1::Create,
                SqlSchemaObjectKindV1::Table,
                "app.users"
            ),
            (
                1,
                SqlSchemaActionV1::Alter,
                SqlSchemaObjectKindV1::Table,
                "app.users"
            ),
            (
                2,
                SqlSchemaActionV1::Drop,
                SqlSchemaObjectKindV1::Table,
                "app.legacy"
            ),
            (
                3,
                SqlSchemaActionV1::Create,
                SqlSchemaObjectKindV1::View,
                "app.active_users"
            ),
            (
                4,
                SqlSchemaActionV1::Alter,
                SqlSchemaObjectKindV1::View,
                "app.active_users"
            ),
            (
                5,
                SqlSchemaActionV1::Drop,
                SqlSchemaObjectKindV1::View,
                "app.enabled_users"
            ),
            (
                6,
                SqlSchemaActionV1::Create,
                SqlSchemaObjectKindV1::Function,
                "app.user_count"
            ),
            (
                7,
                SqlSchemaActionV1::Drop,
                SqlSchemaObjectKindV1::Function,
                "app.user_count"
            ),
        ]
    );
    assert!(changes.iter().all(|(_, _, _, _, text)| !text.is_empty()));

    let routines = SqlExtractor.extract_artifact(
        "migrations/routines.sql",
        "ALTER FUNCTION app.user_count() RENAME TO count_users;\n\
CREATE PROCEDURE app.refresh() LANGUAGE SQL AS 'SELECT 1';",
    );
    let routines = routines.schema_evidence.expect("partial schema evidence");
    assert_eq!(routines.status, SchemaEvidenceStatusV1::Partial);
    assert_eq!(routines.issues, vec![SchemaEvidenceIssueV1::ParseError]);
    assert!(matches!(
        routines.facts.as_slice(),
        [ExtractedSchemaFactV1::SqlObjectChange {
            statement_order: 0,
            action: SqlSchemaActionV1::Create,
            object_kind: SqlSchemaObjectKindV1::Procedure,
            qualified_name,
            ..
        }] if qualified_name == "app.refresh"
    ));

    let unmodeled = SqlExtractor.extract_artifact(
        "migrations/index.sql",
        "CREATE INDEX users_email ON app.users (email);",
    );
    let unmodeled = unmodeled
        .schema_evidence
        .expect("unsupported schema evidence");
    assert!(unmodeled.facts.is_empty());
    assert_eq!(unmodeled.status, SchemaEvidenceStatusV1::Unsupported);
    assert_eq!(
        unmodeled.issues,
        vec![SchemaEvidenceIssueV1::UnsupportedSyntax]
    );

    let dynamic = SqlExtractor.extract_artifact(
        "migrations/dynamic.sql",
        "EXECUTE 'CREATE TABLE app.hidden (id INT)';",
    );
    let dynamic = dynamic
        .schema_evidence
        .expect("unsupported schema evidence");
    assert!(dynamic.facts.is_empty(), "{dynamic:#?}");
    assert_eq!(dynamic.status, SchemaEvidenceStatusV1::Unsupported);
    assert_eq!(
        dynamic.issues,
        vec![
            SchemaEvidenceIssueV1::ParseError,
            SchemaEvidenceIssueV1::UnsupportedSyntax,
        ]
    );
}

#[test]
fn procedure_changes_retain_their_qualified_names_and_source_spans() {
    let create = "CREATE PROCEDURE app.refresh() LANGUAGE SQL AS 'SELECT 1'";
    let drop = "DROP PROCEDURE app.refresh";
    let source = format!("{create};\n{drop};");
    let evidence = SqlExtractor
        .extract_artifact("migrations/refresh.sql", &source)
        .schema_evidence
        .expect("SQL schema evidence");
    assert_eq!(evidence.status, SchemaEvidenceStatusV1::Complete);
    assert!(evidence.issues.is_empty());
    let change = |statement_order, action, statement: &str| {
        let start_byte = source.find(statement).unwrap() as u64;
        ExtractedSchemaFactV1::SqlObjectChange {
            statement_order,
            action,
            object_kind: SqlSchemaObjectKindV1::Procedure,
            qualified_name: "app.refresh".into(),
            span: tracedecay_domain::SourceSpan {
                start_byte,
                end_byte: start_byte + statement.len() as u64,
            },
        }
    };
    assert_eq!(
        evidence.facts,
        [
            change(0, SqlSchemaActionV1::Create, create),
            change(1, SqlSchemaActionV1::Drop, drop),
        ]
    );
}
