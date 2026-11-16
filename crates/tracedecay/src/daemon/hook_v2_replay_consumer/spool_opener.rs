//! Opens registered projects whose hook spools hold events or delivery
//! receipts no running replay consumer will drain: at startup for every
//! project with spooled records or receipts, and afterwards for each append
//! or receipt the spool watch reports on a project that is not open. The Unix
//! daemon opens through its `DaemonEngine`; the portable daemon through the
//! project-server warmup a client request would take.

use std::path::{Path, PathBuf};
#[cfg(not(unix))]
use std::sync::Arc;

use tokio::sync::mpsc;
use tracedecay_daemon_service::shutdown::DaemonLifecycle;
use tracedecay_domain::errors::{Result, TraceDecayError};
use tracedecay_global_db::ProjectStoreContext;
use tracedecay_hooks::{
    HookDeliveryReceiptSpoolV1, HookSpoolV1, hook_delivery_receipt_spool_root, hook_v2_spool_root,
};
use tracedecay_runtime_core::config::ProfileRoot;
use tracedecay_runtime_core::native_runtime::NativeTask;
use tracedecay_runtime_core::storage::ProjectStorageStatus;

use super::spool_watch::{SpooledProject, consumer_attached, install_opener, watch_project};
use crate::daemon::branch_admin::StoreAdministration;
#[cfg(unix)]
use crate::daemon::engine::DaemonEngine;
#[cfg(not(unix))]
use crate::daemon::invocation_state::DaemonInvocationState;
#[cfg(not(unix))]
use crate::daemon::project_open_admission::ProjectOpenGates;
#[cfg(not(unix))]
use crate::daemon::project_open_orchestration::schedule_portable_project_server_warmup;
use crate::daemon::project_routing::bind_authenticated_profile_identity;

const REGISTRY_PAGE: usize = 256;

/// The owners a portable daemon needs to open a project for its spool: the
/// same bundle a client connection carries into
/// [`schedule_portable_project_server_warmup`], plus the lifecycle the opener
/// drains with.
#[cfg(not(unix))]
pub(in crate::daemon) struct PortableSpoolOpenerOwners {
    pub lifecycle: DaemonLifecycle,
    pub store_administration: StoreAdministration,
    pub project_open_gates: Arc<tokio::sync::Mutex<ProjectOpenGates>>,
    pub invocation: DaemonInvocationState,
    pub http_application_registry: crate::daemon::http_application::DaemonHttpApplicationRegistry,
}

/// How `open_for_spooled_hooks` mounts a project on this platform.
enum SpoolOpener {
    #[cfg(unix)]
    Engine(DaemonEngine),
    #[cfg(not(unix))]
    Portable(PortableSpoolOpenerOwners),
}

/// Whether any host spool holds records or receipts to drain. A spool that
/// cannot be read is reported and counted as holding work, so the project's
/// replay consumer surfaces the fault instead of the opener hiding it.
fn has_spooled_records(data_root: &Path) -> bool {
    tracedecay_agent_hosts::hooks::NATIVE_HOOK_HOSTS
        .iter()
        .any(|host| {
            let records = HookSpoolV1::has_records(&hook_v2_spool_root(data_root, *host))
                .map_err(|error| error.to_string());
            let receipts = HookDeliveryReceiptSpoolV1::has_receipts(
                &hook_delivery_receipt_spool_root(data_root, *host),
            )
            .map_err(|error| error.to_string());
            match (records, receipts) {
                (Ok(records), Ok(receipts)) => records || receipts,
                (Err(error), _) | (_, Err(error)) => {
                    tracing::warn!(
                        host = host.hook_key(),
                        %error,
                        data_root = %data_root.display(),
                        "hook spool could not be inspected at startup; opening its project to drain it"
                    );
                    true
                }
            }
        })
}

/// Starts the daemon's spooled-hook opener on Unix: watches every registered
/// project, opens the ones already holding spooled records, then opens each
/// project whose spool receives an append while it is not open. Runs until
/// the daemon drains.
#[cfg(unix)]
pub(in crate::daemon) fn spawn_spooled_hook_opener(
    engine: DaemonEngine,
    profile: ProfileRoot,
) -> Option<NativeTask<()>> {
    spawn_spool_opener(
        engine.store_administration.clone(),
        engine.lifecycle.clone(),
        SpoolOpener::Engine(engine),
        profile,
    )
}

/// Starts the daemon's spooled-hook opener on the portable daemon. Identical
/// to the Unix entry point except project opens go through the portable
/// project-server warmup instead of the engine.
#[cfg(not(unix))]
pub(in crate::daemon) fn spawn_spooled_hook_opener(
    owners: PortableSpoolOpenerOwners,
    profile: ProfileRoot,
) -> Option<NativeTask<()>> {
    spawn_spool_opener(
        owners.store_administration.clone(),
        owners.lifecycle.clone(),
        SpoolOpener::Portable(owners),
        profile,
    )
}

fn spawn_spool_opener(
    store_administration: StoreAdministration,
    lifecycle: DaemonLifecycle,
    opener: SpoolOpener,
    profile: ProfileRoot,
) -> Option<NativeTask<()>> {
    let (wakes, mut requests) = mpsc::unbounded_channel();
    install_opener(wakes.clone());
    // Without a runtime nothing opens for spooled hooks until a client opens
    // the project.
    let opener = NativeTask::spawn(async move {
        let work = async {
            match registered_projects(&store_administration, &profile).await {
                Ok(projects) => {
                    for project in projects {
                        watch_project(&project, None);
                        if has_spooled_records(&project.data_root) {
                            let _ = wakes.send(project);
                        }
                    }
                }
                Err(error) => tracing::warn!(
                    %error,
                    "registered projects could not be read; spooled hook events wait until each project opens"
                ),
            }
            while let Some(project) = requests.recv().await {
                if consumer_attached(&project.data_root) {
                    continue;
                }
                if let Err(error) = open_for_spooled_hooks(&opener, &profile, &project).await {
                    tracing::warn!(
                        %error,
                        project = %project.project_root.display(),
                        "project holding spooled hook events could not be opened"
                    );
                }
            }
        };
        tokio::select! {
            () = work => {}
            () = lifecycle.wait_for_draining() => {}
        }
    });
    opener
        .inspect_err(|error| tracing::warn!(%error, "spooled hook opener not admitted"))
        .ok()
}

/// Every registered store that exists on disk, at the location its registry
/// row records. The checkout's `.git/` marker does not decide this. Every
/// profile reads that marker, so watching the shard it names would create one
/// for a project this profile never registered. A store with nothing on disk
/// has no spool to drain, and watching it would recreate its directory.
async fn registered_projects(
    store_administration: &StoreAdministration,
    profile: &ProfileRoot,
) -> Result<Vec<SpooledProject>> {
    let registry = store_administration.registered_profile_database().await?;
    let mut contexts = Vec::new();
    let mut after = None::<String>;
    loop {
        let page = registry
            .list_code_projects_after(after.as_deref(), REGISTRY_PAGE)
            .await?;
        let Some(last) = page.last() else {
            break;
        };
        after = Some(last.project_id.clone());
        let full_page = page.len() == REGISTRY_PAGE;
        contexts.extend(
            registry
                .project_registry_contexts_for_projects(&page)
                .await?,
        );
        if !full_page {
            break;
        }
    }
    let profile_root = profile.data_dir().to_path_buf();
    tracedecay_runtime_core::native_runtime::spawn_blocking(move || {
        let mut projects = Vec::new();
        for context in contexts {
            let project_root = PathBuf::from(context.project.canonical_root);
            for ProjectStoreContext { store, .. } in context.stores {
                match store.classify_storage(&project_root, &profile_root) {
                    Some(location) if location.status != ProjectStorageStatus::Stale => {
                        projects.push(SpooledProject {
                            project_root: project_root.clone(),
                            data_root: location.data_root,
                        });
                    }
                    Some(_) => {}
                    None => tracing::warn!(
                        store = %store.store_id,
                        project = %project_root.display(),
                        "registered store has no profile-sharded location; its hook spool is not watched"
                    ),
                }
            }
        }
        projects
    })
    .await
    .map_err(|error| TraceDecayError::Config {
        message: format!("registered store location resolution failed: {error}"),
    })
}

/// Opens `project` with the daemon's own profile identity, exactly as a
/// client request for it would. Project composition registers the replay
/// consumer, whose first pass drains the spool.
async fn open_for_spooled_hooks(
    opener: &SpoolOpener,
    profile: &ProfileRoot,
    project: &SpooledProject,
) -> Result<()> {
    let mut handshake = crate::daemon::core_handshake::handshake_for_current_client(
        profile,
        Some(project.project_root.clone()),
        None,
        false,
        false,
    )?;
    match opener {
        #[cfg(unix)]
        SpoolOpener::Engine(engine) => {
            let administration =
                bind_authenticated_profile_identity(&mut handshake, &engine.store_administration)
                    .await?;
            let mut engine = engine.clone();
            engine.store_administration = administration;
            engine
                .begin_project_open(handshake, None)
                .await?
                .in_flight()?;
            Ok(())
        }
        #[cfg(not(unix))]
        SpoolOpener::Portable(owners) => {
            let administration =
                bind_authenticated_profile_identity(&mut handshake, &owners.store_administration)
                    .await?;
            schedule_portable_project_server_warmup(
                owners.lifecycle.clone(),
                administration,
                Arc::clone(&owners.project_open_gates),
                owners.invocation.clone(),
                owners.http_application_registry.clone(),
                handshake,
                None,
                #[cfg(test)]
                None,
            )
            .await
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use tracedecay_global_db::StoreInstanceUpsert;
    use tracedecay_hooks::HOOK_SPOOL_RECORDS_FILE;
    use tracedecay_runtime_core::config::DB_FILENAME;
    use tracedecay_runtime_core::storage::{
        profile_sharded_data_root, write_repository_identity_marker,
    };
    use tracedecay_runtime_core::worktree::git_common_dir;

    use super::*;
    use crate::daemon::tests::test_store_administration_for_profile;
    use crate::test_support::git::git;

    fn store(project_id: &str, store_relpath: &str) -> StoreInstanceUpsert {
        StoreInstanceUpsert {
            store_id: format!("store:{project_id}"),
            project_id: project_id.to_owned(),
            store_kind: "code_project".to_owned(),
            storage_mode: "profile_sharded".to_owned(),
            store_relpath: store_relpath.to_owned(),
            manifest_relpath: None,
            last_verified_at: None,
            last_write_at: None,
        }
    }

    fn materialize_graph(data_root: &Path) {
        std::fs::create_dir_all(data_root).unwrap();
        std::fs::write(data_root.join(DB_FILENAME), b"graph").unwrap();
    }

    #[tokio::test]
    async fn registered_stores_are_watched_where_the_registry_places_them() {
        let temp = tempfile::TempDir::new().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let profile_root = root.join("profile");
        let administration = test_store_administration_for_profile(&profile_root);
        let registry = administration.registered_profile_database().await.unwrap();

        let repository = root.join("repository");
        let relocated = root.join("relocated");
        let vanished = root.join("vanished");
        let spooled = root.join("spooled");
        for checkout in [&repository, &relocated, &vanished, &spooled] {
            std::fs::create_dir_all(checkout).unwrap();
        }
        git(&repository, &["init", "--quiet"]);
        for (project_id, checkout, store_relpath) in [
            ("proj_registered", &repository, "projects/proj_registered"),
            (
                "proj_relocated",
                &relocated,
                "projects/proj_relocated_store",
            ),
            ("proj_vanished", &vanished, "projects/proj_vanished"),
            ("proj_spooled", &spooled, "projects/proj_spooled"),
        ] {
            registry
                .upsert_code_project(
                    project_id,
                    checkout,
                    git_common_dir(checkout).as_deref(),
                    None,
                    None,
                )
                .await
                .unwrap();
            registry
                .upsert_store_instance(store(project_id, store_relpath))
                .await
                .unwrap();
        }
        assert!(write_repository_identity_marker(&repository, "proj_foreign").unwrap());
        let registered_store = profile_root.join("projects/proj_registered");
        let relocated_store = profile_root.join("projects/proj_relocated_store");
        materialize_graph(&registered_store);
        materialize_graph(&relocated_store);
        let spooled_store = profile_root.join("projects/proj_spooled");
        let spool = hook_v2_spool_root(
            &spooled_store,
            tracedecay_agent_hosts::hooks::NATIVE_HOOK_HOSTS[0],
        );
        std::fs::create_dir_all(&spool).unwrap();
        std::fs::write(spool.join(HOOK_SPOOL_RECORDS_FILE), b"record").unwrap();

        let watched = registered_projects(&administration, &ProfileRoot::new(&profile_root))
            .await
            .unwrap()
            .into_iter()
            .map(|project| (project.data_root, project.project_root))
            .collect::<BTreeMap<_, _>>();

        assert_eq!(
            watched,
            BTreeMap::from([
                (registered_store, repository),
                (relocated_store, relocated),
                (spooled_store, spooled),
            ]),
            "a registered store is watched at its registered location when it holds a graph or spooled hooks"
        );
        assert!(
            !profile_sharded_data_root(&profile_root, "proj_foreign").exists(),
            "listing registered stores must not create a shard for the foreign marker"
        );
    }
}
