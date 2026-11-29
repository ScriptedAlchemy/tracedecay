use super::super::branch_admin::StoreAdministration;
use super::super::database_owner_registry::DatabaseOwnerRegistry;
#[cfg(unix)]
#[cfg(unix)]
use super::super::engine::DaemonEngine;
#[cfg(unix)]
use super::super::project_open_admission::store_owner_key_from_paths;
use super::super::project_open_admission::{ProjectRouteKey, ProjectServerKey};
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use tracedecay_daemon_protocol::DaemonHandshake;
use tracedecay_session_runtime::StoreOwnerKey;

use super::*;
use crate::daemon::project_open_admission::ProjectServerRequirement;

#[cfg(unix)]
#[derive(Clone, Copy)]
enum ProjectGitState {
    Unborn,
    Committed,
}

#[cfg(unix)]
async fn assert_fresh_project_open_owners(label: &str, git_state: ProjectGitState) {
    let temp = TempDir::new().expect("project-open owners fixture");
    let project = temp.path().join("project");
    let profile_root = temp.path().join("profile");
    std::fs::create_dir_all(project.join("src")).expect("project-open owners project");
    std::fs::write(project.join("src/main.rs"), "fn main() {}\n")
        .expect("project-open owners source");
    let client_identity = test_client_identity_for(profile_root.clone());
    initialize_test_project(&project, &client_identity).await;
    git(&project, &["init", "--quiet", "--initial-branch=main"]);
    if matches!(git_state, ProjectGitState::Unborn) {
        assert_eq!(
            git(&project, &["symbolic-ref", "--quiet", "HEAD"]),
            "refs/heads/main",
            "unborn fixture must use its explicit default branch"
        );
        let resolved_head = Command::new("git")
            .args(["rev-parse", "--verify", "HEAD"])
            .current_dir(&project)
            .output()
            .expect("verify unborn HEAD");
        assert!(
            !resolved_head.status.success(),
            "unborn fixture must not have a commit"
        );
    }
    if matches!(git_state, ProjectGitState::Committed) {
        git(&project, &["add", "--all"]);
        git(&project, &["commit", "--quiet", "-m", "test: initial"]);
    }
    let handshake = DaemonHandshake {
        project_path: Some(project.clone()),
        client_identity,
        ..test_handshake_defaults()
    };
    let _database_scope = enter_test_daemon_database_scope(&profile_root, label);
    let engine = test_daemon_engine_for_profile(&profile_root);
    let server = engine
        .project_server(&handshake)
        .await
        .expect("fresh project-open owners");
    let graph = server.cg_snapshot().await;
    let canonical_project = graph.project_root().to_path_buf();
    let replay_root = graph.hook_store_layout().data_root.clone();

    assert!(
        engine
            .invocation
            .service
            .lsp_owner(Some(&canonical_project))
            .await
            .is_some(),
        "fresh project open must retain its LSP owner"
    );
    // Project open publishes the route as soon as its owners are registered and
    // lets the cold code-index mount finish behind it, so the feedback cycle,
    // which is minted against a sealed generation, arrives with that
    // generation rather than inside the open. Sampling the instant the open
    // returns therefore measures mount latency, not ownership. Wait for the
    // deferred mount for the one Git state that must reach it; an unborn HEAD
    // refuses synchronously (`register_project_open_dependent_owners` returns
    // before any feedback work), so its absence is already settled.
    let feedback_cycle = match git_state {
        ProjectGitState::Committed => {
            tokio::time::timeout(std::time::Duration::from_secs(90), async {
                loop {
                    if let Some(cycle) = engine
                        .invocation
                        .service
                        .feedback_cycle(Some(&canonical_project))
                        .await
                    {
                        return cycle;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                }
            })
            .await
            .ok()
        }
        ProjectGitState::Unborn => {
            engine
                .invocation
                .service
                .feedback_cycle(Some(&canonical_project))
                .await
        }
    };
    assert_eq!(
        feedback_cycle.is_some(),
        matches!(git_state, ProjectGitState::Committed),
        "feedback cycle presence must follow exact committed Git identity for {}",
        canonical_project.display(),
    );
    assert!(
        crate::daemon::hook_v2_replay_consumer::hook_v2_replay_consumer_registered(&replay_root),
        "fresh project open must start Hook V2 replay"
    );
    let graph_weak = Arc::downgrade(&graph);
    drop((feedback_cycle, graph, server));
    let shutdown = engine.shutdown_all().await;
    assert!(
        shutdown.project_servers.is_clean(),
        "project servers must release every production database owner: {shutdown:?}"
    );
    assert!(
        shutdown.background.unfinished().is_empty(),
        "terminal graph shutdown must close every production holder: {shutdown:?}"
    );
    assert!(
        graph_weak.upgrade().is_none(),
        "daemon shutdown must release the project graph retained by Hook V2 replay"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn fresh_committed_project_open_mounts_feedback_before_lsp() {
    assert_fresh_project_open_owners("committed-project-open-owners", ProjectGitState::Committed)
        .await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cold_project_shutdown_joins_every_production_graph_holder() {
    let temp = TempDir::new().expect("cold shutdown fixture");
    let project = temp.path().join("project");
    let profile_root = temp.path().join("profile");
    std::fs::create_dir_all(project.join("src")).expect("cold shutdown project");
    std::fs::write(project.join("src/main.rs"), "fn main() {}\n").expect("cold shutdown source");
    let client_identity = test_client_identity_for(profile_root.clone());
    initialize_test_project(&project, &client_identity).await;
    git(&project, &["init", "--quiet", "--initial-branch=main"]);
    git(&project, &["add", "--all"]);
    git(&project, &["commit", "--quiet", "-m", "test: initial"]);
    let canonical_project = project.canonicalize().expect("canonical project root");
    let handshake = DaemonHandshake {
        project_path: Some(canonical_project.clone()),
        client_identity,
        ..test_handshake_defaults()
    };
    let _database_scope =
        enter_test_daemon_database_scope(&profile_root, "cold-production-owner-shutdown");
    let engine = test_daemon_engine_for_profile(&profile_root);
    let (cold_commit_entered, release_cold_commit) =
        tracedecay_code_index_runtime::CodeIndexSchedulerRegistryV1::pause_next_cold_mount_before_final_commit(
            canonical_project,
        );
    let lifecycle = engine.lifecycle.clone();
    let server = engine
        .project_server(&handshake)
        .await
        .expect("cold project server");
    let graph = server.cg_snapshot().await;
    let graph_weak = Arc::downgrade(&graph);
    drop(graph);
    drop(server);
    tokio::time::timeout(std::time::Duration::from_secs(20), cold_commit_entered)
        .await
        .expect("cold mount must reach final commit")
        .expect("cold mount final-commit gate sender");

    let shutdown = tokio::spawn(async move { engine.shutdown_all().await });
    lifecycle.wait_for_draining().await;
    release_cold_commit
        .send(())
        .expect("release cold mount during shutdown");
    let shutdown = tokio::time::timeout(std::time::Duration::from_mins(1), shutdown)
        .await
        .expect("daemon shutdown deadline")
        .expect("daemon shutdown task");
    assert!(
        shutdown.project_servers.is_clean(),
        "project servers must release every production database owner: {shutdown:?}"
    );
    assert!(
        shutdown.background.unfinished().is_empty(),
        "terminal graph shutdown must close every production holder: {shutdown:?}"
    );
    assert!(
        graph_weak.upgrade().is_none(),
        "terminal shutdown must release the cold project graph"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn unborn_git_project_open_retains_lsp_and_starts_hook_replay() {
    assert_fresh_project_open_owners("unborn-project-open-owners", ProjectGitState::Unborn).await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn non_git_open_gate_reuses_preflight_identity_during_concurrent_discovery() {
    crate::register_runtime_ports().expect("runtime port registration");
    let temp = TempDir::new().expect("gate fixture");
    let project = temp.path().join("project");
    std::fs::create_dir_all(&project).expect("non-Git project");
    let handshake = DaemonHandshake {
        project_path: Some(project.clone()),
        client_identity: test_client_identity_for(temp.path().join("profile")),
        ..test_handshake_defaults()
    };
    let route = ProjectRouteKey::from_handshake(&project, &handshake).expect("project route");
    let gates =
        tokio::sync::Mutex::new(crate::daemon::project_open_admission::ProjectOpenGates::default());
    let common_dir =
        crate::daemon::project_routing::ensure_checkout_topology_before_admission(&project)
            .await
            .expect("preflight decides this is not a repository");
    assert!(common_dir.is_none());

    // Non-repository topology is not retained. Another reader can start a
    // fresh walk after preflight; gate selection must use the decided identity.
    let mut block =
        tracedecay_runtime_core::git_repository::block_repository_discovery_for_test(&project);
    let probe_path = project.clone();
    let walk = std::thread::spawn(move || {
        tracedecay_runtime_core::git_repository::repository_topology(&probe_path)
    });
    block.wait_entered().await;
    let gate =
        crate::daemon::project_routing::project_open_gate(&gates, &route, common_dir.as_deref())
            .await;
    block.release();
    assert!(walk.join().expect("discovery thread").is_err());
    tracedecay_runtime_core::git_repository::reset_repository_discovery_for_test(&project);

    let same_gate =
        crate::daemon::project_routing::project_open_gate(&gates, &route, common_dir.as_deref())
            .await;
    assert!(Arc::ptr_eq(&gate, &same_gate));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn linked_worktree_open_gates_share_repository_and_isolate_scope() {
    crate::register_runtime_ports().expect("runtime port registration");
    let temp = TempDir::new().expect("gate fixture");
    let project = temp.path().join("project");
    let linked = temp.path().join("linked");
    std::fs::create_dir_all(&project).expect("project directory");
    git(&project, &["init", "--quiet", "--initial-branch=main"]);
    git(
        &project,
        &["commit", "--allow-empty", "--quiet", "-m", "fixture"],
    );
    git(
        &project,
        &[
            "worktree",
            "add",
            "--quiet",
            "--detach",
            linked.to_str().expect("UTF-8 linked path"),
        ],
    );
    let handshake = DaemonHandshake {
        project_path: Some(project.clone()),
        client_identity: test_client_identity_for(temp.path().join("profile")),
        ..test_handshake_defaults()
    };
    let route = ProjectRouteKey::from_handshake(&project, &handshake).expect("primary route");
    let linked_route = ProjectRouteKey::from_handshake(&linked, &handshake).expect("linked route");
    assert_ne!(route, linked_route);
    let common_dir =
        crate::daemon::project_routing::ensure_checkout_topology_before_admission(&project)
            .await
            .expect("primary preflight");
    let linked_common_dir =
        crate::daemon::project_routing::ensure_checkout_topology_before_admission(&linked)
            .await
            .expect("linked preflight");
    assert!(common_dir.is_some());
    assert_eq!(common_dir, linked_common_dir);
    let gates =
        tokio::sync::Mutex::new(crate::daemon::project_open_admission::ProjectOpenGates::default());
    let gate =
        crate::daemon::project_routing::project_open_gate(&gates, &route, common_dir.as_deref())
            .await;
    let linked_gate = crate::daemon::project_routing::project_open_gate(
        &gates,
        &linked_route,
        linked_common_dir.as_deref(),
    )
    .await;
    assert!(Arc::ptr_eq(&gate, &linked_gate));

    let mut scoped_route = linked_route;
    scoped_route.scope_prefix = Some("other-scope".to_owned());
    let scoped_gate = crate::daemon::project_routing::project_open_gate(
        &gates,
        &scoped_route,
        linked_common_dir.as_deref(),
    )
    .await;
    assert!(!Arc::ptr_eq(&gate, &scoped_gate));
    tracedecay_runtime_core::git_repository::reset_repository_discovery_for_test(&project);
    tracedecay_runtime_core::git_repository::reset_repository_discovery_for_test(&linked);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn project_server_cache_hit_skips_open_and_singleflights_first_miss() {
    const PARALLEL_CLIENT_IDENTITIES: usize = 16;
    let temp = TempDir::new().expect("temp dir");
    let project = temp.path().join("project");
    let project_alias = temp.path().join("project-alias");
    let profile_root = temp.path().join("profile");
    std::fs::create_dir_all(project.join("src")).expect("project dir");
    std::fs::write(project.join("src/main.rs"), "fn main() {}\n").expect("project source");
    std::os::unix::fs::symlink(&project, &project_alias).expect("project alias");
    let client_identity = test_client_identity_for(profile_root.clone());
    initialize_test_project(&project, &client_identity).await;

    let direct = DaemonHandshake {
        project_path: Some(project.clone()),
        client_identity: client_identity.clone(),
        ..test_handshake_defaults()
    };
    let aliased = DaemonHandshake {
        project_path: Some(project_alias),
        client_identity,
        ..test_handshake_defaults()
    };
    let _database_scope = tracedecay_runtime_core::db::enter_daemon_database_scope(
        &profile_root,
        1,
        "project-server-cache-test",
    )
    .expect("daemon database scope");
    let engine = test_daemon_engine_for_profile(&profile_root);
    let direct_route =
        crate::daemon::project_open_admission::ProjectRouteKey::from_handshake(&project, &direct)
            .unwrap();
    let alias_route = crate::daemon::project_open_admission::ProjectRouteKey::from_handshake(
        &project.canonicalize().expect("canonical project"),
        &aliased,
    )
    .unwrap();
    assert_eq!(
        direct_route, alias_route,
        "aliases must share one route gate"
    );

    tracedecay_runtime_core::git_repository::hold_repository_discovery_clock_for_test(&project);
    let (direct_server, alias_server) = Box::pin(async {
        tokio::join!(
            engine.project_server(&direct),
            engine.project_server(&aliased)
        )
    })
    .await;
    let direct_server = direct_server.expect("direct project server");
    let alias_server = alias_server.expect("aliased project server");
    assert!(std::sync::Arc::ptr_eq(&direct_server, &alias_server));
    assert_eq!(
        engine
            .project_open_attempts
            .load(std::sync::atomic::Ordering::Relaxed),
        1,
        "canonical aliases must singleflight the first project open"
    );
    while engine
        .automation_config_probe_attempts
        .load(std::sync::atomic::Ordering::Relaxed)
        == 0
    {
        tokio::task::yield_now().await;
    }
    engine
        .automation_config_probe_attempts
        .store(0, std::sync::atomic::Ordering::Relaxed);

    let cached = engine
        .project_server(&direct)
        .await
        .expect("cached project server");
    assert!(std::sync::Arc::ptr_eq(&direct_server, &cached));
    assert_eq!(
        engine
            .project_open_attempts
            .load(std::sync::atomic::Ordering::Relaxed),
        1,
        "cache hits must return before opening project databases"
    );
    assert_eq!(
        engine
            .automation_config_probe_attempts
            .load(std::sync::atomic::Ordering::Relaxed),
        0,
        "cache hits must not re-probe unchanged automation config"
    );
    for client_index in 0..PARALLEL_CLIENT_IDENTITIES {
        let mut client = direct.clone();
        client.client_instance_id = format!("{client_index:032x}");
        let shared = engine
            .project_server(&client)
            .await
            .expect("same-worktree client server");
        assert!(std::sync::Arc::ptr_eq(&direct_server, &shared));
    }
    let retained_servers = engine
        .store_administration
        .project_servers()
        .lock()
        .await
        .servers
        .len();
    assert_eq!(retained_servers, 1);
    assert_eq!(
        engine
            .project_open_attempts
            .load(std::sync::atomic::Ordering::Relaxed),
        1
    );
    let released_server = Arc::downgrade(&direct_server);
    drop(cached);
    drop(alias_server);
    drop(direct_server);
    engine.shutdown_all().await;
    assert!(
        released_server.upgrade().is_none(),
        "shutdown must break the server-to-administration ownership cycle"
    );
    tracedecay_runtime_core::git_repository::reset_repository_discovery_for_test(&project);
}

/// A daemon-wide graph listing must not count as a client of the servers it
/// lists. A bounded route bind treats any extra server handle as a lease, so
/// a listing that held handles across its graph reads made an idle server
/// unevictable and refused the open with `project_server_capacity_reached`.
#[cfg(unix)]
#[tokio::test]
async fn mounted_graph_listing_takes_no_server_lease_while_it_reads() {
    let temp = TempDir::new().expect("temp dir");
    let project = temp.path().join("project");
    let profile_root = temp.path().join("profile");
    std::fs::create_dir_all(project.join("src")).expect("project dir");
    std::fs::write(project.join("src/main.rs"), "fn main() {}\n").expect("project source");
    let client_identity = test_client_identity_for(profile_root.clone());
    initialize_test_project(&project, &client_identity).await;
    let handshake = DaemonHandshake {
        project_path: Some(project.clone()),
        client_identity,
        ..test_handshake_defaults()
    };
    let _database_scope = enter_test_daemon_database_scope(&profile_root, "graph-listing-lease");
    let engine = test_daemon_engine_for_profile(&profile_root);
    let server = engine
        .project_server(&handshake)
        .await
        .expect("mount project server");

    engine.lifecycle.begin_draining();
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        engine.lifecycle.wait_for_idle(),
    )
    .await
    .expect("fixture startup owners must release their server handles");
    let startup_lifecycle = DaemonLifecycle::default();
    let startup_server = Arc::clone(&server);
    let (startup_entered, startup_parked) = tokio::sync::oneshot::channel();
    super::super::project_open_orchestration::spawn_lifecycle_automation_scheduler_activation(
        startup_lifecycle.clone(),
        async move {
            startup_entered.send(()).expect("startup owner entered");
            std::future::pending::<()>().await;
            drop(startup_server);
        },
    );
    startup_parked.await.expect("startup owner parked");

    let graph = server.cg_snapshot().await;
    let key = ProjectServerKey::from_open_project(&graph, &handshake).expect("mounted owner key");
    let route = ProjectRouteKey::from_handshake(graph.project_root(), &handshake)
        .expect("mounted route key");
    let server_witness = Arc::downgrade(&server);
    let swap = server.graph_slot().write_owned().await;
    drop(server);
    let mut registry_gate = Some(engine.store_administration.project_servers().lock().await);
    let listing = engine.store_administration.mounted_project_graphs();
    let mut listing = std::pin::pin!(listing);
    let registry_lock = engine.store_administration.project_servers().lock();
    let mut registry_lock = std::pin::pin!(registry_lock);
    // Force the first listing poll to wait for another registry user. Tokio's
    // cooperative budget can also defer it before the held graph slot.
    // Drive both futures with real wakeups: the fair registry mutex admits
    // the listing before this later lock request, then must release it while
    // the graph write guard still prevents the listing from completing.
    let mut registry = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        std::future::poll_fn(|context| {
            assert!(
                std::future::Future::poll(listing.as_mut(), context).is_pending(),
                "the listing parks on the held graph read"
            );
            drop(registry_gate.take());
            std::future::Future::poll(registry_lock.as_mut(), context)
        }),
    )
    .await
    .expect("a parked graph listing must release the registry lock for route binds");
    assert_eq!(registry.servers.len(), 1);
    assert!(
        registry
            .retire_lru_ready_under_graph_pressure(|server| Arc::strong_count(server) > 1)
            .is_err(),
        "the controlled startup handle must deny retirement while the listing is parked"
    );
    assert!(registry.get(&key).is_some());
    startup_lifecycle.begin_draining();
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        startup_lifecycle.wait_for_idle(),
    )
    .await
    .expect("startup owner must release its handle while the listing is parked");
    let (owner, retired) = registry
        .retire_lru_ready_under_graph_pressure(|server| Arc::strong_count(server) > 1)
        .expect("a parked graph listing must not lease the idle server")
        .expect("the idle owner must be eligible for retirement");
    assert_eq!(owner, key.owner);
    assert_eq!(retired.len(), 1);
    let (retired_key, retired_server) = retired.into_iter().next().expect("retired server");
    assert_eq!(retired_key, key);
    assert_eq!(
        Arc::as_ptr(&retired_server),
        server_witness.as_ptr(),
        "retirement must transfer the exact listed server"
    );
    assert!(registry.get(&key).is_none());
    assert!(registry.get_route(&route).is_none());
    registry.insert_route(route, retired_key, retired_server);
    drop(registry);
    drop(swap);
    let listed = listing.await;
    assert_eq!(listed.len(), 1);
    assert!(Arc::ptr_eq(&listed[0], &graph));
    drop((listed, graph));
    engine.shutdown_all().await;
}

/// A mounted route alias answers without re-running registry admission: the
/// retirement/revocation lifecycle owns a mounted server's validity, and only
/// a (re)mount re-enters `ensure_registered_project_route`. A tombstone
/// recorded after the mount therefore refuses the *next mount*, not the
/// already-retained route.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mounted_route_alias_serves_without_readmission_until_retirement() {
    let temp = TempDir::new().expect("temp dir");
    let project = temp.path().join("project");
    let profile_root = temp.path().join("profile");
    std::fs::create_dir_all(project.join("src")).expect("project dir");
    std::fs::write(project.join("src/main.rs"), "fn main() {}\n").expect("project source");
    let client_identity = test_client_identity_for(profile_root.clone());
    initialize_test_project(&project, &client_identity).await;
    let handshake = DaemonHandshake {
        project_path: Some(project.clone()),
        client_identity,
        ..test_handshake_defaults()
    };
    let _database_scope =
        enter_test_daemon_database_scope(&profile_root, "mounted-alias-readmission");
    let engine = test_daemon_engine_for_profile(&profile_root);

    let mounted = engine
        .project_server(&handshake)
        .await
        .expect("mount project server");

    // Recorded *after* the mount and before any retirement: per-request
    // re-admission would refuse the very next call, while lifecycle-owned
    // admission keeps serving the retained route.
    let database = engine
        .store_administration
        .registered_profile_database()
        .await
        .expect("profile database");
    let profile_id = engine
        .store_administration
        .profile_identity()
        .expect("profile identity")
        .profile_id()
        .as_str()
        .to_owned();
    database
        .record_remote_deletion_tombstone(tracedecay_global_db::RemoteDeletionTombstone {
            target: tracedecay_global_db::RemoteDeletionTarget::Account,
            profile_id,
            project_id: None,
            tombstone_id: "tombstone.mounted-alias".to_owned(),
            recorded_at_micros: 1,
            cleanup: tracedecay_global_db::RemoteDeletionCleanupState::Pending,
        })
        .await
        .expect("persist account tombstone");

    let served = engine
        .project_server(&handshake)
        .await
        .expect("a mounted route alias must keep serving until retirement lands");
    assert!(
        std::sync::Arc::ptr_eq(&mounted, &served),
        "the alias hit must return the already-mounted server"
    );
    drop(served);
    drop(mounted);

    // Retirement (owned by the deletion/retirement lifecycle suites) drops
    // the owner entry and every route alias. Drive that transition directly
    // so this test pins only the admission contract: an evicted route
    // re-enters `ensure_registered_project_route`, where the tombstone
    // refuses the re-mount.
    let route = crate::daemon::project_open_admission::ProjectRouteKey::from_handshake(
        &project.canonicalize().expect("canonical project"),
        &handshake,
    )
    .expect("route key");
    {
        let mut servers = engine.store_administration.project_servers().lock().await;
        let key = servers
            .get_route(&route)
            .map(|(key, _)| key.clone())
            .expect("mounted owner bound to route");
        servers
            .remove(&key)
            .expect("retire the mounted owner and its aliases");
    }

    let refused = match engine.project_server(&handshake).await {
        Ok(_) => panic!("re-mount after retirement must re-enter admission and be refused"),
        Err(error) => error,
    };
    assert!(
        refused.to_string().contains("deleted"),
        "refusal must carry the remote-deletion cause, got: {refused}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn interrupted_post_insert_activation_retains_maintenance_ownership() {
    let temp = TempDir::new().expect("temp dir");
    let project = temp.path().join("project");
    let profile_root = temp.path().join("profile");
    std::fs::create_dir_all(project.join("src")).expect("project dir");
    std::fs::write(project.join("src/main.rs"), "fn main() {}\n").expect("source file");
    let client_identity = test_client_identity_for(profile_root.clone());
    initialize_test_project(&project, &client_identity).await;
    let handshake = DaemonHandshake {
        project_path: Some(project),
        client_identity,
        ..test_handshake_defaults()
    };
    let _database_scope = tracedecay_runtime_core::db::enter_daemon_database_scope(
        &profile_root,
        1,
        "interrupted-activation-test",
    )
    .expect("daemon database scope");
    let engine = test_daemon_engine_for_profile(&profile_root);

    let (published_tx, published_rx) = tokio::sync::oneshot::channel();
    let request_engine = engine.clone();
    let request_handshake = handshake.clone();
    let request = tokio::spawn(async move {
        let (_, _, server, inserted) = request_engine
            .store_administration
            .with_writer(|| request_engine.open_project_server(&request_handshake))
            .await
            .expect("insert project server");
        assert!(inserted);
        published_tx.send(()).expect("signal cache publication");
        std::future::pending::<()>().await;
        #[allow(unreachable_code)]
        server
    });
    published_rx.await.expect("cache publication signal");
    request.abort();
    let cancellation = request.await;
    assert!(
        matches!(cancellation, Err(error) if error.is_cancelled()),
        "requesting future must actually be cancelled"
    );
    tokio::time::timeout(std::time::Duration::from_secs(4), async {
        while engine
            .automation_config_probe_attempts
            .load(std::sync::atomic::Ordering::Relaxed)
            == 0
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("daemon-owned maintenance activation timed out");
    assert_eq!(
        engine
            .automation_config_probe_attempts
            .load(std::sync::atomic::Ordering::Relaxed),
        1,
        "cache publication must perform its one initial automation reconciliation"
    );

    engine.shutdown_all().await;
}

#[cfg(unix)]
#[test]
fn store_owner_key_collapses_profile_and_store_aliases() {
    let temp = TempDir::new().expect("temp dir");
    let profile = temp.path().join("profile");
    let store = temp.path().join("store");
    std::fs::create_dir_all(&profile).expect("profile dir");
    std::fs::create_dir_all(&store).expect("store dir");
    let profile_alias = temp.path().join("profile-alias");
    let store_alias = temp.path().join("store-alias");
    std::os::unix::fs::symlink(&profile, &profile_alias).expect("profile alias");
    std::os::unix::fs::symlink(&store, &store_alias).expect("store alias");

    let direct = store_owner_key_from_paths(
        &profile,
        &profile.join("global.db"),
        Some("project-id".to_string()),
        &store,
        &store.join("graph.db"),
    )
    .expect("direct owner");
    let aliased = store_owner_key_from_paths(
        &profile_alias,
        &profile_alias.join("global.db"),
        Some("project-id".to_string()),
        &store_alias,
        &store_alias.join("graph.db"),
    )
    .expect("aliased owner");

    assert_eq!(direct, aliased);
}

#[cfg(unix)]
#[test]
fn parallel_client_instances_share_one_engine_but_scope_and_profile_do_not() {
    const REPRESENTATIVE_CLIENTS: usize = 32;

    let temp = TempDir::new().expect("temp dir");
    let project = temp.path().join("project");
    let profile = temp.path().join("profile");
    let other_profile = temp.path().join("other-profile");
    let store = temp.path().join("store");
    std::fs::create_dir_all(&project).expect("project dir");
    std::fs::create_dir_all(&profile).expect("profile dir");
    std::fs::create_dir_all(&other_profile).expect("other profile dir");
    std::fs::create_dir_all(&store).expect("store dir");

    let owner = store_owner_key_from_paths(
        &profile,
        &profile.join("global.db"),
        Some("project-id".to_string()),
        &store,
        &store.join("graph.db"),
    )
    .expect("owner");
    let shared_key = ProjectServerKey {
        owner: owner.clone(),
        project_root: project.clone(),
        scope_prefix: None,
    };
    let mut registry = DatabaseOwnerRegistry::<Arc<u8>>::default();

    for client_index in 0..REPRESENTATIVE_CLIENTS {
        let mut handshake = test_handshake_defaults();
        handshake.project_path = Some(project.clone());
        handshake.client_identity = test_client_identity_for(profile.clone());
        handshake.client_instance_id = format!("{client_index:032x}");
        let route = ProjectRouteKey::from_handshake(&project, &handshake).expect("route");
        let (_, inserted) =
            registry.bind_or_insert_route(route, shared_key.clone(), Arc::new(client_index as u8));
        assert_eq!(inserted, client_index == 0);
    }

    assert_eq!(
        registry.servers.len(),
        1,
        "transient client identities must not multiply heavy engines"
    );
    eprintln!(
        "same_worktree_retained_engine_proxy unshared_baseline_servers={} shared_servers={} reduction_percent={:.3}",
        REPRESENTATIVE_CLIENTS,
        registry.servers.len(),
        100.0 * (REPRESENTATIVE_CLIENTS - registry.servers.len()) as f64
            / REPRESENTATIVE_CLIENTS as f64
    );

    let scoped_key = ProjectServerKey {
        owner: owner.clone(),
        project_root: project.clone(),
        scope_prefix: Some("private".to_string()),
    };
    let mut scoped = test_handshake_defaults();
    scoped.project_path = Some(project.clone());
    scoped.scope_prefix = Some("private".to_string());
    scoped.client_identity = test_client_identity_for(profile.clone());
    let scoped_route = ProjectRouteKey::from_handshake(&project, &scoped).expect("scoped route");
    let (_, inserted) = registry.bind_or_insert_route(scoped_route, scoped_key, Arc::new(u8::MAX));
    assert!(inserted, "distinct scope must retain an isolated engine");

    let other_owner = store_owner_key_from_paths(
        &other_profile,
        &other_profile.join("global.db"),
        Some("project-id".to_string()),
        &store,
        &store.join("graph.db"),
    )
    .expect("other owner");
    let other_key = ProjectServerKey {
        owner: other_owner,
        project_root: project.clone(),
        scope_prefix: None,
    };
    let mut other = test_handshake_defaults();
    other.project_path = Some(project.clone());
    other.client_identity = test_client_identity_for(other_profile);
    let other_route = ProjectRouteKey::from_handshake(&project, &other).expect("other route");
    let (_, inserted) =
        registry.bind_or_insert_route(other_route, other_key, Arc::new(u8::MAX - 1));
    assert!(inserted, "distinct profile authority must never share");
    assert_eq!(registry.servers.len(), 3);
}

#[cfg(unix)]
#[test]
fn database_owner_registry_rekeys_and_evicts_stale_routes() {
    let owner = StoreOwnerKey {
        profile_root: PathBuf::from("/profile"),
        global_db_path: PathBuf::from("/profile/global.db"),
        project_id: Some("project".to_string()),
        store_root: PathBuf::from("/store"),
        graph_db_path: PathBuf::from("/store/main.db"),
    };
    let old = ProjectServerKey {
        owner: owner.clone(),
        project_root: PathBuf::from("/project"),
        scope_prefix: Some("src".to_string()),
    };
    let mut feature_owner = owner;
    feature_owner.graph_db_path = PathBuf::from("/store/feature.db");
    let new = ProjectServerKey {
        owner: feature_owner,
        project_root: PathBuf::from("/project"),
        scope_prefix: Some("src".to_string()),
    };
    let route = ProjectRouteKey {
        profile_root: PathBuf::from("/profile"),
        global_db_path: PathBuf::from("/profile/global.db"),
        project_path: PathBuf::from("/project"),
        scope_prefix: Some("src".to_string()),
    };
    let mut registry = DatabaseOwnerRegistry::<u8>::default();
    registry.insert(old.clone(), 7);
    registry.bind_route(route.clone(), old.clone());

    assert!(registry.rekey(&old, &new));

    assert!(registry.get(&old).is_none());
    assert_eq!(registry.get(&new), Some(&7));
    assert_eq!(registry.get_route(&route), Some((&new, &7)));

    let mut collision = DatabaseOwnerRegistry::<u8>::default();
    collision.insert(old.clone(), 7);
    collision.insert(new.clone(), 9);
    collision.bind_route(route.clone(), old.clone());
    assert!(!collision.rekey(&old, &new));
    assert!(collision.get(&old).is_none());
    assert_eq!(collision.get(&new), Some(&9));
    assert!(collision.get_route(&route).is_none());
}

/// A failed rekey is terminal for the route: its replacement key could not be
/// taken, so this registration can never serve again. Clearing the fence alone
/// is not enough, the code-index activation mount and the query-authority
/// waiter no longer poll that flag, they hang off the route's own cancellation
/// child. The revocation must cancel it, and must leave the project-open token
/// it descends from alone: that one belongs to the caller, not the route.
#[tokio::test]
async fn failed_rekey_cancels_the_route_waiters_but_not_project_open() {
    let temp = TempDir::new().expect("failed-rekey fixture");
    let project = temp.path().join("project");
    let profile_root = temp.path().join("profile");
    std::fs::create_dir_all(project.join("src")).expect("failed-rekey project");
    std::fs::write(project.join("src/main.rs"), "fn main() {}\n").expect("failed-rekey source");
    let client_identity = test_client_identity_for(profile_root.clone());
    initialize_test_project(&project, &client_identity).await;
    let graph = Arc::new(
        tracedecay_project::project::TraceDecay::open_with_options_for_test(
            &project,
            tracedecay_project::project::TraceDecayOpenOptions {
                profile_root: Some(profile_root.clone()),
                global_db_path: Some(client_identity.global_db_path.clone()),
            },
        )
        .await
        .expect("open failed-rekey project graph"),
    );
    let handshake = DaemonHandshake {
        project_path: Some(project.clone()),
        client_identity,
        ..test_handshake_defaults()
    };
    let fresh_key = crate::daemon::project_open_admission::ProjectServerKey::from_open_project(
        &graph, &handshake,
    )
    .expect("fresh project server key");
    // The route still believes it owns a different physical graph, so the
    // reconciler attempts a rekey; the registry holds no server under that
    // stale key, so the transition fails exactly as an owner collision does.
    let mut stale_key = fresh_key.clone();
    stale_key.owner.graph_db_path = stale_key.owner.graph_db_path.with_file_name("stale.db");
    let owners = Arc::new(tokio::sync::Mutex::new(
        crate::daemon::database_owner_registry::DatabaseOwnerRegistry::default(),
    ));
    let route_registered = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let project_open = tracedecay_runtime_core::cancellation::CancellationToken::new();
    let route_cancellation = project_open.child_token();
    let reconcile = crate::daemon::project_routing::portable_database_owner_reconciler(
        StoreAdministration::with_project_servers(owners),
        Arc::new(tokio::sync::Mutex::new(stale_key)),
        Arc::clone(&route_registered),
        route_cancellation.clone(),
        handshake,
    );

    reconcile(Arc::clone(&graph)).await;

    assert!(
        !route_registered.load(std::sync::atomic::Ordering::Acquire),
        "a failed rekey must revoke the route registration"
    );
    assert!(
        route_cancellation.is_cancelled(),
        "a failed rekey must cancel the route's own waiters"
    );
    assert!(
        !project_open.is_cancelled(),
        "route revocation must not cancel the project-open token it descends from"
    );
}

#[test]
fn database_owner_registry_evicts_lru_idle_and_protects_active_leases() {
    fn key(name: &str) -> ProjectServerKey {
        ProjectServerKey {
            owner: StoreOwnerKey {
                profile_root: PathBuf::from("/profile"),
                global_db_path: PathBuf::from("/profile/global.db"),
                project_id: Some(name.to_string()),
                store_root: PathBuf::from(format!("/store/{name}")),
                graph_db_path: PathBuf::from(format!("/store/{name}/graph.db")),
            },
            project_root: PathBuf::from(format!("/project/{name}")),
            scope_prefix: None,
        }
    }

    fn route(name: &str) -> ProjectRouteKey {
        ProjectRouteKey {
            profile_root: PathBuf::from("/profile"),
            global_db_path: PathBuf::from("/profile/global.db"),
            project_path: PathBuf::from(format!("/project/{name}")),
            scope_prefix: None,
        }
    }

    let now = std::time::Instant::now();
    let oldest = key("oldest-active");
    let idle = key("idle");
    let inserted = key("inserted");
    let blocked = key("blocked");
    let mut registry = DatabaseOwnerRegistry::<Arc<u8>>::default();
    registry.insert_at(
        oldest.clone(),
        Arc::new(1),
        now.checked_sub(std::time::Duration::from_secs(20)).unwrap(),
    );
    registry.bind_route(route("oldest-active"), oldest.clone());
    let idle_server = Arc::new(2);
    let idle_witness = Arc::downgrade(&idle_server);
    registry.insert_at(
        idle.clone(),
        idle_server,
        now.checked_sub(std::time::Duration::from_secs(10)).unwrap(),
    );
    registry.bind_route(route("idle"), idle.clone());
    assert!(registry.mark_ready(&idle));
    assert!(!registry.mark_degraded_core_if(&idle, |_| false));
    assert!(registry.mark_degraded_core_if(&idle, |_| true));
    assert!(registry.get_route(&route("idle")).is_some());
    assert!(
        registry
            .get_route_and_touch_for(&route("idle"), ProjectServerRequirement::SettledCore)
            .is_some(),
        "a failed upgrade must preserve inline graph diagnostics on the retained core"
    );
    assert!(
        registry
            .get_route_and_touch_for(
                &route("idle"),
                ProjectServerRequirement::RegisteredHostIngest
            )
            .is_none()
    );
    let active_lease = Arc::clone(registry.get(&oldest).expect("oldest server"));

    let (server, was_inserted, retired) = registry
        .bind_or_insert_route_bounded(
            route("inserted"),
            inserted.clone(),
            Arc::new(3),
            2,
            |server| Arc::strong_count(server) > 1,
        )
        .expect("idle entry should be evicted");
    assert!(was_inserted);
    assert_eq!(*server, 3);
    assert_eq!(retired.len(), 1, "bounded admission must return one victim");
    assert_eq!(
        &retired[0].0, &idle,
        "retirement must retain the exact victim identity"
    );
    let idle_server = idle_witness
        .upgrade()
        .expect("the returned retirement owns the evicted server");
    assert!(
        Arc::ptr_eq(&retired[0].1, &idle_server),
        "the caller must receive the exact idle server for canonical retirement"
    );
    assert!(registry.get(&idle).is_none());
    assert!(registry.get_route(&route("idle")).is_none());
    assert!(
        Arc::ptr_eq(
            registry
                .get(&oldest)
                .expect("leased server remains registered"),
            &active_lease,
        ),
        "an active lease must protect its exact server from eviction"
    );
    assert!(registry.get(&inserted).is_some());

    let inserted_lease = Arc::clone(registry.get(&inserted).expect("inserted server"));
    assert!(
        registry
            .bind_or_insert_route_bounded(
                route("blocked"),
                blocked.clone(),
                Arc::new(4),
                2,
                |server| Arc::strong_count(server) > 1,
            )
            .is_none(),
        "all leased entries must reject rather than grow or evict"
    );
    assert_eq!(registry.servers.len(), 2);
    assert!(registry.get(&oldest).is_some());
    assert!(registry.get(&inserted).is_some());
    assert!(registry.get(&blocked).is_none());
    assert!(registry.get_route(&route("blocked")).is_none());

    drop(active_lease);
    drop(inserted_lease);
    drop(idle_server);
    drop(retired);

    let reopened = Arc::new(5);
    let (server, was_inserted, retired) = registry
        .bind_or_insert_route_bounded(
            route("idle"),
            idle.clone(),
            Arc::clone(&reopened),
            2,
            |server| Arc::strong_count(server) > 1,
        )
        .expect("the retired identity must be able to reopen");
    assert!(was_inserted);
    assert!(
        Arc::ptr_eq(&server, &reopened),
        "reopen must bind the replacement for the exact evicted identity"
    );
    assert_eq!(retired.len(), 1, "reopen must return its own idle victim");
    assert_eq!(
        &retired[0].0, &oldest,
        "reopen must return the next exact idle identity for retirement"
    );
    assert!(
        Arc::ptr_eq(
            registry
                .get(&idle)
                .expect("reopened identity remains registered"),
            &reopened,
        ),
        "the reopened identity must route to its replacement server"
    );
}

#[test]
fn database_owner_registry_hides_bounded_insert_until_core_publication() {
    let key = ProjectServerKey {
        owner: StoreOwnerKey {
            profile_root: PathBuf::from("/profile"),
            global_db_path: PathBuf::from("/profile/global.db"),
            project_id: Some("pending".to_owned()),
            store_root: PathBuf::from("/store/pending"),
            graph_db_path: PathBuf::from("/store/pending/graph.db"),
        },
        project_root: PathBuf::from("/project/pending"),
        scope_prefix: None,
    };
    let route = ProjectRouteKey {
        profile_root: PathBuf::from("/profile"),
        global_db_path: PathBuf::from("/profile/global.db"),
        project_path: PathBuf::from("/project/pending"),
        scope_prefix: None,
    };
    let mut registry = DatabaseOwnerRegistry::<Arc<u8>>::default();

    let (_, inserted, retired) = registry
        .bind_or_insert_route_bounded(route.clone(), key.clone(), Arc::new(1), 1, |_| false)
        .expect("pending owner should fit");

    assert!(inserted);
    assert!(
        retired.is_empty(),
        "a non-evicting insert has no retirement"
    );
    assert!(
        registry.get_route_and_touch(&route).is_none(),
        "a route must remain hidden until its core server is constructed"
    );
    assert!(registry.mark_ready(&key));
    assert!(
        registry.get_route_and_touch(&route).is_some(),
        "core publication must expose the route while optional owners warm"
    );
}

#[tokio::test]
async fn graph_pressure_retires_only_settled_response_idle_owners() {
    fn key(name: &str) -> ProjectServerKey {
        ProjectServerKey {
            owner: StoreOwnerKey {
                profile_root: PathBuf::from("/profile"),
                global_db_path: PathBuf::from("/profile/global.db"),
                project_id: Some(name.to_owned()),
                store_root: PathBuf::from(format!("/store/{name}")),
                graph_db_path: PathBuf::from(format!("/store/{name}/graph.db")),
            },
            project_root: PathBuf::from(format!("/project/{name}")),
            scope_prefix: None,
        }
    }

    fn route(name: &str) -> ProjectRouteKey {
        ProjectRouteKey {
            profile_root: PathBuf::from("/profile"),
            global_db_path: PathBuf::from("/profile/global.db"),
            project_path: PathBuf::from(format!("/project/{name}")),
            scope_prefix: None,
        }
    }

    let pending = key("pending");
    let core = key("core");
    let idle = key("idle");
    let active = key("active");
    let mut registry = DatabaseOwnerRegistry::<
        Arc<tracedecay_mcp::server::ProjectServerResponseLifecycle>,
    >::default();
    registry.insert_pending_route(
        route("pending"),
        pending.clone(),
        Arc::new(tracedecay_mcp::server::ProjectServerResponseLifecycle::default()),
    );
    registry.insert_pending_route(
        route("core"),
        core.clone(),
        Arc::new(tracedecay_mcp::server::ProjectServerResponseLifecycle::default()),
    );
    assert!(registry.mark_ready(&core));
    assert!(
        registry
            .retire_lru_ready_under_graph_pressure(|lifecycle| {
                Arc::strong_count(lifecycle) > 1
                    ||
                crate::daemon::project_composition::project_server_response_lifecycle_has_in_flight(
                    lifecycle,
                )
            })
            .is_err(),
        "Pending and Core owners must not be retired under graph pressure"
    );
    assert!(registry.get(&pending).is_some());
    assert!(registry.get(&core).is_some());

    let upgrading_core = Arc::clone(registry.get(&core).expect("retained core"));
    assert!(registry.mark_degraded_core_if(&core, |current| Arc::ptr_eq(current, &upgrading_core)));
    assert!(
        registry
            .retire_lru_ready_under_graph_pressure(|server| Arc::strong_count(server) > 1)
            .is_err()
    );
    drop(upgrading_core);
    let (owner, retired_core) = registry
        .retire_lru_ready_under_graph_pressure(|server| Arc::strong_count(server) > 1)
        .expect("completed degraded core can retire")
        .expect("degraded core victim");
    assert_eq!(owner, core.owner);
    assert_eq!(retired_core.len(), 1);
    assert!(registry.get_route(&route("core")).is_none());
    assert!(registry.get(&pending).is_some());

    let idle_lifecycle =
        Arc::new(tracedecay_mcp::server::ProjectServerResponseLifecycle::default());
    registry.insert_at(idle.clone(), idle_lifecycle, std::time::Instant::now());
    let active_lifecycle =
        Arc::new(tracedecay_mcp::server::ProjectServerResponseLifecycle::default());
    let active_request = Arc::clone(active_lifecycle.response_gate())
        .read_owned()
        .await;
    registry.insert_at(active.clone(), active_lifecycle, std::time::Instant::now());
    let (retired_owner, retired) = registry
        .retire_lru_ready_under_graph_pressure(|lifecycle| {
            Arc::strong_count(lifecycle) > 1
                ||
            crate::daemon::project_composition::project_server_response_lifecycle_has_in_flight(
                lifecycle,
            )
        })
        .expect("one fully-published idle owner must be eligible")
        .expect("graph pressure must return its exact idle victim");
    assert_eq!(retired_owner, idle.owner);
    assert_eq!(retired.len(), 1);
    assert_eq!(retired[0].0, idle);
    assert!(registry.get(&active).is_some());

    let linked_idle = key("linked-owner");
    let mut linked_active = linked_idle.clone();
    linked_active.project_root = PathBuf::from("/project/linked-owner-worktree");
    linked_active.scope_prefix = Some("worktree".to_owned());
    let linked_idle_lifecycle =
        Arc::new(tracedecay_mcp::server::ProjectServerResponseLifecycle::default());
    let linked_active_lifecycle =
        Arc::new(tracedecay_mcp::server::ProjectServerResponseLifecycle::default());
    let linked_request = Arc::clone(linked_active_lifecycle.response_gate())
        .read_owned()
        .await;
    registry.insert_at(
        linked_idle.clone(),
        linked_idle_lifecycle,
        std::time::Instant::now(),
    );
    registry.insert_at(
        linked_active.clone(),
        linked_active_lifecycle,
        std::time::Instant::now(),
    );
    assert!(
        registry
            .retire_lru_ready_under_graph_pressure(|lifecycle| {
                Arc::strong_count(lifecycle) > 1
                    ||
                crate::daemon::project_composition::project_server_response_lifecycle_has_in_flight(
                    lifecycle,
                )
            })
            .is_err(),
        "one active linked-worktree sibling must make the whole project owner non-evictable"
    );
    assert!(registry.get(&linked_idle).is_some());
    assert!(registry.get(&linked_active).is_some());
    drop(linked_request);
    drop(active_request);

    let persistent = key("persistent-client");
    let persistent_lifecycle =
        Arc::new(tracedecay_mcp::server::ProjectServerResponseLifecycle::default());
    let persistent_client = Arc::clone(&persistent_lifecycle);
    let mut persistent_registry = DatabaseOwnerRegistry::default();
    persistent_registry.insert_at(
        persistent.clone(),
        persistent_lifecycle,
        std::time::Instant::now(),
    );
    assert!(
        persistent_registry
            .retire_lru_ready_under_graph_pressure(|lifecycle| {
                Arc::strong_count(lifecycle) > 1
                    || crate::daemon::project_composition::project_server_response_lifecycle_has_in_flight(lifecycle)
            })
            .is_err(),
        "a response-idle external server holder must keep its project owner non-evictable"
    );
    assert!(persistent_registry.get(&persistent).is_some());
    drop(persistent_client);
}

#[test]
fn database_owner_registry_upgrades_only_the_published_core_and_preserves_aliases() {
    let key = ProjectServerKey {
        owner: StoreOwnerKey {
            profile_root: PathBuf::from("/profile"),
            global_db_path: PathBuf::from("/profile/global.db"),
            project_id: Some("upgrade".to_owned()),
            store_root: PathBuf::from("/store/upgrade"),
            graph_db_path: PathBuf::from("/store/upgrade/graph.db"),
        },
        project_root: PathBuf::from("/project/upgrade"),
        scope_prefix: None,
    };
    let route = |project_path: &str| ProjectRouteKey {
        profile_root: PathBuf::from("/profile"),
        global_db_path: PathBuf::from("/profile/global.db"),
        project_path: PathBuf::from(project_path),
        scope_prefix: None,
    };
    let core = Arc::new(1_u8);
    let full = Arc::new(2_u8);
    let mut registry = DatabaseOwnerRegistry::<Arc<u8>>::default();
    registry.insert_pending_route(route("/project"), key.clone(), Arc::clone(&core));
    registry.bind_route(route("/project-alias"), key.clone());

    assert!(
        !registry.replace_ready_if(&key, Arc::clone(&full), |current| {
            Arc::ptr_eq(current, &core)
        }),
        "an unpublished core must not be upgraded"
    );
    assert!(registry.mark_ready(&key));
    for requirement in [
        ProjectServerRequirement::RegisteredHostIngest,
        ProjectServerRequirement::SettledCore,
    ] {
        assert!(
            registry
                .get_route_and_touch_for(&route("/project"), requirement)
                .is_none(),
            "requests that need a publisher must wait while the core is still upgrading"
        );
    }
    assert!(
        !registry.replace_ready_if(&key, Arc::clone(&full), |_| false),
        "a stale core comparison must not replace the current server"
    );
    assert!(
        registry.replace_ready_if(&key, Arc::clone(&full), |current| {
            Arc::ptr_eq(current, &core)
        })
    );
    assert!(Arc::ptr_eq(
        registry
            .get_route(&route("/project"))
            .expect("primary route")
            .1,
        &full
    ));
    assert!(Arc::ptr_eq(
        registry
            .get_route(&route("/project-alias"))
            .expect("alias route")
            .1,
        &full
    ));
    for requirement in [
        ProjectServerRequirement::RegisteredHostIngest,
        ProjectServerRequirement::SettledCore,
    ] {
        assert!(
            registry
                .get_route_and_touch_for(&route("/project"), requirement)
                .is_some(),
            "the full server must publish registered response and host-ingest authority"
        );
    }
}

#[test]
fn database_owner_registry_removal_retires_every_route_alias() {
    let key = ProjectServerKey {
        owner: StoreOwnerKey {
            profile_root: PathBuf::from("/profile"),
            global_db_path: PathBuf::from("/profile/global.db"),
            project_id: Some("unhealthy".to_owned()),
            store_root: PathBuf::from("/store/unhealthy"),
            graph_db_path: PathBuf::from("/store/unhealthy/graph.db"),
        },
        project_root: PathBuf::from("/project/unhealthy"),
        scope_prefix: None,
    };
    let route = |project_path: &str| ProjectRouteKey {
        profile_root: PathBuf::from("/profile"),
        global_db_path: PathBuf::from("/profile/global.db"),
        project_path: PathBuf::from(project_path),
        scope_prefix: None,
    };
    let mut registry = DatabaseOwnerRegistry::<Arc<u8>>::default();
    registry.insert_route(route("/project"), key.clone(), Arc::new(1));
    registry.bind_route(route("/project-alias"), key.clone());

    assert!(registry.remove(&key).is_some());
    assert!(registry.get_route(&route("/project")).is_none());
    assert!(registry.get_route(&route("/project-alias")).is_none());
}

#[test]
fn failed_core_upgrade_retires_the_rekeyed_owner_without_quarantine() {
    let old = ProjectServerKey {
        owner: StoreOwnerKey {
            profile_root: PathBuf::from("/profile"),
            global_db_path: PathBuf::from("/profile/global.db"),
            project_id: Some("upgrade-failure".to_owned()),
            store_root: PathBuf::from("/store/upgrade-failure"),
            graph_db_path: PathBuf::from("/store/upgrade-failure/main.db"),
        },
        project_root: PathBuf::from("/project/upgrade-failure"),
        scope_prefix: None,
    };
    let mut new = old.clone();
    new.owner.graph_db_path = PathBuf::from("/store/upgrade-failure/feature.db");
    let route = ProjectRouteKey {
        profile_root: PathBuf::from("/profile"),
        global_db_path: PathBuf::from("/profile/global.db"),
        project_path: PathBuf::from("/project"),
        scope_prefix: None,
    };
    let mut registry = DatabaseOwnerRegistry::<Arc<u8>>::default();
    registry.insert_route(route.clone(), old.clone(), Arc::new(1));

    assert!(registry.rekey(&old, &new));
    assert_eq!(registry.remove_owner(&new.owner).len(), 1);
    assert!(registry.get_route(&route).is_none());
}

#[test]
fn failed_optional_upgrade_restores_the_ready_core() {
    let key = ProjectServerKey {
        owner: StoreOwnerKey {
            profile_root: PathBuf::from("/profile"),
            global_db_path: PathBuf::from("/profile/global.db"),
            project_id: Some("degraded-upgrade".to_owned()),
            store_root: PathBuf::from("/store/degraded-upgrade"),
            graph_db_path: PathBuf::from("/store/degraded-upgrade/main.db"),
        },
        project_root: PathBuf::from("/project/degraded-upgrade"),
        scope_prefix: None,
    };
    let route = ProjectRouteKey {
        profile_root: PathBuf::from("/profile"),
        global_db_path: PathBuf::from("/profile/global.db"),
        project_path: PathBuf::from("/project"),
        scope_prefix: None,
    };
    let core = Arc::new(1_u8);
    let full = Arc::new(2_u8);
    let mut registry = DatabaseOwnerRegistry::default();
    registry.insert_route(route.clone(), key.clone(), Arc::clone(&core));

    assert!(
        registry.replace_ready_if(&key, Arc::clone(&full), |current| {
            Arc::ptr_eq(current, &core)
        })
    );
    let failed = registry
        .swap_ready_if(&key, Arc::clone(&core), |current| {
            Arc::ptr_eq(current, &full)
        })
        .expect("published full server");

    assert!(Arc::ptr_eq(&failed, &full));
    assert!(
        registry
            .get_route(&route)
            .is_some_and(|(_, current)| Arc::ptr_eq(current, &core))
    );
}

#[cfg(unix)]
#[tokio::test]
async fn project_rekey_awaits_stale_automation_owner_before_replacement() {
    let engine = DaemonEngine::default();
    let old = ProjectServerKey {
        owner: StoreOwnerKey {
            profile_root: PathBuf::from("/profile"),
            global_db_path: PathBuf::from("/profile/global.db"),
            project_id: Some("project".to_string()),
            store_root: PathBuf::from("/store"),
            graph_db_path: PathBuf::from("/store/old.db"),
        },
        project_root: PathBuf::from("/project"),
        scope_prefix: None,
    };
    let mut new = old.clone();
    new.owner.graph_db_path = PathBuf::from("/store/new.db");
    let (task, stale_task) = probed_native_test_task(std::future::pending::<()>());
    engine
        .store_administration
        .automation_schedulers()
        .lock()
        .await
        .insert(old.clone(), test_automation_scheduler_handle(task));

    engine
        .rekey_project_maintenance(
            &old,
            new.clone(),
            PathBuf::from("/moved-project"),
            test_handshake_defaults(),
            false,
        )
        .await;

    assert!(
        stale_task.is_finished(),
        "rekey must await stale automation shutdown before returning"
    );
    engine.shutdown_all().await;
}

#[cfg(unix)]
#[tokio::test]
async fn shutdown_waits_for_blocked_automation_retirement_reaper_and_is_idempotent() {
    let engine = DaemonEngine::default();
    let key = ProjectServerKey {
        owner: StoreOwnerKey {
            profile_root: PathBuf::from("/profile"),
            global_db_path: PathBuf::from("/profile/global.db"),
            project_id: Some("project".to_string()),
            store_root: PathBuf::from("/store"),
            graph_db_path: PathBuf::from("/store/automation.db"),
        },
        project_root: PathBuf::from("/project"),
        scope_prefix: None,
    };
    let (task, stale_task, started_rx, completed_rx, release) =
        spawn_noncooperative_native_test_task();
    started_rx
        .await
        .expect("noncooperative automation owner started");
    engine
        .store_administration
        .automation_schedulers()
        .lock()
        .await
        .insert(key.clone(), test_automation_scheduler_handle(task));

    let retirement = engine
        .retire_automation_scheduler_locked(&key)
        .await
        .expect("automation owner retirement");
    let shutdown_engine = engine.clone();
    let shutdown = tokio::spawn(async move {
        shutdown_engine.shutdown_all().await;
    });
    wait_for_automation_scheduler_state(&engine, std::collections::HashMap::is_empty).await;

    assert!(
        !shutdown.is_finished(),
        "shutdown must wait for the blocked automation retirement reaper"
    );
    assert!(
        !stale_task.is_finished(),
        "blocked automation owner must still be live before release"
    );

    release.release();
    tokio::time::timeout(std::time::Duration::from_secs(2), completed_rx)
        .await
        .expect("automation owner completion timed out")
        .expect("automation owner completion sender dropped");
    tokio::time::timeout(std::time::Duration::from_secs(2), shutdown)
        .await
        .expect("shutdown did not reap automation retirement")
        .expect("shutdown task panicked");
    retirement.wait().await;

    assert_eq!(
        engine.store_administration.retirement_reaper_count(),
        0,
        "shutdown must leave no automation reaper ownership record"
    );
    assert!(
        stale_task.is_finished(),
        "shutdown must not leave the retired automation owner orphaned"
    );
    assert!(
        engine
            .store_administration
            .automation_schedulers()
            .lock()
            .await
            .is_empty(),
        "shutdown must clear the retired automation tombstone"
    );
    tokio::time::timeout(std::time::Duration::from_secs(1), engine.shutdown_all())
        .await
        .expect("repeated shutdown must be idempotent");
}

#[cfg(unix)]
#[tokio::test]
async fn automation_retirement_timeout_retains_owner_tombstone_until_join_finishes() {
    let engine = DaemonEngine::default();
    let old = ProjectServerKey {
        owner: StoreOwnerKey {
            profile_root: PathBuf::from("/profile"),
            global_db_path: PathBuf::from("/profile/global.db"),
            project_id: Some("project".to_string()),
            store_root: PathBuf::from("/store"),
            graph_db_path: PathBuf::from("/store/old.db"),
        },
        project_root: PathBuf::from("/project"),
        scope_prefix: None,
    };
    let mut new = old.clone();
    new.owner.graph_db_path = PathBuf::from("/store/new.db");
    let (task, stale_task, started_rx, completed_rx, release) =
        spawn_noncooperative_native_test_task();
    started_rx.await.expect("noncooperative owner started");
    engine
        .store_administration
        .automation_schedulers()
        .lock()
        .await
        .insert(old.clone(), test_automation_scheduler_handle(task));

    let rekey = tokio::time::timeout(
        std::time::Duration::from_secs(4),
        engine.rekey_project_maintenance(
            &old,
            new.clone(),
            PathBuf::from("/moved-project"),
            test_handshake_defaults(),
            false,
        ),
    )
    .await;

    let retained = engine
        .store_administration
        .automation_schedulers()
        .lock()
        .await
        .get(&old)
        .is_some_and(|owner| owner.lifecycle == AutomationSchedulerLifecycle::Retiring);
    let reconcile = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        engine.ensure_automation_scheduler(
            new.clone(),
            PathBuf::from("/moved-project"),
            test_handshake_defaults(),
        ),
    )
    .await
    .ok();
    let owner_count = engine
        .store_administration
        .automation_schedulers()
        .lock()
        .await
        .len();

    release.release();
    let completed = tokio::time::timeout(std::time::Duration::from_secs(2), completed_rx).await;
    let joined = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        engine.rekey_project_maintenance(
            &old,
            new,
            PathBuf::from("/moved-project"),
            test_handshake_defaults(),
            false,
        ),
    )
    .await;
    let owners_after_join = engine
        .store_administration
        .automation_schedulers()
        .lock()
        .await
        .len();
    // The reaper may clear the tombstone before the join looks for it; the
    // join then has nothing to wait on and the reaper releases its record
    // right after.
    let reapers_released = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        engine
            .store_administration
            .wait_for_retirement_reaper_count_for_test(0),
    )
    .await
    .is_ok();
    engine.shutdown_all().await;

    assert_eq!(
        rekey,
        Ok(crate::daemon::project_open_admission::MaintenanceRekeyOutcome::Retiring),
        "noncooperative retirement must return its bounded timeout outcome"
    );
    assert!(
        retained,
        "retirement timeout must retain a tombstone until the JoinHandle terminates"
    );
    assert_eq!(
        reconcile,
        Some(tracedecay_contracts::retrieval::AutomationSchedulerReconcileOutcome::Retiring),
        "replacement must remain unavailable while the old JoinHandle is live"
    );
    assert_eq!(
        owner_count, 1,
        "retirement must retain exactly one ownership record"
    );
    assert!(completed.is_ok(), "noncooperative owner was not released");
    assert_eq!(
        joined,
        Ok(crate::daemon::project_open_admission::MaintenanceRekeyOutcome::Completed),
        "released owner must be joined by the next retirement attempt"
    );
    assert!(
        stale_task.is_finished(),
        "stale owner task must be terminated"
    );
    assert_eq!(owners_after_join, 0, "the reaper must clear its tombstone");
    assert!(
        reapers_released,
        "normal automation reaper completion must release daemon ownership"
    );
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn released_automation_tombstone_allows_one_eventual_replacement() {
    use tracedecay_automation_runtime::automation::scheduler::{
        AutomationSchedulerControl, save_scheduler_control,
    };
    use tracedecay_contracts::retrieval::AutomationSchedulerReconcileOutcome;

    let dir = TempDir::new().expect("temp dir");
    let project = dir.path().join("project");
    let profile_root = dir.path().join("profile");
    let client_identity = test_client_identity_for(profile_root);
    std::fs::create_dir_all(project.join("src")).expect("src dir");
    std::fs::write(project.join("src/main.rs"), "fn main() {}\n").expect("source file");
    initialize_test_project(&project, &client_identity).await;
    let engine = test_daemon_engine_for_profile(&client_identity.profile_root);
    let _database_scope = enter_test_daemon_database_scope(
        &client_identity.profile_root,
        "automation-tombstone-test",
    );
    let handshake = DaemonHandshake {
        project_path: Some(project.clone()),
        client_identity,
        ..test_handshake_defaults()
    };
    let server = save_scheduled_automation(&engine, &handshake, true).await;
    let cg = server.cg_snapshot().await;
    let dashboard_root = cg.store_layout().dashboard_root.clone();
    save_scheduler_control(
        &dashboard_root,
        &AutomationSchedulerControl { paused: true },
    )
    .await
    .expect("pause scheduler work");
    let new = ProjectServerKey::from_open_project(&cg, &handshake).expect("new owner key");
    let mut old = new.clone();
    old.owner.graph_db_path = old.owner.graph_db_path.with_extension("retiring.db");

    let (task, _, started_rx, completed_rx, release) = spawn_noncooperative_native_test_task();
    started_rx
        .await
        .expect("noncooperative owner start sender dropped");
    // Project open publishes the live scheduler owner for this project, so the
    // map already holds `new` before the tombstone goes in. This fixture is
    // about a retiring predecessor standing alone: leaving the published owner
    // beside it gives the reconcile two logical owners for one project and
    // lets it answer for whichever the map yields first.
    if let Some(retirement) = engine.retire_automation_scheduler_locked(&new).await {
        retirement.wait().await;
    }
    {
        let mut schedulers = engine
            .store_administration
            .automation_schedulers()
            .lock()
            .await;
        assert!(
            schedulers.is_empty(),
            "the tombstone must be the only scheduler owner in this fixture"
        );
        schedulers.insert(old.clone(), test_automation_scheduler_handle(task));
    }

    let retirement = {
        let engine = engine.clone();
        let old = old.clone();
        let new = new.clone();
        let project = project.clone();
        let handshake = handshake.clone();
        tokio::spawn(async move {
            engine
                .rekey_project_maintenance(&old, new, project, handshake, true)
                .await
        })
    };
    wait_for_automation_scheduler_state(&engine, |schedulers| {
        schedulers
            .get(&old)
            .is_some_and(|owner| owner.lifecycle == AutomationSchedulerLifecycle::Retiring)
    })
    .await;
    // The rekey gives up on the noncooperative owner after its own production
    // retirement deadline, so the task's completion is the event to await.
    let timed_out = retirement
        .await
        .expect("initial scheduler retirement task panicked");
    let reconcile = engine
        .ensure_automation_scheduler(new.clone(), project.clone(), handshake.clone())
        .await;
    let no_overlap = {
        let schedulers = engine
            .store_administration
            .automation_schedulers()
            .lock()
            .await;
        schedulers.len() == 1 && schedulers.contains_key(&old) && !schedulers.contains_key(&new)
    };

    release.release();
    completed_rx
        .await
        .expect("noncooperative owner completion sender dropped");
    wait_for_automation_scheduler_state(&engine, |schedulers| !schedulers.contains_key(&old)).await;
    let replacement = {
        let engine = engine.clone();
        let old = old.clone();
        let new = new.clone();
        let project = project.clone();
        let handshake = handshake.clone();
        tokio::spawn(async move {
            engine
                .rekey_project_maintenance(&old, new, project, handshake, true)
                .await
        })
    };
    wait_for_automation_scheduler_state(&engine, |schedulers| {
        schedulers.len() == 1
            && schedulers
                .get(&new)
                .and_then(|owner| owner.task.as_ref())
                .is_some_and(|task| !task.is_finished())
    })
    .await;
    let replaced = replacement.await.expect("replacement rekey task panicked");
    let (owner_count, owns_new, live_replacement) = {
        let schedulers = engine
            .store_administration
            .automation_schedulers()
            .lock()
            .await;
        (
            schedulers.len(),
            schedulers.contains_key(&new),
            schedulers
                .get(&new)
                .and_then(|owner| owner.task.as_ref())
                .is_some_and(|task| !task.is_finished()),
        )
    };
    drop((cg, server));
    engine.shutdown_all().await;

    assert_eq!(
        timed_out,
        crate::daemon::project_open_admission::MaintenanceRekeyOutcome::Retiring
    );
    assert_eq!(reconcile, AutomationSchedulerReconcileOutcome::Retiring);
    assert!(
        no_overlap,
        "replacement must not overlap the retiring owner"
    );
    assert_eq!(
        replaced,
        crate::daemon::project_open_admission::MaintenanceRekeyOutcome::Completed
    );
    assert_eq!(owner_count, 1, "exactly one scheduler owner must remain");
    assert!(owns_new, "the released tombstone must permit replacement");
    assert!(
        live_replacement,
        "exactly one live replacement must own the scheduler"
    );
}
