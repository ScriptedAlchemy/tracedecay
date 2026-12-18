//! CLI presentation for the Remote Brain operator plane.

use std::fmt::Write as _;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tracedecay_runtime_core::config::ProfileRoot;

use serde::Serialize;
use serde::de::DeserializeOwned;
use tracedecay_contracts::remote::composition::{
    PendingLocalEvidenceV1, PendingLocalUnavailableReasonV1, ShardCoverageStateV1,
};
use tracedecay_contracts::remote::protocol::{
    EnrollmentRequestV1, RemoteProtocolRequestV1, RemoteProtocolResponseV1,
};
use tracedecay_contracts::remote::query::{RemoteExactObservationResultV1, RemoteQueryResultV1};
use tracedecay_contracts::remote::status::{
    RemoteOperationalReadinessV1, RemoteOperationalStatusReadV1, RemoteOperationalStatusV1,
    RemoteSpoolOperationalStatusV1,
};
use tracedecay_contracts::{ApplicationOutcome, RemoteListenerReadV1};
use tracedecay_domain::{BrainNodeId, CurrentRemoteAuthorityStateV1};
use tracedecay_sdk::remote_client::{EnrolledRemoteClient, RemoteClientError};

use tracedecay_domain::errors::{Result, TraceDecayError};

use crate::cli::{RemoteAction, RemoteAuthorityArgs};

pub const DEFAULT_REMOTE_TIMEOUT_SECS: u64 = 30;

#[tracing::instrument(name = "serve.remote.run", level = "trace", skip_all)]
pub fn run(profile: &ProfileRoot, action: RemoteAction) -> Result<()> {
    match action {
        RemoteAction::Status { json } => run_status(profile, json),
        RemoteAction::Enroll {
            authority,
            enrollment_credential_file,
        } => run_enroll(authority, enrollment_credential_file),
        RemoteAction::Join { authority } => run_join(profile, authority),
        RemoteAction::Drain { authority } => run_drain(profile, authority),
        RemoteAction::Capture { authority: args } => {
            let request = read_protocol_request(&args.request_file)?;
            let client = build_client(&args)?;
            emit_protocol_response(
                &{
                    let _span = tracing::trace_span!("serve.remote.capture").entered();
                    client.capture(&request).map_err(map_remote_client_error)?
                },
                args.json,
            )
        }
        RemoteAction::Query { authority: args } => {
            let request = read_protocol_request(&args.request_file)?;
            let client = build_client(&args)?;
            let response = {
                let _span = tracing::trace_span!("serve.remote.query").entered();
                client.query(&request).map_err(map_remote_client_error)?
            };
            // `--json` emits exactly the canonical wire response.
            let local_spool = if args.json {
                None
            } else {
                caller_local_spool_evidence(profile, &response)
            };
            emit_query_response(&response, local_spool.as_ref(), args.json)
        }
        RemoteAction::TransferFrame { authority: args } => {
            let request = read_protocol_request(&args.request_file)?;
            let client = build_client(&args)?;
            emit_protocol_response(
                &{
                    let _span = tracing::trace_span!("serve.remote.transfer_frame").entered();
                    client
                        .transfer_frame(&request)
                        .map_err(map_remote_client_error)?
                },
                args.json,
            )
        }
        RemoteAction::Replay { authority: args } => {
            let request = read_protocol_request(&args.request_file)?;
            let client = build_client(&args)?;
            emit_protocol_response(
                &{
                    let _span = tracing::trace_span!("serve.remote.replay").entered();
                    client.replay(&request).map_err(map_remote_client_error)?
                },
                args.json,
            )
        }
        RemoteAction::ReplayPending { authority: args } => {
            let request = read_protocol_request(&args.request_file)?;
            let client = build_client(&args)?;
            emit_protocol_response(
                &{
                    let _span = tracing::trace_span!("serve.remote.replay_pending").entered();
                    client
                        .replay_pending(&request)
                        .map_err(map_remote_client_error)?
                },
                args.json,
            )
        }
        RemoteAction::Failover { authority: args } => {
            let request = read_protocol_request(&args.request_file)?;
            let client = build_client(&args)?;
            emit_protocol_response(
                &{
                    let _span = tracing::trace_span!("serve.remote.failover").entered();
                    client.failover(&request).map_err(map_remote_client_error)?
                },
                args.json,
            )
        }
        RemoteAction::Ledger {
            project_id,
            observation_id,
            after_sequence,
            limit,
            json,
        } => crate::remote_export::run_ledger(
            profile,
            &project_id,
            observation_id,
            after_sequence,
            limit,
            json,
        ),
        RemoteAction::Export {
            output,
            project_ids,
            json,
        } => crate::remote_export::run_export(profile, &output, &project_ids, json),
        RemoteAction::Revoke { node_id, json } => run_revoke(profile, &node_id, json),
    }
}

#[tracing::instrument(name = "serve.remote.revoke", level = "trace", skip_all)]
fn run_revoke(profile: &ProfileRoot, node_id: &str, json: bool) -> Result<()> {
    let node_id = BrainNodeId::new(node_id).map_err(|error| TraceDecayError::Config {
        message: format!("Remote Brain --node-id is not a node identity: {error}"),
    })?;
    let revocation = tracedecay::daemon::live_remote_node_revocation(profile, &node_id)?;
    if json {
        print!("{}", canonical_json_line(&revocation)?);
    } else {
        print!("{}", render_revocation_human(&node_id, &revocation));
    }
    Ok(())
}

fn render_revocation_human(
    node_id: &BrainNodeId,
    revocation: &tracedecay::daemon::RemoteNodeRevocationV1,
) -> String {
    if revocation.revocations.is_empty() && revocation.revoked_grants.is_empty() {
        return format!("Node {node_id} holds no enrollments or unredeemed grants\n");
    }
    let enrollments = revocation.revocations.iter().map(|receipt| {
        format!(
            "Revoked enrollment {} on node {} (revision {} -> {})\n",
            receipt.enrollment_id,
            receipt.node_id,
            receipt.prior_revision,
            receipt.current_revision
        )
    });
    let grants = revocation
        .revoked_grants
        .iter()
        .map(|grant_id| format!("Revoked unredeemed grant {grant_id} for node {node_id}\n"));
    grants.chain(enrollments).collect()
}

#[tracing::instrument(name = "serve.remote.status", level = "trace", skip_all)]
fn run_status(profile: &ProfileRoot, json: bool) -> Result<()> {
    let status = {
        let _span = tracing::trace_span!("serve.remote.status.read").entered();
        tracedecay::daemon::live_remote_operational_status(profile)?
    };
    if json {
        print!("{}", canonical_json_line(&status)?);
    } else {
        print!("{}", render_status_human(&status));
    }
    Ok(())
}

#[tracing::instrument(name = "serve.remote.enroll", level = "trace", skip_all)]
fn run_enroll(args: RemoteAuthorityArgs, enrollment_credential_file: PathBuf) -> Result<()> {
    let request: RemoteProtocolRequestV1<EnrollmentRequestV1> =
        read_protocol_request(&args.request_file)?;
    let enrollment_credential =
        std::fs::read(&enrollment_credential_file).map_err(|error| TraceDecayError::File {
            message: format!("failed to read Remote Brain enrollment credential file: {error}"),
            path: enrollment_credential_file.display().to_string(),
        })?;
    let client = build_client(&args)?;
    emit_protocol_response(
        &{
            let _span = tracing::trace_span!("serve.remote.enroll_rpc").entered();
            client
                .enroll(&request, enrollment_credential)
                .map_err(map_remote_client_error)?
        },
        args.json,
    )
}

#[tracing::instrument(name = "serve.remote.join", level = "trace", skip_all)]
fn run_join(profile: &ProfileRoot, args: RemoteAuthorityArgs) -> Result<()> {
    let json = args.json;
    let (request, credential) = node_operation_request(args)?;
    let discovery = tracedecay::daemon::live_remote_join(profile, &request, &credential)?;
    if json {
        print!("{}", canonical_json_line(&discovery)?);
    } else {
        let enrollment = &discovery.enrollment.enrollment;
        println!(
            "Joined Brain {} as node {} (enrollment {} revision {})",
            enrollment.brain_id.as_str(),
            enrollment.node_id.as_str(),
            enrollment.enrollment_id.as_str(),
            enrollment.revision
        );
    }
    Ok(())
}

#[tracing::instrument(name = "serve.remote.drain", level = "trace", skip_all)]
fn run_drain(profile: &ProfileRoot, args: RemoteAuthorityArgs) -> Result<()> {
    let json = args.json;
    let (request, credential) = node_operation_request(args)?;
    let drained = tracedecay::daemon::live_remote_drain(profile, &request, &credential)?;
    if json {
        print!("{}", canonical_json_line(&drained)?);
    } else {
        println!(
            "Drained {} pending frame(s) to the authority",
            drained.transferred.len()
        );
    }
    Ok(())
}

/// The node operation request and enrollment credential `args` name.
fn node_operation_request(
    args: RemoteAuthorityArgs,
) -> Result<(tracedecay::daemon::RemoteNodeJoinRequestV1, Vec<u8>)> {
    if args.timeout_secs == 0 {
        return Err(TraceDecayError::Config {
            message: "Remote Brain --timeout-secs must be greater than zero".to_owned(),
        });
    }
    let credential =
        std::fs::read(&args.credential_file).map_err(|error| TraceDecayError::File {
            message: format!("failed to read Remote Brain credential file: {error}"),
            path: args.credential_file.display().to_string(),
        })?;
    let trust_root_pem = args
        .trust_root_file
        .as_ref()
        .map(|path| {
            std::fs::read_to_string(path).map_err(|error| TraceDecayError::File {
                message: format!("failed to read Remote Brain trust-root file: {error}"),
                path: path.display().to_string(),
            })
        })
        .transpose()?;
    let request = tracedecay::daemon::RemoteNodeJoinRequestV1 {
        endpoint: args.endpoint,
        trust_root_pem,
        timeout_secs: args.timeout_secs,
        discovery: read_protocol_request(&args.request_file)?,
    };
    Ok((request, credential))
}

#[tracing::instrument(name = "serve.remote.client", level = "trace", skip_all)]
fn build_client(args: &RemoteAuthorityArgs) -> Result<EnrolledRemoteClient> {
    if args.timeout_secs == 0 {
        return Err(TraceDecayError::Config {
            message: "Remote Brain --timeout-secs must be greater than zero".to_owned(),
        });
    }
    // A plaintext endpoint selects the local daemon's nested `/remote` mount;
    // the SDK client fails closed on any non-loopback plaintext host.
    let local_daemon_target = args.endpoint.starts_with("http://");
    if local_daemon_target && args.trust_root_file.is_some() {
        return Err(TraceDecayError::Config {
            message: "Remote Brain --trust-root-file applies only to HTTPS endpoints".to_owned(),
        });
    }
    let credential =
        std::fs::read(&args.credential_file).map_err(|error| TraceDecayError::File {
            message: format!("failed to read Remote Brain credential file: {error}"),
            path: args.credential_file.display().to_string(),
        })?;
    let timeout = Duration::from_secs(args.timeout_secs);
    if local_daemon_target {
        return EnrolledRemoteClient::new_local_daemon(&args.endpoint, credential, timeout)
            .map_err(map_remote_client_error);
    }
    match &args.trust_root_file {
        Some(path) => {
            let pem = std::fs::read(path).map_err(|error| TraceDecayError::File {
                message: format!("failed to read Remote Brain trust-root file: {error}"),
                path: path.display().to_string(),
            })?;
            EnrolledRemoteClient::new_with_root_certificate(
                &args.endpoint,
                credential,
                timeout,
                pem,
            )
        }
        None => EnrolledRemoteClient::new(&args.endpoint, credential, timeout),
    }
    .map_err(map_remote_client_error)
}

#[tracing::instrument(name = "serve.remote.request", level = "trace", skip_all)]
fn read_protocol_request<T: DeserializeOwned>(path: &Path) -> Result<RemoteProtocolRequestV1<T>> {
    let payload = if path == Path::new("-") {
        let mut payload = String::new();
        std::io::stdin().read_to_string(&mut payload)?;
        payload
    } else {
        std::fs::read_to_string(path).map_err(|error| TraceDecayError::File {
            message: format!("failed to read Remote Brain request file: {error}"),
            path: path.display().to_string(),
        })?
    };
    serde_json::from_str(&payload).map_err(|error| TraceDecayError::Config {
        message: format!(
            "Remote Brain request file {} is not valid JSON for this operation: {error}",
            path.display()
        ),
    })
}

fn emit_protocol_response<T: Serialize>(
    response: &RemoteProtocolResponseV1<T>,
    json: bool,
) -> Result<()> {
    if json {
        print!("{}", canonical_json_line(response)?);
    } else {
        print!("{}", render_protocol_response(response));
    }
    protocol_exit_status(response)
}

/// Emits a query response with its coverage evidence, so a found/not-found
/// answer is never read as complete while local captures have not replayed
/// or the shard disclosed a degraded state.
fn emit_query_response(
    response: &RemoteProtocolResponseV1<RemoteQueryResultV1>,
    local_spool: Option<&RemoteSpoolOperationalStatusV1>,
    json: bool,
) -> Result<()> {
    if json {
        print!("{}", canonical_json_line(response)?);
    } else {
        print!("{}", render_protocol_response(response));
        if let Some(result) = query_payload(response) {
            print!("{}", render_query_coverage(result, local_spool));
        }
    }
    protocol_exit_status(response)
}

fn protocol_exit_status<T>(response: &RemoteProtocolResponseV1<T>) -> Result<()> {
    match &response.result {
        Ok(_) => Ok(()),
        Err(problem) => Err(TraceDecayError::tool_refused(
            format!("remote request {}", response.request_id),
            Some(problem.problem.code.clone()),
            Some(problem.problem.message.clone()),
        )),
    }
}

/// The caller's own spool evidence for a query whose serving node answered
/// `RequestingNodeSpoolNotSupplied`, read from that spool's owning authority:
/// the local daemon's canonical operational status. Every other pending-local
/// answer keeps the serving node's own evidence, and a local daemon that
/// cannot answer leaves the wire's typed absence in place.
fn caller_local_spool_evidence(
    profile: &ProfileRoot,
    response: &RemoteProtocolResponseV1<RemoteQueryResultV1>,
) -> Option<RemoteSpoolOperationalStatusV1> {
    let payload = query_payload(response)?;
    if !matches!(
        payload.composition.pending_local,
        PendingLocalEvidenceV1::Unavailable {
            reason: PendingLocalUnavailableReasonV1::RequestingNodeSpoolNotSupplied,
        }
    ) {
        return None;
    }
    match tracedecay::daemon::live_remote_operational_status(profile) {
        Ok(RemoteOperationalStatusReadV1::Observed { status, .. }) => Some(status.spool),
        Ok(
            RemoteOperationalStatusReadV1::Unconfigured
            | RemoteOperationalStatusReadV1::Unavailable,
        )
        | Err(_) => None,
    }
}

fn query_payload(
    response: &RemoteProtocolResponseV1<RemoteQueryResultV1>,
) -> Option<&RemoteQueryResultV1> {
    match &response.result {
        Ok(envelope) => match &envelope.outcome {
            ApplicationOutcome::Evidence(packet) => packet.payload.as_ref(),
            ApplicationOutcome::Preview(_)
            | ApplicationOutcome::Effect(_)
            | ApplicationOutcome::Result(_) => None,
        },
        Err(_) => None,
    }
}

fn render_query_coverage(
    result: &RemoteQueryResultV1,
    local_spool: Option<&RemoteSpoolOperationalStatusV1>,
) -> String {
    let mut rendered = format!(
        "Coverage: {}\n",
        coverage_label(result.composition.coverage)
    );
    for contribution in &result.composition.contributions {
        let _ = write!(
            rendered,
            "Remote shard {}@{}: {}",
            contribution.manifest.shard_id,
            contribution.manifest.generation_id,
            coverage_label(contribution.coverage),
        );
        if let Some(reason) = &contribution.reason_code {
            let _ = write!(rendered, " ({reason})");
        }
        rendered.push('\n');
    }
    match (&result.composition.pending_local, local_spool) {
        (PendingLocalEvidenceV1::Available { evidence }, _) => {
            let _ = write!(
                rendered,
                "Local pending captures: {}\nLocal sequence gap: {}\nLocal quarantined captures: {}\n",
                evidence.count,
                yes_no(evidence.has_sequence_gap),
                yes_no(evidence.has_quarantined),
            );
        }
        (
            PendingLocalEvidenceV1::Unavailable {
                reason: PendingLocalUnavailableReasonV1::RequestingNodeSpoolNotSupplied,
            },
            Some(spool),
        ) => {
            let _ = write!(
                rendered,
                "Local pending captures (local daemon spool): {}\n\
Local sequence gap (local daemon spool): {}\n\
Local quarantined captures (local daemon spool): {}\n",
                spool.pending_count,
                yes_no(spool.has_sequence_gap),
                spool.quarantined_count,
            );
        }
        (PendingLocalEvidenceV1::Unavailable { reason }, _) => {
            let _ = writeln!(
                rendered,
                "Local pending captures: unavailable ({})",
                pending_local_unavailable_label(*reason)
            );
        }
    }
    let observation = match &result.observation {
        RemoteExactObservationResultV1::Found(_) => "found",
        RemoteExactObservationResultV1::NotFound => "not_found",
    };
    let _ = writeln!(rendered, "Observation: {observation}");
    rendered
}

fn coverage_label(coverage: ShardCoverageStateV1) -> &'static str {
    match coverage {
        ShardCoverageStateV1::Complete => "complete",
        ShardCoverageStateV1::Stale => "stale",
        ShardCoverageStateV1::Partial => "partial",
        ShardCoverageStateV1::Unknown => "unknown",
        ShardCoverageStateV1::Unavailable => "unavailable",
    }
}

fn pending_local_unavailable_label(reason: PendingLocalUnavailableReasonV1) -> &'static str {
    match reason {
        PendingLocalUnavailableReasonV1::RequestingNodeSpoolNotSupplied => {
            "requesting node spool not supplied"
        }
        PendingLocalUnavailableReasonV1::AuthorityUnavailable => "authority unavailable",
    }
}

fn map_remote_client_error(error: RemoteClientError) -> TraceDecayError {
    match error {
        RemoteClientError::Problem(problem) => TraceDecayError::tool_refused(
            "remote request",
            Some(problem.code),
            Some(problem.message),
        ),
        error => TraceDecayError::Config {
            message: error.to_string(),
        },
    }
}

pub(crate) fn canonical_json_line<T: Serialize>(value: &T) -> serde_json::Result<String> {
    let mut rendered = serde_json::to_string(value)?;
    rendered.push('\n');
    Ok(rendered)
}

fn render_status_human(status: &RemoteOperationalStatusReadV1) -> String {
    match status {
        RemoteOperationalStatusReadV1::Observed {
            listener, status, ..
        } => render_observed_status(*listener, status),
        RemoteOperationalStatusReadV1::Unconfigured => "Remote Brain: unconfigured\n".to_owned(),
        RemoteOperationalStatusReadV1::Unavailable => "Remote Brain: unavailable\n".to_owned(),
    }
}

fn render_observed_status(
    listener: RemoteListenerReadV1,
    status: &RemoteOperationalStatusV1,
) -> String {
    format!(
        "Remote Brain: {}\n\
Listener: {}\n\
Authority: {}\n\
Enrollment configured: {}\n\
Spool pending: {}\n\
Spool quarantined: {}\n\
Sequence gap: {}\n\
Replay coverage complete: {}\n\
Failover in progress: {}\n\
Recovery required: {}\n",
        readiness_label(status.readiness),
        listener_label(listener),
        authority_label(&status.authority),
        yes_no(status.enrollment_configured),
        status.spool.pending_count,
        status.spool.quarantined_count,
        yes_no(status.spool.has_sequence_gap),
        yes_no(status.replay_coverage_complete),
        yes_no(status.failover_in_progress),
        yes_no(status.recovery_required),
    )
}

fn render_protocol_response<T>(response: &RemoteProtocolResponseV1<T>) -> String {
    let outcome = match &response.result {
        Ok(_) => "ok".to_owned(),
        Err(problem) => problem.problem.summary(),
    };
    format!(
        "Request: {}\nAuthority: {}\nOutcome: {}\n",
        response.request_id,
        authority_label(&response.authority),
        outcome,
    )
}

fn readiness_label(readiness: RemoteOperationalReadinessV1) -> &'static str {
    match readiness {
        RemoteOperationalReadinessV1::Unconfigured => "unconfigured",
        RemoteOperationalReadinessV1::Partial => "partial",
        RemoteOperationalReadinessV1::Ready => "ready",
        RemoteOperationalReadinessV1::RecoveryRequired => "recovery_required",
    }
}

fn listener_label(listener: RemoteListenerReadV1) -> &'static str {
    match listener {
        RemoteListenerReadV1::Serving => "serving",
        RemoteListenerReadV1::Disabled => "disabled",
        RemoteListenerReadV1::Degraded => "degraded",
    }
}

fn authority_label(authority: &CurrentRemoteAuthorityStateV1) -> &'static str {
    match authority {
        CurrentRemoteAuthorityStateV1::Available(_) => "available",
        CurrentRemoteAuthorityStateV1::Partial { .. } => "partial",
        CurrentRemoteAuthorityStateV1::Unavailable { .. } => "unavailable",
    }
}

fn yes_no(value: bool) -> &'static str {
    if value { "yes" } else { "no" }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::{
        RemoteAuthorityArgs, build_client, canonical_json_line, emit_protocol_response,
        render_protocol_response,
    };
    use tracedecay_contracts::remote::protocol::{
        RemoteProtocolFailureV1, RemoteProtocolResponseV1, remote_enrollment_result_contract_v1,
        remote_protocol_problem,
    };
    use tracedecay_contracts::remote::status::{
        RemoteOperationalStatusReadV1, RemoteOperationalStatusV1,
    };
    use tracedecay_contracts::{DoctorCoverageCompletenessV1, RemoteListenerReadV1, RequestId};
    use tracedecay_domain::{
        CurrentRemoteAuthorityStateV1, RemoteAuthorityUnavailableReasonV1, UtcMicros,
    };

    use tracedecay_domain::errors::TraceDecayError;

    fn observed_fixture() -> RemoteOperationalStatusReadV1 {
        let status: RemoteOperationalStatusV1 = serde_json::from_value(serde_json::json!({
            "readiness": "partial",
            "enrollment_configured": true,
            "authority": {
                "state": "available",
                "value": {
                    "fence": {
                        "brain_id": "brain.status",
                        "shard_id": "shard.status",
                        "generation_id": "generation.status",
                        "placement_revision": 1,
                        "authority_epoch": 1,
                        "authority_node_id": "node.authority"
                    },
                    "credential_revision": 1,
                    "observed_at": 10
                }
            },
            "spool": {
                "pending_count": 3,
                "quarantined_count": 1,
                "has_sequence_gap": true
            },
            "replay_coverage_complete": false,
            "failover_in_progress": false,
            "recovery_required": false,
            "observed_at": 10
        }))
        .expect("observed Remote operational status fixture");
        RemoteOperationalStatusReadV1::Observed {
            listener: RemoteListenerReadV1::Serving,
            status,
            coverage: DoctorCoverageCompletenessV1::Partial,
        }
    }

    #[test]
    fn status_json_line_emits_one_line_for_each_read_variant() {
        for status in [
            observed_fixture(),
            RemoteOperationalStatusReadV1::Unconfigured,
            RemoteOperationalStatusReadV1::Unavailable,
        ] {
            let rendered = canonical_json_line(&status).expect("status JSON line");
            assert!(rendered.ends_with('\n'));
            assert_eq!(rendered.lines().count(), 1);
            let decoded: RemoteOperationalStatusReadV1 =
                serde_json::from_str(rendered.trim_end()).expect("round-trip status JSON");
            assert_eq!(decoded, status);
        }
    }

    fn protocol_problem_response() -> RemoteProtocolResponseV1<()> {
        let request_id =
            RequestId::new("request.cli.remote.7").expect("canonical remote request id");
        RemoteProtocolResponseV1::new(
            request_id.clone(),
            CurrentRemoteAuthorityStateV1::Unavailable {
                reason: RemoteAuthorityUnavailableReasonV1::AuthorityUnreachable,
                observed_at: UtcMicros(20),
            },
            Err(remote_protocol_problem(
                remote_enrollment_result_contract_v1(),
                request_id,
                RemoteProtocolFailureV1::AuthorityUnavailable,
            )
            .expect("typed remote protocol problem")),
        )
        .expect("typed remote protocol response")
    }

    #[test]
    fn protocol_json_and_human_render_cover_typed_problem() {
        let response = protocol_problem_response();
        let rendered = canonical_json_line(&response).expect("protocol JSON line");
        assert!(rendered.ends_with('\n'));
        assert_eq!(rendered.lines().count(), 1);
        assert!(rendered.contains("request.cli.remote.7"));

        let Err(problem) = &response.result else {
            panic!("expected typed protocol problem");
        };
        let outcome = problem.problem.summary();
        assert_eq!(
            render_protocol_response(&response),
            format!("Request: request.cli.remote.7\nAuthority: unavailable\nOutcome: {outcome}\n")
        );
    }

    #[test]
    fn emit_protocol_response_returns_a_tool_refusal_for_typed_problem() {
        let response = protocol_problem_response();
        let error = emit_protocol_response(&response, true)
            .expect_err("typed Remote Brain problem must be non-zero");
        let expected = response.result.as_ref().unwrap_err();
        match error {
            TraceDecayError::ToolRefused(refusal) => {
                assert_eq!(refusal.tool, "remote request request.cli.remote.7");
                assert_eq!(
                    refusal.code.as_deref(),
                    Some(expected.problem.code.as_str())
                );
                assert_eq!(
                    refusal.reason.as_deref(),
                    Some(expected.problem.message.as_str())
                );
            }
            other => panic!("expected tool refusal, got {other:?}"),
        }
    }

    #[test]
    fn query_human_render_composes_the_callers_own_spool_when_not_supplied() {
        let result: tracedecay_contracts::remote::query::RemoteQueryResultV1 =
            serde_json::from_value(serde_json::json!({
                "composition": {
                    "contributions": [],
                    "pending_local": {
                        "availability": "unavailable",
                        "reason": "requesting_node_spool_not_supplied"
                    },
                    "coverage": "unknown"
                },
                "observation": { "state": "not_found" }
            }))
            .expect("query result fixture");
        let spool = tracedecay_contracts::remote::status::RemoteSpoolOperationalStatusV1 {
            pending_count: 4,
            quarantined_count: 1,
            has_sequence_gap: true,
        };

        let rendered = super::render_query_coverage(&result, Some(&spool));
        assert!(rendered.contains("Local pending captures (local daemon spool): 4"));
        assert!(rendered.contains("Local sequence gap (local daemon spool): yes"));
        assert!(rendered.contains("Local quarantined captures (local daemon spool): 1"));
        assert!(
            !rendered.contains("unavailable (requesting node spool not supplied)"),
            "composed caller evidence must replace the not-supplied absence: {rendered}"
        );
    }

    #[test]
    fn query_human_render_keeps_other_absences_typed_even_with_local_evidence() {
        let result: tracedecay_contracts::remote::query::RemoteQueryResultV1 =
            serde_json::from_value(serde_json::json!({
                "composition": {
                    "contributions": [],
                    "pending_local": {
                        "availability": "unavailable",
                        "reason": "authority_unavailable"
                    },
                    "coverage": "unknown"
                },
                "observation": { "state": "not_found" }
            }))
            .expect("query result fixture");
        let spool = tracedecay_contracts::remote::status::RemoteSpoolOperationalStatusV1 {
            pending_count: 4,
            quarantined_count: 0,
            has_sequence_gap: false,
        };

        let rendered = super::render_query_coverage(&result, Some(&spool));
        assert!(
            rendered.contains("Local pending captures: unavailable (authority unavailable)"),
            "a serving node's own authority absence is not the caller's to hydrate: {rendered}"
        );
    }

    #[test]
    fn build_client_rejects_a_trust_root_for_a_local_daemon_endpoint() {
        let error = build_client(&RemoteAuthorityArgs {
            endpoint: "http://127.0.0.1:39181/remote/".to_owned(),
            credential_file: PathBuf::from("/this/file/must-not-be-read.bin"),
            trust_root_file: Some(PathBuf::from("/this/file/must-not-be-read.pem")),
            timeout_secs: 30,
            request_file: PathBuf::from("request.json"),
            json: false,
        })
        .expect_err("a trust root with a plaintext loopback endpoint must fail closed");
        match error {
            TraceDecayError::Config { message } => {
                assert!(message.contains("--trust-root-file"));
            }
            other => panic!("expected config error, got {other:?}"),
        }
    }

    #[test]
    fn build_client_rejects_zero_timeout_before_reading_files() {
        let error = build_client(&RemoteAuthorityArgs {
            endpoint: "https://brain.example/remote/".to_owned(),
            credential_file: PathBuf::from("/this/file/must-not-be-read.bin"),
            trust_root_file: None,
            timeout_secs: 0,
            request_file: PathBuf::from("request.json"),
            json: false,
        })
        .expect_err("zero timeout must fail closed");
        match error {
            TraceDecayError::Config { message } => {
                assert!(message.contains("--timeout-secs"));
            }
            other => panic!("expected config error, got {other:?}"),
        }
    }
}
