//! Rust-owned schema bundle for the dashboard wire boundary.

use schemars::JsonSchema;
use schemars::generate::SchemaSettings;
use tracedecay_api::read_model::multi_root::{MultiRootCapabilityV1, MultiRootQueryReadModelV1};
use tracedecay_contracts::feedback::{
    FeedbackProximityReadRequestV1, FeedbackProximityReadResultV1,
};
use tracedecay_contracts::retained_surfaces::{
    AutomationRunProblemV1, AutomationRunResultV1, FactStoreCurateRequestV1,
    FactStoreCurateResultV1,
};
use tracedecay_contracts::retrieval::{AnalyticsHintsPayloadV1, SimilarResultV1};
use tracedecay_contracts::{
    AuthorizedScopeSet, CostsReadModelV1, MultiRootExecuteRequestV1, MultiRootScopeSetCasRequestV1,
    MultiRootScopeSetCasResultV1, MultiRootScopeSetReadRequestV1, ObservatoryReadModelV1,
};

use super::analytics_api::{
    AnalyticsAgentsPayloadV1, AnalyticsDiagnosticsPayloadV1, AnalyticsOverviewPayloadV1,
    AnalyticsSubagentTreePayloadV1, AnalyticsUnderusedPayloadV1, AnalyticsUsageSummaryV1,
};
use super::automation_fact_receipts_api::AutomaticFactReceiptsPayloadV1;
use super::automation_jobs_api::AutomationJobsPayloadV1;
use super::automation_outcomes_api::AutomationOutcomesPayloadV1;
use super::automation_run_api::{
    AutomationRunArtifactPayloadV1, AutomationRunArtifactsPayloadV1, AutomationRunsPayloadV1,
};
use super::automation_scheduler_api::AutomationSchedulerStatusV1;
use super::automation_skills_api::AutomationSkillsPayloadV1;
use super::code_read_api::RevisionPairUnionLayoutV1;
use super::delivery_api::{DeliveryInboxV1, DeliveryOverviewV1};
use super::doctor_findings_api::DoctorFindingsPayloadV1;
use super::explorer_api::{ExplorerQueryEventV1, ExplorerReadContextV1, ExplorerSessionSizeV1};
use super::graph_service::{
    GraphNeighborsPayloadV1, GraphNodePayloadV1, GraphOverviewPayloadV1, GraphPathPayloadV1,
    GraphSearchPayloadV1, GraphSubgraphPayloadV1,
};
use super::graph_structure_api::{
    CallChainMeasurementV1, FactMatchesMeasurementV1, NodeSessionsMeasurementV1,
    ReachabilityMeasurementV1, StrataMeasurementV1, StructureReadV1, TestMapMeasurementV1,
    VerifiedDirectoryMeasurementV1, VerifiedDirectoryParamsV1, VerifiedFileMeasurementV1,
    VerifiedFileParamsV1, registered_route_contracts,
};
use super::lcm_api::{
    LcmOverviewPayloadV1, LcmSearchPayloadV1, LcmSessionPayloadV1, LcmTimelinePayloadV1,
};
use super::loom_api::LoomTemporalPayloadV1;
use super::memory_api::{
    MemoryFactDetailPayloadV1, MemoryOverviewPayloadV1, MemoryStatusPayloadV1,
    MemoryTrustHistoryPayloadV1,
};
use super::memory_service::{
    MemoryOplogPayloadV1, MemoryProjectionPayloadV1, MemorySimilarityPayloadV1,
};
use super::projects::{ProjectContextPayloadV1, ProjectsPayloadV1};
use super::read_model::{DASHBOARD_SCHEMA_REVISION_V1, DashboardEnvelopeV1};
use super::remote_status_api::RemoteOperationalStatusPayloadV1;
use super::savings_api::{SavingsModelsPayloadV1, SavingsOverviewPayloadV1};
use super::settings_api::{
    CodeIndexWorkerSettingsPatch, ProjectSettingsPatch, ProjectSettingsPatchResponseV1,
    SettingsPayloadV1, UserSettingsPatch,
};
use super::storage_telemetry_api::StorageTelemetryPayloadV1;
use crate::application::feedback::observations::FeedbackObservationReadModelV1;
use tracedecay_api::configuration::DashboardConfigurationRefusalV1;
use tracedecay_contracts::code_index_freshness::CodeIndexFreshnessPayloadV1;

#[derive(JsonSchema)]
#[allow(dead_code)]
struct DashboardContractCatalogV1 {
    envelope: DashboardEnvelopeV1<DashboardPayloadMarkerV1>,
    storage_telemetry: StorageTelemetryPayloadV1,
    doctor_findings: DoctorFindingsPayloadV1,
    remote_operational_status: RemoteOperationalStatusPayloadV1,
    explorer_query_event: ExplorerQueryEventV1,
    explorer_session_size: DashboardEnvelopeV1<Option<ExplorerSessionSizeV1>>,
    explorer_read_context: DashboardEnvelopeV1<Option<ExplorerReadContextV1>>,
    projects: DashboardEnvelopeV1<ProjectsPayloadV1>,
    project_context: DashboardEnvelopeV1<ProjectContextPayloadV1>,
    graph_overview: DashboardEnvelopeV1<Option<GraphOverviewPayloadV1>>,
    graph_search: DashboardEnvelopeV1<Option<GraphSearchPayloadV1>>,
    graph_node: DashboardEnvelopeV1<Option<GraphNodePayloadV1>>,
    graph_neighbors: DashboardEnvelopeV1<Option<GraphNeighborsPayloadV1>>,
    graph_subgraph: DashboardEnvelopeV1<Option<GraphSubgraphPayloadV1>>,
    graph_path: DashboardEnvelopeV1<Option<GraphPathPayloadV1>>,
    shared_code_family: DashboardEnvelopeV1<Option<SimilarResultV1>>,
    revision_pair_union_layout: DashboardEnvelopeV1<Option<RevisionPairUnionLayoutV1>>,
    memory_overview: DashboardEnvelopeV1<Option<MemoryOverviewPayloadV1>>,
    memory_status: DashboardEnvelopeV1<Option<MemoryStatusPayloadV1>>,
    memory_fact_detail: DashboardEnvelopeV1<Option<MemoryFactDetailPayloadV1>>,
    memory_trust_history: MemoryTrustHistoryPayloadV1,
    memory_projection: MemoryProjectionPayloadV1,
    memory_similarity: MemorySimilarityPayloadV1,
    memory_oplog: MemoryOplogPayloadV1,
    analytics_overview: DashboardEnvelopeV1<Option<AnalyticsOverviewPayloadV1>>,
    analytics_usage: DashboardEnvelopeV1<Option<AnalyticsUsageSummaryV1>>,
    analytics_agents: DashboardEnvelopeV1<Option<AnalyticsAgentsPayloadV1>>,
    analytics_subagent_tree: DashboardEnvelopeV1<Option<AnalyticsSubagentTreePayloadV1>>,
    analytics_hints: DashboardEnvelopeV1<Option<AnalyticsHintsPayloadV1>>,
    analytics_underused: DashboardEnvelopeV1<Option<AnalyticsUnderusedPayloadV1>>,
    analytics_diagnostics: DashboardEnvelopeV1<Option<AnalyticsDiagnosticsPayloadV1>>,
    savings_overview: DashboardEnvelopeV1<Option<SavingsOverviewPayloadV1>>,
    savings_models: SavingsModelsPayloadV1,
    lcm_session: DashboardEnvelopeV1<Option<LcmSessionPayloadV1>>,
    lcm_timeline: DashboardEnvelopeV1<Option<LcmTimelinePayloadV1>>,
    lcm_overview: DashboardEnvelopeV1<Option<LcmOverviewPayloadV1>>,
    lcm_search: DashboardEnvelopeV1<Option<LcmSearchPayloadV1>>,
    loom_temporal: LoomTemporalPayloadV1,
    delivery_inbox: DeliveryInboxV1,
    delivery_overview: DeliveryOverviewV1,
    feedback_status: DashboardEnvelopeV1<FeedbackObservationReadModelV1>,
    feedback_proximity_request: FeedbackProximityReadRequestV1,
    feedback_proximity: FeedbackProximityReadResultV1,
    code_index_freshness: CodeIndexFreshnessPayloadV1,
    settings: SettingsPayloadV1,
    settings_project_patch: ProjectSettingsPatch,
    settings_project_patch_response: ProjectSettingsPatchResponseV1,
    settings_refusal: DashboardConfigurationRefusalV1,
    settings_user_patch: UserSettingsPatch,
    settings_code_index_worker_patch: CodeIndexWorkerSettingsPatch,
    observatory: ObservatoryReadModelV1,
    costs: CostsReadModelV1,
    graph_call_chain: StructureReadV1<CallChainMeasurementV1>,
    graph_strata: StructureReadV1<StrataMeasurementV1>,
    graph_fact_matches: StructureReadV1<FactMatchesMeasurementV1>,
    graph_test_map: StructureReadV1<TestMapMeasurementV1>,
    graph_node_sessions: StructureReadV1<NodeSessionsMeasurementV1>,
    graph_reachability: StructureReadV1<ReachabilityMeasurementV1>,
    graph_verified_file_params: VerifiedFileParamsV1,
    graph_verified_file: StructureReadV1<VerifiedFileMeasurementV1>,
    graph_verified_directory_params: VerifiedDirectoryParamsV1,
    graph_verified_directory: StructureReadV1<VerifiedDirectoryMeasurementV1>,
    multi_root_capability: MultiRootCapabilityV1,
    multi_root_scope_set_read_request: MultiRootScopeSetReadRequestV1,
    multi_root_scope_set: Option<AuthorizedScopeSet>,
    multi_root_scope_set_cas_request: MultiRootScopeSetCasRequestV1,
    multi_root_scope_set_cas_result: MultiRootScopeSetCasResultV1,
    multi_root_execute_request: MultiRootExecuteRequestV1,
    multi_root_query: MultiRootQueryReadModelV1<DashboardPayloadMarkerV1>,
    /// Served identically by `GET /api/automation/scheduler/status` and by the
    /// `pause`/`resume` controls, which re-read rather than acknowledge.
    automation_scheduler_status: AutomationSchedulerStatusV1,
    automation_jobs: AutomationJobsPayloadV1,
    automation_skills: AutomationSkillsPayloadV1,
    automation_fact_receipts: AutomaticFactReceiptsPayloadV1,
    automation_runs: AutomationRunsPayloadV1,
    automation_run_artifacts: AutomationRunArtifactsPayloadV1,
    automation_run_artifact: AutomationRunArtifactPayloadV1,
    automation_outcomes: AutomationOutcomesPayloadV1,
    fact_store_curate_request: FactStoreCurateRequestV1,
    fact_store_curate_result: FactStoreCurateResultV1,
    automation_run: AutomationRunResultV1,
    automation_problem: AutomationRunProblemV1,
}

#[derive(JsonSchema)]
struct DashboardPayloadMarkerV1;

/// Render the complete Rust dashboard wire schema as deterministic JSON.
pub fn render_dashboard_contract_schema() -> Result<String, serde_json::Error> {
    let generator = SchemaSettings::default().for_serialize().into_generator();
    let mut schema =
        serde_json::to_value(generator.into_root_schema_for::<DashboardContractCatalogV1>())?;
    schema["schemaRevision"] = serde_json::json!(DASHBOARD_SCHEMA_REVISION_V1);
    assert_registered_route_responses_are_contracted(&schema);
    serde_json::to_string_pretty(&schema).map(|rendered| format!("{rendered}\n"))
}

fn assert_registered_route_responses_are_contracted(schema: &serde_json::Value) {
    let Some(definitions) = schema["$defs"].as_object() else {
        panic!("dashboard contracts must expose schema definitions");
    };
    for route in registered_route_contracts() {
        let response = (route.response_schema_name)();
        assert!(
            definitions.contains_key(response.as_ref()),
            "{} {} response {response} is registered but absent from the dashboard contract catalog",
            route.method,
            route.path,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::render_dashboard_contract_schema;

    #[test]
    fn registered_dashboard_route_responses_are_contracted() {
        render_dashboard_contract_schema().expect("render validated dashboard contracts");
    }

    #[test]
    fn profile_code_index_worker_patch_contract_is_registered_and_closed() {
        let schema: serde_json::Value = serde_json::from_str(
            &render_dashboard_contract_schema().expect("render validated dashboard contracts"),
        )
        .expect("parse dashboard contract schema");
        let definitions = schema["$defs"]
            .as_object()
            .expect("dashboard contracts expose schema definitions");

        let patch = definitions
            .get("CodeIndexWorkerSettingsPatch")
            .expect("profile worker patch contract");
        assert_eq!(patch["additionalProperties"], false);
        assert_eq!(
            schema["properties"]["settings_code_index_worker_patch"]["$ref"],
            "#/$defs/CodeIndexWorkerSettingsPatch"
        );

        let selection = definitions
            .get("CodeIndexWorkerSelectionV1")
            .and_then(|definition| definition["oneOf"].as_array())
            .expect("strict worker selection branches");
        assert!(
            selection
                .iter()
                .all(|branch| branch["additionalProperties"] == false)
        );
    }

    #[test]
    fn fact_store_curate_contracts_are_registered() {
        let schema: serde_json::Value = serde_json::from_str(
            &render_dashboard_contract_schema().expect("render validated dashboard contracts"),
        )
        .expect("parse dashboard contract schema");
        let definitions = schema["$defs"]
            .as_object()
            .expect("dashboard contracts expose schema definitions");

        let request = definitions
            .get("FactStoreCurateRequestV1")
            .expect("fact-store curate request contract");
        assert_eq!(request["additionalProperties"], false);
        assert_eq!(
            request["properties"]
                .as_object()
                .expect("fact-store curate request properties")
                .keys()
                .map(String::as_str)
                .collect::<std::collections::BTreeSet<_>>(),
            ["fact_review_limit", "min_confidence_millionths"]
                .into_iter()
                .collect()
        );
        assert!(!definitions.contains_key("AutomationRunRequestV1"));
        assert!(definitions.contains_key("AutomationRunResultV1"));
        assert!(definitions.contains_key("FactStoreCurateResultV1"));
        assert!(definitions.contains_key("AutomationRunProblemV1"));
    }

    #[test]
    fn legacy_dashboard_route_families_are_contracted() {
        let schema: serde_json::Value = serde_json::from_str(
            &render_dashboard_contract_schema().expect("render validated dashboard contracts"),
        )
        .expect("parse dashboard contract schema");
        let definitions = schema["$defs"]
            .as_object()
            .expect("dashboard contracts expose schema definitions");

        for response in [
            "ProjectsPayloadV1",
            "ProjectContextPayloadV1",
            "GraphOverviewPayloadV1",
            "GraphSearchPayloadV1",
            "GraphNodePayloadV1",
            "GraphNeighborsPayloadV1",
            "GraphSubgraphPayloadV1",
            "GraphPathPayloadV1",
            "MemoryOverviewPayloadV1",
            "MemoryStatusPayloadV1",
            "MemoryFactDetailPayloadV1",
            "MemoryFactRowV1",
            "MemoryEntityRowV1",
            "AnalyticsOverviewPayloadV1",
            "SavingsOverviewPayloadV1",
            "SavingsModelsPayloadV1",
            "SavingsProviderSpendV1",
            "SavingsProviderDayPointV1",
            "LcmSessionPayloadV1",
            "LcmTimelinePayloadV1",
            "LcmMessageV1",
            "LcmSummaryNodeV1",
            "LoomTemporalPayloadV1",
            "DeliveryInboxV1",
            "DeliveryOverviewV1",
            "ExplorerSessionSizeV1",
            "ExplorerReadContextV1",
        ] {
            assert!(
                definitions.contains_key(response),
                "dashboard response {response} is absent from the contract catalog"
            );
        }
    }

    #[test]
    fn code_family_and_revision_pair_routes_are_contracted() {
        let schema: serde_json::Value = serde_json::from_str(
            &render_dashboard_contract_schema().expect("render validated dashboard contracts"),
        )
        .expect("parse dashboard contract schema");
        let definitions = schema["$defs"]
            .as_object()
            .expect("dashboard contracts expose schema definitions");

        for response in [
            "SimilarResultV1",
            "SimilarFamilyV1",
            "RevisionPairUnionLayoutV1",
            "RevisionPairFileRegionV1",
            "RevisionPairSymbolRegionV1",
        ] {
            assert!(
                definitions.contains_key(response),
                "dashboard response {response} is absent from the contract catalog"
            );
        }
    }

    fn schema_references(value: &serde_json::Value, definition: &str) -> bool {
        if value.get("$ref").and_then(serde_json::Value::as_str) == Some(definition) {
            return true;
        }
        match value {
            serde_json::Value::Array(values) => values
                .iter()
                .any(|value| schema_references(value, definition)),
            serde_json::Value::Object(fields) => fields
                .values()
                .any(|value| schema_references(value, definition)),
            _ => false,
        }
    }

    #[test]
    fn memory_overview_schema_uses_closed_canonical_graph_and_payload_states() {
        let schema: serde_json::Value = serde_json::from_str(
            &render_dashboard_contract_schema().expect("render validated dashboard contracts"),
        )
        .expect("parse dashboard contract schema");
        let definitions = schema["$defs"]
            .as_object()
            .expect("dashboard contracts expose schema definitions");

        for (contract, field, definition) in [
            (
                "MemoryFactRowV1",
                "payload_access",
                "#/$defs/PayloadAccessState",
            ),
            (
                "MemoryReadStatusV1",
                "state",
                "#/$defs/DashboardDomainStateV1",
            ),
            (
                "MemoryFactsCoverageV1",
                "graph",
                "#/$defs/FactSearchGraphCoverageV1",
            ),
            (
                "MemoryHolographicPayloadV1",
                "graph",
                "#/$defs/MemoryGraphPayloadV1",
            ),
            (
                "MemoryGraphEdgeV1",
                "kind",
                "#/$defs/ProjectMemoryGraphRelationKindV1",
            ),
            (
                "MemoryGraphPayloadV1",
                "coverage",
                "#/$defs/DashboardCoverageV1",
            ),
        ] {
            let field_schema = &definitions[contract]["properties"][field];
            assert!(
                schema_references(field_schema, definition),
                "{contract}.{field} must reference canonical {definition}, got {field_schema}"
            );
        }

        assert_eq!(
            definitions["PayloadAccessState"]["enum"],
            serde_json::json!([
                "eligible",
                "redacted",
                "quarantined",
                "retention_expired",
                "deleted",
                "unavailable",
                "ambiguous",
            ])
        );
        assert_eq!(
            definitions["ProjectMemoryGraphRelationKindV1"]["enum"],
            serde_json::json!([
                "supports",
                "contradicts",
                "supersedes",
                "derived_from",
                "mentions",
                "active_assertion",
                "evidence_anchor",
            ])
        );
    }

    #[test]
    fn memory_facts_coverage_schema_preserves_admitted_limit_range() {
        let schema: serde_json::Value = serde_json::from_str(
            &render_dashboard_contract_schema().expect("render validated dashboard contracts"),
        )
        .expect("parse dashboard contract schema");
        let limit = &schema["$defs"]["MemoryFactsCoverageV1"]["properties"]["limit"];

        assert_eq!(limit["minimum"], serde_json::json!(1));
        assert_eq!(limit["maximum"], serde_json::json!(100));
    }
}
