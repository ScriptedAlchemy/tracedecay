//! Test attribution risk over a verified graph.

use serde_json::Value;
use tracedecay_contracts::graph_tool::{GraphToolCompletionV1, GraphToolResultV1};
use tracedecay_contracts::retrieval::TestRiskSurfaceRequestV1;
use tracedecay_domain::errors::Result;
use tracedecay_graph_query::VerifiedGraphQuery;

use crate::handlers::graph::graph_tool_completion;
use crate::handlers::support::decode_primitive_request;

#[tracing::instrument(name = "mcp.health.test_risk.total", level = "trace", skip_all)]
pub async fn compute_test_risk(
    graph: &VerifiedGraphQuery,
    args: Value,
    scope_prefix: Option<&str>,
) -> Result<GraphToolCompletionV1> {
    let request: TestRiskSurfaceRequestV1 =
        decode_primitive_request(&args, "tracedecay_test_risk")?;
    let limit = request.limit.map_or(20, |v| v.min(200) as usize);
    let path_prefix = request.path.as_deref().or(scope_prefix);
    let include_tested = request.include_tested.unwrap_or(false);

    let report = tracing::Instrument::instrument(
        tracedecay_graph_query::test_risk::analyze_test_risk(
            graph,
            path_prefix,
            include_tested,
            limit,
        ),
        tracing::trace_span!("mcp.health.test_risk.graph"),
    )
    .await?;
    Ok(graph_tool_completion(
        GraphToolResultV1::TestRisk(report),
        Vec::new(),
    ))
}
