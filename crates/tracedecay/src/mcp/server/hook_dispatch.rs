//! Hook-event notification handling: workspace route observation
//! and hook-event plan execution.

use super::*;
use tracedecay_runtime_core::path_safety::canonical_existing_identity;

impl McpServer {
    /// Authorizes and admits one branch reconciliation without waiting for indexing.
    ///
    /// `effect_root` is the root the write targets and `live_root` the current
    /// project root; both are revalidated here so admit-time membership is never
    /// reused. Everything that differs between the branch plans is carried by
    /// `policy` rather than by branching on the plan again.
    async fn apply_branch_effect(
        &self,
        effect_root: &Path,
        live_root: &Path,
        branch: String,
    ) -> HostAdmissionOutcome {
        let root =
            match hook_events::authorize_planned_branch_effect(effect_root, live_root, &branch) {
                Ok(authorized) => authorized,
                Err(error) => {
                    return match error {
                        hook_events::AddBranchAtRootAuthError::Unresolvable => {
                            HostAdmissionOutcome::retained_unavailable(error.reason_code())
                        }
                        _ => HostAdmissionOutcome::degraded(error.reason_code()),
                    };
                }
            };
        // A host hook is the daemon's own plumbing reacting to a host event,
        // not an operator naming the route: it stays behind the automatic
        // admission gate exactly like an after-edit path hint.
        match &self.code_index_reconcile_sink {
            Some(sink) => code_index_host_outcome(&sink(root, CodeIndexDemandV1::Reconcile).await),
            None => HostAdmissionOutcome::retained_unavailable(CODE_INDEX_SCHEDULER_UNAVAILABLE),
        }
    }

    pub(crate) async fn update_hook_workspace_route(
        &self,
        event: &hook_events::HookEvent,
        route_cache: &mut HookProjectRouteCache,
    ) -> tracedecay_domain::errors::Result<crate::mcp::project_route::ResolvedProjectRoute> {
        let route = match HookProjectRouteCache::route_cwd(event) {
            Some(cwd) => {
                crate::mcp::server::routing::resolve_private_project_route(
                    cwd,
                    self.registry_db.as_deref(),
                    self.retained_project_server_resolver.clone(),
                )
                .await
            }
            None => crate::mcp::project_route::WorkspaceProjectRoute::Failed(
                crate::mcp::project_route::ProjectRouteFailure {
                    kind: crate::mcp::project_route::ProjectRouteFailureKind::Unavailable,
                    detail: "hook workspace route did not include a working directory".to_owned(),
                },
            ),
        };
        let resolved = match &route {
            crate::mcp::project_route::WorkspaceProjectRoute::Resolved(resolved) => {
                Some(resolved.as_ref().clone())
            }
            crate::mcp::project_route::WorkspaceProjectRoute::Failed(failure) => {
                route_cache.observe_workspace_route(event, route.clone());
                self.hook_project_routes.store(route_cache)?;
                return Err(failure.clone().into_error());
            }
        };
        route_cache.observe_workspace_route(event, route);
        self.hook_project_routes.store(route_cache)?;
        resolved.ok_or_else(|| {
            tracedecay_domain::errors::TraceDecayError::project_route(
                "project_route_unavailable",
                true,
                "hook route was not retained under its structural identity",
            )
        })
    }

    async fn resolve_file_edit_route(
        &self,
        effect_root: &Path,
        scope: &tracedecay_contracts::ResolvedScope,
    ) -> std::result::Result<crate::mcp::project_route::ResolvedProjectRoute, HostAdmissionOutcome>
    {
        let effect_root = canonical_existing_identity(effect_root)
            .map_err(|_| HostAdmissionOutcome::degraded("project_route_stale"))?;
        let Some(registry) = self.registry_db.as_deref() else {
            return Err(HostAdmissionOutcome::retained_unavailable(
                "project_registry_route_unavailable",
            ));
        };
        let owner = match registry
            .project_registry_context_by_id(scope.project_id.as_str())
            .await
        {
            Ok(Some(owner)) => owner,
            Ok(None) => return Err(HostAdmissionOutcome::degraded("project_route_stale")),
            Err(_) => {
                return Err(HostAdmissionOutcome::retained_unavailable(
                    "project_registry_route_unavailable",
                ));
            }
        };
        let deadline = super::mcp_repository_discovery_deadline();
        let (root, current_scope) = match tracedecay_mcp::scope::resolve_query_scope_bounded(
            &owner,
            &effect_root,
            deadline,
        )
        .await
        {
            Ok(resolved) => resolved,
            Err(_) => return Err(HostAdmissionOutcome::degraded("project_route_stale")),
        };
        // Ref is mutable checkout state. Fixed route identity must still match
        // exactly; indexing reconciles the canonical current branch below.
        if root != effect_root || !current_scope.identifies_same_checkout(scope) {
            return Err(HostAdmissionOutcome::degraded("project_route_stale"));
        }
        let resolved = match crate::mcp::project_route::resolve_registered_project_route(
            owner,
            &root,
            registry,
            self.retained_project_server_resolver.clone(),
            deadline,
        )
        .await
        {
            Ok(resolved) => resolved,
            Err(_) => {
                return Err(HostAdmissionOutcome::retained_unavailable(
                    "project_route_unavailable",
                ));
            }
        };
        if resolved.requested_root != root || !resolved.scope.identifies_same_checkout(scope) {
            return Err(HostAdmissionOutcome::degraded("project_route_stale"));
        }
        Ok(resolved)
    }

    async fn run_routed_file_edit(
        &self,
        effect_root: PathBuf,
        scope: tracedecay_contracts::ResolvedScope,
        event: hook_events::HookEvent,
        admission_seq: Option<u64>,
    ) -> HostAdmissionOutcome {
        let resolved = match self.resolve_file_edit_route(&effect_root, &scope).await {
            Ok(resolved) => resolved,
            Err(outcome) => return outcome,
        };
        let root = resolved.requested_root.clone();
        let server = match resolved.retained_server() {
            Ok(server) => server,
            Err(_) => {
                return HostAdmissionOutcome::retained_unavailable("project_route_unavailable");
            }
        };
        if server.project_route_live() == Some(false)
            || server
                .project_server_lifecycle
                .response_revoked()
                .is_cancelled()
        {
            return HostAdmissionOutcome::retained_unavailable("project_route_unavailable");
        }
        let mut route_cache = match self.hook_project_routes.snapshot() {
            Ok(cache) => cache,
            Err(_) => {
                return HostAdmissionOutcome::retained_unavailable(
                    "project_registry_route_unavailable",
                );
            }
        };
        route_cache.observe_workspace_route(
            &event,
            crate::mcp::project_route::WorkspaceProjectRoute::Resolved(Box::new(resolved.clone())),
        );
        if self.hook_project_routes.store(&route_cache).is_err() {
            return HostAdmissionOutcome::retained_unavailable(
                "project_registry_route_unavailable",
            );
        }
        let (cg, branch) = server.reopen_if_branch_drifted_memoized().await;
        let graph_root = match canonical_existing_identity(cg.project_root()) {
            Ok(root) => root,
            Err(_) => return HostAdmissionOutcome::degraded("project_route_stale"),
        };
        if graph_root != root {
            return HostAdmissionOutcome::degraded("project_route_stale");
        }
        if let Some(seq) = admission_seq {
            if let Some(wake) = &server.project_session_refresh_wake {
                wake.wake();
            }
            if let Some(wake) = &server.user_session_refresh_wake {
                wake.wake();
            }
            server.record_hook_route_analytics(
                &root,
                &event,
                branch.resolve_for(&root).as_deref(),
                seq,
            );
            server.record_hook_span_observation(&event, &resolved);
        }
        match server.code_index_hook_sink.as_ref() {
            Some(sink) => {
                let admission = sink(root.clone(), event.rel_paths.clone()).await;
                if admission.is_queued()
                    && let Some(db) = server.project_session_db.as_deref()
                {
                    tracedecay_session_memory::event_lane::publish(
                        db,
                        tracedecay_session_memory::event_lane::ActivityFamilyV1::CodeIndex,
                        &root,
                        Some(scope.project_id.as_str()),
                        event.rel_paths.len() as u64,
                        Some(event.kind.as_key()),
                    )
                    .await;
                }
                code_index_host_outcome(&admission)
            }
            None => HostAdmissionOutcome::retained_unavailable(CODE_INDEX_SCHEDULER_UNAVAILABLE),
        }
    }

    pub(crate) async fn run_hook_event_plan(
        &self,
        cg: Arc<TraceDecay>,
        root: &Path,
        plan: HookEventPlan,
        admission_seq: Option<u64>,
    ) -> HostAdmissionOutcome {
        match plan {
            HookEventPlan::SyncFilesAt {
                root: effect_root,
                scope,
                agent,
                event_kind,
                had_command,
                route,
                rel_paths,
            } => {
                if Some(scope.project_id.as_str())
                    != cg.store_layout().identity.project_id.as_deref()
                {
                    return HostAdmissionOutcome::degraded("project_store_mismatch");
                }
                let event = hook_events::HookEvent {
                    agent,
                    kind: event_kind,
                    rel_paths,
                    had_command,
                    cwd: Some(effect_root.clone()),
                    route,
                    receipt: None,
                };
                self.run_routed_file_edit(effect_root, scope, event, admission_seq)
                    .await
            }
            HookEventPlan::SyncFiles(rel_paths) => {
                if rel_paths.is_empty() {
                    return HostAdmissionOutcome::replay_completed(false, true);
                }
                match self.code_index_hook_sink.as_ref() {
                    Some(sink) => {
                        code_index_host_outcome(&sink(root.to_path_buf(), rel_paths).await)
                    }
                    None => {
                        HostAdmissionOutcome::retained_unavailable(CODE_INDEX_SCHEDULER_UNAVAILABLE)
                    }
                }
            }
            HookEventPlan::AddBranch(branch) => {
                // Project-root plans must revalidate live root + current branch
                // immediately before effect, same strictness as AddBranchAt.
                self.apply_branch_effect(root, root, branch).await
            }
            HookEventPlan::AddBranchAt {
                root: effect_root,
                branch,
                agent: _,
            } => {
                // Durable effect roots stay concrete (not hashed) and must be
                // freshly normalized, canonicalized, and reauthorized before
                // any write, admit-time membership/branch are never reused.
                self.apply_branch_effect(&effect_root, root, branch).await
            }
            HookEventPlan::SyncCurrentBranch { branch, agent: _ } => {
                // Session/workspace sync plans capture branch at admit time;
                // revalidate live root + current branch immediately before effect.
                self.apply_branch_effect(root, root, branch).await
            }
            HookEventPlan::DebouncedIncrementalSync(agent) => {
                self.run_hook_incremental_sync(cg, agent).await
            }
            HookEventPlan::RecordTerminalReceipt { route, receipt } => {
                match tracedecay_automation_runtime::automation::host_receipts::record(
                    &cg.store_layout().dashboard_root,
                    route,
                    receipt,
                )
                .await
                {
                    Ok(true) => {
                        self.spawn_automation_scheduler_reconcile();
                        HostAdmissionOutcome::replay_completed(true, false)
                    }
                    Ok(false) => HostAdmissionOutcome::replay_completed(false, true),
                    Err(_) => {
                        HostAdmissionOutcome::retained_unavailable("canonical_admission_failed")
                    }
                }
            }
            HookEventPlan::MarkTurnIngested {
                route,
                transcript_watermark,
            } => {
                match tracedecay_automation_runtime::automation::host_receipts::mark_turn_ingested(
                    &cg.store_layout().dashboard_root,
                    route,
                    &transcript_watermark,
                )
                .await
                {
                    Ok(()) => {
                        self.spawn_automation_scheduler_reconcile();
                        HostAdmissionOutcome::replay_completed(true, false)
                    }
                    Err(_) => {
                        HostAdmissionOutcome::retained_unavailable("canonical_admission_failed")
                    }
                }
            }
            HookEventPlan::Noop => HostAdmissionOutcome::replay_completed(false, true),
        }
    }

    /// Best-effort: a reconcile the runtime does not admit is logged and skipped.
    fn spawn_automation_scheduler_reconcile(&self) {
        if let Some(reconcile) = &self.automation_scheduler_reconciler {
            let reconcile = Arc::clone(reconcile);
            if let Err(error) =
                tracedecay_runtime_core::native_runtime::NativeTask::spawn(async move {
                    let _ = reconcile().await;
                })
            {
                tracing::warn!(%error, "hook automation scheduler reconcile not admitted");
            }
        }
    }

    pub(crate) async fn run_hook_incremental_sync(
        &self,
        cg: Arc<TraceDecay>,
        agent: HostIntegrationIdV1,
    ) -> HostAdmissionOutcome {
        match self.accept_debounced_code_index_reconcile(&cg, agent).await {
            Ok(changed) => HostAdmissionOutcome::replay_completed(changed, !changed),
            Err(outcome) => outcome,
        }
    }

    async fn accept_debounced_code_index_reconcile(
        &self,
        cg: &TraceDecay,
        agent: HostIntegrationIdV1,
    ) -> std::result::Result<bool, HostAdmissionOutcome> {
        let marker = hook_events::sync_marker_path(&cg.store_layout().data_root, agent);
        let now = tracedecay_runtime_core::tracedecay::current_timestamp();
        if !hook_events::should_run_sync(&marker, now, 3) {
            return Ok(false);
        }
        let Some(sink) = &self.code_index_reconcile_sink else {
            return Err(HostAdmissionOutcome::retained_unavailable(
                CODE_INDEX_SCHEDULER_UNAVAILABLE,
            ));
        };
        let admission = sink(
            cg.project_root().to_path_buf(),
            CodeIndexDemandV1::Reconcile,
        )
        .await;
        if !admission.is_queued() {
            return Err(code_index_host_outcome(&admission));
        }
        hook_events::write_sync_marker(&marker, now);
        Ok(true)
    }
}
