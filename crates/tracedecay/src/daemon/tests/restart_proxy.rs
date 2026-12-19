use super::*;
#[cfg(unix)]
use serde_json::json;
use tokio::task::JoinHandle;
use tracedecay_daemon_protocol::DaemonHandshake;

#[cfg(unix)]
async fn await_test_task<T>(task: JoinHandle<T>, label: &str) -> T {
    tokio::time::timeout(std::time::Duration::from_secs(2), task)
        .await
        .unwrap_or_else(|_| panic!("{label} timed out"))
        .unwrap_or_else(|e| panic!("{label} panicked: {e}"))
}

#[cfg(unix)]
async fn answer_one_proxy_request(
    listener: tokio::net::UnixListener,
    expected_token: &str,
    generation: u64,
) {
    let (stream, _addr) = listener.accept().await.expect("accept proxied client");
    let (reader, mut writer) = stream.into_split();
    let mut lines = tokio::io::BufReader::new(reader).lines();
    read_authenticated_handshake(&mut lines, expected_token).await;
    let request_line = lines
        .next_line()
        .await
        .expect("read request")
        .expect("request line");
    let request: Value = serde_json::from_str(&request_line).expect("request json");
    let response = json!({
        "jsonrpc": "2.0",
        "id": request["id"],
        "result": { "generation": generation }
    });
    writer
        .write_all(serde_json::to_string(&response).unwrap().as_bytes())
        .await
        .expect("write response");
    writer.write_all(b"\n").await.expect("write newline");
    writer.shutdown().await.expect("shutdown fake daemon");
}

/// One proxied connection for [`proxy_uses_daemon_initialize_route_without_registry_access`].
#[cfg(unix)]
async fn answer_initialize_route_proxy_request(
    stream: tokio::net::UnixStream,
    expected_token: &str,
    daemon_target: &std::path::Path,
) -> Option<String> {
    let (reader, mut writer) = stream.into_split();
    let mut lines = tokio::io::BufReader::new(reader).lines();
    let handshake = read_authenticated_handshake(&mut lines, expected_token).await;
    let request_line = lines
        .next_line()
        .await
        .expect("read request")
        .expect("request line");
    let request: Value = serde_json::from_str(&request_line).expect("request json");
    let mut project = handshake
        .project_path
        .as_ref()
        .map(|path| path.display().to_string());
    let mut result = json!({ "project": project });
    if request["method"] == json!("initialize")
        && request
            .pointer("/params/roots")
            .and_then(Value::as_array)
            .is_some_and(|roots| !roots.is_empty())
    {
        project = Some(daemon_target.display().to_string());
        result["project"] = json!(project);
        result["_meta"]["tracedecayInitializeRoute"] = json!({
            "projectPath": daemon_target,
            "allowInit": false,
        });
    }
    let response = json!({
        "jsonrpc": "2.0",
        "id": request["id"].clone(),
        "result": result
    });
    writer
        .write_all(
            serde_json::to_string(&response)
                .expect("response json")
                .as_bytes(),
        )
        .await
        .expect("write response");
    writer.write_all(b"\n").await.expect("write newline");
    writer.shutdown().await.expect("shutdown fake daemon");
    handshake
        .project_path
        .as_ref()
        .map(|path| path.display().to_string())
}

/// A slow or contended first Git probe defers the route; it must never be a
/// terminal failure. Both retry classifiers, the CLI's message check and the
/// proxy's JSON-RPC response check, have to accept the deferral, or a cold
/// first open on a slow volume fails `init`/`status` outright.
#[cfg(unix)]
#[test]
fn deferred_repository_discovery_is_project_open_retryable() {
    let error = super::super::core_proxy::repository_discovery_deferred(
        std::path::Path::new("/slow-volume/project"),
        tracedecay_runtime_core::git_discovery::GitDiscoveryUnknown::DeadlineExceeded,
    );

    assert!(
        super::super::error_is_project_open_retryable(&error),
        "a deferred discovery must classify as retryable, got: {error}"
    );

    let response =
        crate::daemon::project_open_handshake::project_open_error_response(json!(7), &error);
    let refusal = serde_json::to_value(response.error.expect("deferred discovery refusal"))
        .expect("serialize deferred refusal");
    assert!(
        super::super::json_rpc_error_is_project_open_retryable(&refusal),
        "proxy retry classification must accept the deferred refusal: {refusal}"
    );
}

#[cfg(unix)]
#[test]
fn terminal_repository_discovery_failures_are_not_project_open_retryable() {
    for reason in [
        tracedecay_runtime_core::git_discovery::GitDiscoveryUnknown::SpawnFailed,
        tracedecay_runtime_core::git_discovery::GitDiscoveryUnknown::ProbeFailed,
    ] {
        let error = super::super::core_proxy::repository_discovery_deferred(
            std::path::Path::new("/broken-git/project"),
            reason,
        );

        assert!(
            !super::super::error_is_project_open_retryable(&error),
            "a terminal discovery failure must not classify as retryable: {error}"
        );
    }
}

#[cfg(unix)]
#[tokio::test]
async fn connect_with_restart_grace_reconnects_once_daemon_rebinds() {
    let dir = TempDir::new().expect("temp dir");
    let socket = dir.path().join("daemon.sock");
    let _authority = seed_socket_authority(&socket);

    // Simulate the `tracedecay update` restart window: the socket is
    // missing for a while, then the new daemon binds the same path.
    let bind_path = socket.clone();
    let daemon = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        tokio::net::UnixListener::bind(&bind_path).expect("bind restarted daemon socket")
    });

    tracedecay_daemon_protocol::connect_with_restart_grace_resolving(
        || {
            tracedecay_daemon_identity::client_connection(
                socket.parent().expect("socket parent"),
                &socket,
            )
        },
        super::super::core_client::authority_absent,
        std::time::Duration::from_secs(8),
        std::time::Duration::from_millis(50),
    )
    .await
    .expect("connect should succeed once the restarted daemon binds");
    daemon.await.expect("daemon bind task");
}

#[cfg(unix)]
#[tokio::test]
async fn connect_with_restart_grace_gives_up_with_restart_hint() {
    let dir = TempDir::new().expect("temp dir");
    let socket = dir
        .path()
        .canonicalize()
        .expect("canonical temp dir")
        .join("daemon.sock");
    let _authority = seed_socket_authority(&socket);
    let grace = std::time::Duration::from_millis(300);
    let poll = std::time::Duration::from_millis(50);
    let profile_root = socket.parent().expect("socket parent");
    let mut attempts = 0_u32;
    let started = std::time::Instant::now();

    let err = tracedecay_daemon_protocol::connect_with_restart_grace_resolving(
        || {
            attempts += 1;
            tracedecay_daemon_identity::client_connection(profile_root, &socket)
        },
        super::super::core_client::authority_absent,
        grace,
        poll,
    )
    .await
    .expect_err("connect should fail when no daemon ever binds");

    assert!(
        started.elapsed() >= grace,
        "restart grace must be fully observed"
    );
    // One attempt per poll through the grace, plus the first and one past it.
    // A loaded machine stretches each poll, so it can only lower the count.
    assert!(
        u128::from(attempts) <= grace.as_millis() / poll.as_millis() + 2,
        "restart retries must stop within one poll interval after grace: {attempts} attempts"
    );

    let message = err.to_string();
    assert_eq!(
        err.project_route_context()
            .map(|(code, retryable, _)| (code, retryable)),
        Some((tracedecay_daemon_protocol::DAEMON_CONNECT_DOWN, true)),
        "missing socket after grace must be typed daemon_connect_down, got: {message}"
    );
    assert!(
        message.contains("tracedecay update"),
        "error should hint that the daemon may be restarting after an update, got: {message}"
    );
    assert!(
        message.contains(&socket.display().to_string()),
        "error should name the socket path, got: {message}"
    );
}

/// A daemon that accepts and never replies must abort inside the caller
/// deadline. The request Instant is placed `RESPONSE_GRACE` behind the desired
/// local bound so the production `call_tool_within` envelope (request + 30s
/// grace) is what fires, not an outer test timeout.
#[cfg(unix)]
#[tokio::test]
async fn stalled_daemon_response_is_typed_within_deadline() {
    let dir = TempDir::new().expect("temp dir");
    let socket = dir.path().join("daemon.sock");
    let _authority = seed_socket_authority(&socket);
    let listener = tokio::net::UnixListener::bind(&socket).expect("bind silent daemon");
    let daemon = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.expect("accept");
        let (reader, _writer) = stream.into_split();
        let mut lines = tokio::io::BufReader::new(reader).lines();
        let _ = lines.next_line().await;
        let _ = lines.next_line().await;
        std::future::pending::<()>().await;
    });

    let local_bound = std::time::Duration::from_millis(80);
    let request_deadline = std::time::Instant::now()
        .checked_add(local_bound)
        .and_then(|bound| bound.checked_sub(tracedecay_daemon_protocol::DAEMON_TOOL_RESPONSE_GRACE))
        .expect("monotonic clock must outlive the response grace");

    let err = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        crate::daemon::core_client::call_tool_within(
            &socket,
            &test_handshake_defaults(),
            "tracedecay_status",
            json!({}),
            request_deadline,
        ),
    )
    .await
    .expect("stalled read must abort within the client deadline")
    .expect_err("silent daemon must not succeed");

    let message = err.to_string();
    assert_eq!(
        err.project_route_context()
            .map(|(code, retryable, _)| (code, retryable)),
        Some((tracedecay_daemon_protocol::DAEMON_RESPONSE_STALLED, true)),
        "connected stall must be typed daemon_response_stalled, got: {message}"
    );
    assert!(
        message.contains("did not answer after"),
        "stalled detail must name the wait, got: {message}"
    );
    assert!(
        message.contains("tracedecay daemon status"),
        "stalled detail must point at daemon status, got: {message}"
    );
    daemon.abort();
}

#[cfg(unix)]
#[tokio::test]
async fn long_lived_proxy_reloads_rotated_auth_after_daemon_restart() {
    let dir = TempDir::new().expect("temp dir");
    let profile = dir.path().canonicalize().expect("canonical profile");
    let socket = profile.join("daemon.sock");
    let endpoint = tracedecay_daemon_protocol::DaemonEndpoint::Unix(socket.clone());
    let first_listener = tokio::net::UnixListener::bind(&socket).expect("bind first socket");
    let first_authority = tracedecay_daemon_identity::authority::DaemonAuthority::acquire(
        &profile, &endpoint, "first",
    )
    .expect("first daemon authority");
    let first_token = first_authority.auth_token().to_string();
    let rebound_socket = socket.clone();
    let rebound_profile = profile.clone();
    let rebound_endpoint = endpoint.clone();
    let (unbound_tx, unbound_rx) = tokio::sync::oneshot::channel();
    let (rebound_tx, rebound_rx) = tokio::sync::oneshot::channel();
    let daemon = tokio::spawn(async move {
        answer_one_proxy_request(first_listener, &first_token, 1).await;
        drop(first_authority);
        std::fs::remove_file(&rebound_socket).expect("unlink first socket");
        unbound_tx.send(()).expect("notify daemon outage");
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;

        let second_listener =
            tokio::net::UnixListener::bind(&rebound_socket).expect("bind second socket");
        let second_authority = tracedecay_daemon_identity::authority::DaemonAuthority::acquire(
            &rebound_profile,
            &rebound_endpoint,
            "second",
        )
        .expect("second daemon authority");
        let second_token = second_authority.auth_token().to_string();
        assert_ne!(first_token, second_token, "daemon restart must rotate auth");
        rebound_tx.send(()).expect("notify restarted daemon ready");
        answer_one_proxy_request(second_listener, &second_token, 2).await;
    });

    let (mut transport, sender, mut receiver) = tracedecay_mcp::transport::ChannelTransport::new();
    let proxy_socket = socket.clone();
    let proxy = tokio::spawn(async move {
        crate::daemon::core_proxy::proxy_transport_to_daemon(
            &proxy_socket,
            &test_handshake_defaults(),
            None,
            &mut transport,
        )
        .await
    });
    let request = |id| {
        serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/list"
        }))
        .expect("request json")
    };

    sender.send(request(1)).expect("send first request");
    let first = tokio::time::timeout(std::time::Duration::from_secs(2), receiver.recv())
        .await
        .expect("first response timed out")
        .expect("first response");
    let first: Value = serde_json::from_str(first.trim()).expect("first response json");
    assert_eq!(first["result"]["generation"], json!(1));

    unbound_rx.await.expect("first daemon should unlink socket");
    sender.send(request(2)).expect("send second request");
    // Queue the request during the outage, then measure its response after the
    // fixture has finished binding and durably publishing the rotated authority.
    rebound_rx
        .await
        .expect("restarted daemon should publish rotated authority");
    let second = tokio::time::timeout(std::time::Duration::from_secs(2), receiver.recv())
        .await
        .expect("second response timed out")
        .expect("second response");
    let second: Value = serde_json::from_str(second.trim()).expect("second response json");
    assert_eq!(second["result"]["generation"], json!(2));

    drop(sender);
    await_test_task(proxy, "rotating-auth proxy task")
        .await
        .expect("proxy transport");
    await_test_task(daemon, "rotating-auth daemon task").await;
}

#[cfg(unix)]
#[tokio::test]
async fn initialize_root_routing_replaces_cached_project_and_scope() {
    let profile = TempDir::new().expect("profile temp dir");
    let project_a = TempDir::new().expect("project a temp dir");
    let project_b = TempDir::new().expect("project b temp dir");
    let project_a = project_a.path().canonicalize().expect("project a path");
    let project_b = project_b.path().canonicalize().expect("project b path");
    let registry =
        tracedecay_project::test_support::host_admission::HostAdmissionTestRuntimeV1::profile(
            profile.path(),
        )
        .await
        .expect("open retained profile runtime");
    let global_db_path = profile.path().join("global.db");
    registry
        .upsert_code_project("project-a", &project_a, None, None, None)
        .await
        .expect("register project a");
    registry
        .upsert_code_project("project-b", &project_b, None, None, None)
        .await
        .expect("register project b");
    drop(registry);
    let mut base_handshake = test_handshake_defaults();
    base_handshake.project_path = Some(project_a.clone());
    base_handshake.scope_prefix = Some("src".to_string());
    base_handshake.allow_initialize_root_routing = true;
    base_handshake.client_identity = test_client_identity_for(profile.path().to_path_buf());
    base_handshake.client_identity.global_db_path = global_db_path;
    let mut routed_handshake = base_handshake.clone();
    let store_administration = test_store_administration_for_profile(profile.path());
    let _database_scope =
        enter_test_daemon_database_scope(profile.path(), "initialize-route-replacement-test");

    let line = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "roots": [{
                "uri": project_b.to_string_lossy(),
                "name": "project-b"
            }]
        }
    })
    .to_string();

    crate::daemon::core_proxy::reset_proxy_handshake_for_initialize(
        &base_handshake,
        &mut routed_handshake,
        &line,
    );
    let first_request = super::super::AuthenticatedFirstRequest::new(line);
    let route = crate::daemon::bootstrap_route::apply_daemon_initialize_route(
        &mut routed_handshake,
        &first_request,
        &store_administration,
    )
    .await
    .expect("daemon initialize routing should succeed")
    .expect("registered initialize root should produce a route");
    assert_eq!(route.project_path, project_b);

    assert_eq!(
        routed_handshake.project_path.as_deref(),
        Some(project_b.as_path())
    );
    assert_eq!(routed_handshake.scope_prefix, None);

    let rerun_without_roots = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "initialize",
        "params": {}
    })
    .to_string();
    crate::daemon::core_proxy::reset_proxy_handshake_for_initialize(
        &base_handshake,
        &mut routed_handshake,
        &rerun_without_roots,
    );
    let first_request = super::super::AuthenticatedFirstRequest::new(rerun_without_roots);
    assert!(
        crate::daemon::bootstrap_route::apply_daemon_initialize_route(
            &mut routed_handshake,
            &first_request,
            &store_administration,
        )
        .await
        .expect("daemon initialize reroute should succeed")
        .is_none()
    );

    assert_eq!(
        routed_handshake.project_path.as_deref(),
        Some(project_a.as_path()),
        "reinitialize without a route must not keep the previous routed project"
    );
    assert_eq!(routed_handshake.scope_prefix.as_deref(), Some("src"));
}

#[cfg(unix)]
#[tokio::test]
async fn daemon_resolves_registry_only_initialize_root_alias() {
    let profile = TempDir::new().expect("profile temp dir");
    let canonical = TempDir::new().expect("canonical project temp dir");
    let alias = TempDir::new().expect("project alias temp dir");
    let canonical = canonical.path().canonicalize().expect("canonical project");
    let alias = alias.path().canonicalize().expect("canonical alias");
    let nested = alias.join("nested");
    std::fs::create_dir_all(&nested).expect("nested alias path");
    let registry =
        tracedecay_project::test_support::host_admission::HostAdmissionTestRuntimeV1::profile(
            profile.path(),
        )
        .await
        .expect("open retained profile runtime");
    let global_db_path = profile.path().join("global.db");
    registry
        .upsert_code_project("project-registry-only", &canonical, None, None, None)
        .await
        .expect("register canonical project");
    registry
        .upsert_project_alias(&alias, "project-registry-only")
        .await
        .expect("register project alias");
    drop(registry);
    let mut handshake = test_handshake_defaults();
    handshake.allow_initialize_root_routing = true;
    handshake.client_identity = test_client_identity_for(profile.path().to_path_buf());
    handshake.client_identity.global_db_path = global_db_path;
    let store_administration = test_store_administration_for_profile(profile.path());
    let _database_scope =
        enter_test_daemon_database_scope(profile.path(), "initialize-route-alias-test");
    let line = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": { "roots": [{ "uri": nested, "name": "alias" }] }
    })
    .to_string();

    let first_request = super::super::AuthenticatedFirstRequest::new(line);
    let route = crate::daemon::bootstrap_route::apply_daemon_initialize_route(
        &mut handshake,
        &first_request,
        &store_administration,
    )
    .await
    .expect("daemon initialize routing should succeed")
    .expect("authenticated daemon should resolve registry alias");
    assert_eq!(route.project_path, alias);
    assert_eq!(handshake.project_path.as_deref(), Some(alias.as_path()));
    assert!(!route.allow_init);
}

#[cfg(unix)]
#[tokio::test]
async fn initialize_root_routing_fails_closed_without_pinned_configuration() {
    let profile = TempDir::new().expect("profile temp dir");
    let fallback = TempDir::new().expect("fallback temp dir");
    let project = TempDir::new().expect("git project temp dir");
    git(project.path(), &["init", "-q"]);
    let project = project
        .path()
        .canonicalize()
        .expect("canonical git project");

    let mut base_handshake = test_handshake_defaults();
    base_handshake.project_path = Some(fallback.path().to_path_buf());
    base_handshake.allow_initialize_root_routing = true;
    base_handshake.client_identity = test_client_identity_for(profile.path().to_path_buf());
    let line = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "roots": [{
                "uri": format!("file://{}", project.display()),
                "name": "unindexed-git-project"
            }]
        }
    })
    .to_string();

    let mut routed_handshake = base_handshake.clone();
    let store_administration = test_store_administration_for_profile(profile.path());
    let _database_scope =
        enter_test_daemon_database_scope(profile.path(), "initialize-route-auto-init-test");
    crate::daemon::core_proxy::reset_proxy_handshake_for_initialize(
        &base_handshake,
        &mut routed_handshake,
        &line,
    );
    let first_request = super::super::AuthenticatedFirstRequest::new(line);
    crate::daemon::bootstrap_route::apply_daemon_initialize_route(
        &mut routed_handshake,
        &first_request,
        &store_administration,
    )
    .await
    .expect("daemon should delegate auto-init");
    assert_eq!(
        routed_handshake.project_path.as_deref(),
        Some(project.as_path())
    );
    assert!(
        routed_handshake.allow_init,
        "fresh git root without a published snapshot follows SyncConfig::default().auto_init"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn serve_proxies_when_socket_already_exists() {
    let dir = TempDir::new().expect("temp dir");
    let socket = dir.path().join("daemon.sock");
    let _listener = tokio::net::UnixListener::bind(&socket).expect("bind daemon socket");

    assert!(
        crate::daemon::core_proxy::should_proxy_serve_to_daemon_with(
            dir.path(),
            &socket,
            None,
            std::time::Duration::from_secs(8),
            std::time::Duration::from_millis(50),
        )
        .await
    );
}

#[cfg(unix)]
#[tokio::test]
async fn serve_stays_in_process_without_socket_or_installed_service() {
    let dir = TempDir::new().expect("temp dir");
    let socket = dir.path().join("daemon.sock");
    let other_socket = dir.path().join("other.sock");

    // No socket and no service claiming it: fall back immediately, even
    // with a long grace configured, startup must not stall.
    let decision = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        crate::daemon::core_proxy::should_proxy_serve_to_daemon_with(
            dir.path(),
            &socket,
            None,
            std::time::Duration::from_secs(8),
            std::time::Duration::from_millis(50),
        ),
    )
    .await
    .expect("decision without daemon evidence should be immediate");
    assert!(!decision);

    // A service installed for a different socket is not evidence either.
    let decision = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        crate::daemon::core_proxy::should_proxy_serve_to_daemon_with(
            dir.path(),
            &socket,
            Some(&other_socket),
            std::time::Duration::from_secs(8),
            std::time::Duration::from_millis(50),
        ),
    )
    .await
    .expect("mismatched service socket should not delay the decision");
    assert!(!decision);
}

#[cfg(unix)]
#[tokio::test]
async fn serve_waits_out_restart_window_when_service_owns_socket() {
    let dir = TempDir::new().expect("temp dir");
    let socket = dir.path().join("daemon.sock");
    let _authority = seed_socket_authority(&socket);

    // Simulate the `tracedecay update` restart window: the service is
    // installed but the old daemon already unlinked the socket; the new
    // daemon binds it shortly after serve starts.
    let bind_path = socket.clone();
    let daemon = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        tokio::net::UnixListener::bind(&bind_path).expect("bind restarted daemon socket")
    });

    assert!(
        crate::daemon::core_proxy::should_proxy_serve_to_daemon_with(
            dir.path(),
            &socket,
            Some(&socket),
            std::time::Duration::from_secs(8),
            std::time::Duration::from_millis(50),
        )
        .await,
        "serve started during a daemon restart should still pick the daemon transport"
    );
    daemon.await.expect("daemon bind task");
}

#[cfg(unix)]
#[tokio::test]
async fn serve_attaches_during_first_service_start_once_the_record_appears() {
    let dir = TempDir::new().expect("temp dir");
    let socket = dir.path().join("daemon.sock");

    // A first-ever service start: neither the authority record nor the socket
    // exists yet when serve starts; the daemon writes its record, then binds.
    let bind_path = socket.clone();
    let daemon = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let authority = seed_socket_authority(&bind_path);
        let listener =
            tokio::net::UnixListener::bind(&bind_path).expect("bind first daemon socket");
        (authority, listener)
    });

    assert!(
        crate::daemon::core_proxy::should_proxy_serve_to_daemon_with(
            dir.path(),
            &socket,
            Some(&socket),
            std::time::Duration::from_secs(8),
            std::time::Duration::from_millis(50),
        )
        .await,
        "serve started before the first daemon wrote its record should still attach"
    );
    daemon.await.expect("daemon start task");
}

#[cfg(unix)]
#[tokio::test]
async fn serve_falls_back_when_installed_service_never_rebinds() {
    let dir = TempDir::new().expect("temp dir");
    let socket = dir.path().join("daemon.sock");

    assert!(
        !crate::daemon::core_proxy::should_proxy_serve_to_daemon_with(
            dir.path(),
            &socket,
            Some(&socket),
            std::time::Duration::from_millis(200),
            std::time::Duration::from_millis(50),
        )
        .await,
        "a stopped service should fall back to in-process after the grace expires"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn proxied_request_survives_daemon_restart_window() {
    let dir = TempDir::new().expect("temp dir");
    let socket = dir.path().join("daemon.sock");
    let authority = seed_socket_authority(&socket);
    let token = authority.auth_token().to_string();

    let bind_path = socket.clone();
    let daemon = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let listener =
            tokio::net::UnixListener::bind(&bind_path).expect("bind restarted daemon socket");
        let (stream, _addr) = listener.accept().await.expect("accept proxied client");
        let (reader, mut writer) = stream.into_split();
        let mut lines = tokio::io::BufReader::new(reader).lines();
        read_authenticated_handshake(&mut lines, &token).await;
        let request_line = lines
            .next_line()
            .await
            .expect("read request")
            .expect("request line");
        let request: Value = serde_json::from_str(&request_line).expect("request json");
        let response = json!({
            "jsonrpc": "2.0",
            "id": request["id"],
            "result": { "ok": true }
        });
        writer
            .write_all(
                serde_json::to_string(&response)
                    .expect("response json")
                    .as_bytes(),
            )
            .await
            .expect("write response");
        writer.write_all(b"\n").await.expect("write newline");
    });

    let handshake = test_handshake_defaults();
    let request = serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": 42,
        "method": "tools/list"
    }))
    .expect("request json");

    let responses =
        crate::daemon::core_proxy::send_daemon_request_line(&socket, &handshake, &request)
            .await
            .expect("request should succeed once the restarted daemon is back");

    assert_eq!(responses.len(), 1);
    let response: Value = serde_json::from_str(responses[0].trim()).expect("proxied response json");
    assert_eq!(response["id"], json!(42));
    assert_eq!(response["result"]["ok"], json!(true));
    daemon.await.expect("fake daemon task");
}

#[cfg(unix)]
#[tokio::test]
async fn proxy_retries_bounded_transient_project_reads() {
    for reason_code in ["project_warming", "project_server_response_revoked"] {
        let dir = TempDir::new().expect("temp dir");
        let socket = dir.path().join("daemon.sock");
        let authority = seed_socket_authority(&socket);
        let token = authority.auth_token().to_string();
        let listener = tokio::net::UnixListener::bind(&socket).expect("bind daemon socket");
        let daemon = tokio::spawn(async move {
            for response_kind in 0..2 {
                let (stream, _addr) = listener.accept().await.expect("accept proxied client");
                let (reader, mut writer) = stream.into_split();
                let mut lines = tokio::io::BufReader::new(reader).lines();
                read_authenticated_handshake(&mut lines, &token).await;
                let request_line = lines
                    .next_line()
                    .await
                    .expect("read request")
                    .expect("request line");
                let request: Value = serde_json::from_str(&request_line).expect("request json");
                let response = if response_kind == 0 {
                    json!({
                        "jsonrpc": "2.0",
                        "id": request["id"],
                        "error": {
                            "code": -32603,
                            "message": "transient project route refusal",
                            "data": {
                                "reason_code": reason_code,
                                "retryable": true,
                                "detail": "transient project route refusal",
                                "kind": reason_code
                            }
                        }
                    })
                } else {
                    json!({
                        "jsonrpc": "2.0",
                        "id": request["id"],
                        "result": { "generation": 2 }
                    })
                };
                writer
                    .write_all(
                        serde_json::to_string(&response)
                            .expect("response json")
                            .as_bytes(),
                    )
                    .await
                    .expect("write response");
                writer.write_all(b"\n").await.expect("write newline");
                writer.shutdown().await.expect("shutdown fake daemon");
            }
        });

        let (mut transport, sender, mut receiver) =
            tracedecay_mcp::transport::ChannelTransport::new();
        let proxy_socket = socket.clone();
        let proxy = tokio::spawn(async move {
            crate::daemon::core_proxy::proxy_transport_to_daemon(
                &proxy_socket,
                &test_handshake_defaults(),
                None,
                &mut transport,
            )
            .await
        });

        sender
            .send(
                serde_json::to_string(&json!({
                    "jsonrpc": "2.0",
                    "id": 41,
                    "method": "tools/call",
                    "params": { "name": "tracedecay_search", "arguments": { "query": "fixture" } }
                }))
                .expect("request json"),
            )
            .expect("send request");
        let response = tokio::time::timeout(std::time::Duration::from_secs(2), receiver.recv())
            .await
            .expect("proxy response timed out")
            .expect("proxy response");
        let response: Value = serde_json::from_str(response.trim()).expect("response json");
        assert_eq!(response["result"]["generation"], json!(2));

        drop(sender);
        await_test_task(proxy, "warming retry proxy task")
            .await
            .expect("proxy transport");
        await_test_task(daemon, "warming retry daemon task").await;
    }
}

#[cfg(unix)]
#[tokio::test]
async fn proxy_uses_daemon_initialize_route_without_registry_access() {
    let dir = TempDir::new().expect("temp dir");
    let temp_root = dir.path().canonicalize().expect("canonical temp dir");
    let active_root = temp_root.join("active");
    let target_root = temp_root.join("target");
    std::fs::create_dir_all(active_root.join("src")).expect("active src");
    std::fs::create_dir_all(target_root.join("src")).expect("target src");
    let active = active_root.canonicalize().expect("active root");
    let target = target_root.canonicalize().expect("target root");
    let socket = temp_root.join("daemon.sock");
    let mut client_identity = test_client_identity_for(temp_root.join("profile"));
    client_identity.global_db_path = temp_root.join("proxy-cannot-open-this-directory");
    std::fs::create_dir_all(&client_identity.global_db_path).expect("non-database authority path");

    let authority = seed_socket_authority(&socket);
    let token = authority.auth_token().to_string();
    let listener = tokio::net::UnixListener::bind(&socket).expect("daemon socket");
    let daemon_target = target.clone();
    let accept_task = tokio::spawn(async move {
        let mut joins = Vec::new();
        for _ in 0..4 {
            let (stream, _addr) = listener.accept().await.expect("accept daemon client");
            let daemon_target = daemon_target.clone();
            let token = token.clone();
            joins.push(tokio::spawn(async move {
                answer_initialize_route_proxy_request(stream, &token, &daemon_target).await
            }));
        }
        let mut projects = Vec::new();
        for join in joins {
            projects.push(join.await.expect("initialize-route handler"));
        }
        projects
    });

    let (mut transport, sender, mut receiver) = tracedecay_mcp::transport::ChannelTransport::new();
    sender
        .send(
            serde_json::to_string(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "clientInfo": {"name": "codex", "version": "test"},
                    "roots": [{"uri": format!("file://{}", target.display()), "name": "target"}]
                }
            }))
            .expect("initialize json"),
        )
        .expect("send initialize");
    sender
        .send(
            serde_json::to_string(&json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "tracedecay_files",
                    "arguments": {"layout": "flat"}
                }
            }))
            .expect("tools/call json"),
        )
        .expect("send tools/call");
    sender
        .send(
            serde_json::to_string(&json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "initialize",
                "params": {
                    "clientInfo": {"name": "codex", "version": "test"}
                }
            }))
            .expect("reinitialize json"),
        )
        .expect("send reinitialize");
    sender
        .send(
            serde_json::to_string(&json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "tracedecay_files",
                    "arguments": {"layout": "flat"}
                }
            }))
            .expect("post-reinitialize tools/call json"),
        )
        .expect("send post-reinitialize tools/call");

    let handshake = DaemonHandshake {
        project_path: Some(active.clone()),
        allow_initialize_root_routing: true,
        client_identity,
        ..test_handshake_defaults()
    };
    let proxy_socket = socket.clone();
    let proxy = tokio::spawn(async move {
        crate::daemon::core_proxy::proxy_transport_to_daemon(
            &proxy_socket,
            &handshake,
            None,
            &mut transport,
        )
        .await
    });
    let responses = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        let mut responses = Vec::new();
        while responses.len() < 4 {
            responses.push(receiver.recv().await.expect("proxy response"));
        }
        responses
    })
    .await
    .expect("proxy transport timed out");
    drop(sender);
    tokio::time::timeout(std::time::Duration::from_secs(2), proxy)
        .await
        .expect("proxy exit timed out")
        .expect("proxy task")
        .expect("proxy transport");
    let response_project = |id| {
        responses
            .iter()
            .map(|line| serde_json::from_str::<Value>(line.trim()).expect("response json"))
            .find(|response| response["id"] == json!(id))
            .and_then(|response| response["result"]["project"].as_str().map(str::to_string))
    };
    let target = target.display().to_string();
    let active = active.display().to_string();
    assert_eq!(response_project(1).as_deref(), Some(target.as_str()));
    assert_eq!(response_project(2).as_deref(), Some(target.as_str()));
    assert_eq!(response_project(3).as_deref(), Some(active.as_str()));
    assert_eq!(response_project(4).as_deref(), Some(active.as_str()));

    let served_projects = await_test_task(accept_task, "daemon accept task").await;
    assert_eq!(
        served_projects,
        vec![
            Some(active.clone()),
            Some(target),
            Some(active.clone()),
            Some(active),
        ]
    );
}

/// One connection of a daemon whose repository discovery for the client's
/// initialize root is still blocked, as after a restart: a routed `initialize`
/// is answered with the retryable deferral until `discovered` is set, an
/// unrouted one with the static bootstrap, and a tool call reports the
/// project it was routed to.
#[cfg(unix)]
async fn answer_deferred_route_proxy_request(
    stream: tokio::net::UnixStream,
    expected_token: &str,
    daemon_target: &std::path::Path,
    discovered: &std::sync::atomic::AtomicBool,
) {
    let (reader, mut writer) = stream.into_split();
    let mut lines = tokio::io::BufReader::new(reader).lines();
    let handshake = read_authenticated_handshake(&mut lines, expected_token).await;
    let request_line = lines
        .next_line()
        .await
        .expect("read request")
        .expect("request line");
    let request: Value = serde_json::from_str(&request_line).expect("request json");
    let routed_initialize =
        request["method"] == json!("initialize") && handshake.allow_initialize_root_routing;
    let response = if routed_initialize && !discovered.load(std::sync::atomic::Ordering::SeqCst) {
        json!({
            "jsonrpc": "2.0",
            "id": request["id"].clone(),
            "error": {
                "code": -32603,
                "message": "repository discovery is deferred",
                "data": {
                    "reason_code": tracedecay_runtime_core::git_discovery::REPOSITORY_DISCOVERY_DEFERRED_REASON_CODE,
                    "retryable": true,
                    "kind": "project_route"
                }
            }
        })
    } else if request["method"] == json!("initialize") {
        let mut result = json!({
            "protocolVersion": "2025-06-18",
            "serverInfo": {"name": "tracedecay", "version": "test"},
            "capabilities": {"tools": {}}
        });
        if routed_initialize {
            result["_meta"]["tracedecayInitializeRoute"] = json!({
                "projectPath": daemon_target,
                "allowInit": false,
            });
        }
        json!({"jsonrpc": "2.0", "id": request["id"].clone(), "result": result})
    } else {
        json!({
            "jsonrpc": "2.0",
            "id": request["id"].clone(),
            "result": {
                "project": handshake.project_path.as_ref().map(|path| path.display().to_string())
            }
        })
    };
    writer
        .write_all(
            serde_json::to_string(&response)
                .expect("response json")
                .as_bytes(),
        )
        .await
        .expect("write response");
    writer.write_all(b"\n").await.expect("write newline");
    writer.shutdown().await.expect("shutdown fake daemon");
}

/// The proxy's next answer to the host, which must arrive well inside a host's
/// connect timeout.
#[cfg(unix)]
async fn next_host_response(receiver: &mut tokio::sync::mpsc::UnboundedReceiver<String>) -> Value {
    let line = tokio::time::timeout(std::time::Duration::from_secs(2), receiver.recv())
        .await
        .expect("the host must be answered well inside its connect timeout")
        .expect("proxy response");
    serde_json::from_str::<Value>(line.trim()).expect("response json")
}

/// A restarted daemon whose repository discovery for the initialize root is
/// still blocked must not fail the MCP host's connect.
///
/// RED: the proxy retried the deferred routed `initialize` for the whole
/// project-open grace and then forwarded the error, so the host's own connect
/// timeout fired first and it cached the server as failed for 15 minutes
/// (`Connection failed (-32603): repository discovery ... is deferred`). The
/// host now gets the static `initialize` at once; calls made while the route
/// is still deferred get that typed retryable error under their own id rather
/// than being served for the wrong project; and the first call after
/// discovery resolves is routed to the initialize root.
#[cfg(unix)]
#[tokio::test]
async fn deferred_initialize_route_never_fails_the_host_connect() {
    let dir = TempDir::new().expect("temp dir");
    let temp_root = dir.path().canonicalize().expect("canonical temp dir");
    let active = temp_root.join("active");
    let target = temp_root.join("target");
    std::fs::create_dir_all(&active).expect("active root");
    std::fs::create_dir_all(&target).expect("target root");
    let socket = temp_root.join("daemon.sock");
    let authority = seed_socket_authority(&socket);
    let token = authority.auth_token().to_string();
    let listener = tokio::net::UnixListener::bind(&socket).expect("daemon socket");
    let discovered = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let daemon_target = target.clone();
    let daemon_discovered = std::sync::Arc::clone(&discovered);
    let accept_task = tokio::spawn(async move {
        loop {
            let (stream, _addr) = listener.accept().await.expect("accept daemon client");
            let daemon_target = daemon_target.clone();
            let token = token.clone();
            let discovered = std::sync::Arc::clone(&daemon_discovered);
            tokio::spawn(async move {
                answer_deferred_route_proxy_request(stream, &token, &daemon_target, &discovered)
                    .await;
            });
        }
    });

    let (mut transport, sender, mut receiver) = tracedecay_mcp::transport::ChannelTransport::new();
    let handshake = DaemonHandshake {
        project_path: Some(active.clone()),
        allow_initialize_root_routing: true,
        client_identity: test_client_identity_for(temp_root.join("profile")),
        ..test_handshake_defaults()
    };
    let proxy_socket = socket.clone();
    let proxy = tokio::spawn(async move {
        crate::daemon::core_proxy::proxy_transport_to_daemon(
            &proxy_socket,
            &handshake,
            None,
            &mut transport,
        )
        .await
    });
    let send = |value: Value| {
        sender
            .send(serde_json::to_string(&value).expect("request json"))
            .expect("send host request");
    };
    let tool_call = |id: i64| {
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": {"name": "tracedecay_files", "arguments": {"layout": "flat"}}
        })
    };

    send(json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "clientInfo": {"name": "claude-code", "version": "test"},
            "roots": [{"uri": format!("file://{}", target.display()), "name": "target"}]
        }
    }));
    let initialized = next_host_response(&mut receiver).await;
    assert_eq!(initialized["id"], json!(1));
    assert!(
        initialized.get("error").is_none() && initialized["result"]["serverInfo"].is_object(),
        "a deferred project route must not fail initialize: {initialized}"
    );

    send(tool_call(2));
    let deferred = next_host_response(&mut receiver).await;
    assert_eq!(deferred["id"], json!(2));
    assert_eq!(
        deferred.pointer("/error/data/reason_code"),
        Some(&json!(
            tracedecay_runtime_core::git_discovery::REPOSITORY_DISCOVERY_DEFERRED_REASON_CODE
        )),
        "a call made while the route is deferred gets the typed retryable error: {deferred}"
    );
    assert_eq!(
        deferred.pointer("/error/data/retryable"),
        Some(&json!(true))
    );

    discovered.store(true, std::sync::atomic::Ordering::SeqCst);
    send(tool_call(3));
    let routed = next_host_response(&mut receiver).await;
    assert_eq!(routed["id"], json!(3));
    assert_eq!(
        routed["result"]["project"],
        json!(target.display().to_string()),
        "once discovery resolves, calls are routed to the initialize root"
    );

    drop(sender);
    tokio::time::timeout(std::time::Duration::from_secs(2), proxy)
        .await
        .expect("proxy exit timed out")
        .expect("proxy task")
        .expect("proxy transport");
    accept_task.abort();
}

/// A `tracedecay serve` process must not outlive the MCP client that owns it.
///
/// RED (before the drain bound): the client disconnects while a request is in
/// flight, the daemon never answers, and `proxy_host_input_to_daemon` awaited
/// that request unconditionally, the serve process stayed alive forever,
/// holding its stdio fds and daemon connection. That is the shape of a
/// long-lived orphan serve.
#[cfg(unix)]
#[tokio::test]
async fn disconnected_client_does_not_outlive_a_daemon_that_never_answers() {
    let dir = TempDir::new().expect("temp dir");
    let socket = dir.path().join("daemon.sock");
    let _authority = seed_socket_authority(&socket);
    let listener = tokio::net::UnixListener::bind(&socket).expect("bind fake daemon socket");
    // A wedged daemon: it keeps accepting, so every liveness probe succeeds,
    // and it never answers the request it was handed.
    let daemon = tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((stream, _addr)) = listener.accept().await {
            held.push(stream);
        }
    });

    let (mut transport, sender, mut receiver) = tracedecay_mcp::transport::ChannelTransport::new();
    let proxy_socket = socket.clone();
    let proxy = tokio::spawn(async move {
        crate::daemon::core_proxy::proxy_transport_to_daemon_with_drain_bound(
            &proxy_socket,
            &test_handshake_defaults(),
            None,
            &mut transport,
            Some(std::time::Duration::from_millis(250)),
            super::super::tool_surface::ToolSurface::new(true, None).expect("tool surface"),
            tokio::sync::watch::channel(false).1,
        )
        .await
    });

    sender
        .send(
            serde_json::to_string(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/list"
            }))
            .expect("request json"),
        )
        .expect("send request");
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    // The owning MCP client disconnects while that request is still in flight.
    drop(sender);

    // The property under test is *termination*: before the drain bound this
    // future never resolved, which is exactly a `tracedecay serve` process
    // outliving its client and holding its fds and daemon connection.
    tokio::time::timeout(std::time::Duration::from_secs(5), proxy)
        .await
        .expect("a disconnected proxy must shut down instead of outliving its client")
        .expect("proxy task")
        .expect("shutdown after a client disconnect is not itself a transport failure");

    // The wedged request is reported truthfully rather than silently dropped.
    let reported = receiver.recv().await.expect("shutdown reports the request");
    let reported: Value = serde_json::from_str(reported.trim()).expect("response json");
    let message = reported["error"]["message"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    assert!(
        message.contains("disconnected"),
        "shutdown must name the client disconnect, got: {message}"
    );

    daemon.abort();
}

/// The post-disconnect drain must still *produce* the response a batch client
/// asked for. `echo request | tracedecay serve` closes stdin the instant it
/// finishes writing, so EOF races the in-flight request every time; bounding
/// that wait must not turn batch usage into a silent no-output run. Runs on the
/// production entry point, so it also covers the real
/// `DAEMON_TOOL_RESPONSE_GRACE` default.
#[cfg(unix)]
#[tokio::test]
async fn batch_client_closing_stdin_immediately_still_receives_its_response() {
    let dir = TempDir::new().expect("temp dir");
    let socket = dir.path().join("daemon.sock");
    let authority = seed_socket_authority(&socket);
    let token = authority.auth_token().to_string();
    let listener = tokio::net::UnixListener::bind(&socket).expect("bind fake daemon socket");
    let daemon = tokio::spawn(async move { answer_one_proxy_request(listener, &token, 7).await });

    let (mut transport, sender, mut receiver) = tracedecay_mcp::transport::ChannelTransport::new();
    let proxy_socket = socket.clone();
    let proxy = tokio::spawn(async move {
        crate::daemon::core_proxy::proxy_transport_to_daemon(
            &proxy_socket,
            &test_handshake_defaults(),
            None,
            &mut transport,
        )
        .await
    });

    sender
        .send(
            serde_json::to_string(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/list"
            }))
            .expect("request json"),
        )
        .expect("send request");
    drop(sender);

    let response = tokio::time::timeout(std::time::Duration::from_secs(5), receiver.recv())
        .await
        .expect("batch response timed out")
        .expect("batch response");
    let response: Value = serde_json::from_str(response.trim()).expect("response json");
    assert_eq!(response["result"]["generation"], json!(7));

    await_test_task(proxy, "batch proxy task")
        .await
        .expect("proxy transport");
    await_test_task(daemon, "batch daemon task").await;
}

/// A `tools/call` result body for the fake daemon.
#[cfg(unix)]
fn call_result(request: &Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": request["id"],
        "result": {
            "content": [{"type": "text", "text": "no match for proxy window"}],
            "structuredContent": {"matches": []},
        }
    })
}

/// A `tools/call` request for the fake host.
#[cfg(unix)]
fn tool_call_request(id: i64, tool: &str, arguments: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/call",
        "params": {"name": tool, "arguments": arguments}
    })
}

/// Answers `calls` proxied requests, one connection each, mapping each
/// request through `respond`, and returns the exact lines it wrote.
#[cfg(unix)]
async fn answer_proxy_requests(
    listener: tokio::net::UnixListener,
    token: &str,
    calls: usize,
    respond: impl Fn(&Value) -> Value + Send + 'static,
) -> Vec<String> {
    let mut written = Vec::new();
    for _ in 0..calls {
        let (stream, _addr) = listener.accept().await.expect("accept proxied client");
        let (reader, mut writer) = stream.into_split();
        let mut lines = tokio::io::BufReader::new(reader).lines();
        read_authenticated_handshake(&mut lines, token).await;
        let request_line = lines
            .next_line()
            .await
            .expect("read request")
            .expect("request line");
        let request: Value = serde_json::from_str(&request_line).expect("request json");
        let response = serde_json::to_string(&respond(&request)).expect("response json");
        writer
            .write_all(response.as_bytes())
            .await
            .expect("write response");
        writer.write_all(b"\n").await.expect("write newline");
        writer.shutdown().await.expect("shutdown fake daemon");
        written.push(response);
    }
    written
}

/// Sends each `(request, lines)` pair through one serve session, reading
/// `lines` host response lines per request while the fake daemon answers
/// `daemon_calls` connections with `respond`. Returns what the daemon wrote
/// and what the host received.
#[cfg(unix)]
async fn requests_through_proxy(
    repeated_query_hints: bool,
    daemon_calls: usize,
    respond: impl Fn(&Value) -> Value + Send + 'static,
    requests: Vec<(Value, usize)>,
) -> (Vec<String>, Vec<String>) {
    let dir = TempDir::new().expect("temp dir");
    let socket = dir.path().join("daemon.sock");
    let authority = seed_socket_authority(&socket);
    let token = authority.auth_token().to_string();
    let listener = tokio::net::UnixListener::bind(&socket).expect("bind fake daemon socket");
    let daemon = tokio::spawn(async move {
        answer_proxy_requests(listener, &token, daemon_calls, respond).await
    });

    let (mut transport, sender, mut receiver) = tracedecay_mcp::transport::ChannelTransport::new();
    let proxy_socket = socket.clone();
    let proxy = tokio::spawn(async move {
        crate::daemon::core_proxy::proxy_transport_to_daemon_with_drain_bound(
            &proxy_socket,
            &test_handshake_defaults(),
            None,
            &mut transport,
            None,
            super::super::tool_surface::ToolSurface::new(false, None).expect("tool surface"),
            tokio::sync::watch::channel(repeated_query_hints).1,
        )
        .await
    });

    let mut received = Vec::new();
    for (request, lines) in requests {
        sender.send(request.to_string()).expect("send request");
        for _ in 0..lines {
            let response = tokio::time::timeout(std::time::Duration::from_secs(2), receiver.recv())
                .await
                .expect("proxy response timed out")
                .expect("proxy response");
            received.push(response.trim_end().to_owned());
        }
    }
    drop(sender);
    await_test_task(proxy, "repeated query proxy task")
        .await
        .expect("proxy transport");
    let written = await_test_task(daemon, "repeated query daemon task").await;
    (written, received)
}

/// Sends the same `tools/call` twice through one serve session and returns
/// what the daemon wrote and what the host received.
#[cfg(unix)]
async fn repeated_tool_call_through_proxy(
    repeated_query_hints: bool,
) -> (Vec<String>, Vec<String>) {
    requests_through_proxy(
        repeated_query_hints,
        2,
        call_result,
        [1, 2]
            .into_iter()
            .map(|id| {
                (
                    tool_call_request(id, "tracedecay_search", json!({"query": "proxy window"})),
                    1,
                )
            })
            .collect(),
    )
    .await
}

#[cfg(unix)]
#[tokio::test]
async fn repeated_query_hints_reach_the_host_only_when_enabled() {
    let (written, received) = repeated_tool_call_through_proxy(false).await;
    assert_eq!(
        received, written,
        "disabled hints must not touch a response"
    );

    let (written, received) = repeated_tool_call_through_proxy(true).await;
    assert_eq!(
        received[0], written[0],
        "a first call has nothing to repeat"
    );
    let repeat: Value = serde_json::from_str(&received[1]).expect("response json");
    let content = repeat["result"]["content"].as_array().expect("content");
    assert_eq!(content.len(), 2, "{repeat}");
    assert_eq!(content[0]["text"], json!("no match for proxy window"));
    assert_eq!(
        repeat["result"]["structuredContent"],
        json!({"matches": []})
    );
    let hint = content[1]["text"].as_str().unwrap_or_default();
    assert!(
        hint.starts_with("tracedecay_repeated_query: this tracedecay_search call shares 100%"),
        "{hint}"
    );
}

/// A call to a tool the host still sees as a stub is one of this session's
/// `tools/call`s too: hydration composes with the window, and a repeat still
/// takes a hint. Guard against the tool path this feature would otherwise
/// bypass.
#[cfg(unix)]
#[tokio::test]
async fn repeated_stub_calls_are_also_tracked_and_hinted() {
    let respond = |request: &Value| {
        if request["method"] == json!("tools/list") {
            json!({
                "jsonrpc": "2.0",
                "id": request["id"],
                "result": {"tools": [
                    {"name": "tracedecay_signature", "description": "Read a symbol signature. More.",
                     "inputSchema": {"type": "object", "properties": {"node_id": {"type": "string"}}}},
                ]}
            })
        } else {
            call_result(request)
        }
    };
    let requests = vec![
        (
            json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}),
            1,
        ),
        // The first stub call hydrates the tool and announces
        // notifications/tools/list_changed after its result.
        (
            tool_call_request(2, "tracedecay_signature", json!({"node_id": "session"})),
            2,
        ),
        (
            tool_call_request(3, "tracedecay_signature", json!({"node_id": "session"})),
            1,
        ),
    ];
    let (_written, received) = requests_through_proxy(true, 3, respond, requests).await;

    let notification: Value = serde_json::from_str(&received[2]).expect("notification json");
    assert_eq!(
        notification["method"],
        json!("notifications/tools/list_changed")
    );

    let repeat: Value = serde_json::from_str(&received[3]).expect("response json");
    let content = repeat["result"]["content"].as_array().expect("content");
    let hint = content
        .last()
        .and_then(|block| block["text"].as_str())
        .unwrap_or_default();
    assert!(
        hint.starts_with("tracedecay_repeated_query: this tracedecay_signature call shares 100%"),
        "{hint}"
    );
}

/// `initialize` can re-route this session to another project. Calls from the
/// previous route must not flag the first queries of the next: the window
/// clears on the initialize request.
#[cfg(unix)]
#[tokio::test]
async fn an_initialize_forgets_the_calls_before_it() {
    let respond = |request: &Value| {
        if request["method"] == json!("initialize") {
            json!({
                "jsonrpc": "2.0",
                "id": request["id"],
                "result": {
                    "protocolVersion": "2025-06-18",
                    "capabilities": {},
                    "serverInfo": {"name": "tracedecay", "version": "test"},
                    "_meta": {"tracedecayInitializeRoute": {
                        "projectPath": "/elsewhere/project",
                        "allowInit": false,
                    }},
                }
            })
        } else {
            call_result(request)
        }
    };
    let search = || tool_call_request(0, "tracedecay_search", json!({"query": "proxy window"}));
    let mut requests = vec![
        (
            {
                let mut request = search();
                request["id"] = json!(1);
                request
            },
            1,
        ),
        (
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-06-18",
                    "capabilities": {},
                    "clientInfo": {"name": "test-host", "version": "0"},
                }
            }),
            1,
        ),
        (
            {
                let mut request = search();
                request["id"] = json!(3);
                request
            },
            1,
        ),
        (
            {
                let mut request = search();
                request["id"] = json!(4);
                request
            },
            1,
        ),
    ];
    let (written, received) = requests_through_proxy(true, 4, respond, requests.split_off(0)).await;

    assert_eq!(
        received[0], written[0],
        "a first call has nothing to repeat"
    );
    assert_eq!(
        received[2], written[2],
        "the new project's first call must not repeat the old project's calls"
    );
    let repeat: Value = serde_json::from_str(&received[3]).expect("response json");
    let content = repeat["result"]["content"].as_array().expect("content");
    let hint = content
        .last()
        .and_then(|block| block["text"].as_str())
        .unwrap_or_default();
    assert!(
        hint.contains("tracedecay_search call 1 call earlier"),
        "calls after initialize still count: {hint}"
    );
}

/// A tool result with `isError: true` already reports the failure; appending
/// a repeat hint would misreport it. The failed call still takes a window
/// slot, but an identical call after it is compared with the earlier success.
#[cfg(unix)]
#[tokio::test]
async fn a_failed_tool_call_gets_no_hint_but_still_counts() {
    let respond = |request: &Value| {
        let mut result = call_result(request);
        if request["id"] == json!(2) {
            result["result"]["isError"] = json!(true);
        }
        result
    };
    let requests = [1, 2, 3]
        .into_iter()
        .map(|id| {
            (
                tool_call_request(id, "tracedecay_search", json!({"query": "proxy window"})),
                1,
            )
        })
        .collect();
    let (written, received) = requests_through_proxy(true, 3, respond, requests).await;

    assert_eq!(
        received[1], written[1],
        "an isError result is never rewritten"
    );
    let repeat: Value = serde_json::from_str(&received[2]).expect("response json");
    let content = repeat["result"]["content"].as_array().expect("content");
    let hint = content
        .last()
        .and_then(|block| block["text"].as_str())
        .unwrap_or_default();
    assert!(
        hint.contains("tracedecay_search call 2 calls earlier"),
        "a failed call is no repeat target but still counts in the window: {hint}"
    );
}
