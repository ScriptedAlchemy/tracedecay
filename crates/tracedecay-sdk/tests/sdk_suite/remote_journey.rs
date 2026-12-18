#![cfg(unix)]

use std::fs;
use std::net::SocketAddr;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::Command;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::TempDir;
use tracedecay_contracts::remote::capture::{RemoteCaptureSequenceV1, RemoteWriterAuthorityV1};
use tracedecay_contracts::remote::capture_protocol::RemoteCaptureRequestV1;
use tracedecay_contracts::remote::composition::ExpectedRemoteShardV1;
use tracedecay_contracts::remote::protocol::{
    CurrentAuthorityRequestV1, RemoteProtocolRequestV1, RemoteProtocolResponseV1,
};
use tracedecay_contracts::remote::query::{
    RemoteExactObservationResultV1, RemoteQueryOperationV1, RemoteQueryRequestV1,
};
use tracedecay_contracts::remote::recovery::PromotionConfirmationV1;
use tracedecay_contracts::remote::replay::{
    RemoteReplayFindingV1, RemoteReplayOutcomeV1, RemoteReplayPendingReceiptV1,
    RemoteReplayPendingRequestV1, RemoteReplayPendingStopV1, RemoteReplayRefusalV1,
    RemoteReplayRequestV1,
};
use tracedecay_contracts::{ApplicationProblem, RequestId};
use tracedecay_domain::{
    BrainId, BrainNodeId, ComponentVersion, DurableObservationV1, EnrollmentGrantV1, ObservationId,
    ObservationIdentityMaterialV1, ObservationOrderingDomainV1, ObservationScopeV1,
    ObservationSourceGenerationV1, ObservationSourceIdentityV1, ObservationSourceRangeV1,
    PayloadReferenceV1, ProjectId, ProviderId, RemoteCapabilityV1, RemoteRepositoryScopeV1,
    RemoteWriterFenceV1, RetentionClass, SanitizationReceiptId, SanitizationReceiptRefV1,
    SanitizationReceiptV1, SanitizerDispositionV1, SensitivityV1, SessionId,
};
use tracedecay_sdk::client::{Client, ClientError, ConnectionMode};
use tracedecay_sdk::operations::ApplicationWorkflows;
use tracedecay_sdk::remote_client::EnrolledRemoteClient;

use super::production_daemon::{
    Daemon, enrollment_request, now_micros, query_policy, remote_admission, remote_grant,
    replay_policy, spawn_daemon_without_remote_listener, spawn_remote_daemon, stop_daemon,
    workflow_probe,
};
use super::tls_fixture::tls_identity;
use crate::isolated_profile::apply_isolated_profile_env as isolated;
use crate::{production_binary, run};

const GRANT_CREDENTIAL: [u8; 32] = *b"0123456789abcdef0123456789abcdef";
const ENROLLMENT_CREDENTIAL: [u8; 32] = *b"fedcba9876543210fedcba9876543210";

struct RemoteDaemonFixture {
    daemon: Daemon,
    project_id: String,
    brain_id: BrainId,
    local_base: String,
    local_token: String,
    remote: SocketAddr,
    scratch: TempDir,
}

impl RemoteDaemonFixture {
    fn start(package: &str) -> Self {
        let scratch = TempDir::new().unwrap();
        let home = scratch.path().join("home");
        let profile = home.join(".tracedecay");
        let project = scratch.path().join("project");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(project.join("src")).unwrap();
        fs::write(
            project.join("Cargo.toml"),
            format!("[package]\nname=\"{package}\"\nversion=\"0.0.0\"\nedition=\"2024\"\n"),
        )
        .unwrap();
        fs::write(
            project.join("src/lib.rs"),
            "pub const FIXTURE: bool = true;\n",
        )
        .unwrap();
        run(Command::new("git")
            .args(["init", "--quiet"])
            .current_dir(&project));
        let certificate = scratch.path().join("localhost.crt.pem");
        let private_key = scratch.path().join("localhost.key.pem");
        let identity = tls_identity();
        fs::write(
            &certificate,
            format!("{}{}", identity.certificate.pem(), identity.root_pem),
        )
        .unwrap();
        fs::write(&private_key, identity.key.serialize_pem()).unwrap();
        fs::set_permissions(&private_key, fs::Permissions::from_mode(0o600)).unwrap();

        let binary = production_binary();
        let (daemon, authority, remote) = spawn_remote_daemon(
            &binary,
            &home,
            &profile,
            &project,
            &certificate,
            &private_key,
        );
        let mut init = Command::new(&binary);
        init.arg("init").current_dir(&project);
        isolated(&mut init, &home, &profile);
        run(&mut init);
        let mut context_command = Command::new(&binary);
        context_command
            .args(["projects", "context"])
            .arg(&project)
            .arg("--json")
            .current_dir(&project);
        isolated(&mut context_command, &home, &profile);
        let context: Value = serde_json::from_slice(&run(&mut context_command)).unwrap();
        let project_id = context["project"]["project_id"]
            .as_str()
            .unwrap()
            .to_owned();
        let fixture = Self {
            daemon,
            brain_id: BrainId::new(authority["brain_id"].as_str().unwrap()).unwrap(),
            project_id,
            local_base: format!(
                "http://{}",
                authority["http_application_endpoint"].as_str().unwrap()
            ),
            local_token: authority["auth_token"].as_str().unwrap().to_owned(),
            remote,
            scratch,
        };
        fixture.wait_until_project_serves();
        fixture
    }

    /// The daemon mounts the project in the background and answers the typed
    /// retryable `runtime_mounting` problem until it serves.
    fn wait_until_project_serves(&self) {
        let client = Client::builder(ConnectionMode::local(
            &self.local_base,
            &self.project_id,
            &self.local_token,
        ))
        .build()
        .unwrap();
        let list = workflow_probe();
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            match client.execute::<ApplicationWorkflows>(&list) {
                Err(ClientError::Problem(problem))
                    if problem.code == tracedecay_contracts::RUNTIME_MOUNTING_REASON_CODE
                        && Instant::now() < deadline =>
                {
                    std::thread::sleep(Duration::from_millis(50));
                }
                outcome => {
                    outcome.expect("the daemon serves the project");
                    break;
                }
            }
        }
    }

    fn home(&self) -> PathBuf {
        self.scratch.path().join("home")
    }

    fn profile(&self) -> PathBuf {
        self.home().join(".tracedecay")
    }

    fn project(&self) -> PathBuf {
        self.scratch.path().join("project")
    }

    /// Stops this daemon and starts a new one on the same profile. The new
    /// process gets fresh local and remote listeners.
    fn restart(&mut self) {
        stop_daemon(&mut self.daemon);
        fs::remove_file(self.profile().join("daemon-authority.json")).ok();
        let (daemon, authority, remote) = spawn_remote_daemon(
            &production_binary(),
            &self.home(),
            &self.profile(),
            &self.project(),
            &self.scratch.path().join("localhost.crt.pem"),
            &self.scratch.path().join("localhost.key.pem"),
        );
        self.daemon = daemon;
        assert_eq!(
            authority["brain_id"].as_str(),
            Some(self.brain_id.as_str()),
            "a restart keeps the profile's Brain"
        );
        self.local_base = format!(
            "http://{}",
            authority["http_application_endpoint"].as_str().unwrap()
        );
        self.local_token = authority["auth_token"].as_str().unwrap().to_owned();
        self.remote = remote;
        self.wait_until_project_serves();
    }

    /// Stops this daemon and starts it on the same profile without the
    /// Remote Brain listener flags. Returns the new daemon authority record.
    fn restart_without_remote_listener(&mut self) -> Value {
        stop_daemon(&mut self.daemon);
        fs::remove_file(self.profile().join("daemon-authority.json")).ok();
        let (daemon, authority) = spawn_daemon_without_remote_listener(
            &production_binary(),
            &self.home(),
            &self.profile(),
            &self.project(),
        );
        self.daemon = daemon;
        self.local_base = format!(
            "http://{}",
            authority["http_application_endpoint"].as_str().unwrap()
        );
        self.local_token = authority["auth_token"].as_str().unwrap().to_owned();
        self.wait_until_project_serves();
        authority
    }

    /// Runs `tracedecay` with `args` as this profile's operator.
    fn tracedecay(&self, args: &[&str]) -> std::process::Output {
        let mut command = Command::new(production_binary());
        command.args(args).current_dir(self.project());
        isolated(&mut command, &self.home(), &self.profile());
        command.output().unwrap()
    }

    /// Runs `tracedecay remote revoke` against this daemon, as its operator.
    fn revoke(&self, node_id: &BrainNodeId) -> Value {
        let mut command = Command::new(production_binary());
        command
            .args(["remote", "revoke", "--json", "--node-id", node_id.as_str()])
            .current_dir(self.project());
        isolated(&mut command, &self.home(), &self.profile());
        serde_json::from_slice(&run(&mut command)).unwrap()
    }

    fn remote_endpoint(&self) -> String {
        format!("https://{}/remote/", self.remote)
    }

    /// Runs the node operator `operation` (`join`, `drain`) on this daemon, as
    /// `node_id` of the Brain whose authority serves `endpoint`.
    fn node_operation(
        &self,
        operation: &str,
        endpoint: &str,
        brain_id: &BrainId,
        node_id: &BrainNodeId,
        scope: &RemoteRepositoryScopeV1,
    ) -> (reqwest::StatusCode, Value) {
        let discovery = RemoteProtocolRequestV1::new(
            RequestId::new("request.remote-journey-join").unwrap(),
            brain_id.clone(),
            node_id.clone(),
            1,
            None,
            now_micros(),
            CurrentAuthorityRequestV1 {
                scope: scope.clone(),
            },
        )
        .unwrap();
        let response = reqwest::blocking::Client::new()
            .post(format!("{}/remote-nodes/{operation}", self.local_base))
            .bearer_auth(&self.local_token)
            .header(reqwest::header::ORIGIN, &self.local_base)
            .header(
                REMOTE_ENROLLMENT_CREDENTIAL_HEADER,
                &ENROLLMENT_CREDENTIAL[..],
            )
            .json(&json!({
                "endpoint": endpoint,
                "trust_root_pem": tls_identity().root_pem,
                "timeout_secs": 5,
                "discovery": discovery,
            }))
            .send()
            .unwrap();
        (response.status(), response.json().unwrap())
    }

    /// The node client served on this daemon's own loopback surface, where
    /// a joined node captures.
    fn local_client(&self) -> EnrolledRemoteClient {
        EnrolledRemoteClient::new_local_daemon(
            format!("{}/remote/", self.local_base),
            ENROLLMENT_CREDENTIAL,
            Duration::from_secs(30),
        )
        .unwrap()
    }

    fn status(&self) -> Value {
        let status: Value = reqwest::blocking::Client::new()
            .get(format!("{}/remote-status", self.local_base))
            .bearer_auth(&self.local_token)
            .header(reqwest::header::ORIGIN, &self.local_base)
            .send()
            .unwrap()
            .json()
            .unwrap();
        assert_eq!(status["kind"], "observed", "{status}");
        status["status"].clone()
    }

    fn local_post(&self, path: &str, body: &Value) -> (reqwest::StatusCode, String) {
        let response = reqwest::blocking::Client::new()
            .post(format!("{}{path}", self.local_base))
            .bearer_auth(&self.local_token)
            .header(reqwest::header::ORIGIN, &self.local_base)
            .json(body)
            .send()
            .unwrap();
        let status = response.status();
        (status, response.text().unwrap())
    }

    fn status_authority(&self) -> Value {
        self.status()["authority"].clone()
    }

    fn client(&self, credential: [u8; 32]) -> EnrolledRemoteClient {
        EnrolledRemoteClient::new_with_root_certificate(
            format!("https://{}/remote/", self.remote),
            credential,
            Duration::from_secs(30),
            &tls_identity().root_pem,
        )
        .unwrap()
    }

    fn provision_and_enroll(&self, grant: &EnrollmentGrantV1) {
        let (status, body) = self.local_post(
            "/remote-nodes/provision",
            &json!({"grant": grant, "admission": remote_admission(grant)}),
        );
        assert_eq!(status, reqwest::StatusCode::NO_CONTENT, "{body}");
        self.client(GRANT_CREDENTIAL)
            .enroll(&enrollment_request(grant), ENROLLMENT_CREDENTIAL)
            .unwrap()
            .result
            .expect("the provisioned node enrolls");
    }

    fn publish_writer(&self, node_id: &BrainNodeId, writer: &RemoteWriterAuthorityV1) {
        let (status, body) = self.local_post(
            "/remote-nodes/writer-authority",
            &json!({
                "node_id": node_id,
                "writer": writer,
                "replay_policy": replay_policy(&writer.scope),
                "query_policy": query_policy(&writer.scope),
            }),
        );
        assert_eq!(status, reqwest::StatusCode::NO_CONTENT, "{body}");
    }
}

const REMOTE_ENROLLMENT_CREDENTIAL_HEADER: &str = "x-tracedecay-enrollment-credential";

/// An authority endpoint on a loopback port nothing listens on, as a node
/// cut off from its authority sees it.
fn unreachable_endpoint() -> String {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    format!("https://{}/remote/", listener.local_addr().unwrap())
}

fn authority_without_observed_at(mut authority: Value) -> Value {
    if authority["state"] != "available" {
        authority["value"]
            .as_object_mut()
            .expect("an unavailable authority carries its reason")
            .remove("observed_at");
    }
    authority
}

fn writer_fence(brain_id: &BrainId, epoch: u64, node: &str) -> RemoteWriterFenceV1 {
    serde_json::from_value(json!({
        "brain_id": brain_id.as_str(),
        "shard_id": "shard.remote-sdk-production",
        "generation_id": "generation.remote-sdk-production",
        "placement_revision": 1,
        "authority_epoch": epoch,
        "authority_node_id": node,
    }))
    .unwrap()
}

fn observation(project_id: &str, observation_id: &str) -> DurableObservationV1 {
    observation_at(project_id, observation_id, 0)
}

/// An observation of the one journey source session at byte `start`. The
/// project store advances that source's cursor on each commit, so every later
/// observation of the session must start where the previous one ended.
fn observation_at(project_id: &str, observation_id: &str, start: u64) -> DurableObservationV1 {
    observation_with_body(
        project_id,
        observation_id,
        start,
        "remote journey observation",
    )
}

fn observation_with_body(
    project_id: &str,
    observation_id: &str,
    start: u64,
    body: &str,
) -> DurableObservationV1 {
    observation_with_receipt(
        project_id,
        observation_id,
        start,
        body,
        "receipt.remote-journey",
    )
}

/// A journey observation whose sanitization receipt is `receipt_id`. A
/// receipt id names one payload, so a different body needs its own receipt.
fn observation_with_receipt(
    project_id: &str,
    observation_id: &str,
    start: u64,
    body: &str,
    receipt_id: &str,
) -> DurableObservationV1 {
    let payload = json!({"kind": "assistant_message", "body": body});
    let receipt = SanitizationReceiptV1::new(
        SanitizationReceiptRefV1::new(
            SanitizationReceiptId::new(receipt_id).unwrap(),
            ComponentVersion::new("sanitizer.remote-journey.v1").unwrap(),
        )
        .unwrap(),
        SanitizerDispositionV1::Accepted,
        SensitivityV1::NonSensitive,
        Some(PayloadReferenceV1::for_payload(&payload).unwrap()),
    )
    .unwrap();
    DurableObservationV1::new(
        ObservationIdentityMaterialV1::for_native_record(
            ObservationSourceIdentityV1::for_provider(
                ProviderId::new("provider.remote-journey").unwrap(),
                SessionId::new("session.remote-journey").unwrap(),
            )
            .unwrap(),
            ObservationScopeV1::Project {
                project_id: ProjectId::new(project_id).unwrap(),
            },
            ObservationSourceGenerationV1::new(1).unwrap(),
            ObservationSourceRangeV1::new(start, start + 1).unwrap(),
            ObservationOrderingDomainV1::SqliteRowId,
            ObservationId::new(observation_id).unwrap(),
        )
        .unwrap(),
        receipt,
        RetentionClass::new("retention.remote-journey").unwrap(),
        payload,
    )
    .unwrap()
}

fn capture_request(
    request_id: &str,
    node_id: &BrainNodeId,
    writer: &RemoteWriterAuthorityV1,
    sequence: RemoteCaptureSequenceV1,
    observation: DurableObservationV1,
) -> RemoteProtocolRequestV1<RemoteCaptureRequestV1> {
    RemoteProtocolRequestV1::new(
        RequestId::new(request_id).unwrap(),
        writer.authority.fence.brain_id.clone(),
        node_id.clone(),
        1,
        None,
        now_micros(),
        RemoteCaptureRequestV1 {
            writer: writer.clone(),
            policy_revision: 1,
            sequence,
            observation,
        },
    )
    .unwrap()
}

fn failover_request(
    node_id: &BrainNodeId,
    previous: &RemoteWriterFenceV1,
) -> RemoteProtocolRequestV1<PromotionConfirmationV1> {
    let sent_at = now_micros();
    RemoteProtocolRequestV1::new(
        RequestId::new("request.remote-journey-failover").unwrap(),
        previous.brain_id.clone(),
        node_id.clone(),
        1,
        Some(previous.clone()),
        sent_at,
        PromotionConfirmationV1 {
            preview_id: "promotion.remote-journey-failover".to_owned(),
            expected_authority_epoch: previous.authority_epoch.0,
            expected_placement_revision: 1,
            expires_at_micros: sent_at.0.saturating_add(60_000_000),
        },
    )
    .unwrap()
}

#[test]
#[ignore = "requires a prebuilt production tracedecay daemon"]
fn protocol_envelopes_report_the_status_authority_through_publication_and_failover() {
    let fixture = RemoteDaemonFixture::start("remote-authority-truth-fixture");
    let node_id = BrainNodeId::new("node.remote-sdk-production").unwrap();
    let mut grant = remote_grant(
        fixture.brain_id.clone(),
        node_id.clone(),
        &fixture.project_id,
        &GRANT_CREDENTIAL,
    );
    grant.capabilities = [
        RemoteCapabilityV1::CaptureOffline,
        RemoteCapabilityV1::Promote,
        RemoteCapabilityV1::ServeAuthority,
    ]
    .into_iter()
    .collect();
    fixture.provision_and_enroll(&grant);
    let node = fixture.client(ENROLLMENT_CREDENTIAL);
    let previous = writer_fence(&fixture.brain_id, 1, "node.remote-sdk-previous-writer");
    let writer: RemoteWriterAuthorityV1 = serde_json::from_value(json!({
        "project_id": fixture.project_id,
        "scope": grant.scope,
        "authority": {"fence": previous, "credential_revision": 1, "observed_at": now_micros()},
    }))
    .unwrap();
    let capture_authority = |request_id: &str| {
        let response = node
            .capture(&capture_request(
                request_id,
                &node_id,
                &writer,
                RemoteCaptureSequenceV1 {
                    sequence: 1,
                    previous_event_id: None,
                },
                observation(&fixture.project_id, "observation.remote-journey"),
            ))
            .expect("capture is a canonical protocol response");
        assert!(
            response.result.is_err(),
            "capture is refused while the writer is unpublished or reachable"
        );
        serde_json::to_value(&response.authority).unwrap()
    };

    let unpublished = fixture.status_authority();
    assert_eq!(
        (&unpublished["state"], &unpublished["value"]["reason"]),
        (
            &json!("unavailable"),
            &json!("writer_authority_unpublished")
        ),
        "{unpublished}"
    );
    assert_eq!(
        authority_without_observed_at(capture_authority(
            "request.remote-journey-capture-unpublished"
        )),
        authority_without_observed_at(unpublished.clone()),
        "capture before publication reports the status authority"
    );
    let refused_failover = node
        .failover(&failover_request(&node_id, &previous))
        .unwrap();
    assert!(refused_failover.result.is_err());
    assert_eq!(
        authority_without_observed_at(serde_json::to_value(&refused_failover.authority).unwrap()),
        authority_without_observed_at(unpublished),
        "failover before publication reports the status authority"
    );

    fixture.publish_writer(&node_id, &writer);
    let published = fixture.status_authority();
    assert_eq!(
        published,
        json!({"state": "available", "value": writer.authority}),
        "/remote-status reports the published writer"
    );
    let reachable = node
        .capture(&capture_request(
            "request.remote-journey-capture-published",
            &node_id,
            &writer,
            RemoteCaptureSequenceV1 {
                sequence: 1,
                previous_event_id: None,
            },
            observation(&fixture.project_id, "observation.remote-journey"),
        ))
        .unwrap();
    let Err(problem) = &reachable.result else {
        panic!("capture is refused while the published writer is reachable");
    };
    assert!(
        matches!(
            problem.problem.source(),
            ApplicationProblem::Conflict { diagnostic, .. }
                if diagnostic.code == "remote.authority_reachable"
        ),
        "{problem:?}"
    );
    assert_eq!(
        serde_json::to_value(&reachable.authority).unwrap(),
        published,
        "the reachable refusal reports the published writer it read"
    );

    let promoted = node
        .failover(&failover_request(&node_id, &previous))
        .unwrap();
    assert!(promoted.result.is_ok(), "the enrolled node is promoted");
    let after_failover = fixture.status_authority();
    assert_eq!(
        (
            &after_failover["value"]["fence"]["authority_node_id"],
            &after_failover["value"]["fence"]["authority_epoch"],
        ),
        (&json!(node_id.as_str()), &json!(2)),
        "{after_failover}"
    );
    assert_eq!(
        serde_json::to_value(&promoted.authority).unwrap(),
        after_failover,
        "failover reports the promoted authority /remote-status reads"
    );
    assert_eq!(
        capture_authority("request.remote-journey-capture-promoted"),
        after_failover,
        "capture after failover reports the promoted authority"
    );

    let mut daemon = fixture.daemon;
    stop_daemon(&mut daemon);
}

#[test]
#[ignore = "requires a prebuilt production tracedecay daemon"]
fn a_joined_node_captures_offline_only_while_its_authority_is_unreachable() {
    let desktop = RemoteDaemonFixture::start("remote-offline-desktop");
    let laptop = RemoteDaemonFixture::start("remote-offline-laptop");
    let node_id = BrainNodeId::new("node.remote-offline-laptop").unwrap();
    let mut grant = remote_grant(
        desktop.brain_id.clone(),
        node_id.clone(),
        &desktop.project_id,
        &GRANT_CREDENTIAL,
    );
    grant.capabilities = [
        RemoteCapabilityV1::CaptureOffline,
        RemoteCapabilityV1::DiscoverAuthority,
    ]
    .into_iter()
    .collect();
    desktop.provision_and_enroll(&grant);
    let writer: RemoteWriterAuthorityV1 = serde_json::from_value(json!({
        "project_id": desktop.project_id,
        "scope": grant.scope,
        "authority": {
            "fence": writer_fence(&desktop.brain_id, 1, node_id.as_str()),
            "credential_revision": 1,
            "observed_at": now_micros(),
        },
    }))
    .unwrap();
    desktop.publish_writer(&node_id, &writer);
    let join = |endpoint: &str| {
        laptop.node_operation("join", endpoint, &desktop.brain_id, &node_id, &grant.scope)
    };
    let (status, joined) = join(&desktop.remote_endpoint());
    assert_eq!(status, reqwest::StatusCode::OK, "{joined}");
    let project_id = desktop.project_id.clone();
    let capture = |request_id: &str, writer: &RemoteWriterAuthorityV1, sequence| {
        laptop
            .local_client()
            .capture(&capture_request(
                request_id,
                &node_id,
                writer,
                sequence,
                observation(&project_id, "observation.remote-offline"),
            ))
            .expect("the laptop answers the node credential with a protocol response")
    };
    let first = RemoteCaptureSequenceV1 {
        sequence: 1,
        previous_event_id: None,
    };
    let online = capture("request.remote-offline-online", &writer, first.clone());
    assert!(
        matches!(
            &online.result,
            Err(problem) if matches!(
                problem.problem.source(),
                ApplicationProblem::Conflict { diagnostic, .. }
                    if diagnostic.code == "remote.authority_reachable"
            )
        ),
        "capture is refused while the authority answers: {:?}",
        online.result
    );

    let (status, refused) = join(&unreachable_endpoint());
    assert_eq!(
        (status, refused),
        (
            reqwest::StatusCode::BAD_GATEWAY,
            json!({"code": "authority_unreachable"})
        )
    );
    let offline_status = laptop.status();
    assert_eq!(
        (
            &offline_status["authority"]["state"],
            &offline_status["authority"]["value"]["reason"],
        ),
        (&json!("unavailable"), &json!("authority_unreachable")),
        "{offline_status}"
    );

    let mut moved_writer = writer.clone();
    moved_writer.authority.fence = writer_fence(&desktop.brain_id, 2, node_id.as_str());
    let unfenced = capture(
        "request.remote-offline-unfenced",
        &moved_writer,
        first.clone(),
    );
    assert!(
        unfenced.result.is_err(),
        "offline capture runs only under the writer the authority last published"
    );
    let offline = capture("request.remote-offline-captured", &writer, first);
    let receipt = offline
        .result
        .expect("offline capture is admitted while the authority is unreachable")
        .outcome
        .payload()
        .cloned()
        .expect("an admitted capture returns its receipt");
    assert_eq!(receipt.sequence, 1);
    assert_eq!(
        serde_json::to_value(&offline.authority).unwrap()["state"],
        json!("unavailable")
    );
    assert_eq!(
        laptop.status()["spool"]["pending_count"],
        json!(1),
        "the frame waits in the laptop's spool"
    );

    let (status, rejoined) = join(&desktop.remote_endpoint());
    assert_eq!(status, reqwest::StatusCode::OK, "{rejoined}");
    assert_eq!(
        laptop.status_authority(),
        json!({"state": "available", "value": writer.authority}),
        "a successful discovery records the authority as reachable again"
    );
    let reachable = capture(
        "request.remote-offline-reachable",
        &writer,
        RemoteCaptureSequenceV1 {
            sequence: 2,
            previous_event_id: Some(receipt.event_id),
        },
    );
    assert!(
        matches!(
            &reachable.result,
            Err(problem) if matches!(
                problem.problem.source(),
                ApplicationProblem::Conflict { diagnostic, .. }
                    if diagnostic.code == "remote.authority_reachable"
            )
        ),
        "capture is refused again once the authority answers: {:?}",
        reachable.result
    );

    for fixture in [laptop, desktop] {
        let mut daemon = fixture.daemon;
        stop_daemon(&mut daemon);
    }
}

#[test]
#[ignore = "requires a prebuilt production tracedecay daemon"]
fn a_joined_node_drains_offline_frames_in_order_to_its_authority() {
    let desktop = RemoteDaemonFixture::start("remote-drain-desktop");
    let laptop = RemoteDaemonFixture::start("remote-drain-laptop");
    let node_id = BrainNodeId::new("node.remote-drain-laptop").unwrap();
    let mut grant = remote_grant(
        desktop.brain_id.clone(),
        node_id.clone(),
        &desktop.project_id,
        &GRANT_CREDENTIAL,
    );
    grant.capabilities = [
        RemoteCapabilityV1::CaptureOffline,
        RemoteCapabilityV1::DiscoverAuthority,
        RemoteCapabilityV1::TransferFrame,
        RemoteCapabilityV1::Replay,
        RemoteCapabilityV1::ServeAuthority,
    ]
    .into_iter()
    .collect();
    desktop.provision_and_enroll(&grant);
    let writer: RemoteWriterAuthorityV1 = serde_json::from_value(json!({
        "project_id": desktop.project_id,
        "scope": grant.scope,
        "authority": {
            "fence": writer_fence(&desktop.brain_id, 1, node_id.as_str()),
            "credential_revision": 1,
            "observed_at": now_micros(),
        },
    }))
    .unwrap();
    desktop.publish_writer(&node_id, &writer);
    let operate = |operation: &str, endpoint: &str| {
        laptop.node_operation(
            operation,
            endpoint,
            &desktop.brain_id,
            &node_id,
            &grant.scope,
        )
    };
    let (status, joined) = operate("join", &desktop.remote_endpoint());
    assert_eq!(status, reqwest::StatusCode::OK, "{joined}");
    let (status, refused) = operate("join", &unreachable_endpoint());
    assert_eq!(status, reqwest::StatusCode::BAD_GATEWAY, "{refused}");
    let mut previous_event_id = None;
    let mut captured = Vec::new();
    for (sequence, observation_id) in [
        (1, "observation.remote-drain-first"),
        (2, "observation.remote-drain-second"),
    ] {
        let receipt = laptop
            .local_client()
            .capture(&capture_request(
                &format!("request.remote-drain-capture-{sequence}"),
                &node_id,
                &writer,
                RemoteCaptureSequenceV1 {
                    sequence,
                    previous_event_id: previous_event_id.clone(),
                },
                observation(&desktop.project_id, observation_id),
            ))
            .unwrap()
            .result
            .expect("offline capture is admitted while the authority is unreachable")
            .outcome
            .payload()
            .cloned()
            .expect("an admitted capture returns its receipt");
        previous_event_id = Some(receipt.event_id.clone());
        captured.push(json!({
            "event_id": receipt.event_id,
            "sequence": sequence,
            "disposition": "transferred_pending",
        }));
    }
    let (status, unreachable) = operate("drain", &unreachable_endpoint());
    assert_eq!(
        (status, unreachable),
        (
            reqwest::StatusCode::BAD_GATEWAY,
            json!({"code": "authority_unreachable"})
        )
    );
    assert_eq!(
        laptop.status()["spool"]["pending_count"],
        json!(2),
        "frames stay pending until the authority acknowledges them"
    );

    let drain = || operate("drain", &desktop.remote_endpoint());
    let (status, drained) = drain();
    assert_eq!(status, reqwest::StatusCode::OK, "{drained}");
    assert_eq!(
        drained,
        json!({"transferred": captured}),
        "the authority acknowledges every frame once, in sequence order"
    );
    assert_eq!(
        laptop.status()["spool"]["pending_count"],
        json!(0),
        "acknowledged frames leave the laptop's pending spool"
    );
    assert_eq!(
        desktop.status()["spool"]["pending_count"],
        json!(2),
        "the authority holds both frames pending replay"
    );

    let (status, again) = drain();
    assert_eq!(
        (status, again),
        (reqwest::StatusCode::OK, json!({"transferred": []})),
        "a second drain sends nothing"
    );
    assert_eq!(desktop.status()["spool"]["pending_count"], json!(2));

    // Both observations start at byte 0 of one source, so the project store
    // refuses the second one's source cursor once the first commits.
    let node = desktop.client(ENROLLMENT_CREDENTIAL);
    let replay_pending = |request_id: &str| {
        node.replay_pending(&replay_request(
            request_id,
            &node_id,
            &writer.authority.fence,
            RemoteReplayPendingRequestV1 {},
        ))
        .unwrap()
        .result
        .unwrap_or_else(|problem| panic!("the authority replays the drained frames: {problem:?}"))
        .outcome
        .payload()
        .cloned()
        .expect("a guided replay returns its receipt")
    };
    let stopped = replay_pending("request.remote-drain-replay");
    assert_eq!(
        stopped
            .acknowledged
            .iter()
            .map(|frame| (frame.sequence, frame.replayed.is_some()))
            .collect::<Vec<_>>(),
        vec![(1, true)],
        "the first frame commits before the store refuses the second: {stopped:?}"
    );
    let stop = stopped
        .stopped_at
        .clone()
        .expect("the guided replay stops at the frame the store refuses");
    assert_eq!(
        (
            stop.event_id.as_str(),
            stop.sequence,
            stop.refusal,
            stop.finding,
            stop.replayed.is_some()
        ),
        (
            captured[1]["event_id"].as_str().unwrap(),
            2,
            RemoteReplayRefusalV1::Rejected,
            RemoteReplayFindingV1::StoreRefused,
            true
        ),
        "a frame the store refuses is rejected, not left retryable"
    );
    assert_eq!(
        desktop.status()["spool"]["pending_count"],
        json!(0),
        "a rejected frame leaves the authority's pending spool"
    );
    let again = replay_pending("request.remote-drain-replay-again");
    assert_eq!(
        again
            .acknowledged
            .iter()
            .map(|frame| (&frame.receipt, frame.replayed.is_none()))
            .collect::<Vec<_>>(),
        stopped
            .acknowledged
            .iter()
            .map(|frame| (&frame.receipt, true))
            .collect::<Vec<_>>(),
        "a resend reports the same commit and replays nothing"
    );
    assert_eq!(
        again.stopped_at,
        Some(RemoteReplayPendingStopV1 {
            replayed: None,
            ..stop
        }),
        "a resend repeats the same stop without replaying it"
    );
    let single = node
        .replay(&replay_request(
            "request.remote-drain-replay-single",
            &node_id,
            &writer.authority.fence,
            RemoteReplayRequestV1 {
                event_id: captured[1]["event_id"].as_str().unwrap().to_owned(),
            },
        ))
        .unwrap()
        .result
        .unwrap_or_else(|problem| {
            panic!("a single replay of a refused frame is terminal, not retryable: {problem:?}")
        })
        .outcome
        .payload()
        .cloned()
        .expect("a single replay returns its outcome");
    assert_eq!(
        single,
        RemoteReplayOutcomeV1::AlreadyRefused {
            refusal: RemoteReplayRefusalV1::Rejected,
            finding: RemoteReplayFindingV1::StoreRefused,
        },
        "a single replay of a refused frame reports the stored finding"
    );
    assert_eq!(
        desktop.status()["spool"]["pending_count"],
        json!(0),
        "a single replay of a refused frame leaves it settled"
    );

    for fixture in [laptop, desktop] {
        let mut daemon = fixture.daemon;
        stop_daemon(&mut daemon);
    }
}

/// The #3656 Remote Brain job end to end on two spawned daemons: a laptop joins
/// a desktop Brain, captures while the desktop is unreachable, keeps those
/// frames across restarts of both daemons, drains them in order to the one
/// fenced writer, replays and queries them there, and loses access when the
/// desktop's operator revokes it without its pending frames being dropped.
#[test]
#[ignore = "requires a prebuilt production tracedecay daemon"]
fn a_laptop_captures_offline_and_its_frames_reach_one_fenced_authority_until_revoked() {
    let mut desktop = RemoteDaemonFixture::start("remote-qualification-desktop");
    let mut laptop = RemoteDaemonFixture::start("remote-qualification-laptop");
    let node_id = BrainNodeId::new("node.remote-qualification-laptop").unwrap();
    let mut grant = remote_grant(
        desktop.brain_id.clone(),
        node_id.clone(),
        &desktop.project_id,
        &GRANT_CREDENTIAL,
    );
    grant.capabilities = [
        RemoteCapabilityV1::CaptureOffline,
        RemoteCapabilityV1::DiscoverAuthority,
        RemoteCapabilityV1::TransferFrame,
        RemoteCapabilityV1::Replay,
        RemoteCapabilityV1::Query,
        // The published fence names this node as the writer, and replay
        // admits frames only under a writer enrolled to serve authority.
        RemoteCapabilityV1::ServeAuthority,
    ]
    .into_iter()
    .collect();
    desktop.provision_and_enroll(&grant);
    let fence = writer_fence(&desktop.brain_id, 1, node_id.as_str());
    let writer: RemoteWriterAuthorityV1 = serde_json::from_value(json!({
        "project_id": desktop.project_id,
        "scope": grant.scope,
        "authority": {"fence": fence, "credential_revision": 1, "observed_at": now_micros()},
    }))
    .unwrap();
    desktop.publish_writer(&node_id, &writer);
    let brain_id = desktop.brain_id.clone();
    let operate = |laptop: &RemoteDaemonFixture, operation: &str, endpoint: &str| {
        laptop.node_operation(operation, endpoint, &brain_id, &node_id, &grant.scope)
    };
    let (status, joined) = operate(&laptop, "join", &desktop.remote_endpoint());
    assert_eq!(status, reqwest::StatusCode::OK, "{joined}");
    let (status, refused) = operate(&laptop, "join", &unreachable_endpoint());
    assert_eq!(status, reqwest::StatusCode::BAD_GATEWAY, "{refused}");

    let observations = [
        observation_at(
            &desktop.project_id,
            "observation.remote-qualification-first",
            0,
        ),
        observation_at(
            &desktop.project_id,
            "observation.remote-qualification-second",
            1,
        ),
    ];
    let mut previous_event_id = None;
    let mut event_ids = Vec::new();
    for (sequence, observation) in (1..).zip(&observations) {
        let receipt = laptop
            .local_client()
            .capture(&capture_request(
                &format!("request.remote-qualification-capture-{sequence}"),
                &node_id,
                &writer,
                RemoteCaptureSequenceV1 {
                    sequence,
                    previous_event_id: previous_event_id.clone(),
                },
                observation.clone(),
            ))
            .unwrap()
            .result
            .expect("offline capture is admitted while the authority is unreachable")
            .outcome
            .payload()
            .cloned()
            .expect("an admitted capture returns its receipt");
        previous_event_id = Some(receipt.event_id.clone());
        event_ids.push(receipt.event_id);
    }

    laptop.restart();
    assert_eq!(
        laptop.status()["spool"]["pending_count"],
        json!(2),
        "the laptop keeps its offline frames across a restart"
    );
    desktop.restart();
    let (status, drained) = operate(&laptop, "drain", &desktop.remote_endpoint());
    assert_eq!(status, reqwest::StatusCode::OK, "{drained}");
    assert_eq!(
        drained["transferred"]
            .as_array()
            .unwrap()
            .iter()
            .map(|frame| (frame["event_id"].clone(), frame["sequence"].clone()))
            .collect::<Vec<_>>(),
        vec![
            (json!(event_ids[0]), json!(1)),
            (json!(event_ids[1]), json!(2))
        ],
        "the restarted authority acknowledges both frames in capture order"
    );
    assert_eq!(laptop.status()["spool"]["pending_count"], json!(0));

    let node = desktop.client(ENROLLMENT_CREDENTIAL);
    let replay_pending = |node: &EnrolledRemoteClient, request_id: &str| {
        node.replay_pending(&replay_request(
            request_id,
            &node_id,
            &fence,
            RemoteReplayPendingRequestV1 {},
        ))
        .unwrap()
    };
    let replayed = |response: RemoteProtocolResponseV1<RemoteReplayPendingReceiptV1>| {
        response
            .result
            .unwrap_or_else(|problem| {
                panic!("the authority replays the drained frames: {problem:?}")
            })
            .outcome
            .payload()
            .cloned()
            .expect("a guided replay returns its receipt")
    };
    let first = replayed(replay_pending(&node, "request.remote-qualification-replay"));
    assert_eq!(first.stopped_at, None, "{first:?}");
    assert_eq!(
        first
            .acknowledged
            .iter()
            .map(|frame| (&frame.receipt.event_id, &frame.receipt.writer_fence))
            .collect::<Vec<_>>(),
        event_ids
            .iter()
            .map(|event_id| (event_id, &fence))
            .collect::<Vec<_>>(),
        "each drained frame commits, in capture order, under the one published writer fence"
    );
    assert!(
        first
            .acknowledged
            .iter()
            .all(|frame| frame.replayed.is_some()),
        "this step replayed both frames"
    );
    assert_eq!(
        desktop.status()["spool"]["pending_count"],
        json!(0),
        "replayed frames leave the authority's pending spool"
    );
    let again = replayed(replay_pending(
        &node,
        "request.remote-qualification-replay-again",
    ));
    let receipts = |receipt: &RemoteReplayPendingReceiptV1| {
        receipt
            .acknowledged
            .iter()
            .map(|frame| frame.receipt.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        (receipts(&again), again.stopped_at.clone()),
        (receipts(&first), None),
        "a resend converges on the same commit receipts"
    );
    assert!(
        again
            .acknowledged
            .iter()
            .all(|frame| frame.replayed.is_none()),
        "a resend commits nothing"
    );
    let single = node
        .replay(&replay_request(
            "request.remote-qualification-replay-single",
            &node_id,
            &fence,
            RemoteReplayRequestV1 {
                event_id: event_ids[0].clone(),
            },
        ))
        .unwrap()
        .result
        .unwrap_or_else(|problem| {
            panic!("a single replay of an acknowledged frame succeeds: {problem:?}")
        })
        .outcome
        .payload()
        .cloned()
        .expect("a single replay returns its outcome");
    assert_eq!(
        single,
        RemoteReplayOutcomeV1::AlreadyAcknowledged {
            receipt: first.acknowledged[0].receipt.clone()
        },
        "a single replay of an acknowledged frame reports its stored commit receipt"
    );

    let query_found = |node: &EnrolledRemoteClient, moment: &str| {
        for observation in &observations {
            let queried = node
                .query(&query_request(&node_id, &grant.scope, &fence, observation))
                .unwrap()
                .result
                .unwrap_or_else(|problem| {
                    panic!("the authority answers the query {moment}: {problem:?}")
                })
                .outcome
                .payload()
                .cloned()
                .expect("a query returns its result");
            let RemoteExactObservationResultV1::Found(found) = queried.observation else {
                panic!("the replayed observation is found {moment}: {queried:?}");
            };
            assert_eq!(
                &found.observation, observation,
                "the authority serves the exact observation the laptop captured offline"
            );
        }
    };
    query_found(&node, "after replay");

    desktop.restart();
    let node = desktop.client(ENROLLMENT_CREDENTIAL);
    query_found(&node, "after a restart with no new commit");

    let revocation = desktop.revoke(&node_id);
    assert_eq!(
        revocation["revocations"][0]["node_id"],
        json!(node_id.as_str()),
        "{revocation}"
    );
    let refused_as_revoked =
        |authority: Value| authority["value"]["reason"] == "enrollment_revoked";
    let refused = replay_pending(&node, "request.remote-qualification-replay-revoked");
    assert!(refused.result.is_err());
    assert!(
        refused_as_revoked(serde_json::to_value(&refused.authority).unwrap()),
        "a revoked node cannot replay"
    );
    let queried = node
        .query(&query_request(
            &node_id,
            &grant.scope,
            &fence,
            &observations[0],
        ))
        .unwrap();
    assert!(queried.result.is_err());
    assert!(
        refused_as_revoked(serde_json::to_value(&queried.authority).unwrap()),
        "a revoked node cannot query"
    );

    let (status, refused) = operate(&laptop, "join", &unreachable_endpoint());
    assert_eq!(status, reqwest::StatusCode::BAD_GATEWAY, "{refused}");
    laptop
        .local_client()
        .capture(&capture_request(
            "request.remote-qualification-capture-3",
            &node_id,
            &writer,
            RemoteCaptureSequenceV1 {
                sequence: 3,
                previous_event_id,
            },
            observation_at(
                &desktop.project_id,
                "observation.remote-qualification-third",
                2,
            ),
        ))
        .unwrap()
        .result
        .expect("the laptop still captures offline after the authority revokes it");
    let (status, refused) = operate(&laptop, "drain", &desktop.remote_endpoint());
    assert_ne!(status, reqwest::StatusCode::OK, "{refused}");
    assert_eq!(
        laptop.status()["spool"]["pending_count"],
        json!(1),
        "a revoked drain keeps the frame pending instead of dropping it"
    );

    for fixture in [laptop, desktop] {
        let mut daemon = fixture.daemon;
        stop_daemon(&mut daemon);
    }
}

#[test]
#[ignore = "requires a prebuilt production tracedecay daemon"]
fn a_conflicting_sanitization_receipt_quarantines_the_frame_and_preserves_order() {
    let mut desktop = RemoteDaemonFixture::start("remote-receipt-desktop");
    let laptop = RemoteDaemonFixture::start("remote-receipt-laptop");
    let node_id = BrainNodeId::new("node.remote-receipt-laptop").unwrap();
    let mut grant = remote_grant(
        desktop.brain_id.clone(),
        node_id.clone(),
        &desktop.project_id,
        &GRANT_CREDENTIAL,
    );
    grant.capabilities = [
        RemoteCapabilityV1::CaptureOffline,
        RemoteCapabilityV1::DiscoverAuthority,
        RemoteCapabilityV1::TransferFrame,
        RemoteCapabilityV1::Replay,
        RemoteCapabilityV1::Query,
        RemoteCapabilityV1::ServeAuthority,
    ]
    .into_iter()
    .collect();
    desktop.provision_and_enroll(&grant);
    let fence = writer_fence(&desktop.brain_id, 1, node_id.as_str());
    let writer: RemoteWriterAuthorityV1 = serde_json::from_value(json!({
        "project_id": desktop.project_id,
        "scope": grant.scope,
        "authority": {"fence": fence, "credential_revision": 1, "observed_at": now_micros()},
    }))
    .unwrap();
    desktop.publish_writer(&node_id, &writer);
    let brain_id = desktop.brain_id.clone();
    let operate = |operation: &str, endpoint: &str| {
        laptop.node_operation(operation, endpoint, &brain_id, &node_id, &grant.scope)
    };
    assert_eq!(
        operate("join", &desktop.remote_endpoint()).0,
        reqwest::StatusCode::OK,
    );
    assert_eq!(
        operate("join", &unreachable_endpoint()).0,
        reqwest::StatusCode::BAD_GATEWAY,
    );

    let observations = [
        observation_at(&desktop.project_id, "observation.remote-receipt-first", 0),
        observation_with_body(
            &desktop.project_id,
            "observation.remote-receipt-conflict",
            1,
            "a different payload with the same receipt id",
        ),
        observation_at(&desktop.project_id, "observation.remote-receipt-third", 2),
    ];
    let mut events: Vec<String> = Vec::new();
    for (sequence, observation) in (1..).zip(&observations) {
        let receipt = laptop
            .local_client()
            .capture(&capture_request(
                &format!("request.remote-receipt-capture-{sequence}"),
                &node_id,
                &writer,
                RemoteCaptureSequenceV1 {
                    sequence,
                    previous_event_id: events.last().cloned(),
                },
                observation.clone(),
            ))
            .unwrap()
            .result
            .expect("offline capture admits each internally consistent observation")
            .outcome
            .payload()
            .cloned()
            .unwrap();
        events.push(receipt.event_id);
    }
    let (status, drained) = operate("drain", &desktop.remote_endpoint());
    assert_eq!(status, reqwest::StatusCode::OK, "{drained}");
    assert_eq!(desktop.status()["spool"]["pending_count"], json!(3));

    let replay = |desktop: &RemoteDaemonFixture, request_id: &str| {
        desktop
            .client(ENROLLMENT_CREDENTIAL)
            .replay_pending(&replay_request(
                request_id,
                &node_id,
                &fence,
                RemoteReplayPendingRequestV1 {},
            ))
            .unwrap()
            .result
            .unwrap_or_else(|problem| panic!("expected a durable replay stop: {problem:?}"))
            .outcome
            .payload()
            .cloned()
            .unwrap()
    };
    let first = replay(&desktop, "request.remote-receipt-replay");
    assert_eq!(first.acknowledged.len(), 1);
    assert_eq!(first.acknowledged[0].receipt.event_id, events[0]);
    let stop = first.stopped_at.unwrap();
    assert_eq!(stop.event_id, events[1]);
    assert_eq!(stop.sequence, 2);
    assert_eq!(stop.refusal, RemoteReplayRefusalV1::Quarantined);
    assert_eq!(stop.finding, RemoteReplayFindingV1::StoreRefused);
    assert!(stop.replayed.is_some());

    desktop.restart();
    let again = replay(&desktop, "request.remote-receipt-retry");
    assert_eq!(again.acknowledged.len(), 1);
    assert_eq!(again.acknowledged[0].receipt, first.acknowledged[0].receipt);
    assert!(again.acknowledged[0].replayed.is_none());
    assert_eq!(
        again.stopped_at,
        Some(RemoteReplayPendingStopV1 {
            replayed: None,
            ..stop
        }),
    );
    let spool = &desktop.status()["spool"];
    assert_eq!(spool["pending_count"], json!(1));
    assert_eq!(spool["quarantined_count"], json!(1));

    let node = desktop.client(ENROLLMENT_CREDENTIAL);
    let exact_query = |observation: &DurableObservationV1| {
        node.query(&query_request(&node_id, &grant.scope, &fence, observation))
            .unwrap()
            .result
            .unwrap()
            .outcome
            .payload()
            .unwrap()
            .observation
            .clone()
    };
    let RemoteExactObservationResultV1::Found(found) = exact_query(&observations[0]) else {
        panic!("the committed observation stays readable");
    };
    assert_eq!(found.observation, observations[0]);
    assert_eq!(
        exact_query(&observations[1]),
        RemoteExactObservationResultV1::NotFound,
    );
    assert_eq!(
        exact_query(&observations[2]),
        RemoteExactObservationResultV1::NotFound,
    );

    for fixture in [laptop, desktop] {
        let mut daemon = fixture.daemon;
        stop_daemon(&mut daemon);
    }
}

#[test]
#[ignore = "requires a prebuilt production tracedecay daemon"]
fn replayed_observations_are_read_and_exported_without_the_remote_listener() {
    let mut desktop = RemoteDaemonFixture::start("remote-ledger-desktop");
    let laptop = RemoteDaemonFixture::start("remote-ledger-laptop");
    let node_id = BrainNodeId::new("node.remote-ledger-laptop").unwrap();
    let mut grant = remote_grant(
        desktop.brain_id.clone(),
        node_id.clone(),
        &desktop.project_id,
        &GRANT_CREDENTIAL,
    );
    grant.capabilities = [
        RemoteCapabilityV1::CaptureOffline,
        RemoteCapabilityV1::DiscoverAuthority,
        RemoteCapabilityV1::TransferFrame,
        RemoteCapabilityV1::Replay,
        RemoteCapabilityV1::Query,
        RemoteCapabilityV1::ServeAuthority,
    ]
    .into_iter()
    .collect();
    desktop.provision_and_enroll(&grant);
    let fence = writer_fence(&desktop.brain_id, 1, node_id.as_str());
    let writer: RemoteWriterAuthorityV1 = serde_json::from_value(json!({
        "project_id": desktop.project_id,
        "scope": grant.scope,
        "authority": {"fence": fence, "credential_revision": 1, "observed_at": now_micros()},
    }))
    .unwrap();
    desktop.publish_writer(&node_id, &writer);
    let brain_id = desktop.brain_id.clone();
    let operate = |operation: &str, endpoint: &str| {
        laptop.node_operation(operation, endpoint, &brain_id, &node_id, &grant.scope)
    };
    assert_eq!(
        operate("join", &desktop.remote_endpoint()).0,
        reqwest::StatusCode::OK,
    );
    assert_eq!(
        operate("join", &unreachable_endpoint()).0,
        reqwest::StatusCode::BAD_GATEWAY,
    );

    // The second body is large enough to live in the content-addressed body
    // table, so the ledger must inline it rather than export a reference.
    let observations = [
        observation_at(&desktop.project_id, "observation.remote-ledger-first", 0),
        observation_with_receipt(
            &desktop.project_id,
            "observation.remote-ledger-large",
            1,
            &"remote ledger body ".repeat(400),
            "receipt.remote-ledger-large",
        ),
    ];
    let mut events: Vec<String> = Vec::new();
    for (sequence, observation) in (1..).zip(&observations) {
        let receipt = laptop
            .local_client()
            .capture(&capture_request(
                &format!("request.remote-ledger-capture-{sequence}"),
                &node_id,
                &writer,
                RemoteCaptureSequenceV1 {
                    sequence,
                    previous_event_id: events.last().cloned(),
                },
                observation.clone(),
            ))
            .unwrap()
            .result
            .expect("offline capture admits each observation")
            .outcome
            .payload()
            .cloned()
            .unwrap();
        events.push(receipt.event_id);
    }
    let (status, drained) = operate("drain", &desktop.remote_endpoint());
    assert_eq!(status, reqwest::StatusCode::OK, "{drained}");

    let replay = |desktop: &RemoteDaemonFixture, request_id: &str| {
        desktop
            .client(ENROLLMENT_CREDENTIAL)
            .replay_pending(&replay_request(
                request_id,
                &node_id,
                &fence,
                RemoteReplayPendingRequestV1 {},
            ))
            .unwrap()
            .result
            .unwrap_or_else(|problem| panic!("expected replay receipts: {problem:?}"))
            .outcome
            .payload()
            .cloned()
            .unwrap()
    };
    let first = replay(&desktop, "request.remote-ledger-replay");
    assert_eq!(first.stopped_at, None);
    assert_eq!(
        first
            .acknowledged
            .iter()
            .map(|acknowledged| acknowledged.receipt.event_id.clone())
            .collect::<Vec<_>>(),
        events
    );
    let exact_query = |desktop: &RemoteDaemonFixture, observation: &DurableObservationV1| {
        let found = desktop
            .client(ENROLLMENT_CREDENTIAL)
            .query(&query_request(&node_id, &grant.scope, &fence, observation))
            .unwrap()
            .result
            .unwrap()
            .outcome
            .payload()
            .unwrap()
            .observation
            .clone();
        let RemoteExactObservationResultV1::Found(found) = found else {
            panic!("the replayed observation is readable through the listener");
        };
        assert_eq!(&found.observation, observation);
        found.sequence
    };
    let sequences: Vec<u64> = observations
        .iter()
        .map(|observation| exact_query(&desktop, observation))
        .collect();

    // ── The listener is retired: no TLS endpoint, no credential, no policy.
    let authority = desktop.restart_without_remote_listener();
    assert!(
        authority["remote_brain_tls_endpoint"].is_null(),
        "{authority}"
    );
    let status: Value =
        serde_json::from_slice(&desktop.tracedecay(&["remote", "status", "--json"]).stdout)
            .unwrap();
    assert_eq!(status["listener"], json!("disabled"), "{status}");

    let fence_json = serde_json::to_value(&fence).unwrap();
    for (index, observation) in observations.iter().enumerate() {
        let output = desktop.tracedecay(&[
            "remote",
            "ledger",
            "--project-id",
            desktop.project_id.as_str(),
            "--observation-id",
            observation.observation_id().as_str(),
            "--json",
        ]);
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let page: Value = serde_json::from_slice(&output.stdout).unwrap();
        let rows = page["observations"].as_array().unwrap();
        assert_eq!(rows.len(), 1, "{page}");
        let row = &rows[0];
        let stored: DurableObservationV1 =
            serde_json::from_str(row["observation_json"].as_str().unwrap()).unwrap();
        assert_eq!(&stored, observation, "the exact observation comes back");
        assert_eq!(row["sequence"].as_u64(), Some(sequences[index]));
        let event = &row["remote_event"];
        assert_eq!(event["event_id"].as_str(), Some(events[index].as_str()));
        assert_eq!(
            event["capture_sequence"].as_u64(),
            Some(u64::try_from(index).unwrap() + 1)
        );
        assert_eq!(event["node_id"].as_str(), Some(node_id.as_str()));
        assert_eq!(
            serde_json::from_str::<Value>(event["writer_fence_json"].as_str().unwrap()).unwrap(),
            fence_json
        );
        assert!(row["receipt_json"].is_string(), "{row}");
        assert!(
            page["writer_fences"].as_array().unwrap().iter().any(
                |installed| serde_json::from_str::<Value>(
                    installed["writer_fence_json"].as_str().unwrap()
                )
                .unwrap()
                    == fence_json
            ),
            "{page}"
        );
    }
    let absent = observation_at(&desktop.project_id, "observation.remote-ledger-never", 9);
    let missing = desktop.tracedecay(&[
        "remote",
        "ledger",
        "--project-id",
        desktop.project_id.as_str(),
        "--observation-id",
        absent.observation_id().as_str(),
        "--json",
    ]);
    assert!(missing.status.success());
    let missing: Value = serde_json::from_slice(&missing.stdout).unwrap();
    assert_eq!(missing["observations"], json!([]), "{missing}");

    let ledger_page = |desktop: &RemoteDaemonFixture| -> Value {
        let output = desktop.tracedecay(&[
            "remote",
            "ledger",
            "--project-id",
            desktop.project_id.as_str(),
            "--json",
        ]);
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice(&output.stdout).unwrap()
    };
    let retired_ledger = ledger_page(&desktop);
    // Follow the public cursor until exhaustion. Both observations must
    // survive the page boundary regardless of how the last page is signaled.
    let mut after = 0;
    let mut paged = Vec::new();
    loop {
        let output = desktop.tracedecay(&[
            "remote",
            "ledger",
            "--project-id",
            desktop.project_id.as_str(),
            "--after-sequence",
            &after.to_string(),
            "--limit",
            "1",
            "--json",
        ]);
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let page: Value = serde_json::from_slice(&output.stdout).unwrap();
        let rows = page["observations"].as_array().unwrap();
        assert!(rows.len() <= 1);
        for row in rows {
            let stored: DurableObservationV1 =
                serde_json::from_str(row["observation_json"].as_str().unwrap()).unwrap();
            paged.push(stored);
        }
        assert_eq!(page["high_sequence"], retired_ledger["high_sequence"]);
        if page["next_after_sequence"].is_null() {
            break;
        }
        assert!(!rows.is_empty() && paged.len() <= observations.len());
        let next = page["next_after_sequence"].as_u64().unwrap();
        assert!(next > after);
        after = next;
    }
    assert_eq!(paged, observations);

    let export_path = desktop.scratch.path().join("remote-export.jsonl");
    let export_arg = export_path.to_str().unwrap().to_owned();
    let output = desktop.tracedecay(&[
        "remote",
        "export",
        "--output",
        export_arg.as_str(),
        "--json",
    ]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let summary: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(summary["replayed_observations"], json!(2), "{summary}");
    assert_eq!(summary["pending_spool_frames"], json!(0), "{summary}");
    assert_eq!(summary["quarantined_spool_frames"], json!(0), "{summary}");
    assert!(summary["nodes"].as_u64().unwrap() >= 1, "{summary}");
    let contents = fs::read_to_string(&export_path).unwrap();
    let (body, trailer) = contents
        .strip_suffix('\n')
        .unwrap()
        .rsplit_once('\n')
        .unwrap();
    let trailer: Value = serde_json::from_str(trailer).unwrap();
    assert_eq!(trailer["record"], json!("trailer"));
    assert_eq!(
        trailer["sha256"].as_str(),
        Some(
            tracedecay_domain::canonical_text::sha256_hex(format!("{body}\n").as_bytes()).as_str()
        ),
        "the trailer seals every exported line"
    );
    let records: Vec<Value> = body
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(records[0]["record"], json!("header"));
    assert_eq!(
        records[0]["format"],
        json!("tracedecay.remote-brain-export.v2")
    );
    assert_eq!(records[1]["record"], "profile_deletions");
    assert!(!records[1]["profile_id"].as_str().unwrap().is_empty());
    assert_eq!(records[1]["tombstones"], json!([]));
    assert_eq!(summary["profile_deletion_tombstones"], 0);
    assert!(
        records[0]["projects"]
            .as_array()
            .unwrap()
            .contains(&json!(desktop.project_id))
    );
    let exported: Vec<&Value> = records
        .iter()
        .filter(|record| record["record"] == json!("ledger_page"))
        .flat_map(|record| record["page"]["observations"].as_array().unwrap())
        .filter(|row| !row["remote_event"].is_null())
        .collect();
    assert_eq!(
        exported
            .iter()
            .map(|row| row["remote_event"]["event_id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        events.iter().map(String::as_str).collect::<Vec<_>>()
    );
    for (row, observation) in exported.iter().zip(&observations) {
        let stored: DurableObservationV1 =
            serde_json::from_str(row["observation_json"].as_str().unwrap()).unwrap();
        assert_eq!(&stored, observation);
    }
    assert!(
        records
            .iter()
            .any(|record| record["record"] == json!("node_page")
                && record["page"]["table"] == json!("remote_enrollments")
                && !record["page"]["rows"].as_array().unwrap().is_empty()),
        "the node store's enrollments are exported"
    );
    let refused = desktop.tracedecay(&["remote", "export", "--output", export_arg.as_str()]);
    assert!(
        !refused.status.success(),
        "an existing export is never replaced"
    );
    assert_eq!(fs::read_to_string(&export_path).unwrap(), contents);

    // ── Re-enabled: the same Brain serves, a resend commits nothing, and the
    // ledger and exact query agree with what the retired daemon exported.
    desktop.restart();
    let resend = replay(&desktop, "request.remote-ledger-resend");
    assert_eq!(resend.stopped_at, None);
    assert_eq!(
        resend
            .acknowledged
            .iter()
            .map(|acknowledged| &acknowledged.receipt)
            .collect::<Vec<_>>(),
        first
            .acknowledged
            .iter()
            .map(|acknowledged| &acknowledged.receipt)
            .collect::<Vec<_>>()
    );
    assert!(
        resend
            .acknowledged
            .iter()
            .all(|acknowledged| acknowledged.replayed.is_none())
    );
    assert_eq!(ledger_page(&desktop), retired_ledger);
    assert_eq!(
        observations
            .iter()
            .map(|observation| exact_query(&desktop, observation))
            .collect::<Vec<_>>(),
        sequences
    );

    for fixture in [laptop, desktop] {
        let mut daemon = fixture.daemon;
        stop_daemon(&mut daemon);
    }
}

#[test]
#[ignore = "requires a prebuilt production tracedecay daemon"]
fn listener_free_export_seals_the_recorded_profile_deletion_and_cleanup_state() {
    verify_profile_deletion_export(false);
}

#[test]
#[ignore = "requires a prebuilt production tracedecay daemon"]
fn listener_free_export_keeps_the_account_decision_before_shutdown() {
    verify_profile_deletion_export(true);
}

fn verify_profile_deletion_export(account: bool) {
    let mut desktop = RemoteDaemonFixture::start("profile_export");
    desktop.restart_without_remote_listener();
    let export = |name: &str| {
        let path = desktop.scratch.path().join(name);
        let output = desktop.tracedecay(&[
            "remote",
            "export",
            "--output",
            path.to_str().unwrap(),
            "--json",
        ]);
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let summary: Value = serde_json::from_slice(&output.stdout).unwrap();
        let contents = fs::read_to_string(&path).unwrap();
        let (body, trailer) = contents
            .strip_suffix('\n')
            .unwrap()
            .rsplit_once('\n')
            .unwrap();
        let trailer: Value = serde_json::from_str(trailer).unwrap();
        assert_eq!(trailer["summary"], summary);
        assert_eq!(
            trailer["sha256"],
            tracedecay_domain::canonical_text::sha256_hex(format!("{body}\n").as_bytes())
        );
        let records: Vec<Value> = body
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .filter(|record| record["record"] == "profile_deletions")
            .collect();
        assert_eq!(records.len(), 1);
        let record = &records[0];
        assert_eq!(
            summary["profile_deletion_tombstones"],
            record["tombstones"].as_array().unwrap().len()
        );
        record.clone()
    };

    let request = if account {
        json!({"target": "account", "tombstone_id": "remove.disposable.account"})
    } else {
        json!({
            "target": "project",
            "project_id": desktop.project_id,
            "tombstone_id": "remove.disposable.project"
        })
    };
    let before = now_micros().0;
    let (status, body) = desktop.local_post("/remote-deletions", &request);
    let receipt: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(receipt["tombstone_recorded"], true);
    let cleanup = match (status, receipt["status"].as_str()) {
        (reqwest::StatusCode::OK, Some("deleted")) => json!({"status": "deleted"}),
        (reqwest::StatusCode::CONFLICT, Some("settling")) => {
            let failure = &receipt["failure"];
            assert_eq!(failure["retryable"], true);
            json!({"status": "settling", "failure_code": failure["code"],
                "phase": failure["phase"], "retryable": true})
        }
        _ => panic!("unexpected deletion receipt {status}: {receipt}"),
    };
    let after = now_micros().0;
    let archived = export("deleted.jsonl");
    assert_eq!(archived["profile_id"], receipt["profile_id"]);
    let recorded = archived["tombstones"][0]["recorded_at_micros"]
        .as_i64()
        .unwrap();
    assert!((before..=after).contains(&recorded));
    assert_eq!(
        archived["tombstones"],
        json!([{
            "target": request["target"],
            "profile_id": receipt["profile_id"],
            "project_id": request.get("project_id"),
            "tombstone_id": request["tombstone_id"],
            "recorded_at_micros": recorded,
            "cleanup": cleanup
        }])
    );
}

fn replay_request<T>(
    request_id: &str,
    node_id: &BrainNodeId,
    fence: &RemoteWriterFenceV1,
    body: T,
) -> RemoteProtocolRequestV1<T> {
    RemoteProtocolRequestV1::new(
        RequestId::new(request_id).unwrap(),
        fence.brain_id.clone(),
        node_id.clone(),
        1,
        Some(fence.clone()),
        now_micros(),
        body,
    )
    .unwrap()
}

fn query_request(
    node_id: &BrainNodeId,
    scope: &RemoteRepositoryScopeV1,
    fence: &RemoteWriterFenceV1,
    observation: &DurableObservationV1,
) -> RemoteProtocolRequestV1<RemoteQueryRequestV1> {
    RemoteProtocolRequestV1::new(
        RequestId::new("request.remote-qualification-query").unwrap(),
        fence.brain_id.clone(),
        node_id.clone(),
        1,
        Some(fence.clone()),
        now_micros(),
        RemoteQueryRequestV1 {
            schema_revision: 1,
            scope: scope.clone(),
            expected_shards: vec![ExpectedRemoteShardV1 {
                brain_id: fence.brain_id.as_str().to_owned(),
                shard_id: fence.shard_id.as_str().to_owned(),
                generation_id: fence.generation_id.as_str().to_owned(),
            }],
            expected_authority: fence.clone(),
            operation: RemoteQueryOperationV1::ExactObservation {
                observation_id: observation.observation_id().clone(),
            },
        },
    )
    .unwrap()
}
