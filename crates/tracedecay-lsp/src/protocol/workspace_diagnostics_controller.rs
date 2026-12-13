use std::mem;

use super::diagnostics_controller::{
    parse_workspace_previous_results, refresh_pending_failure, valid_refresh_identity,
    validate_workspace_progress_tokens, workspace_diagnostic_failure, workspace_result_identity,
    workspace_root_failure, workspace_root_failure_value,
};
use super::{
    AdmittedRoot, AuthorizedLspWorkspace, BTreeMap, DaemonLspProtocolSession,
    DiagnosticRefreshAdmission, DiagnosticRefreshIdentity, DiagnosticSerializationCapabilities,
    DiagnosticSnapshotPort, DocumentDiagnosticReport, FeedbackCyclePort, GatewayMethod,
    ManifestDigest, MethodUnavailableReason, RpcFailure, SemanticProviderPort, Value,
    diagnostic_value, document_diagnostic_report_value, json,
};
use crate::workspace_diagnostics::{
    MAX_WORKSPACE_DIAGNOSTIC_FANOUT, MAX_WORKSPACE_DIAGNOSTIC_RESULTS,
    WorkspaceDiagnosticRootFailure, WorkspaceDiagnosticSnapshotOutcome,
    WorkspaceGenerationDiagnostics,
};

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct WorkspaceDiagnosticResultIdentity {
    pub(super) result_id: String,
    pub(super) root_scope_digest: ManifestDigest,
    pub(super) code_generation_id: String,
    pub(super) snapshot_digest: ManifestDigest,
    pub(super) content_digest: tracedecay_domain::ContentDigest,
    pub(super) diagnostic_digest: ManifestDigest,
    pub(super) diagnostic_generation: u64,
    pub(super) version: Option<i64>,
}

pub(super) struct PendingWorkspaceDiagnosticRefresh {
    pub(super) root: AdmittedRoot,
    pub(super) identity: DiagnosticRefreshIdentity,
}

impl<P, S, D> DaemonLspProtocolSession<P, S, D>
where
    P: FeedbackCyclePort,
    S: SemanticProviderPort,
    D: DiagnosticSnapshotPort,
{
    pub(crate) fn pull_workspace_diagnostics(
        &mut self,
        params: &Value,
    ) -> Result<Value, RpcFailure> {
        if !self
            .lifecycle
            .gateway
            .capabilities()
            .workspace_diagnostics_supported
        {
            return Err(RpcFailure::unavailable(
                GatewayMethod::WorkspaceDiagnostic.as_lsp_method(),
                MethodUnavailableReason::CapabilityNotNegotiated,
            ));
        }
        validate_workspace_progress_tokens(params)?;
        let previous = parse_workspace_previous_results(params)?;
        // Partial root sets are never carried into another request. A later
        // request must re-read every root so a generation change in a root
        // that was previously ready cannot be combined with newly completed
        // siblings.
        let workspace = self.lifecycle.gateway.workspace().clone();
        let mut snapshots = BTreeMap::new();
        let mut failures = Vec::new();
        let mut refreshing_roots = 0_usize;
        for root in workspace.roots() {
            let overlays = self.lifecycle.overlays.snapshots_for_root(&workspace, root);
            let identity = match self
                .diagnostics
                .provider
                .workspace_diagnostics(&workspace, root, &overlays)
            {
                WorkspaceDiagnosticSnapshotOutcome::Ready { diagnostics, .. } => {
                    self.diagnostics.retire_workspace_refresh(root.uri());
                    if let Some(scope_digest) = root.scope_digest()
                        && valid_workspace_generation(&workspace, root, &diagnostics)
                    {
                        snapshots.insert(root.uri(), (scope_digest, diagnostics));
                    } else {
                        failures.push(workspace_root_failure(
                            root,
                            "workspace-diagnostic-snapshot-invalid".to_owned(),
                        ));
                    }
                    continue;
                }
                WorkspaceDiagnosticSnapshotOutcome::Refreshing(identity) => identity,
                WorkspaceDiagnosticSnapshotOutcome::Partial { coverage, .. } => {
                    self.diagnostics.retire_workspace_refresh(root.uri());
                    if refreshing_roots >= MAX_WORKSPACE_DIAGNOSTIC_FANOUT {
                        continue;
                    }
                    match self
                        .diagnostics
                        .provider
                        .request_workspace_refresh(&workspace, root, &overlays)
                    {
                        DiagnosticRefreshAdmission::Started(identity)
                        | DiagnosticRefreshAdmission::AlreadyRunning(identity) => identity,
                        DiagnosticRefreshAdmission::Rejected { failure_class } => {
                            failures.push(workspace_root_failure(
                                root,
                                format!("{coverage}:{failure_class}"),
                            ));
                            continue;
                        }
                    }
                }
                WorkspaceDiagnosticSnapshotOutcome::Failed { failure_class, .. } => {
                    self.diagnostics.retire_workspace_refresh(root.uri());
                    failures.push(workspace_root_failure(root, failure_class));
                    continue;
                }
            };
            match self.track_workspace_diagnostic_refresh(root, identity) {
                Ok(()) => refreshing_roots += 1,
                Err(failure) => failures.push(failure),
            }
        }
        if refreshing_roots != 0 {
            return Err(refresh_pending_failure(
                None,
                None,
                Some(format!(
                    "workspace-roots-ready={}/{}",
                    snapshots.len(),
                    workspace.roots().len()
                )),
                None,
            ));
        }
        failures.sort_by(|left, right| left.root_uri.cmp(&right.root_uri));

        let document_count: usize = snapshots
            .values()
            .map(|(_, snapshot)| snapshot.documents.len())
            .sum();
        if document_count > MAX_WORKSPACE_DIAGNOSTIC_RESULTS {
            return Err(workspace_diagnostic_failure(
                "workspace-diagnostic-result-capacity",
                failures,
            ));
        }
        if document_count == 0 && !failures.is_empty() {
            return Err(workspace_diagnostic_failure(
                "workspace-diagnostics-unavailable",
                failures,
            ));
        }

        let mut items = Vec::with_capacity(document_count);
        let mut next_results = BTreeMap::new();
        let serialization =
            DiagnosticSerializationCapabilities::pull(self.lifecycle.gateway.capabilities());
        for (root_scope_digest, mut snapshot) in snapshots.into_values() {
            snapshot
                .documents
                .sort_by(|left, right| left.uri.cmp(&right.uri));
            for mut document in snapshot.documents {
                if next_results.contains_key(&document.uri) {
                    return Err(workspace_diagnostic_failure(
                        "workspace-diagnostic-document-duplicate",
                        failures,
                    ));
                }
                let merged = self.merge_document_diagnostics(
                    &document.uri,
                    mem::take(&mut document.diagnostics.upstream),
                    mem::take(&mut document.diagnostics.tracedecay),
                    self.lifecycle
                        .gateway
                        .capabilities()
                        .document_diagnostics_data,
                );
                let diagnostic_identity = merged
                    .items
                    .iter()
                    .cloned()
                    .map(|diagnostic| {
                        diagnostic_value(
                            diagnostic,
                            DiagnosticSerializationCapabilities::full_identity(),
                        )
                    })
                    .collect::<Vec<_>>();
                let diagnostic_digest = tracedecay_domain::canonical_sha256(&(
                    "tracedecay.lsp.workspace-diagnostic-contents.v1",
                    &document.diagnostics.authority_digest,
                    diagnostic_identity,
                    merged.omitted_count,
                    serialization.identity(),
                    self.diagnostics.cursor_native_mode,
                ))
                .map_err(|_| {
                    workspace_diagnostic_failure(
                        "workspace-diagnostic-content-identity-unavailable",
                        failures.clone(),
                    )
                })?;
                let identity = workspace_result_identity(
                    root_scope_digest,
                    &snapshot.code_generation_id,
                    &snapshot.snapshot_digest,
                    &document,
                    &diagnostic_digest,
                )?;
                let unchanged = previous
                    .get(&document.uri)
                    .is_some_and(|previous| previous == &identity.result_id)
                    && self
                        .diagnostics
                        .workspace_results
                        .get(&document.uri)
                        .is_some_and(|retained| retained == &identity);
                let report = if unchanged {
                    DocumentDiagnosticReport::Unchanged {
                        result_id: identity.result_id.clone(),
                    }
                } else {
                    DocumentDiagnosticReport::full(
                        identity.result_id.clone(),
                        self.scope_diagnostic_related_information(merged.items),
                    )
                };
                let mut item = document_diagnostic_report_value(report, serialization);
                item["uri"] = Value::String(document.uri.clone());
                item["version"] = document.version.map_or(Value::Null, Value::from);
                items.push(item);
                next_results.insert(document.uri, identity);
            }
        }
        let root_failures = failures
            .iter()
            .map(workspace_root_failure_value)
            .collect::<Vec<_>>();
        let value = json!({
            "items": items,
            "tracedecay": {
                "complete": failures.is_empty(),
                "rootFailures": root_failures,
            }
        });
        let serialized = serde_json::to_vec(&value).map_err(|_| {
            workspace_diagnostic_failure("workspace-diagnostic-encoding", failures.clone())
        })?;
        if serialized.len() > crate::MAX_WORKSPACE_DIAGNOSTIC_BYTES {
            return Err(workspace_diagnostic_failure(
                "workspace-diagnostic-byte-capacity",
                failures,
            ));
        }
        self.diagnostics.workspace_results = next_results;
        Ok(value)
    }

    fn track_workspace_diagnostic_refresh(
        &mut self,
        root: &AdmittedRoot,
        identity: DiagnosticRefreshIdentity,
    ) -> Result<(), WorkspaceDiagnosticRootFailure> {
        if !valid_refresh_identity(&identity, identity.source_generation) {
            let _ = self
                .diagnostics
                .provider
                .retire_workspace_refresh(root, &identity.operation_id);
            self.diagnostics.retire_workspace_refresh(root.uri());
            return Err(workspace_root_failure(
                root,
                "invalid-refresh-identity".to_owned(),
            ));
        }
        if self
            .diagnostics
            .workspace_refreshes
            .get(root.uri())
            .is_some_and(|pending| pending.root == *root && pending.identity == identity)
        {
            return Ok(());
        }
        self.diagnostics.retire_workspace_refresh(root.uri());
        self.diagnostics.workspace_refreshes.insert(
            root.uri().to_owned(),
            PendingWorkspaceDiagnosticRefresh {
                root: root.clone(),
                identity,
            },
        );
        Ok(())
    }
}

fn valid_workspace_generation(
    workspace: &AuthorizedLspWorkspace,
    root: &AdmittedRoot,
    diagnostics: &WorkspaceGenerationDiagnostics,
) -> bool {
    !diagnostics.code_generation_id.is_empty()
        && diagnostics.code_generation_id.len() <= 256
        && diagnostics.documents.iter().all(|document| {
            workspace
                .resolve_document(&document.uri)
                .is_ok_and(|owner| owner == root)
        })
}
