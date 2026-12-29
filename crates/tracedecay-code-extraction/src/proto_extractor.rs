/// Tree-sitter based Protobuf source code extractor.
///
/// Parses `.proto` files and emits nodes and edges for the code graph.
use std::time::Instant;

use tree_sitter::{Node as TsNode, Tree};

use crate::common::{clean_c_comment, docstring_from_preceding_comments};
use crate::traversal::find_direct_child_by_kind;
use crate::types::{ExtractionResult, Node, NodeKind};
use crate::{
    ExtractedSchemaEvidenceV1, ExtractedSchemaFactV1, ExtractionArtifactV1, SchemaEvidenceIssueV1,
    SchemaEvidenceLanguageV1, SchemaEvidenceStatusV1,
};

/// Extracts code graph nodes and edges from Protobuf source files using tree-sitter.
pub struct ProtoExtractor;

type ExtractionState<'s> = crate::common::ExtractionState<'s, ProtoState>;

/// What the proto walk tracks beyond the shared state.
#[derive(Default)]
struct ProtoState {
    schema_facts: Vec<ExtractedSchemaFactV1>,
    schema_issues: Vec<SchemaEvidenceIssueV1>,
    package: Option<String>,
}

impl<'s> ExtractionState<'s> {
    fn schema_prefix(&self) -> String {
        self.language
            .package
            .iter()
            .map(String::as_str)
            .chain(
                self.node_stack
                    .iter()
                    .skip(1)
                    .map(|(name, _)| name.as_str()),
            )
            .collect::<Vec<_>>()
            .join(".")
    }
}

impl ProtoExtractor {
    fn extract_tree_artifact(
        file_path: &str,
        source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtractionArtifactV1 {
        let start = Instant::now();
        let mut state = ExtractionState::new(file_path, source);
        state.language.package = find_direct_child_by_kind(tree.root_node(), "package")
            .and_then(|package| find_direct_child_by_kind(package, "fullIdent"))
            .map(|full_ident| state.node_text(full_ident).to_owned());
        if tree.root_node().has_error() {
            state
                .language
                .schema_issues
                .push(SchemaEvidenceIssueV1::ParseError);
        }

        state.open_file(source, tree);

        let metrics = crate::parsed_extraction::visit_root_children(tree, scope, |child| {
            Self::visit_node(&mut state, child);
        });

        state.node_stack.pop();

        crate::parsed_extraction::ParsedExtractionArtifactV1::complete(
            Self::build_artifact(state, start),
            scope,
            metrics,
        )
    }

    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "package" => Self::visit_package(state, node),
            "import" => Self::visit_import(state, node),
            "message" => Self::visit_message(state, node),
            "enum" => Self::visit_enum(state, node),
            "service" => Self::visit_service(state, node),
            _ => {}
        }
    }

    /// Extract a `package` declaration.
    fn visit_package(state: &mut ExtractionState, node: TsNode<'_>) {
        // package -> fullIdent -> ident
        let name = find_direct_child_by_kind(node, "fullIdent")
            .and_then(|fi| find_direct_child_by_kind(fi, "ident"))
            .map_or_else(
                || "<unknown>".to_string(),
                |n| state.node_text(n).to_string(),
            );
        state.language.package = find_direct_child_by_kind(node, "fullIdent")
            .map(|full_ident| state.node_text(full_ident).to_owned());

        let signature = Some(
            state
                .node_text(node)
                .trim_end_matches(';')
                .trim()
                .to_string(),
        );

        let graph_node = Node {
            signature,
            ..state.declaration(NodeKind::Package, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract an `import` statement.
    fn visit_import(state: &mut ExtractionState, node: TsNode<'_>) {
        // import -> strLit (the quoted path)
        let name = find_direct_child_by_kind(node, "strLit").map_or_else(
            || "<unknown>".to_string(),
            |n| {
                let text = state.node_text(n);
                text.trim_matches('"').trim_matches('\'').to_string()
            },
        );

        let signature = Some(
            state
                .node_text(node)
                .trim_end_matches(';')
                .trim()
                .to_string(),
        );

        let graph_node = Node {
            signature,
            ..state.declaration(NodeKind::Use, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract a `message` definition.
    fn visit_message(state: &mut ExtractionState, node: TsNode<'_>) {
        // message -> messageName -> ident, messageBody -> (field | message | oneof | enum | ...)
        let name = find_direct_child_by_kind(node, "messageName")
            .and_then(|mn| find_direct_child_by_kind(mn, "ident"))
            .map_or_else(
                || "<anonymous>".to_string(),
                |n| state.node_text(n).to_string(),
            );

        let docstring = Self::extract_docstring(state, node);
        let signature = Some(format!("message {name}"));
        state
            .language
            .schema_facts
            .push(ExtractedSchemaFactV1::ProtobufMessage {
                qualified_name: qualified_schema_name(&state.schema_prefix(), &name),
                span: source_span(node),
            });

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(NodeKind::ProtoMessage, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name, id));
        if let Some(body) = find_direct_child_by_kind(node, "messageBody") {
            Self::visit_message_body(state, body);
        }
        state.node_stack.pop();
    }

    /// Visit the body of a message, extracting fields, nested messages, enums, and oneofs.
    fn visit_message_body(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "field" => Self::visit_field(state, child),
                "mapField" => Self::visit_map_field(state, child),
                "message" => Self::visit_message(state, child),
                "enum" => Self::visit_enum(state, child),
                "oneof" => Self::visit_oneof(state, child),
                _ => {}
            }
        }
    }

    /// Extract a field declaration within a message.
    fn visit_field(state: &mut ExtractionState, node: TsNode<'_>) {
        // field -> type, fieldName -> ident, `=`, fieldNumber -> intLit
        let name = find_direct_child_by_kind(node, "fieldName")
            .and_then(|fn_node| find_direct_child_by_kind(fn_node, "ident"))
            .map_or_else(
                || "<anonymous>".to_string(),
                |n| state.node_text(n).to_string(),
            );

        let type_text = find_direct_child_by_kind(node, "type")
            .map_or_else(|| "unknown".to_string(), |n| state.node_text(n).to_string());

        let field_number = find_direct_child_by_kind(node, "fieldNumber")
            .and_then(|fn_node| find_direct_child_by_kind(fn_node, "intLit"))
            .map_or_else(|| "?".to_string(), |n| state.node_text(n).to_string());
        Self::record_field_fact(state, node, &name, &type_text, &field_number);

        let signature = Some(format!("{type_text} {name} = {field_number}"));

        let graph_node = Node {
            signature,
            ..state.declaration(NodeKind::Field, name, node)
        };
        state.push_declaration(graph_node);
    }

    fn visit_map_field(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = find_direct_child_by_kind(node, "mapName")
            .and_then(|map_name| find_direct_child_by_kind(map_name, "ident"))
            .map_or_else(
                || "<anonymous>".to_owned(),
                |n| state.node_text(n).to_owned(),
            );
        let key_type =
            find_direct_child_by_kind(node, "keyType").map_or("unknown", |n| state.node_text(n));
        let value_type =
            find_direct_child_by_kind(node, "type").map_or("unknown", |n| state.node_text(n));
        let field_number = find_direct_child_by_kind(node, "fieldNumber")
            .and_then(|field_number| find_direct_child_by_kind(field_number, "intLit"))
            .map_or("?", |n| state.node_text(n));
        Self::record_field_fact(
            state,
            node,
            &name,
            &format!("map<{key_type},{value_type}>"),
            field_number,
        );
    }

    fn record_field_fact(
        state: &mut ExtractionState<'_>,
        node: TsNode<'_>,
        name: &str,
        type_name: &str,
        field_number: &str,
    ) {
        let Ok(tag) = field_number.parse::<u32>() else {
            state
                .language
                .schema_issues
                .push(SchemaEvidenceIssueV1::ParseError);
            return;
        };
        if name.starts_with('<') || type_name == "unknown" {
            state
                .language
                .schema_issues
                .push(SchemaEvidenceIssueV1::ParseError);
            return;
        }
        state
            .language
            .schema_facts
            .push(ExtractedSchemaFactV1::ProtobufField {
                message_qualified_name: state.schema_prefix(),
                name: name.to_owned(),
                type_name: type_name.to_owned(),
                tag,
                span: source_span(node),
            });
    }

    /// Extract an `enum` definition.
    fn visit_enum(state: &mut ExtractionState, node: TsNode<'_>) {
        state
            .language
            .schema_issues
            .push(SchemaEvidenceIssueV1::UnsupportedSyntax);
        // enum -> enumName -> ident, enumBody -> enumField*
        let name = find_direct_child_by_kind(node, "enumName")
            .and_then(|en| find_direct_child_by_kind(en, "ident"))
            .map_or_else(
                || "<anonymous>".to_string(),
                |n| state.node_text(n).to_string(),
            );

        let docstring = Self::extract_docstring(state, node);
        let signature = Some(format!("enum {name}"));

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(NodeKind::Enum, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name, id));
        if let Some(body) = find_direct_child_by_kind(node, "enumBody") {
            Self::visit_enum_body(state, body);
        }
        state.node_stack.pop();
    }

    /// Visit the body of an enum, extracting variants.
    fn visit_enum_body(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "enumField" {
                Self::visit_enum_field(state, child);
            }
        }
    }

    /// Extract an enum variant (enumField).
    fn visit_enum_field(state: &mut ExtractionState, node: TsNode<'_>) {
        // enumField -> ident, intLit
        let name = find_direct_child_by_kind(node, "ident").map_or_else(
            || "<anonymous>".to_string(),
            |n| state.node_text(n).to_string(),
        );

        let value = find_direct_child_by_kind(node, "intLit")
            .map_or_else(|| "?".to_string(), |n| state.node_text(n).to_string());

        let signature = Some(format!("{name} = {value}"));

        let graph_node = Node {
            signature,
            ..state.declaration(NodeKind::EnumVariant, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract a `service` definition.
    fn visit_service(state: &mut ExtractionState, node: TsNode<'_>) {
        // service -> serviceName -> ident, rpc*
        let name = find_direct_child_by_kind(node, "serviceName")
            .and_then(|sn| find_direct_child_by_kind(sn, "ident"))
            .map_or_else(
                || "<anonymous>".to_string(),
                |n| state.node_text(n).to_string(),
            );

        let docstring = Self::extract_docstring(state, node);
        let signature = Some(format!("service {name}"));
        state
            .language
            .schema_facts
            .push(ExtractedSchemaFactV1::ProtobufService {
                qualified_name: qualified_schema_name(&state.schema_prefix(), &name),
                span: source_span(node),
            });

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(NodeKind::ProtoService, name.clone(), node)
        };
        let id = graph_node.id.clone();
        state.push_declaration(graph_node);

        state.node_stack.push((name, id));
        Self::visit_service_body(state, node);
        state.node_stack.pop();
    }

    /// Visit the children of a service node, extracting rpc methods.
    fn visit_service_body(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "rpc" {
                Self::visit_rpc(state, child);
            }
        }
    }

    /// Extract an `rpc` method definition within a service.
    fn visit_rpc(state: &mut ExtractionState, node: TsNode<'_>) {
        // rpc -> rpcName -> ident, enumMessageType (request), enumMessageType (response)
        let name = find_direct_child_by_kind(node, "rpcName")
            .and_then(|rn| find_direct_child_by_kind(rn, "ident"))
            .map_or_else(
                || "<anonymous>".to_string(),
                |n| state.node_text(n).to_string(),
            );

        let docstring = Self::extract_docstring(state, node);

        let text = state.node_text(node);
        let signature = text
            .lines()
            .next()
            .map(|l| l.trim().trim_end_matches(';').trim().to_string())
            .filter(|l| !l.is_empty());
        let mut cursor = node.walk();
        let mut message_types = node
            .named_children(&mut cursor)
            .filter(|child| child.kind() == "enumMessageType")
            .map(|child| state.node_text(child).trim().to_owned());
        match (message_types.next(), message_types.next()) {
            (Some(request_type), Some(response_type)) if !name.starts_with('<') => {
                state
                    .language
                    .schema_facts
                    .push(ExtractedSchemaFactV1::ProtobufRpc {
                        service_qualified_name: state.schema_prefix(),
                        name: name.clone(),
                        request_type,
                        response_type,
                        span: source_span(node),
                    });
            }
            _ => state
                .language
                .schema_issues
                .push(SchemaEvidenceIssueV1::ParseError),
        }

        let graph_node = Node {
            signature,
            docstring,
            ..state.declaration(NodeKind::ProtoRpc, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract a `oneof` block, visiting its fields.
    fn visit_oneof(state: &mut ExtractionState, node: TsNode<'_>) {
        // oneof -> oneofName -> ident, oneofField*
        // We extract the oneof fields as regular fields.
        for child in node.children(&mut node.walk()) {
            if child.kind() == "oneofField" {
                Self::visit_field(state, child);
            }
        }
    }

    /// Protobuf documents definitions with the comments directly above them.
    fn extract_docstring(state: &ExtractionState, node: TsNode<'_>) -> Option<String> {
        docstring_from_preceding_comments(state.source, node, clean_c_comment)
    }

    fn build_artifact(state: ExtractionState<'_>, start: Instant) -> ExtractionArtifactV1 {
        let status = if state.language.schema_issues.is_empty() {
            SchemaEvidenceStatusV1::Complete
        } else {
            SchemaEvidenceStatusV1::Partial
        };
        let mut artifact = ExtractionArtifactV1 {
            result: ExtractionResult {
                nodes: state.nodes,
                edges: state.edges,
                unresolved_refs: Vec::new(),
                errors: state.errors,
                duration_ms: start.elapsed().as_millis() as u64,
            },
            imports: Vec::new(),
            callable_arities: Vec::new(),
            go_method_sets: Vec::new(),
            typescript_types: Vec::new(),
            schema_evidence: Some(ExtractedSchemaEvidenceV1 {
                logical_path: state.file_path,
                language: SchemaEvidenceLanguageV1::Protobuf,
                status,
                issues: state.language.schema_issues,
                facts: state.language.schema_facts,
            }),
        };
        artifact.canonicalize_order();
        artifact
    }
}

fn source_span(node: TsNode<'_>) -> tracedecay_domain::SourceSpan {
    tracedecay_domain::SourceSpan {
        start_byte: node.start_byte() as u64,
        end_byte: node.end_byte() as u64,
    }
}

fn qualified_schema_name(prefix: &str, name: &str) -> String {
    if prefix.is_empty() {
        name.to_owned()
    } else {
        format!("{prefix}.{name}")
    }
}

impl crate::LanguageExtractor for ProtoExtractor {
    fn extensions(&self) -> &[&str] {
        &["proto"]
    }

    fn language_name(&self) -> &'static str {
        "Protobuf"
    }

    fn extract_parsed_artifact_prepared(
        &self,
        file_path: &str,
        source: &str,
        _parsed_source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtractionArtifactV1 {
        if matches!(
            scope,
            crate::parsed_extraction::ParsedExtractionScope::ChangedRegions(_)
        ) {
            let full = Self::extract_tree_artifact(
                file_path,
                source,
                tree,
                crate::parsed_extraction::ParsedExtractionScope::FullDocument,
            );
            return crate::parsed_extraction::ParsedExtractionArtifactV1::reset(
                full.artifact,
                crate::parsed_extraction::ParsedExtractionResetReason::ChangedRootIdentity,
                source.len(),
            );
        }
        Self::extract_tree_artifact(file_path, source, tree, scope)
    }
}
