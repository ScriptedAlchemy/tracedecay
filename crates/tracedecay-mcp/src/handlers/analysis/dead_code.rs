//! `tracedecay_dead_code`, symbols with no incoming edges.

use tracedecay_contracts::retrieval::{
    DeadCodeResultV1, DeadCodeSurfaceRequestV1, DeadCodeSymbolV1,
};
use tracedecay_graph_query::queries::dead_code_supports_kind;

use super::*;

#[tracing::instrument(name = "mcp.analysis.dead_code.total", level = "trace", skip_all)]
pub(super) async fn compute_dead_code(
    graph: &tracedecay_graph_query::VerifiedGraphQuery,
    args: Value,
    scope_prefix: Option<&str>,
) -> Result<GraphToolCompletionV1> {
    let request: DeadCodeSurfaceRequestV1 =
        decode_primitive_request(&args, "tracedecay_dead_code")?;
    let kinds: Vec<NodeKind> = match &request.kinds {
        Some(kinds) => kinds
            .iter()
            .map(|kind| {
                NodeKind::from_str(kind).ok_or_else(|| {
                    unknown_node_kind("tracedecay_dead_code", kind, dead_code_supports_kind)
                })
            })
            .collect::<Result<_>>()?,
        None => vec![NodeKind::Function, NodeKind::Method],
    };
    let include_public = request.include_public.unwrap_or(false);
    let limit = request
        .limit
        .map_or(100, |value| value.clamp(1, 1_000) as usize);
    let path_prefix = request.path.as_deref().or(scope_prefix);
    let dead = tracing::Instrument::instrument(
        graph.find_dead_code(&kinds, include_public, path_prefix, limit),
        tracing::trace_span!("mcp.analysis.dead_code.graph"),
    )
    .await?;
    let symbols = {
        let _span = tracing::trace_span!("mcp.analysis.dead_code.compute").entered();
        {
            let mut symbols = Vec::with_capacity(dead.len());
            for symbol in dead {
                let binding = symbol
                    .binding
                    .ok_or_else(|| TraceDecayError::ProjectRoute {
                        reason_code: "verified-dead-code-evidence-incomplete".to_owned(),
                        retryable: false,
                        detail: "a dead-code candidate has no generation-pinned file binding"
                            .to_owned(),
                        typed_detail: None,
                    })?;
                let file = binding
                    .logical_path
                    .ok_or_else(|| TraceDecayError::ProjectRoute {
                        reason_code: "verified-dead-code-evidence-incomplete".to_owned(),
                        retryable: false,
                        detail: "a dead-code candidate has no generation-pinned logical path"
                            .to_owned(),
                        typed_detail: None,
                    })?;
                let metadata = symbol
                    .metadata
                    .ok_or_else(|| TraceDecayError::ProjectRoute {
                        reason_code: "verified-dead-code-evidence-incomplete".to_owned(),
                        retryable: false,
                        detail: "a dead-code candidate has no extraction-attested symbol metadata"
                            .to_owned(),
                        typed_detail: None,
                    })?;
                symbols.push(DeadCodeSymbolV1 {
                    id: symbol.occurrence.as_str().to_owned(),
                    name: metadata.simple_name,
                    kind: metadata.kind,
                    file,
                    line: user_line(metadata.start_line),
                    signature: metadata.signature,
                });
            }
            symbols
        }
    };
    let touched_files = unique_file_paths(symbols.iter().map(|symbol| symbol.file.as_str()));
    Ok(graph_tool_completion(
        GraphToolResultV1::DeadCode(DeadCodeResultV1 {
            dead_code_count: symbols.len() as u64,
            symbols,
            freshness: None,
        }),
        touched_files,
    ))
}
