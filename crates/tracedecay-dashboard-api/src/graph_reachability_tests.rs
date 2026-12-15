use std::{fs, sync::Arc};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use serde_json::{Value, json};
use tower::ServiceExt;
use tracedecay_code_index::graph_projection::HermeticCodeGraphProjectionStore;
use tracedecay_code_index::lineage::{GenerationSymbolIndexV1, LineageSymbolRecordV1};
use tracedecay_contracts::{CancellationSignal, ResolvedScope};
use tracedecay_domain::{
    BoundedSanitizedText, CodeGenerationId, CodeSearchChunkAnchorV1, CodeSearchChunkGrainV1,
    CodeSearchChunkV1, ComplexityAnalysisV1, FileOccurrenceId, IndexPathPolicyV1, LanguageId,
    SanitizedCodeFileV1, SensitivityDecision, SensitivityLevelV1, SnapshotFileDispositionV1,
    SourceSpan, SymbolOccurrenceId, UtcMicros,
};
use tracedecay_graph_db::NeverCancelled;
use tracedecay_graph_query::{
    CodeGraphProjectionReadPort, CodeGraphReadAdmissionFuture, CodeGraphReadAdmissionPort,
    CodeGraphReadAdmissionRequest, CodeGraphReadError, CodeGraphReadFreshnessV1,
    CodeGraphReadFuture, CodeGraphReadRequest, VerifiedCodeGraphRead,
};

use super::{AUDIT_MAX_BYTES, INVENTORY_LIMIT, ReachabilityMeasurementV1, bounded_audit, relative};
use crate::authority_tests::DashboardStateFixture;
use crate::graph_service::acquisition_tests::admitted_context;
use crate::routes::router_with_active_application;
use crate::{DashboardHttpRequestControlV1, DashboardState};

struct CandidatesOnly(ResolvedScope);

impl CodeGraphReadAdmissionPort for CandidatesOnly {
    fn admit<'a>(
        &'a self,
        request: CodeGraphReadAdmissionRequest<'a>,
    ) -> CodeGraphReadAdmissionFuture<'a> {
        Box::pin(async move {
            match request.operation.capability_id().as_str() {
                "capability.application.primitive.dead-code" => {
                    Ok(admitted_context(&request, &self.0))
                }
                "capability.application.primitive.unmounted-files" => {
                    Err(CodeGraphReadError::Denied)
                }
                other => panic!("unexpected admission {other}"),
            }
        })
    }
}

struct Projection(VerifiedCodeGraphRead);

impl CodeGraphProjectionReadPort for Projection {
    fn open<'a>(&'a self, _request: CodeGraphReadRequest<'a>) -> CodeGraphReadFuture<'a> {
        Box::pin(async { Ok(self.0.clone()) })
    }
}

fn projection(scope: ResolvedScope, freshness: CodeGraphReadFreshnessV1) -> Projection {
    let generation = CodeGenerationId::new("generation.reachability.1").unwrap();
    let occurrence = SymbolOccurrenceId::new("symbol.public").unwrap();
    let file = FileOccurrenceId::new("file.lib").unwrap();
    let digest = format!("sha256:{:064x}", 1);
    let metadata = LineageSymbolRecordV1 {
        occurrence: occurrence.clone(),
        identity: digest.clone().try_into().unwrap(),
        qualified_name: "lib::public_api".to_owned(),
        simple_name: "public_api".to_owned(),
        kind: "function".to_owned(),
        visibility: "public".to_owned(),
        branches: 0,
        loops: 0,
        max_nesting: 0,
        complexity_analysis: ComplexityAnalysisV1::Complete,
        line_span: 1,
        start_line: 0,
        signature: None,
        docstring: None,
        is_async: false,
        derives: Vec::new(),
        skip_test_coverage: false,
        file_identity: digest.clone().try_into().unwrap(),
        content_digest: digest.clone().try_into().unwrap(),
    };
    let chunk = CodeSearchChunkV1 {
        id: "chunk.public".to_owned().try_into().unwrap(),
        anchor: CodeSearchChunkAnchorV1 {
            generation_id: generation.clone(),
            file_occurrence_id: file.clone(),
            symbol_occurrence_id: Some(occurrence),
            parent_chunk_id: None,
            source_span: SourceSpan {
                start_byte: 0,
                end_byte: 22,
            },
            grain: CodeSearchChunkGrainV1::SymbolBody,
            ordinal: 0,
        },
        content_digest: digest.clone().try_into().unwrap(),
        language_descriptor_revision: "language.rust.v1".to_owned().try_into().unwrap(),
        chunker_revision: "chunker.rust.v1".to_owned().try_into().unwrap(),
        sanitizer_revision: "sanitizer.rust.v1".to_owned().try_into().unwrap(),
        sensitivity: SensitivityDecision {
            level: SensitivityLevelV1::Public,
            policy_revision: "policy.rust.v1".to_owned().try_into().unwrap(),
        },
        exact_terms: Vec::new(),
        subtokens: Vec::new(),
        sanitized_text: BoundedSanitizedText::new("pub fn public_api() {}").unwrap(),
    };
    let source = SanitizedCodeFileV1 {
        file_occurrence_id: file,
        logical_path: "src/lib.rs".to_owned(),
        language: Some(LanguageId::new("rust").unwrap()),
        content_digest: digest.try_into().unwrap(),
        disposition: SnapshotFileDispositionV1::Present,
    };
    let index = GenerationSymbolIndexV1::new(generation.clone(), vec![Arc::new(metadata)]).unwrap();
    let store = HermeticCodeGraphProjectionStore::memory(
        &CancellationSignal::active("cancel.reachability").unwrap(),
    )
    .unwrap();
    store
        .publish_indexed_with_cancellation(
            &generation,
            &[],
            &[Arc::new(chunk)],
            &[source],
            &index,
            Arc::new(NeverCancelled),
        )
        .unwrap();
    let verified = Arc::new(store.verified_store(&generation).unwrap());
    Projection(VerifiedCodeGraphRead::new(scope, verified, freshness, None).unwrap())
}

async fn read(state: &DashboardState, url: &str, status: StatusCode) -> Value {
    let request = Request::get(url)
        .extension(DashboardHttpRequestControlV1::test_fixture("reachability"))
        .body(Body::empty())
        .unwrap();
    let response = router_with_active_application(state.clone(), None, Router::new())
        .oneshot(request)
        .await
        .unwrap();
    assert_eq!(response.status(), status);
    assert_eq!(response.headers()["cache-control"], "no-store");
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    let value: Value = serde_json::from_slice(&bytes).unwrap();
    assert!(
        !value
            .to_string()
            .contains(&state.store_root.display().to_string())
    );
    value
}

#[tokio::test]
async fn selected_project_reports_one_based_public_candidate_with_denied_audit() {
    let mut fixture = DashboardStateFixture::open("project.reachability").await;
    let state = &mut fixture.state;
    let scope = state.resolved_scope.clone().unwrap();
    state.code_graph_read_admission = Some(Arc::new(CandidatesOnly(scope.clone())));
    state.code_graph_projection_read_port = Some(Arc::new(projection(
        scope,
        CodeGraphReadFreshnessV1::Current,
    )));
    let value = read(
        state,
        "/api/projects/project.reachability/plugins/graph/reachability",
        StatusCode::OK,
    )
    .await;
    assert_eq!(value["scope"]["project_id"], "project.reachability");
    assert_eq!(value["coverage"]["completeness"], "partial");
    assert_eq!(value["payload"]["status"], "measured");
    let measurement = &value["payload"]["measurement"];
    assert_eq!(measurement["graph_generation"], "generation.reachability.1");
    assert_eq!(
        measurement["graph_generation"],
        value["version"]["graph_version"]
    );
    assert_eq!(
        measurement["candidates"],
        json!([{"name":"public_api","path":"src/lib.rs","line":1,"id":"symbol.public"}])
    );
    assert_eq!(measurement["unmounted"], json!([]));
    assert!(measurement["limitations"].to_string().contains("denied"));
}

#[tokio::test]
async fn missing_mismatched_and_stale_projects_cannot_produce_candidates() {
    let mut fixture = DashboardStateFixture::open("project.reachability").await;
    let state = &mut fixture.state;
    let route = "/api/plugins/graph/reachability";
    let missing = read(state, route, StatusCode::SERVICE_UNAVAILABLE).await;
    assert_eq!(missing["payload"]["status"], "unmeasured");
    let wrong = read(
        state,
        &format!("{route}?project_id=foreign"),
        StatusCode::FORBIDDEN,
    )
    .await;
    assert_eq!(wrong["payload"]["reason"], "graph_read_denied");
    let scope = state.resolved_scope.clone().unwrap();
    state.code_graph_read_admission = Some(Arc::new(CandidatesOnly(scope.clone())));
    state.code_graph_projection_read_port = Some(Arc::new(projection(
        scope,
        CodeGraphReadFreshnessV1::LastCompleteStale {
            sealed_at: UtcMicros(1),
            rebuild_in_flight: true,
        },
    )));
    let stale = read(state, route, StatusCode::SERVICE_UNAVAILABLE).await;
    assert_eq!(stale["payload"]["reason"], "graph_generation_stale");
}

#[test]
fn unmounted_inventory_uses_the_package_walk_and_respects_exclusions() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::create_dir(root.join("src")).unwrap();
    fs::write(
        root.join("Cargo.toml"),
        "[package]\nname='work'\nversion='0.1.0'\n",
    )
    .unwrap();
    fs::write(root.join("src/lib.rs"), "mod used;").unwrap();
    for name in ["used", "orphan", "excluded"] {
        fs::write(root.join(format!("src/{name}.rs")), "pub fn hello() {}").unwrap();
    }
    let policy = IndexPathPolicyV1::new(vec!["src/excluded.rs".to_owned()], vec![]).unwrap();
    let control = DashboardHttpRequestControlV1::test_fixture("reachability-audit");
    let audit = bounded_audit(root, &policy, &control).unwrap();
    let mut measurement = ReachabilityMeasurementV1 {
        graph_generation: "generation.reachability.1".to_owned(),
        candidates: vec![],
        unmounted: vec![],
        limitations: vec![],
    };
    measurement.add_audit(audit);
    assert_eq!(
        serde_json::to_value(&measurement.unmounted).unwrap(),
        json!([{
            "path": "src/orphan.rs", "package": "work", "manifest": "Cargo.toml", "ecosystem": "rust",
        }])
    );

    // The same graph can outlive a manifest or module edit. Re-audit the
    // working tree and make sure the previously detached module disappears.
    fs::write(root.join("src/lib.rs"), "mod used; mod orphan;").unwrap();
    measurement.unmounted.clear();
    measurement.add_audit(bounded_audit(root, &policy, &control).unwrap());
    assert!(measurement.unmounted.is_empty());

    for index in 0..=INVENTORY_LIMIT {
        fs::write(root.join(format!("src/file_{index}.rs")), "").unwrap();
    }
    measurement.add_audit(bounded_audit(root, &policy, &control).unwrap());
    assert_eq!(measurement.unmounted.len(), INVENTORY_LIMIT);
    assert!(
        measurement
            .unmounted
            .iter()
            .all(|row| row.path.starts_with("src/file_"))
    );
    assert!(
        measurement
            .limitations
            .iter()
            .any(|reason| reason.contains("capped"))
    );
}

#[test]
fn unsafe_addresses_and_oversize_inventory_withhold_evidence() {
    for address in [
        "/Users/private/file.rs",
        "C:/private/file.rs",
        "../outside.rs",
        "src/../../outside.rs",
    ] {
        assert!(!relative(address));
    }
    assert!(relative("@scope/package"));
    let temp = tempfile::tempdir().unwrap();
    let file = fs::File::create(temp.path().join("oversized.ts")).unwrap();
    file.set_len(AUDIT_MAX_BYTES + 1).unwrap();
    let policy = IndexPathPolicyV1::new(vec![], vec![]).unwrap();
    let control = DashboardHttpRequestControlV1::test_fixture("reachability-budget");
    let reason = bounded_audit(temp.path(), &policy, &control).err().unwrap();
    assert!(reason.contains("exceeds"));
}
