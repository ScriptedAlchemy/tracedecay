use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Instant;
use tokio_util::sync::CancellationToken;

use tracedecay_runtime_core::logging::log_daemon_event;
use tracedecay_runtime_core::native_runtime;

use super::super::client::{
    LspRefreshTimeouts, LspSemanticRequest as AnalyzerSemanticRequest, LspSemanticRequestError,
    StdioLspClientStartup, decode_semantic_request,
};
use super::super::error::AnalyzerRuntimeError as TraceDecayError;
use super::super::launch::AnalyzerLaunch;
use super::shared_client::{AnalyzerClientUse, SharedAnalyzerClient};
use crate::{
    AdmittedRoot, AnalyzerEvent, AnalyzerSupervisor, LspRequestId, LspRuntimeFuture,
    LspSemanticOperationOutcome, LspSemanticRequestAuthority, SemanticCapability,
    UpstreamCapabilities,
};

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
struct SemanticOperationKey {
    root_uri: String,
    request_id: LspRequestId,
}

struct StdioLspSemanticAuthorityInner {
    launch: AnalyzerLaunch,
    args: Vec<String>,
    /// The adapter language this analyzer serves, used verbatim as the
    /// `languageId` when this lane has to open a document upstream.
    language: String,
    project_root: PathBuf,
    root_uri: String,
    timeouts: LspRefreshTimeouts,
    shared: Arc<SharedAnalyzerClient>,
    operations: Mutex<BTreeMap<SemanticOperationKey, Arc<CancellationToken>>>,
}

impl StdioLspSemanticAuthorityInner {
    /// Held only for one map operation and never across an await, so start
    /// and cancel wait for a peer instead of refusing or dropping the request.
    fn operations(&self) -> MutexGuard<'_, BTreeMap<SemanticOperationKey, Arc<CancellationToken>>> {
        self.operations
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
}

struct SemanticOperationRegistration {
    inner: Arc<StdioLspSemanticAuthorityInner>,
    key: SemanticOperationKey,
    cancellation: Arc<CancellationToken>,
}

impl Drop for SemanticOperationRegistration {
    fn drop(&mut self) {
        let mut operations = self.inner.operations();
        if operations
            .get(&self.key)
            .is_some_and(|current| Arc::ptr_eq(current, &self.cancellation))
        {
            operations.remove(&self.key);
        }
    }
}

/// Retained analyzer authority sharing the broker's stdio client slot.
///
/// Queued operations race lock acquisition against their cancellation token;
/// in-flight operations delegate cancellation to `StdioLspClient`, which
/// writes the standard `$/cancelRequest` notification.
#[derive(Clone)]
pub struct StdioLspSemanticAuthority {
    inner: Arc<StdioLspSemanticAuthorityInner>,
}

impl StdioLspSemanticAuthority {
    pub fn new(
        launch: AnalyzerLaunch,
        args: Vec<String>,
        language: impl Into<String>,
        project_root: PathBuf,
        root_uri: impl Into<String>,
        timeouts: LspRefreshTimeouts,
    ) -> Arc<Self> {
        let root_uri = root_uri.into();
        Self::from_shared_client(
            launch,
            args,
            language,
            project_root,
            root_uri.clone(),
            timeouts,
            SharedAnalyzerClient::new(AdmittedRoot::new(root_uri)),
        )
    }

    pub(crate) fn from_shared_client(
        launch: AnalyzerLaunch,
        args: Vec<String>,
        language: impl Into<String>,
        project_root: PathBuf,
        root_uri: impl Into<String>,
        timeouts: LspRefreshTimeouts,
        shared: Arc<SharedAnalyzerClient>,
    ) -> Arc<Self> {
        Arc::new(Self {
            inner: Arc::new(StdioLspSemanticAuthorityInner {
                launch,
                args,
                language: language.into(),
                project_root,
                root_uri: root_uri.into(),
                timeouts,
                shared,
                operations: Mutex::new(BTreeMap::new()),
            }),
        })
    }

    /// Atomic project-scoped lifecycle evidence for doctor, dashboard, and
    /// other non-LSP callers. The snapshot contains no process or stderr data.
    pub fn analyzer_readiness(&self) -> AnalyzerSupervisor {
        self.inner.shared.supervisor()
    }

    /// Starts the retained client once and returns the typed capabilities from
    /// its successful standard initialize response.
    pub async fn upstream_capabilities(
        &self,
    ) -> std::result::Result<UpstreamCapabilities, TraceDecayError> {
        let slot = self.inner.shared.client().await?;
        if let Some(client) = slot.as_ref() {
            return Ok(client.upstream_capabilities());
        }
        if self.inner.shared.is_terminal() {
            return Err(TraceDecayError::Unavailable);
        }

        let Some(attempt) = self.inner.shared.begin_start() else {
            return Err(TraceDecayError::Unavailable);
        };
        let mut usage = AnalyzerClientUse::new(&self.inner.shared, slot, attempt, None);
        let startup = StdioLspClientStartup::start(
            self.inner.launch.clone(),
            self.inner.args.clone(),
            self.inner.project_root.clone(),
            self.inner.timeouts,
            Arc::clone(&self.inner.shared.documents),
            attempt,
        );
        match startup {
            Ok(startup) => usage.start(startup),
            Err(error) => {
                usage.retire(AnalyzerEvent::StartupFailed);
                return Err(error);
            }
        }
        match usage.settle_startup().await {
            Ok(true) => {
                let Some(client) = usage.client.as_ref() else {
                    return Err(TraceDecayError::Unavailable);
                };
                let capabilities = client.upstream_capabilities();
                if self.inner.shared.mark_ready(attempt).is_none() {
                    usage.retire(AnalyzerEvent::Retired);
                    return Err(TraceDecayError::Unavailable);
                }
                usage.restore_healthy();
                Ok(capabilities)
            }
            Ok(false) => {
                usage.retire(AnalyzerEvent::Cancelled);
                Err(TraceDecayError::Unavailable)
            }
            Err(error) => {
                usage.retire(AnalyzerEvent::StartupFailed);
                Err(error)
            }
        }
    }

    fn terminal_outcome(&self) -> Option<LspSemanticOperationOutcome> {
        self.inner
            .shared
            .is_terminal()
            .then_some(LspSemanticOperationOutcome::Unavailable)
    }
}

impl LspSemanticRequestAuthority for StdioLspSemanticAuthority {
    fn start(
        &self,
        root: AdmittedRoot,
        request_id: LspRequestId,
        request: crate::LspSemanticRequest,
    ) -> LspRuntimeFuture<LspSemanticOperationOutcome> {
        let deadline = request
            .deadline()
            .unwrap_or_else(|| self.inner.timeouts.operation_deadline());
        let timeouts = self.inner.timeouts.with_deadline(deadline);
        // Read the addressed document before the typed decode consumes the
        // request. A method that names none (workspace symbols) simply has
        // nothing to open.
        let document = SemanticDocument::addressed_by(&request);
        let document_snapshot = request.document_snapshot().cloned();
        let request = match decode_semantic_request(request) {
            Ok(request) => request,
            Err(error) => {
                return Box::pin(async move { analyzer_event_outcome(error.analyzer_event()) });
            }
        };
        if root.uri() != self.inner.root_uri {
            return Box::pin(async { LspSemanticOperationOutcome::Unavailable });
        }
        if document
            .as_ref()
            .is_some_and(|document| !root.contains_document(&document.uri))
            || document_snapshot.as_ref().is_some_and(|snapshot| {
                document.as_ref().map(|document| document.uri.as_str())
                    != Some(snapshot.uri.as_str())
                    || !root.contains_document(&snapshot.uri)
            })
        {
            return Box::pin(async { LspSemanticOperationOutcome::Unavailable });
        }
        if let Some(outcome) = self.terminal_outcome() {
            return Box::pin(async move { outcome });
        }
        let key = SemanticOperationKey {
            root_uri: root.uri().to_owned(),
            request_id,
        };
        let cancellation = Arc::new(CancellationToken::new());
        let deadline = timeouts.operation_deadline();
        let inserted = {
            let mut operations = self.inner.operations();
            if operations.contains_key(&key) {
                false
            } else {
                operations.insert(key.clone(), cancellation.clone());
                true
            }
        };
        if !inserted {
            return Box::pin(async {
                LspSemanticOperationOutcome::Partial {
                    value: serde_json::Value::Null,
                    coverage: "semantic-duplicate-operation".to_owned(),
                    detail: None,
                }
            });
        }

        let registration = SemanticOperationRegistration {
            inner: Arc::clone(&self.inner),
            key,
            cancellation: Arc::clone(&cancellation),
        };
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            let _registration = registration;
            // The native timer is scheduled asynchronously. An expired
            // operation must not race that timer for a ready retained client.
            if Instant::now() >= deadline {
                return analyzer_event_outcome(AnalyzerEvent::TimedOut);
            }
            let document_snapshot = document_snapshot;
            let document = document;
            let outcome = tokio::select! {
                biased;
                timer = native_runtime::sleep_until(deadline) => {
                    match timer {
                        Ok(()) => analyzer_event_outcome(AnalyzerEvent::TimedOut),
                        Err(error) => semantic_operation_outcome(Err(
                            LspSemanticRequestError::Transport {
                                class: format!("semantic request timer unavailable: {error}"),
                            },
                        )),
                    }
                }
                () = cancellation.cancelled() => {
                    LspSemanticOperationOutcome::Partial {
                        value: serde_json::Value::Null,
                        coverage: "semantic-cancelled".to_owned(),
                        detail: None,
                    }
                }
                slot = inner.shared.client() => {
                    let mut slot = match slot {
                        Ok(slot) => slot,
                        Err(error) => return analyzer_start_failure(&error),
                    };
                    // Lock acquisition can finish after the deadline. Refuse
                    // before taking ownership, leaving a healthy client intact.
                    if Instant::now() >= deadline {
                        return analyzer_event_outcome(AnalyzerEvent::TimedOut);
                    }
                    if slot.as_ref().is_none()
                        && let Some(outcome) = inner
                            .shared
                            .is_terminal()
                            .then_some(LspSemanticOperationOutcome::Unavailable)
                    {
                        return outcome;
                    }
                    // Holding the client lock is what makes a start single
                    // owner, so an ordinary concurrent caller queues here and
                    // then joins whatever this one left behind, the client in
                    // the slot, instead of spawning a competitor. The attempt
                    // this caller ends up owning fences its own late result
                    // out if it is dropped and someone takes the start over.
                    let (attempt, mut usage) = if let Some(client) = slot.take() {
                        let attempt = inner.shared.current_attempt();
                        (attempt, AnalyzerClientUse::new(&inner.shared, slot, attempt, Some(client)))
                    } else if let Some(attempt) = inner.shared.begin_start() {
                        let mut usage = AnalyzerClientUse::new(&inner.shared, slot, attempt, None);
                        let startup = match StdioLspClientStartup::start(
                            inner.launch.clone(),
                            inner.args.clone(),
                            inner.project_root.clone(),
                            timeouts,
                            Arc::clone(&inner.shared.documents),
                            attempt,
                        ) {
                            Ok(startup) => startup,
                            Err(error) => {
                                usage.retire(AnalyzerEvent::StartupFailed);
                                return analyzer_start_failure(&error);
                            }
                        };
                        usage.start(startup);
                        let settled = tokio::select! {
                            () = cancellation.cancelled() => None,
                            timer = native_runtime::sleep_until(deadline) => {
                                if let Err(error) = timer {
                                    usage.retire(AnalyzerEvent::TransportFailed);
                                    return semantic_operation_outcome(Err(
                                        LspSemanticRequestError::Transport {
                                            class: format!("LSP analyzer startup timer unavailable: {error}"),
                                        },
                                    ));
                                }
                                None
                            },
                            result = usage.settle_startup() => Some(result),
                        };
                        match settled {
                            Some(Ok(true)) => {}
                            Some(Ok(false)) | None => {
                                let event = if cancellation.is_cancelled() {
                                    AnalyzerEvent::Cancelled
                                } else {
                                    AnalyzerEvent::TimedOut
                                };
                                usage.retire(event);
                                return analyzer_event_outcome(event);
                            }
                            Some(Err(error)) => {
                                let event = if Instant::now() >= deadline {
                                    AnalyzerEvent::TimedOut
                                } else {
                                    AnalyzerEvent::StartupFailed
                                };
                                usage.retire(event);
                                if event == AnalyzerEvent::TimedOut {
                                    return analyzer_event_outcome(event);
                                }
                                return analyzer_start_failure(&error);
                            }
                        }
                        (attempt, usage)
                    } else {
                        return LspSemanticOperationOutcome::Unavailable;
                    };
                    if usage.client.as_ref().is_some() {
                        if inner.shared.mark_ready(attempt).is_none() {
                            // Superseded: this caller no longer owns the
                            // start, so its client is not the session's
                            // analyzer. Drop it rather than installing it
                            // over the replacement's.
                            usage.retire(AnalyzerEvent::Retired);
                            return analyzer_event_outcome(AnalyzerEvent::Cancelled);
                        }
                        let Some(client) = usage.client.as_mut() else {
                            return LspSemanticOperationOutcome::Unavailable;
                        };
                        // Workspace fan-out asks every retained language
                        // authority. Capability evidence belongs to this
                        // client, under the same deadline and lock as the
                        // request; no second capability cache or startup
                        // preflight may outlive the admitted operation.
                        if matches!(&request, AnalyzerSemanticRequest::WorkspaceSymbols(_))
                            && !client.upstream_capabilities().semantic.contains(&SemanticCapability::WorkspaceSymbol)
                        {
                            usage.restore(AnalyzerEvent::Ready);
                            return LspSemanticOperationOutcome::Unsupported;
                        }
                        // The analyzer answers only for documents in its
                        // own view, and this lane is reached for documents
                        // the diagnostics sweep may never have opened.
                        let document_sync = tokio::select! {
                            result = async {
                                match (document.as_ref(), document_snapshot.as_ref()) {
                                    (Some(SemanticDocument { path: Some(path), .. }), Some(snapshot)) => {
                                        client
                                            .ensure_document_snapshot(path, snapshot, timeouts)
                                            .await
                                    }
                                    (Some(SemanticDocument { uri, path: Some(path) }), None) => {
                                        client
                                            .ensure_document_open(path, uri, &inner.language, timeouts)
                                            .await
                                    }
                                    (Some(SemanticDocument { path: None, .. }), _)
                                    | (None, Some(_)) => {
                                        Err(LspSemanticRequestError::InvalidResponse {
                                            class: "semantic document is not a local file"
                                                .to_owned(),
                                        })
                                    }
                                    (None, None) => Ok(()),
                                }
                            } => Some(result),
                            () = cancellation.cancelled() => None,
                            timer = native_runtime::sleep_until(deadline) => Some(Err(match timer {
                                Ok(()) => LspSemanticRequestError::TimedOut,
                                Err(error) => LspSemanticRequestError::Transport {
                                    class: format!("semantic document synchronization timer unavailable: {error}"),
                                },
                            })),
                        };
                        let Some(document_sync) = document_sync else {
                            let event = if cancellation.is_cancelled() {
                                AnalyzerEvent::Cancelled
                            } else {
                                    AnalyzerEvent::TimedOut
                                };
                                usage.retire(event);
                                return analyzer_event_outcome(event);
                            };
                            if let Err(error) = document_sync {
                                let event = error.analyzer_event();
                                if matches!(
                                    &error,
                                    LspSemanticRequestError::Transport { .. }
                                        | LspSemanticRequestError::TimedOut
                                ) {
                                    usage.retire(event);
                                } else {
                                    usage.restore_healthy();
                                }
                                return semantic_operation_outcome(Err(error));
                            }
                            // Boxed: this future covers the whole semantic
                            // request dispatch, so it is the widest one held
                            // across an await in the spawned task. With
                            // profiling enabled it grows past the point where
                            // keeping it inline is worth the stack it costs.
                            let result = Box::pin(client.semantic_request(
                                request,
                                &cancellation,
                                timeouts,
                            ))
                            .await;
                            // Cancellation drops `read_message_until` wherever
                            // it was suspended, so any bytes it had already
                            // consumed into its local header/body buffers are
                            // gone and the stream may be parked mid-frame.
                            // Reusing the client would make every later request
                            // parse from the middle of a message, so retire it
                            // alongside the transport failures.
                            let event = match &result {
                                Ok(_)
                                | Err(LspSemanticRequestError::Remote {
                                    code: Some(-32601),
                                    ..
                                }) => AnalyzerEvent::Ready,
                                Err(error) => error.analyzer_event(),
                            };
                            if matches!(
                                &result,
                                Ok(_) | Err(LspSemanticRequestError::Remote { .. })
                            ) {
                                usage.restore(event);
                            } else {
                                usage.retire(event);
                            }
                            // Closing the session can race the analyzer response.
                            // The completed exchange leaves the client reusable,
                            // but its old overlay no longer admits a result.
                            if document_snapshot.as_ref().is_some_and(|snapshot| !snapshot.lifetime.is_open()) {
                                semantic_operation_outcome(Err(LspSemanticRequestError::Cancelled))
                            } else {
                                semantic_operation_outcome(result)
                            }
                    } else {
                        usage.retire(AnalyzerEvent::Cancelled);
                        analyzer_event_outcome(AnalyzerEvent::Cancelled)
                    }
                }
            };
            outcome
        })
    }

    fn cancel_request(&self, root: &AdmittedRoot, request_id: &LspRequestId) -> bool {
        let key = SemanticOperationKey {
            root_uri: root.uri().to_owned(),
            request_id: request_id.clone(),
        };
        let cancellation = self.inner.operations().remove(&key);
        cancellation.is_some_and(|cancellation| {
            cancellation.cancel();
            true
        })
    }
}

/// The document a semantic request addresses, resolved once so the root
/// check, the overlay identity check, and the upstream open or sync all act on
/// the same identity. Position requests address it through `textDocument` and
/// hierarchy follow-ups through the prepared `item`; `workspace/symbol`
/// addresses none and needs none.
struct SemanticDocument {
    uri: String,
    /// The local file behind `uri`; `None` when the URI names no local file,
    /// which the analyzer cannot be asked to open.
    path: Option<PathBuf>,
}

impl SemanticDocument {
    fn addressed_by(request: &crate::LspSemanticRequest) -> Option<Self> {
        let uri = request.document_uri()?;
        Some(Self {
            path: url::Url::parse(uri)
                .ok()
                .and_then(|url| url.to_file_path().ok()),
            uri: uri.to_owned(),
        })
    }
}

fn analyzer_event_outcome(event: AnalyzerEvent) -> LspSemanticOperationOutcome {
    let Some(coverage) = event.coverage_token() else {
        return LspSemanticOperationOutcome::Unavailable;
    };
    LspSemanticOperationOutcome::Partial {
        value: serde_json::Value::Null,
        coverage: coverage.to_owned(),
        detail: event.failure_detail(),
    }
}

pub(crate) fn analyzer_start_failure(error: &TraceDecayError) -> LspSemanticOperationOutcome {
    log_daemon_event("analyzer_start_failed", &[("error", error.to_string())]);
    analyzer_event_outcome(AnalyzerEvent::StartupFailed)
}

pub(crate) fn semantic_operation_outcome(
    result: std::result::Result<serde_json::Value, LspSemanticRequestError>,
) -> LspSemanticOperationOutcome {
    match result {
        Ok(value) => LspSemanticOperationOutcome::Complete(value),
        Err(LspSemanticRequestError::Remote {
            code: Some(-32601), ..
        }) => LspSemanticOperationOutcome::Unavailable,
        Err(error) => {
            log_daemon_event(
                "analyzer_semantic_request_failed",
                &[("error", error.to_string())],
            );
            analyzer_event_outcome(error.analyzer_event())
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::{AnalyzerState, MAX_ANALYZER_RESTARTS};

    #[tokio::test]
    async fn exhausted_supervisor_rejects_capability_initialization_without_respawning() {
        let authority = StdioLspSemanticAuthority::new(
            AnalyzerLaunch::direct("tracedecay-must-not-spawn"),
            Vec::new(),
            "rust",
            std::env::temp_dir(),
            "file:///project",
            LspRefreshTimeouts::from_diagnostics_quiet_window(Duration::from_secs(1)),
        );
        for _ in 0..MAX_ANALYZER_RESTARTS {
            let attempt = authority.inner.shared.begin_start().expect("start attempt");
            authority
                .inner
                .shared
                .record(attempt, AnalyzerEvent::StartupFailed);
        }
        let before = authority.analyzer_readiness();
        assert_eq!(before.state(), AnalyzerState::Exhausted);

        let result = authority.upstream_capabilities().await;

        assert_eq!(result, Err(TraceDecayError::Unavailable));
        let after = authority.analyzer_readiness();
        assert_eq!(after.state(), before.state());
        assert_eq!(after.restart_attempts(), before.restart_attempts());
        assert_eq!(after.last_failure(), before.last_failure());
    }

    /// A `Ready` supervisor over an empty client slot is a process that left
    /// without either lane recording it. The refresh lane used to leave exactly
    /// this behind on every failed refresh (`collect_refresh_batch` cleared the
    /// slot and told the supervisor nothing); it now records the retirement on
    /// the shared supervisor, so this is the fallback for a client that
    /// vanished. The analyzer's semantic surface must still restart the process
    /// and report that start's own typed outcome, never the terminal
    /// `Unavailable` the gateway renders as `providerUnavailable` on a live
    /// project.
    ///
    /// A session addresses this authority with its *authorized* root, which
    /// carries the resolved scope digest; the supervisor is constructed with
    /// the plain root URI. Comparing whole `AdmittedRoot` values made every
    /// event from this lane a cross-project one, so the restart above was
    /// refused and one missed refresh retired every later semantic request.
    #[tokio::test]
    async fn failed_refresh_restarts_the_analyzer_instead_of_retiring_semantics() {
        let authority = StdioLspSemanticAuthority::new(
            AnalyzerLaunch::direct("tracedecay-analyzer-that-cannot-spawn"),
            Vec::new(),
            "rust",
            std::env::temp_dir(),
            "file:///project",
            LspRefreshTimeouts::from_diagnostics_quiet_window(Duration::from_secs(1)),
        );
        let attempt = authority.inner.shared.begin_start().expect("start attempt");
        authority.inner.shared.mark_ready(attempt).expect("ready");
        assert_eq!(authority.analyzer_readiness().state(), AnalyzerState::Ready);
        // A Ready supervisor over an empty client slot.
        assert!(
            authority
                .inner
                .shared
                .client()
                .await
                .unwrap()
                .as_ref()
                .is_none()
        );

        let session_root = AdmittedRoot::authorized(
            "file:///project",
            tracedecay_domain::ManifestDigest::new(format!("sha256:{}", "a".repeat(64)))
                .expect("scope digest"),
        );
        let outcome = authority
            .start(
                session_root,
                LspRequestId::Number(1),
                crate::LspSemanticRequest::from_standard(
                    "textDocument/documentSymbol",
                    serde_json::json!({ "textDocument": { "uri": "file:///project/src/lib.rs" } }),
                ),
            )
            .await;

        assert_eq!(
            outcome,
            LspSemanticOperationOutcome::Partial {
                value: serde_json::Value::Null,
                coverage: "analyzer-start-failed".to_owned(),
                detail: Some("Analyzer failed to start."),
            },
            "a cleared client slot must be answered by a restart attempt, not a retired surface"
        );
        let readiness = authority.analyzer_readiness();
        assert_eq!(readiness.state(), AnalyzerState::RestartBackoff);
        assert_eq!(readiness.last_failure(), Some(AnalyzerEvent::StartupFailed));
    }

    /// A semantic request that owns an in-flight start can be dropped inside
    /// it, its LSP request is cancelled, or its spawned operation is evicted,
    /// releasing the analyzer client lock with the supervisor left in
    /// `Starting` and no event coming to conclude it. The next request holds
    /// that same lock, so nothing is racing it: it must take the start over
    /// rather than read a stranded `Starting` as a refusal and answer
    /// `Unavailable` for the rest of the session.
    #[tokio::test]
    async fn an_abandoned_start_is_taken_over_rather_than_stranding_the_analyzer() {
        let authority = StdioLspSemanticAuthority::new(
            AnalyzerLaunch::direct("tracedecay-analyzer-that-cannot-spawn"),
            Vec::new(),
            "rust",
            std::env::temp_dir(),
            "file:///project",
            LspRefreshTimeouts::from_diagnostics_quiet_window(Duration::from_secs(1)),
        );
        assert!(authority.inner.shared.begin_start().is_some());
        assert_eq!(
            authority.analyzer_readiness().state(),
            AnalyzerState::Starting,
            "the abandoned caller's transition"
        );

        let outcome = authority
            .start(
                AdmittedRoot::new("file:///project"),
                LspRequestId::Number(2),
                crate::LspSemanticRequest::from_standard(
                    "textDocument/documentSymbol",
                    serde_json::json!({ "textDocument": { "uri": "file:///project/src/lib.rs" } }),
                ),
            )
            .await;

        assert_ne!(
            outcome,
            LspSemanticOperationOutcome::Unavailable,
            "a start nobody owns any more must be taken over, not refused"
        );
        assert_eq!(
            authority.analyzer_readiness().last_failure(),
            Some(AnalyzerEvent::StartupFailed)
        );
    }
    /// A start has exactly one owner. When that owner is dropped mid-flight
    /// and a later caller takes the start over, the abandoned owner can still
    /// come back with a result: it must neither conclude the replacement's
    /// start nor install its client over the replacement's, and its own
    /// failure must not spend a budget the live process never spent.
    #[test]
    fn a_late_result_from_a_superseded_start_is_ignored() {
        let authority = StdioLspSemanticAuthority::new(
            AnalyzerLaunch::direct("tracedecay-analyzer-that-cannot-spawn"),
            Vec::new(),
            "rust",
            std::env::temp_dir(),
            "file:///project",
            LspRefreshTimeouts::from_diagnostics_quiet_window(Duration::from_secs(1)),
        );
        let abandoned = authority.inner.shared.begin_start().expect("first attempt");
        let replacement = authority.inner.shared.begin_start().expect("takeover");
        assert_ne!(abandoned, replacement, "the takeover is its own attempt");

        assert_eq!(
            authority.inner.shared.mark_ready(abandoned),
            None,
            "a superseded start cannot conclude the one that replaced it"
        );
        authority
            .inner
            .shared
            .record(abandoned, AnalyzerEvent::StartupFailed);
        let readiness = authority.analyzer_readiness();
        assert_eq!(readiness.state(), AnalyzerState::Starting);
        assert_eq!(readiness.attempt(), replacement);
        assert_eq!(readiness.restart_attempts(), 0);
        assert_eq!(readiness.last_failure(), None);

        assert_eq!(
            authority.inner.shared.mark_ready(replacement),
            Some(replacement),
            "the attempt that owns the start still concludes it"
        );
        assert_eq!(authority.analyzer_readiness().state(), AnalyzerState::Ready);
    }

    /// An ordinary concurrent caller joins the start already running rather
    /// than opening a competing one. The shared client lock is what makes that
    /// true: while a live start holds it, a second request cannot reach the
    /// supervisor at all, so it opens no attempt and charges no budget, and it
    /// continues from whatever that start leaves behind.
    #[tokio::test]
    async fn a_concurrent_caller_joins_a_live_start_instead_of_competing() {
        let authority = StdioLspSemanticAuthority::new(
            AnalyzerLaunch::direct("tracedecay-analyzer-that-cannot-spawn"),
            Vec::new(),
            "rust",
            std::env::temp_dir(),
            "file:///project",
            LspRefreshTimeouts::from_diagnostics_quiet_window(Duration::from_secs(1)),
        );
        // Exactly what a live start looks like from outside: its owner holds
        // the shared client lock, and the supervisor is `Starting` on its
        // attempt.
        let held = authority.inner.shared.client().await.unwrap();
        let live = authority.inner.shared.begin_start().expect("live attempt");

        let joining = tokio::spawn({
            let authority = Arc::clone(&authority);
            async move {
                authority
                    .start(
                        AdmittedRoot::new("file:///project"),
                        LspRequestId::Number(2),
                        crate::LspSemanticRequest::from_standard(
                            "textDocument/documentSymbol",
                            serde_json::json!({
                                "textDocument": { "uri": "file:///project/src/lib.rs" }
                            }),
                        ),
                    )
                    .await
            }
        });
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }

        let readiness = authority.analyzer_readiness();
        assert!(
            !joining.is_finished(),
            "the joining caller waits on the live start"
        );
        assert_eq!(readiness.attempt(), live, "no competing start attempt");
        assert_eq!(readiness.state(), AnalyzerState::Starting);
        assert_eq!(readiness.restart_attempts(), 0);

        drop(held);
        assert_ne!(
            joining.await.expect("joining caller"),
            LspSemanticOperationOutcome::Unavailable,
            "a caller that joined a live start must not be answered as retired"
        );
    }

    fn document_symbol_request() -> crate::LspSemanticRequest {
        crate::LspSemanticRequest::from_standard(
            "textDocument/documentSymbol",
            serde_json::json!({ "textDocument": { "uri": "file:///project/src/lib.rs" } }),
        )
    }

    fn unspawnable_authority() -> Arc<StdioLspSemanticAuthority> {
        StdioLspSemanticAuthority::new(
            AnalyzerLaunch::direct("tracedecay-analyzer-that-cannot-spawn"),
            Vec::new(),
            "rust",
            std::env::temp_dir(),
            "file:///project",
            LspRefreshTimeouts::from_diagnostics_quiet_window(Duration::from_secs(1)),
        )
    }

    fn hierarchy_follow_up(method: &'static str, uri: &str) -> crate::LspSemanticRequest {
        let range = serde_json::json!({
            "start": { "line": 0, "character": 0 },
            "end": { "line": 0, "character": 1 },
        });
        crate::LspSemanticRequest::from_standard(
            method,
            serde_json::json!({
                "item": {
                    "name": "item",
                    "kind": 12,
                    "uri": uri,
                    "range": range,
                    "selectionRange": range,
                    "data": { "opaque": [1, null] },
                },
            }),
        )
    }

    #[test]
    fn hierarchy_follow_ups_address_their_item_document() {
        for method in [
            "callHierarchy/incomingCalls",
            "callHierarchy/outgoingCalls",
            "typeHierarchy/supertypes",
            "typeHierarchy/subtypes",
        ] {
            assert_eq!(
                hierarchy_follow_up(method, "file:///project/src/lib.rs").document_uri(),
                Some("file:///project/src/lib.rs"),
                "{method}"
            );
        }
        assert_eq!(
            document_symbol_request().document_uri(),
            Some("file:///project/src/lib.rs")
        );
        assert_eq!(
            crate::LspSemanticRequest::from_standard(
                "workspace/symbol",
                serde_json::json!({ "query": "item" })
            )
            .document_uri(),
            None
        );
    }

    #[test]
    fn a_hierarchy_follow_up_outside_the_admitted_root_settles_before_claiming_the_analyzer() {
        let authority = unspawnable_authority();
        let before = authority.analyzer_readiness();
        let operation = authority.start(
            AdmittedRoot::new("file:///project"),
            LspRequestId::Number(1),
            hierarchy_follow_up("callHierarchy/incomingCalls", "file:///elsewhere/lib.rs"),
        );

        assert_eq!(
            futures_util::FutureExt::now_or_never(operation),
            Some(LspSemanticOperationOutcome::Unavailable),
            "the item's document is held to the admitted root like any request document",
        );
        assert!(authority.inner.operations().is_empty());
        let after = authority.analyzer_readiness();
        assert_eq!(after.state(), before.state());
        assert_eq!(after.attempt(), before.attempt());
    }

    #[tokio::test]
    async fn a_hierarchy_follow_up_admits_the_overlay_of_its_item_document() {
        let authority = unspawnable_authority();
        let root = AdmittedRoot::new("file:///project");
        let mut overlays = crate::OverlayStore::default();
        let mut overlay = |uri: &str| {
            crate::LspSemanticDocumentSnapshot::from_overlay(
                &overlays
                    .open(&root, uri, "rust", 1, "unsaved")
                    .expect("overlay"),
            )
        };
        let other_overlay = overlay("file:///project/src/other.rs");
        let lib_overlay = overlay("file:///project/src/lib.rs");

        let other = authority
            .start(
                root.clone(),
                LspRequestId::Number(1),
                hierarchy_follow_up("typeHierarchy/supertypes", "file:///project/src/lib.rs")
                    .with_document_snapshot(other_overlay),
            )
            .await;
        assert_eq!(
            other,
            LspSemanticOperationOutcome::Unavailable,
            "an overlay of another document cannot stand for the item's"
        );

        let matching = authority
            .start(
                root.clone(),
                LspRequestId::Number(2),
                hierarchy_follow_up("typeHierarchy/supertypes", "file:///project/src/lib.rs")
                    .with_document_snapshot(lib_overlay),
            )
            .await;
        assert_eq!(
            matching,
            LspSemanticOperationOutcome::Partial {
                value: serde_json::Value::Null,
                coverage: "analyzer-start-failed".to_owned(),
                detail: Some("Analyzer failed to start."),
            },
            "the item's own overlay is admitted and reaches the analyzer start"
        );
    }

    #[test]
    fn expired_semantics_settle_before_claiming_the_analyzer() {
        let authority = unspawnable_authority();
        let before = authority.analyzer_readiness();
        let request = document_symbol_request().with_deadline(Instant::now());
        let operation = authority.start(
            AdmittedRoot::new("file:///project"),
            LspRequestId::Number(1),
            request,
        );
        let outcome = futures_util::FutureExt::now_or_never(operation);
        assert_eq!(
            outcome,
            Some(analyzer_event_outcome(AnalyzerEvent::TimedOut)),
            "an expired request needs no timer or analyzer startup to settle",
        );
        assert!(authority.inner.operations().is_empty());
        let after = authority.analyzer_readiness();
        assert_eq!(after.state(), before.state());
        assert_eq!(after.attempt(), before.attempt());
        assert_eq!(after.restart_attempts(), before.restart_attempts());
        assert_eq!(after.last_failure(), before.last_failure());
    }

    #[test]
    fn native_queued_semantic_operations_release_registration_on_timeout_cancel_and_drop() {
        native_runtime::block_on(async {
            assert!(tokio::runtime::Handle::try_current().is_ok());
            let authority = unspawnable_authority();
            let root = AdmittedRoot::new("file:///project");
            let held_client = authority.inner.shared.client().await.unwrap();

            let outcome = authority
                .start(
                    root.clone(),
                    LspRequestId::Number(10),
                    document_symbol_request()
                        .with_deadline(Instant::now() + Duration::from_millis(10)),
                )
                .await;
            assert!(matches!(
                outcome,
                LspSemanticOperationOutcome::Partial { coverage, .. }
                    if coverage == "analyzer-timeout"
            ));
            assert!(authority.inner.operations().is_empty());

            let request_id = LspRequestId::Number(11);
            let mut cancelled =
                authority.start(root.clone(), request_id.clone(), document_symbol_request());
            assert!(futures_util::poll!(cancelled.as_mut()).is_pending());
            assert!(authority.cancel_request(&root, &request_id));
            assert!(matches!(
                cancelled.await,
                LspSemanticOperationOutcome::Partial { coverage, .. }
                    if coverage == "semantic-cancelled"
            ));
            assert!(authority.inner.operations().is_empty());

            let mut abandoned =
                authority.start(root.clone(), request_id.clone(), document_symbol_request());
            assert!(futures_util::poll!(abandoned.as_mut()).is_pending());
            drop(abandoned);
            assert!(authority.inner.operations().is_empty());
            let reused = authority.start(root, request_id, document_symbol_request());
            assert_eq!(authority.inner.operations().len(), 1);
            drop(reused);
            assert!(authority.inner.operations().is_empty());
            drop(held_client);
        })
        .expect("native runtime");
    }

    #[tokio::test]
    async fn dropping_an_unpolled_semantic_future_releases_its_registration() {
        let authority = unspawnable_authority();
        let root = AdmittedRoot::new("file:///project");
        let request_id = LspRequestId::Number(5);
        let future = authority.start(root.clone(), request_id.clone(), document_symbol_request());
        assert_eq!(authority.inner.operations().len(), 1);

        drop(future);

        assert!(authority.inner.operations().is_empty());
        assert_ne!(
            authority
                .start(root, request_id, document_symbol_request())
                .await,
            LspSemanticOperationOutcome::Partial {
                value: serde_json::Value::Null,
                coverage: "semantic-duplicate-operation".to_owned(),
                detail: None,
            },
            "the abandoned request ID is reusable"
        );
    }

    #[test]
    fn cancelled_semantic_request_id_is_reusable_before_its_future_settles() {
        native_runtime::block_on(async {
            let authority = unspawnable_authority();
            let root = AdmittedRoot::new("file:///project");
            let request_id = LspRequestId::Number(6);
            let held_client = authority.inner.shared.client().await.unwrap();
            let mut original =
                authority.start(root.clone(), request_id.clone(), document_symbol_request());
            assert!(futures_util::poll!(original.as_mut()).is_pending());
            assert!(authority.cancel_request(&root, &request_id));

            let mut replacement =
                authority.start(root.clone(), request_id.clone(), document_symbol_request());
            assert!(
                futures_util::poll!(replacement.as_mut()).is_pending(),
                "the cancelled request ID admits replacement work before the old future settles"
            );
            drop(original);
            assert!(futures_util::poll!(replacement.as_mut()).is_pending());
            assert!(authority.cancel_request(&root, &request_id));
            assert!(!authority.cancel_request(&root, &request_id));
            assert!(matches!(
                replacement.await,
                LspSemanticOperationOutcome::Partial { coverage, .. }
                    if coverage == "semantic-cancelled"
            ));
            assert!(authority.inner.operations().is_empty());
            drop(held_client);
        })
        .expect("native runtime");
    }

    /// Another request registering or retiring its operation holds the map
    /// for one insert or remove. A request arriving in that window waits for
    /// it and runs, rather than being answered `semantic-runtime-busy`.
    #[test]
    fn a_request_arriving_during_a_peer_map_update_waits_and_runs() {
        let authority = unspawnable_authority();
        let peer = authority.inner.operations.try_lock().unwrap();
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let starting = std::thread::spawn({
            let authority = Arc::clone(&authority);
            move || {
                let outcome = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap()
                    .block_on(authority.start(
                        AdmittedRoot::new("file:///project"),
                        LspRequestId::Number(3),
                        document_symbol_request(),
                    ));
                sender.send(outcome).unwrap();
            }
        });

        assert!(
            receiver.recv_timeout(Duration::from_millis(25)).is_err(),
            "the request must wait for the peer, not answer busy"
        );
        drop(peer);
        assert_eq!(
            receiver.recv_timeout(Duration::from_secs(5)).unwrap(),
            LspSemanticOperationOutcome::Partial {
                value: serde_json::Value::Null,
                coverage: "analyzer-start-failed".to_owned(),
                detail: Some("Analyzer failed to start."),
            }
        );
        starting.join().unwrap();
    }

    /// `$/cancelRequest` for a queued operation must reach it even while a
    /// peer holds the operation map; dropping it would let the cancelled
    /// request run to completion.
    #[tokio::test]
    async fn cancellation_during_a_peer_map_update_is_delivered() {
        let authority = unspawnable_authority();
        let held_client = authority.inner.shared.client().await.unwrap();
        let queued = tokio::spawn({
            let authority = Arc::clone(&authority);
            async move {
                authority
                    .start(
                        AdmittedRoot::new("file:///project"),
                        LspRequestId::Number(4),
                        document_symbol_request(),
                    )
                    .await
            }
        });
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        assert!(!queued.is_finished(), "the request queues on the client");

        let peer = authority.inner.operations.try_lock().unwrap();
        let cancelling = std::thread::spawn({
            let authority = Arc::clone(&authority);
            move || {
                authority.cancel_request(
                    &AdmittedRoot::new("file:///project"),
                    &LspRequestId::Number(4),
                )
            }
        });
        std::thread::sleep(Duration::from_millis(25));
        drop(peer);
        assert!(
            cancelling.join().unwrap(),
            "cancellation of a registered operation must not be dropped"
        );
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        assert!(queued.is_finished(), "cancellation ends the queued request");
        drop(held_client);
        assert_eq!(
            queued.await.unwrap(),
            LspSemanticOperationOutcome::Partial {
                value: serde_json::Value::Null,
                coverage: "semantic-cancelled".to_owned(),
                detail: None,
            }
        );
    }
}
