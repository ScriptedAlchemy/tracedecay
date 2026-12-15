use std::path::{Path, PathBuf};
use std::time::Duration;

use tracedecay_configuration::config::scope_control::daemon_owned_project_source_binding;
use tracedecay_domain::errors::{
    ResettableStoreV1, Result, StoreResetRequiredV1, TraceDecayError, is_retired_catalog_authority,
};
use tracedecay_global_db::configuration::schema::CONFIGURATION_SCHEMA_SQL;
use tracedecay_global_db::profile_registry_maintenance::verify_store_path_absent;
use tracedecay_hooks::{PROFILE_HOOK_ADMISSIONS_DIR, PROJECT_HOOK_ADMISSIONS_DIR};
use tracedecay_runtime_core::config::{GLOBAL_DB_FILENAME, ProfileRoot};
use tracedecay_runtime_core::shard_runtime::registry::reset_retired_orchestration;
use tracedecay_runtime_core::storage::{
    SESSIONS_DB_FILENAME, STORE_MANIFEST_FILENAME, USER_SESSIONS_DB_FILENAME,
    profile_sharded_data_root, read_store_manifest, validate_project_id,
};

use super::storage::{
    ProfileOfflineAuthority, RestoreWording, join_outcome_and_restore, remove_fixed_profile_path,
    remove_store_family, take_profile_offline,
};

#[cfg(test)]
mod retired_tests;

const OPERATION: &str = "wipe --stale";

/// How long the reset waits for the operator of an unmanaged daemon to stop
/// it. ponytail: a fixed interactive bound; a daemon shutdown request would
/// let the reset stop an unmanaged daemon itself.
const UNMANAGED_DAEMON_STOP_TIMEOUT: Duration = Duration::from_secs(300);

/// The daemon identifies the refused stores before the profile is taken offline.
/// Retired orchestration catalogs can be removed without losing the rest of a store.
#[tracing::instrument(name = "cli.wipe.stale", level = "trace", skip_all)]
pub(crate) async fn handle_wipe_stale(profile: &ProfileRoot, assume_yes: bool) -> Result<()> {
    if !assume_yes {
        return Err(TraceDecayError::Config {
            message:
                "wipe --stale removes retired Work tables, resets verified generated topology \
                      defaults and may delete other stores requiring reset. Pass --yes to confirm. \
                      Nothing was wiped."
                    .to_owned(),
        });
    }
    if !tracedecay_daemon_control::daemon_reachable(
        profile,
        crate::product_runtime::PRODUCT_BUILD_VERSION,
    ) {
        return Err(TraceDecayError::Config {
            message: "wipe --stale reads the stores that require reset from the running daemon; \
                      start it (`tracedecay daemon start`) and re-run. Nothing was wiped."
                .to_owned(),
        });
    }
    let stores = tracedecay_daemon_control::daemon_reset_required_stores(
        profile,
        crate::product_runtime::PRODUCT_BUILD_VERSION,
    )?;
    if stores.is_empty() {
        eprintln!("No store requires reset. Nothing was wiped.");
        return Ok(());
    }
    let targets = resettable_targets(&stores)?;
    let profile_root = profile.data_dir().to_path_buf();
    let profile_offline = take_stale_reset_offline(profile, &profile_root)?;
    let unmanaged = matches!(&profile_offline, ProfileOfflineAuthority::Lease(_));
    let outcome = profile_offline
        .lease()
        .and_then(|lease| reset_stores(&profile_root, &targets, &stores, lease));
    let restore = profile_offline.finish();
    join_outcome_and_restore(RestoreWording::ManagedService, OPERATION, outcome, restore)?;
    if unmanaged {
        println!(
            "If you stopped an unmanaged daemon, start it again with `tracedecay daemon run`."
        );
    }
    Ok(())
}

/// The managed daemon is quiesced and restored afterwards. An unmanaged daemon
/// (`tracedecay daemon run`) has no service to stop and its census ends with
/// it, so the census is read first and the reset waits for its operator to
/// stop it.
fn take_stale_reset_offline(
    profile: &ProfileRoot,
    profile_root: &Path,
) -> Result<ProfileOfflineAuthority> {
    if tracedecay_daemon_control::installed_service_state(profile)?
        != tracedecay_daemon_control::DaemonServiceState::Missing
    {
        return take_profile_offline(profile, profile_root, OPERATION);
    }
    eprintln!(
        "An unmanaged TraceDecay daemon holds the profile; stop it and wipe --stale continues \
         (waiting up to {}s).",
        UNMANAGED_DAEMON_STOP_TIMEOUT.as_secs()
    );
    let lease = tracedecay_runtime_core::lifecycle_lease::acquire_exclusive_with_timeout(
        profile_root,
        OPERATION,
        UNMANAGED_DAEMON_STOP_TIMEOUT,
    )?;
    Ok(ProfileOfflineAuthority::Lease(lease))
}

/// Every reported store as one this command resets on its own, or the
/// refusal naming the reset a store needs instead. Nothing is deleted unless
/// all of them are resettable.
fn resettable_targets(stores: &[StoreResetRequiredV1]) -> Result<Vec<ResettableStoreV1>> {
    stores
        .iter()
        .map(|store| {
            if store.authority == "configuration" {
                return Err(TraceDecayError::Config {
                    message: format!(
                        "{}: {}. A scoped configuration reset is unavailable. Nothing was wiped. Keep the profile intact and run `tracedecay doctor` to review the refused stores.",
                        store.store, store.reason
                    ),
                });
            }
            ResettableStoreV1::from_label(&store.store).ok_or_else(|| TraceDecayError::Config {
                message: format!(
                    "{} requires reset ({}) and is not reset on its own; run `{}`. Nothing was \
                     wiped.",
                    store.store, store.reason, store.remedy
                ),
            })
        })
        .collect()
}

fn reset_stores(
    profile_root: &Path,
    targets: &[ResettableStoreV1],
    census: &[StoreResetRequiredV1],
    lease: &tracedecay_runtime_core::lifecycle_lease::LifecycleLease,
) -> Result<()> {
    let mut retired_stores = Vec::new();
    let mut other_stores = Vec::new();
    for (target, refusal) in targets.iter().zip(census) {
        let (directory, members) = store_location(profile_root, target)?;
        if is_retired_catalog_authority(&refusal.authority) {
            let StoreMembers::DatabaseFamily(database) = members else {
                return Err(TraceDecayError::Config {
                    message: format!(
                        "retired catalog census named a non-database target `{}`",
                        target.label()
                    ),
                });
            };
            retired_stores.push((directory.join(database), target));
        } else {
            other_stores.push((target, directory, members));
        }
    }

    let outcomes = reset_retired_orchestration(
        profile_root,
        &retired_stores,
        lease,
        CONFIGURATION_SCHEMA_SQL,
        daemon_owned_project_source_binding,
    )?;
    for ((path, _), outcome) in retired_stores.iter().zip(outcomes) {
        if outcome.removed_tables != 0 {
            println!(
                "removed {} retired Work/Workflow table(s) from {}.",
                outcome.removed_tables,
                path.display()
            );
        }
        if outcome.reset_configuration {
            println!(
                "Reset retired topology configuration in {}. The daemon creates current defaults on open.",
                path.display()
            );
        }
    }

    let mut whole_profile_authority_reset = false;
    for (target, directory, members) in other_stores {
        if *target == ResettableStoreV1::ProfileAuthority {
            whole_profile_authority_reset = true;
            println!(
                "resetting the profile authority loses the project registry, usage accounting \
                 and remote-deletion records it holds; every project store (code index, \
                 graph, sessions, memory) stays in place"
            );
        }
        let removed = match members {
            StoreMembers::DatabaseFamily(database) => remove_store_family(&directory, database)?,
            StoreMembers::Directories(names) => {
                let mut removed = 0;
                for name in names {
                    removed += usize::from(remove_fixed_profile_path(&directory, name)?);
                    verify_store_path_absent(&directory.join(name))?;
                }
                removed
            }
        };
        println!(
            "reset {} ({removed} entries removed from {}); the daemon recreates it empty",
            target.label(),
            directory.display()
        );
    }
    if whole_profile_authority_reset {
        print_project_registrations(profile_root)?;
    }
    Ok(())
}

/// Each project store records its own root and identity, so the commands
/// that register it in the recreated profile authority are derived from its
/// manifest.
fn print_project_registrations(profile_root: &Path) -> Result<()> {
    let projects_root = profile_root.join("projects");
    let entries = match std::fs::read_dir(&projects_root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(TraceDecayError::Config {
                message: format!("failed to list '{}': {error}", projects_root.display()),
            });
        }
    };
    let mut manifests = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| TraceDecayError::Config {
            message: format!("failed to list '{}': {error}", projects_root.display()),
        })?;
        let path = entry.path().join(STORE_MANIFEST_FILENAME);
        if path.is_file() {
            manifests.push(path);
        }
    }
    manifests.sort();
    let mut lines = Vec::new();
    for path in manifests {
        lines.push(match read_store_manifest(&path) {
            Ok(manifest) if manifest.project_root.is_dir() => format!(
                "  tracedecay init {}",
                shell_words::quote(&manifest.project_root.to_string_lossy())
            ),
            Ok(manifest) => format!(
                "  (not registrable: {} names {}, which no longer exists)",
                path.display(),
                manifest.project_root.display()
            ),
            Err(error) => format!("  (not registrable: {}: {error})", path.display()),
        });
    }
    if !lines.is_empty() {
        println!("the project registry is empty; register each project store again with:");
        for line in lines {
            println!("{line}");
        }
    }
    Ok(())
}

/// What a reset deletes inside a store's directory.
enum StoreMembers {
    /// The SQLite family and its registered store artifacts.
    DatabaseFamily(&'static str),
    /// These exact directories.
    Directories(&'static [&'static str]),
}

fn store_location(
    profile_root: &Path,
    target: &ResettableStoreV1,
) -> Result<(PathBuf, StoreMembers)> {
    let project_root = |project_id: &str| {
        validate_project_id(project_id).map_err(|message| TraceDecayError::Config {
            message: format!("daemon reported an invalid project id `{project_id}`: {message}"),
        })?;
        Ok::<_, TraceDecayError>(profile_sharded_data_root(profile_root, project_id))
    };
    Ok(match target {
        ResettableStoreV1::ProfileAuthority => (
            profile_root.to_path_buf(),
            StoreMembers::DatabaseFamily(GLOBAL_DB_FILENAME),
        ),
        ResettableStoreV1::ProfileSessions => (
            profile_root.to_path_buf(),
            StoreMembers::DatabaseFamily(USER_SESSIONS_DB_FILENAME),
        ),
        ResettableStoreV1::ProjectSessions { project_id } => (
            project_root(project_id)?,
            StoreMembers::DatabaseFamily(SESSIONS_DB_FILENAME),
        ),
        ResettableStoreV1::ProfileHookAdmissions => (
            profile_root.to_path_buf(),
            StoreMembers::Directories(&[PROFILE_HOOK_ADMISSIONS_DIR]),
        ),
        ResettableStoreV1::ProjectHookAdmissions { project_id } => (
            project_root(project_id)?,
            StoreMembers::Directories(&[PROJECT_HOOK_ADMISSIONS_DIR]),
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn retired_orchestration_store() -> StoreResetRequiredV1 {
        StoreResetRequiredV1 {
            store: ResettableStoreV1::ProfileAuthority.label(),
            authority: tracedecay_domain::errors::RETIRED_ORCHESTRATION_AUTHORITY.to_owned(),
            found_version: None,
            required_version: None,
            reason: "retired tables".to_owned(),
            remedy: OPERATION.to_owned(),
        }
    }

    #[test]
    fn retired_orchestration_profile_authority_drops_only_exact_tables_and_preserves_rows() {
        let temp = tempfile::TempDir::new().expect("temp profile");
        let database = temp.path().join(GLOBAL_DB_FILENAME);
        let connection = rusqlite::Connection::open(&database).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE code_projects (project_id TEXT PRIMARY KEY, canonical_root TEXT);
                 INSERT INTO code_projects VALUES ('proj_keep', '/synthetic/project');
                 CREATE TABLE savings_ledger (
                     id INTEGER PRIMARY KEY, ts INTEGER, project_path TEXT,
                     tool_name TEXT, before_tokens INTEGER, after_tokens INTEGER
                 );
                 INSERT INTO savings_ledger VALUES (1, 1, '/synthetic/project', 'tool', 100, 10);
                 CREATE TABLE analytics_events (id INTEGER PRIMARY KEY, provider TEXT);
                 INSERT INTO analytics_events VALUES (1, 'synthetic');
                 CREATE TABLE remote_deletion_tombstones (
                     profile_id TEXT, target_kind TEXT, project_id TEXT, tombstone_id TEXT,
                     recorded_at_micros INTEGER, cleanup_status TEXT
                 );
                 INSERT INTO remote_deletion_tombstones VALUES ('p', 'project', 'proj_keep', 't', 1, 'deleted');
                 CREATE TABLE handoff_open_grants_v1 (token_digest TEXT PRIMARY KEY);
                 INSERT INTO handoff_open_grants_v1 VALUES ('retired');
                 CREATE TABLE work_attempts_v1 (attempt_payload TEXT);
                 INSERT INTO work_attempts_v1 VALUES ('retired');
                 CREATE TABLE retained_work_like_table (value TEXT);
                 INSERT INTO retained_work_like_table VALUES ('keep');",
            )
            .unwrap();
        drop(connection);

        let lease = tracedecay_runtime_core::lifecycle_lease::acquire_exclusive_for_profile(
            temp.path(),
            OPERATION,
        )
        .unwrap();
        let stores = [retired_orchestration_store()];
        let targets = resettable_targets(&stores).unwrap();
        reset_stores(temp.path(), &targets, &stores, &lease).unwrap();

        let connection = rusqlite::Connection::open(&database).unwrap();
        let table_exists = |name: &str| -> bool {
            connection
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
                    rusqlite::params![name],
                    |row| row.get(0),
                )
                .unwrap()
        };
        assert!(!table_exists("handoff_open_grants_v1"));
        assert!(!table_exists("work_attempts_v1"));
        assert!(table_exists("code_projects"));
        assert!(table_exists("savings_ledger"));
        assert!(table_exists("analytics_events"));
        assert!(table_exists("remote_deletion_tombstones"));
        assert!(table_exists("retained_work_like_table"));
        let count = |sql: &str| -> i64 { connection.query_row(sql, (), |row| row.get(0)).unwrap() };
        assert_eq!(count("SELECT COUNT(*) FROM code_projects"), 1);
        assert_eq!(count("SELECT COUNT(*) FROM savings_ledger"), 1);
        assert_eq!(count("SELECT COUNT(*) FROM analytics_events"), 1);
        assert_eq!(count("SELECT COUNT(*) FROM remote_deletion_tombstones"), 1);
        assert_eq!(count("SELECT COUNT(*) FROM retained_work_like_table"), 1);
    }

    #[test]
    fn retired_sessions_reset_keeps_both_session_histories_and_the_registry() {
        let temp = tempfile::TempDir::new().unwrap();
        let profile = temp.path();
        let project_id = "proj_a5b3d7e3ebe14ca7";
        let shard = profile_sharded_data_root(profile, project_id);
        std::fs::create_dir_all(&shard).unwrap();
        let files = [
            profile.join(USER_SESSIONS_DB_FILENAME),
            shard.join(SESSIONS_DB_FILENAME),
        ];
        std::fs::write(profile.join(GLOBAL_DB_FILENAME), "untouched registry").unwrap();
        for (index, path) in files.iter().enumerate() {
            let db = rusqlite::Connection::open(path).unwrap();
            db.execute_batch(
                "CREATE TABLE workflow_schema (version INTEGER);
                              CREATE TABLE sessions (name TEXT);",
            )
            .unwrap();
            db.execute(
                "INSERT INTO sessions VALUES (?1)",
                [format!("original-{index}")],
            )
            .unwrap();
        }
        let stores = [
            StoreResetRequiredV1 {
                store: "profile sessions".to_owned(),
                ..retired_orchestration_store()
            },
            StoreResetRequiredV1 {
                store: format!("project sessions {project_id}"),
                ..retired_orchestration_store()
            },
        ];
        let targets = resettable_targets(&stores).unwrap();
        let lease = tracedecay_runtime_core::lifecycle_lease::acquire_exclusive_for_profile(
            profile, OPERATION,
        )
        .unwrap();
        reset_stores(profile, &targets, &stores, &lease).unwrap();
        for (index, path) in files.iter().enumerate() {
            let db = rusqlite::Connection::open(path).unwrap();
            let name: String = db
                .query_row("SELECT name FROM sessions", (), |row| row.get(0))
                .unwrap();
            assert_eq!(name, format!("original-{index}"));
            let count: i64 = db
                .query_row(
                    "SELECT count(*) FROM sqlite_schema WHERE name='workflow_schema'",
                    (),
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 0);
        }
        assert_eq!(
            std::fs::read(profile.join(GLOBAL_DB_FILENAME)).unwrap(),
            b"untouched registry"
        );
    }

    #[test]
    fn retired_reset_rolls_back_if_retained_rows_reference_a_retired_table() {
        let temp = tempfile::TempDir::new().unwrap();
        let database = temp.path().join(GLOBAL_DB_FILENAME);
        let connection = rusqlite::Connection::open(&database).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE work_attempts_v1 (id INTEGER PRIMARY KEY);
             INSERT INTO work_attempts_v1 VALUES (1);
             CREATE TABLE surviving_rows (attempt INTEGER REFERENCES work_attempts_v1(id));
             INSERT INTO surviving_rows VALUES (1);",
            )
            .unwrap();
        drop(connection);
        let lease = tracedecay_runtime_core::lifecycle_lease::acquire_exclusive_for_profile(
            temp.path(),
            OPERATION,
        )
        .unwrap();
        let stores = [retired_orchestration_store()];
        let targets = resettable_targets(&stores).unwrap();
        assert!(matches!(
            reset_stores(temp.path(), &targets, &stores, &lease),
            Err(TraceDecayError::Database { .. })
        ));
        let connection = rusqlite::Connection::open(&database).unwrap();
        let id: i64 = connection
            .query_row(
                "SELECT id FROM work_attempts_v1 JOIN surviving_rows ON attempt = id",
                (),
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(id, 1);
    }

    #[test]
    fn store_family_removal_keeps_every_other_store_in_the_directory() {
        let directory = tempfile::TempDir::new().expect("store directory");
        let root = directory.path();
        for file in [
            "sessions.db",
            "sessions.db-wal",
            "sessions.db-shm",
            "sessions.grafeo",
            "sessions.verified",
            "user-sessions.verified",
            "tracedecay.verified",
            "sessions.grafeo.corruption-lock",
            "tracedecay.db",
            "tracedecay.db-wal",
            "tracedecay.grafeo",
            "store_manifest.json",
            "user-sessions.db",
            "global.db",
            "global.db-wal",
            "global.db-shm",
            "profile-identity.json",
            "sessions.unrelated",
            ".sessions.db.notes",
        ] {
            std::fs::write(root.join(file), file).expect("write store file");
        }
        for dir in [
            ".sessions.db.host-admission",
            "sessions.db.delivery-settlement-spool-v1",
            "sessions.grafeo.wal",
            "sessions.grafeo.spill",
            "sessions.spill",
            "sessions.sealed",
            "code-index-v1",
        ] {
            std::fs::create_dir(root.join(dir)).expect("create store directory");
            std::fs::write(root.join(dir).join("entry"), dir).expect("write store entry");
        }

        assert_eq!(remove_store_family(root, "sessions.db").unwrap(), 10);
        assert_eq!(remove_store_family(root, GLOBAL_DB_FILENAME).unwrap(), 3);

        let mut kept: Vec<String> = std::fs::read_dir(root)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        kept.sort();
        assert_eq!(
            kept,
            [
                ".sessions.db.notes",
                "code-index-v1",
                "profile-identity.json",
                "sessions.grafeo.corruption-lock",
                "sessions.spill",
                "sessions.unrelated",
                "store_manifest.json",
                "tracedecay.db",
                "tracedecay.db-wal",
                "tracedecay.grafeo",
                "tracedecay.verified",
                "user-sessions.db",
                "user-sessions.verified",
            ]
        );
    }

    #[test]
    fn profile_sessions_reset_removes_only_its_graph_verification_marker() {
        let directory = tempfile::TempDir::new().unwrap();
        let root = directory.path();
        for name in [
            "sessions.db",
            "sessions.verified",
            "user-sessions.db",
            "user-sessions.verified",
        ] {
            std::fs::write(root.join(name), name).unwrap();
        }

        assert_eq!(
            remove_store_family(root, USER_SESSIONS_DB_FILENAME).unwrap(),
            2
        );
        assert!(!root.join("user-sessions.db").exists());
        assert!(!root.join("user-sessions.verified").exists());
        assert_eq!(
            std::fs::read(root.join("sessions.db")).unwrap(),
            b"sessions.db"
        );
        assert_eq!(
            std::fs::read(root.join("sessions.verified")).unwrap(),
            b"sessions.verified"
        );
    }

    #[test]
    fn unexpected_graph_verification_marker_kind_preserves_the_store() {
        let directory = tempfile::TempDir::new().unwrap();
        let root = directory.path();
        std::fs::write(root.join("sessions.db"), b"store").unwrap();
        let marker = root.join("sessions.verified");
        std::fs::create_dir(&marker).unwrap();
        std::fs::write(marker.join("foreign"), b"preserve").unwrap();

        assert!(remove_store_family(root, SESSIONS_DB_FILENAME).is_err());
        assert_eq!(std::fs::read(root.join("sessions.db")).unwrap(), b"store");
        assert_eq!(std::fs::read(marker.join("foreign")).unwrap(), b"preserve");
    }

    #[test]
    fn unexpected_sqlite_member_kind_preserves_the_whole_family() {
        let directory = tempfile::TempDir::new().unwrap();
        let root = directory.path();
        std::fs::write(root.join("sessions.db"), b"main").unwrap();
        let foreign = root.join("sessions.db-wal");
        std::fs::create_dir(&foreign).unwrap();
        std::fs::write(foreign.join("entry"), b"keep").unwrap();
        assert!(remove_store_family(root, "sessions.db").is_err());
        assert_eq!(std::fs::read(root.join("sessions.db")).unwrap(), b"main");
        assert_eq!(std::fs::read(foreign.join("entry")).unwrap(), b"keep");
    }

    #[test]
    fn a_store_that_is_not_resettable_on_its_own_refuses_the_whole_reset() {
        let store = |label: &str, remedy: &str| StoreResetRequiredV1 {
            store: label.to_owned(),
            authority: "observations".to_owned(),
            found_version: None,
            required_version: None,
            reason: "rows predate the unified identity".to_owned(),
            remedy: remedy.to_owned(),
        };
        assert_eq!(
            resettable_targets(&[
                store("profile sessions", "tracedecay wipe --stale --yes"),
                store(
                    "project sessions proj_a5b3d7e3ebe14ca7",
                    "tracedecay wipe --stale --yes"
                ),
                store("profile hook admissions", "tracedecay wipe --stale --yes"),
                store(
                    "project hook admissions proj_a5b3d7e3ebe14ca7",
                    "tracedecay wipe --stale --yes"
                ),
            ])
            .unwrap(),
            [
                ResettableStoreV1::ProfileSessions,
                ResettableStoreV1::ProjectSessions {
                    project_id: "proj_a5b3d7e3ebe14ca7".to_owned()
                },
                ResettableStoreV1::ProfileHookAdmissions,
                ResettableStoreV1::ProjectHookAdmissions {
                    project_id: "proj_a5b3d7e3ebe14ca7".to_owned()
                },
            ]
        );
        assert_eq!(
            resettable_targets(&[
                store("profile authority", "tracedecay wipe --stale --yes"),
                store("profile sessions", "tracedecay wipe --stale --yes"),
            ])
            .unwrap(),
            [
                ResettableStoreV1::ProfileAuthority,
                ResettableStoreV1::ProfileSessions
            ]
        );
        assert_eq!(
            resettable_targets(&[
                store("profile sessions", "tracedecay wipe --stale --yes"),
                store("ProfileMemory", "tracedecay wipe --all --yes"),
            ])
            .unwrap_err()
            .to_string(),
            "config error: ProfileMemory requires reset (rows predate the unified identity) \
             and is not reset on its own; run `tracedecay wipe --all --yes`. Nothing was wiped."
        );
    }
}
