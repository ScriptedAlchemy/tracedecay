/// Tree-sitter based Dockerfile source code extractor.
///
/// Parses Dockerfile source files and emits nodes and edges for the code graph.
use tree_sitter::{Node as TsNode, Tree};

use crate::common::local_node_id;
use crate::types::{ComplexityAnalysisV1, Edge, EdgeKind, Node, NodeKind, Visibility};

/// Extracts code graph nodes and edges from Dockerfile source files using tree-sitter.
pub struct DockerfileExtractor;

type ExtractionState<'s> = crate::common::ExtractionState<'s, DockerfileState>;

/// What the dockerfile walk tracks beyond the shared state.
#[derive(Default)]
struct DockerfileState {
    /// COPY --from targets keyed by stage alias or zero-based stage index.
    stage_targets: Vec<(String, String)>,
    stage_count: usize,
}

impl<'s> ExtractionState<'s> {
    fn register_stage_target(&mut self, name: impl Into<String>, id: &str) {
        self.language
            .stage_targets
            .push((name.into(), id.to_string()));
    }

    fn stage_target(&self, name: &str) -> Option<String> {
        self.language
            .stage_targets
            .iter()
            .rev()
            .find(|(candidate, _)| candidate == name)
            .map(|(_, id)| id.clone())
    }
}

impl DockerfileExtractor {
    fn visit_node(state: &mut ExtractionState, node: TsNode<'_>) {
        match node.kind() {
            "from_instruction" => Self::visit_from(state, node),
            "env_instruction" => Self::visit_env(state, node),
            "arg_instruction" => Self::visit_arg(state, node),
            "expose_instruction" => Self::visit_expose(state, node),
            "label_instruction" => Self::visit_label(state, node),
            "copy_instruction" => Self::visit_copy(state, node),
            _ => {}
        }
    }

    /// Extract a FROM instruction.
    ///
    /// `FROM image AS alias` creates a Module node for the named stage.
    /// `FROM image` (no alias) creates a Module node named by stage index.
    ///
    /// When a named stage is created, subsequent instructions until the next
    /// FROM are considered children of that stage.
    fn visit_from(state: &mut ExtractionState, node: TsNode<'_>) {
        let start_line = node.start_position().row as u32;
        let stage_index = state.language.stage_count;
        state.language.stage_count += 1;

        // If there's a previous stage on the stack (not the file root), pop it
        // so the new FROM starts a new scope. The file root is always at index 0.
        if state.node_stack.len() > 1 {
            state.node_stack.pop();
        }

        // Check for AS alias (named stage).
        let alias = node.child_by_field_name("as").map(|n| state.node_text(n));

        let text = state.node_text(node);

        if let Some(alias_name) = alias {
            // Named stage -> Module node.
            let kind = NodeKind::Module;
            let id = local_node_id(&state.file_path, state.source, &kind, alias_name, node);

            let graph_node = Node {
                signature: Some(text.trim().to_string()),
                ..state.declaration(kind, alias_name, node)
            };
            state.nodes.push(graph_node);
            state.register_stage_target(stage_index.to_string(), &id);
            state.register_stage_target(alias_name, &id);

            if let Some(parent_id) = state.parent_node_id() {
                state.edges.push(Edge {
                    source: parent_id.to_string(),
                    target: id.clone(),
                    kind: EdgeKind::Contains,
                    line: Some(start_line),
                });
            }

            // Push stage onto the stack so subsequent instructions belong to it.
            state.node_stack.push((alias_name.to_string(), id));
        } else {
            // Unnamed stage -> synthetic Module node keyed by stage index.
            let stage_name = format!("stage{stage_index}");
            let kind = NodeKind::Module;
            let id = local_node_id(&state.file_path, state.source, &kind, &stage_name, node);

            let graph_node = Node {
                signature: Some(text.trim().to_string()),
                ..state.declaration(kind, stage_name.clone(), node)
            };
            state.nodes.push(graph_node);
            state.register_stage_target(stage_index.to_string(), &id);

            if let Some(parent_id) = state.parent_node_id() {
                state.edges.push(Edge {
                    source: parent_id.to_string(),
                    target: id.clone(),
                    kind: EdgeKind::Contains,
                    line: Some(start_line),
                });
            }

            // Push stage onto the stack so subsequent instructions belong to it.
            state.node_stack.push((stage_name, id));
        }
    }

    /// Extract ENV instruction variables as Const nodes.
    ///
    /// Each `env_pair` child has a `name` field and a `value` field.
    fn visit_env(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "env_pair" {
                Self::extract_env_pair(state, child);
            }
        }
    }

    /// Extract a single `env_pair` as a Const node.
    fn extract_env_pair(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = match node.child_by_field_name("name") {
            Some(n) => state.node_text(n),
            None => return,
        };

        let text = state.node_text(node);

        let graph_node = Node {
            signature: Some(format!("ENV {}", text.trim())),
            ..state.declaration(NodeKind::Const, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract ARG instruction as a Const node.
    ///
    /// `arg_instruction` has a `name` field (the variable name) and an optional
    /// `default` field (the default value).
    fn visit_arg(state: &mut ExtractionState, node: TsNode<'_>) {
        let name = match node.child_by_field_name("name") {
            Some(n) => state.node_text(n),
            None => return,
        };

        let text = state.node_text(node);

        let graph_node = Node {
            signature: Some(text.trim().to_string()),
            ..state.declaration(NodeKind::Const, name, node)
        };
        state.push_declaration(graph_node);
    }

    /// Extract EXPOSE instruction ports as Field nodes.
    fn visit_expose(state: &mut ExtractionState, node: TsNode<'_>) {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "expose_port" {
                let port_text = state.node_text(child);

                let graph_node = Node {
                    signature: Some(state.node_text(node).trim().to_string()),
                    ..state.declaration(NodeKind::Field, port_text, child)
                };
                state.push_declaration(graph_node);
            }
        }
    }

    /// Extract LABEL instruction key-value pairs as Field nodes.
    fn visit_label(state: &mut ExtractionState, node: TsNode<'_>) {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.kind() == "label_pair" {
                    let key = if let Some(n) = child.child_by_field_name("key") {
                        state.node_text(n)
                    } else {
                        if !cursor.goto_next_sibling() {
                            break;
                        }
                        continue;
                    };

                    let start_line = child.start_position().row as u32;
                    let end_line = child.end_position().row as u32;
                    let start_column = child.start_position().column as u32;
                    let end_column = child.end_position().column as u32;
                    let text = state.node_text(child);
                    let qualified_name = format!("{}::{}", state.qualified_prefix(), key);
                    let id =
                        local_node_id(&state.file_path, state.source, &NodeKind::Field, key, child);

                    let graph_node = Node {
                        id: id.clone(),
                        kind: NodeKind::Field,
                        name: key.to_string(),
                        qualified_name,
                        file_path: state.file_path.clone(),
                        start_line,
                        attrs_start_line: start_line,
                        end_line,
                        start_column,
                        end_column,
                        signature: Some(format!("LABEL {}", text.trim())),
                        docstring: None,
                        visibility: Visibility::Pub,
                        is_async: false,
                        branches: 0,
                        loops: 0,
                        returns: 0,
                        max_nesting: 0,
                        unsafe_blocks: 0,
                        unchecked_calls: 0,
                        assertions: 0,
                        complexity_analysis: ComplexityAnalysisV1::Complete,
                        updated_at: state.timestamp,
                        parent_id: None,
                    };
                    state.nodes.push(graph_node);

                    if let Some(parent_id) = state.parent_node_id() {
                        state.edges.push(Edge {
                            source: parent_id.to_string(),
                            target: id,
                            kind: EdgeKind::Contains,
                            line: Some(start_line),
                        });
                    }
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// Extract COPY instruction, looking for `--from=STAGE` references.
    ///
    /// `COPY --from=builder ...` creates a Uses edge from the current stage
    /// (or file) to the referenced stage.
    fn visit_copy(state: &mut ExtractionState, node: TsNode<'_>) {
        let start_line = node.start_position().row as u32;

        for child in node.children(&mut node.walk()) {
            if child.kind() == "param" {
                let param_text = state.node_text(child);
                if let Some(stage_name) = param_text.strip_prefix("--from=") {
                    let target = if let Some(target) = state.stage_target(stage_name) {
                        target
                    } else {
                        let id = local_node_id(
                            &state.file_path,
                            state.source,
                            &NodeKind::Use,
                            stage_name,
                            node,
                        );
                        let text = state.node_text(node);
                        state.nodes.push(Node {
                            signature: Some(text.trim().to_string()),
                            ..state.declaration(NodeKind::Use, stage_name, node)
                        });
                        id
                    };

                    if let Some(parent_id) = state.parent_node_id() {
                        state.edges.push(Edge {
                            source: parent_id.to_string(),
                            target,
                            kind: EdgeKind::Uses,
                            line: Some(start_line),
                        });
                    }
                }
            }
        }
    }
}

impl crate::LanguageExtractor for DockerfileExtractor {
    fn extensions(&self) -> &[&str] {
        &["dockerfile", "Dockerfile"]
    }

    fn language_name(&self) -> &'static str {
        "Dockerfile"
    }

    fn extract_parsed_artifact_prepared(
        &self,
        file_path: &str,
        source: &str,
        _parsed_source: &str,
        tree: &Tree,
        scope: crate::parsed_extraction::ParsedExtractionScope<'_>,
    ) -> crate::parsed_extraction::ParsedExtractionArtifactV1 {
        crate::parsed_extraction::ParsedExtractionArtifactV1::from_parsed(
            crate::common::extract_root_children(file_path, source, tree, scope, Self::visit_node),
        )
    }
}
