use std::future::Future;
use std::io::{self, BufRead, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::time::Duration;
use tracedecay_maintenance::retention::footprint::{
    MAX_FOOTPRINT_ENTRIES, WalkTerminationV1, WalkedEntryV1, walk_regular_files_with_budget,
};
use tracedecay_runtime_core::config::{GLOBAL_DB_FILENAME, ProfileRoot};
use tracedecay_runtime_core::shard_runtime::registry::lock_offline_sqlite_family_for_reset;
use tracedecay_runtime_core::storage::{
    SESSIONS_DB_FILENAME, USER_MEMORY_DB_FILENAME, USER_SESSIONS_DB_FILENAME,
    graph_store_data_paths,
};

use tracedecay_global_db::profile_registry_maintenance::{
    ProfileRegistryMaintenanceRuntime, remove_store_directory, verify_store_path_absent,
};

use crate::application_cli::config_error;
use crate::global;

use tracedecay_contracts::retrieval::{
    AdminCliRegistryContextV1, AdminCliResultV1, AdminCliSurfaceRequestV1,
};

use super::daemon::{admin_cli_result, admin_cli_result_mismatch, registry_context};

/// Bounds the wait for the profile lifecycle lease after the managed daemon
/// service is stopped. The stop itself is separately bounded by the service
/// supervisor (the generated unit's `TimeoutStopSec` SIGKILLs a hung daemon),
/// so this only covers lease release after process exit plus short-lived
/// shared holders such as hooks and doctor runs.
const PROFILE_OFFLINE_LEASE_TIMEOUT: Duration = Duration::from_secs(10);

const PROFILE_SQLITE_DATABASES: [&str; 3] = [
    GLOBAL_DB_FILENAME,
    USER_SESSIONS_DB_FILENAME,
    USER_MEMORY_DB_FILENAME,
];
#[derive(Clone, Copy)]
enum StoreMemberKind {
    File,
    Directory,
}

use StoreMemberKind::{Directory, File};

const PROFILE_DATABASE_PATHS: [(&str, StoreMemberKind); 9] = [
    ("projects", Directory),
    ("remote", Directory),
    ("agent_managed", Directory),
    (tracedecay_hooks::PROFILE_HOOK_ADMISSIONS_DIR, Directory),
    (
        tracedecay_runtime_core::storage::RESPONSE_HANDLES_DIRECTORY,
        Directory,
    ),
    ("lcm-payloads", Directory),
    ("hook_analytics.jsonl", File),
    ("hook_analytics.jsonl.lock", File),
    ("maintenance", Directory),
];

fn lock_offline_store_family(
    directory: &Path,
    database: &str,
) -> tracedecay_domain::errors::Result<Option<tracedecay_private_fs::FileLease>> {
    let path = directory.join(database);
    lock_offline_sqlite_family_for_reset(&path)
        .map_err(|error| wipe_io("lock offline SQLite family", &path, &error))
}

/// Exact data files and directories belonging to the relational shard.
/// Sidecars and projections go before the SQLite main so an interrupted
/// reset can still rediscover its stale authority.
fn sqlite_store_data_members(database: &str) -> Vec<(PathBuf, StoreMemberKind)> {
    let sessions = database == SESSIONS_DB_FILENAME || database == USER_SESSIONS_DB_FILENAME;
    let mut members = Vec::new();
    if sessions || database == USER_MEMORY_DB_FILENAME {
        let (files, directories) =
            graph_store_data_paths(&Path::new(database).with_extension("grafeo"));
        members.extend(directories.into_iter().map(|path| (path, Directory)));
        members.extend(files.into_iter().map(|path| (path, File)));
    }
    if sessions {
        members.push((format!(".{database}.host-admission").into(), Directory));
        members.push((
            format!("{database}.delivery-settlement-spool-v1").into(),
            Directory,
        ));
    }
    members.extend(
        ["-wal", "-shm", "-journal", ""]
            .map(|suffix| (PathBuf::from(format!("{database}{suffix}")), File)),
    );
    members
}

/// Under the exclusive offline lease, refuse every ambiguous member before
/// the first removal, including a directory in the place of a regular file.
fn remove_checked_profile_members(
    directory: &Path,
    members: &[(PathBuf, StoreMemberKind)],
) -> tracedecay_domain::errors::Result<usize> {
    for (name, kind) in members {
        let path = directory.join(name);
        tracedecay_runtime_core::storage::reject_symlink_components(&path, "offline store data")
            .map_err(|error| wipe_io("validate store data", &path, &error))?;
        match std::fs::symlink_metadata(&path) {
            Ok(meta)
                if match kind {
                    File => meta.is_file(),
                    Directory => meta.is_dir(),
                } => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Ok(_) => {
                return Err(tracedecay_domain::errors::TraceDecayError::Config {
                    message: format!(
                        "unexpected file type for offline store data '{}'",
                        path.display()
                    ),
                });
            }
            Err(error) => return Err(wipe_io("inspect offline store data", &path, &error)),
        }
    }
    let mut removed = 0;
    for (name, _) in members {
        removed += usize::from(remove_fixed_profile_path(directory, name)?);
        verify_store_path_absent(&directory.join(name))?;
    }
    Ok(removed)
}

/// The offline lifecycle authority admits deletion of the stale store
/// itself. Similar names, private initialization data and stable coordination
/// locks are not members of its data family.
pub(super) fn remove_store_family(
    directory: &Path,
    database: &str,
) -> tracedecay_domain::errors::Result<usize> {
    let _initialization = lock_offline_store_family(directory, database)?;
    remove_checked_profile_members(directory, &sqlite_store_data_members(database))
}

fn wipe_io(
    operation: &str,
    path: &Path,
    error: &std::io::Error,
) -> tracedecay_domain::errors::TraceDecayError {
    tracedecay_domain::errors::TraceDecayError::Config {
        message: format!("failed to {operation} '{}': {error}", path.display()),
    }
}

fn validate_complete_wipe_profile_root(
    profile_root: &Path,
    user_home: Option<&Path>,
) -> tracedecay_domain::errors::Result<()> {
    if !profile_root.is_absolute() {
        return Err(tracedecay_domain::errors::TraceDecayError::Config {
            message: format!(
                "complete profile wipe requires an absolute profile root, got '{}'",
                profile_root.display()
            ),
        });
    }
    let metadata = std::fs::symlink_metadata(profile_root)
        .map_err(|error| wipe_io("inspect complete-wipe profile root", profile_root, &error))?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(tracedecay_domain::errors::TraceDecayError::Config {
            message: format!(
                "complete profile wipe root '{}' must be a regular directory, not a symlink",
                profile_root.display()
            ),
        });
    }
    let canonical = profile_root.canonicalize().map_err(|error| {
        wipe_io(
            "canonicalize complete-wipe profile root",
            profile_root,
            &error,
        )
    })?;
    if canonical != profile_root || canonical.parent().is_none() {
        return Err(tracedecay_domain::errors::TraceDecayError::Config {
            message: format!(
                "complete profile wipe root '{}' must be an exact canonical non-filesystem-root directory",
                profile_root.display()
            ),
        });
    }
    if let Some(user_home) = user_home {
        let canonical_home = user_home
            .canonicalize()
            .map_err(|error| wipe_io("canonicalize user home", user_home, &error))?;
        if canonical_home.starts_with(&canonical) {
            return Err(tracedecay_domain::errors::TraceDecayError::Config {
                message: format!(
                    "complete profile wipe root '{}' must not be the user home or one of its ancestors",
                    profile_root.display()
                ),
            });
        }
    }
    Ok(())
}

pub(super) fn remove_fixed_profile_path(
    profile_root: &Path,
    name: impl AsRef<Path>,
) -> tracedecay_domain::errors::Result<bool> {
    use tracedecay_private_fs::framed_log::{DirectorySyncPolicy, sync_directory};

    let path = profile_root.join(name);
    tracedecay_runtime_core::storage::reject_symlink_components(
        &path,
        "profile database wipe target",
    )
    .map_err(|error| wipe_io("validate wipe target", &path, &error))?;
    let removed = match std::fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.is_dir() => {
            // `remove_dir_all` does not follow directory symlinks. The exact
            // fixed child and every existing parent were also rejected above
            // when symlinked, while the exclusive lifecycle lease prevents a
            // cooperating TraceDecay writer from racing this private profile.
            std::fs::remove_dir_all(&path)
                .map_err(|error| wipe_io("remove profile database directory", &path, &error))?;
            true
        }
        Ok(metadata) if metadata.is_file() => {
            tracedecay_runtime_core::storage::PrivateStoreIo::remove_file_durable(&path)
                .map_err(|error| wipe_io("remove profile database file", &path, &error))?
        }
        Ok(_) => {
            return Err(tracedecay_domain::errors::TraceDecayError::Config {
                message: format!(
                    "profile database wipe target '{}' is not a regular file or directory",
                    path.display()
                ),
            });
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => return Err(wipe_io("inspect profile database path", &path, &error)),
    };
    sync_directory(profile_root, DirectorySyncPolicy::Strict)
        .map_err(|error| wipe_io("sync profile after database removal", profile_root, &error))?;
    Ok(removed)
}

/// The exclusive maintenance window a destructive profile command runs in.
///
/// The fast path is an uncontended lease. When the lease is busy, most often
/// because the managed daemon retains a shared lease for its whole lifetime.
/// the profile is taken offline by quiescing the installed service (bounded
/// by the supervisor's stop timeout, which SIGKILLs a hung or wedged daemon),
/// and [`Self::finish`] restores the captured service state afterward.
pub(crate) enum ProfileOfflineAuthority {
    /// The lease was free; no daemon coordination was needed.
    Lease(tracedecay_runtime_core::lifecycle_lease::LifecycleLease),
    /// The managed daemon service was quiesced; dropping or finishing this
    /// restores its prior state.
    QuiescedDaemon(Box<tracedecay_daemon_control::QuiescedDaemonLifecycle>),
}

impl ProfileOfflineAuthority {
    pub(crate) fn lease(
        &self,
    ) -> tracedecay_domain::errors::Result<&tracedecay_runtime_core::lifecycle_lease::LifecycleLease>
    {
        match self {
            Self::Lease(lease) => Ok(lease),
            Self::QuiescedDaemon(guard) => guard.lifecycle_lease(),
        }
    }

    /// Releases the maintenance window, restarting the managed daemon when it
    /// was running before. The destructive outcome is already decided when
    /// this runs; a restore failure is reported on its own.
    pub(crate) fn finish(self) -> tracedecay_domain::errors::Result<()> {
        match self {
            Self::Lease(lease) => {
                drop(lease);
                Ok(())
            }
            Self::QuiescedDaemon(guard) => guard.finish(),
        }
    }
}

/// Opens an existing exact-final profile registry without creating one, then
/// admits the lease into [`ProfileRegistryMaintenanceRuntime`].
pub(crate) async fn try_admit_profile_registry(
    profile_root: &Path,
) -> tracedecay_domain::errors::Result<Option<ProfileRegistryMaintenanceRuntime>> {
    if !profile_root.try_exists().map_err(|error| {
        tracedecay_domain::errors::TraceDecayError::Database {
            operation: "inspect existing profile root".to_string(),
            message: error.to_string(),
        }
    })? {
        return Ok(None);
    }
    let profile_root = profile_root.canonicalize().map_err(|error| {
        tracedecay_domain::errors::TraceDecayError::Database {
            operation: "resolve existing profile registry".to_string(),
            message: error.to_string(),
        }
    })?;
    if !profile_root
        .join(GLOBAL_DB_FILENAME)
        .try_exists()
        .map_err(
            |error| tracedecay_domain::errors::TraceDecayError::Database {
                operation: "inspect existing profile registry".to_string(),
                message: error.to_string(),
            },
        )?
    {
        return Ok(None);
    }
    let identity = tracedecay_daemon_identity::profile_identity::load_existing(&profile_root)?;
    let registry: Pin<
        Box<
            dyn Future<
                    Output = tracedecay_domain::errors::Result<
                        tracedecay_store_runtime::DaemonSessionRuntimeRegistryV1,
                    >,
                > + Send,
        >,
    > = Box::pin(tracedecay_store_runtime::DaemonSessionRuntimeRegistryV1::open(identity));
    let registry = registry.await?;
    let profile_database: Pin<
        Box<
            dyn Future<
                    Output = tracedecay_domain::errors::Result<
                        tracedecay_global_db::RegisteredGlobalDbLeaseV1,
                    >,
                > + Send
                + '_,
        >,
    > = Box::pin(registry.profile_database());
    let profile_database = profile_database.await?;
    Ok(Some(
        ProfileRegistryMaintenanceRuntime::from_admitted_lease(profile_database),
    ))
}

/// Takes the whole profile offline for a destructive maintenance command,
/// within a bound, or refuses typed, never "retry after it finishes".
///
/// The managed daemon holds a shared lifecycle lease for its entire lifetime,
/// and a daemon wedged in a terminal retry loop (issue #765's unseatable
/// sealed generation) never exits, so a bare lease attempt refuses forever.
/// exactly when the operator most needs the escape hatch. On contention this
/// stops the installed service (the supervisor bounds the stop and SIGKILLs a
/// hung daemon), waits a bounded interval for the lease, and restores the
/// captured service state when the caller finishes.
#[tracing::instrument(name = "cli.profile.offline_acquire", level = "trace", skip_all)]
pub(crate) fn take_profile_offline(
    profile: &ProfileRoot,
    profile_root: &Path,
    operation: &'static str,
) -> tracedecay_domain::errors::Result<ProfileOfflineAuthority> {
    take_profile_offline_with_timeout(
        profile,
        profile_root,
        operation,
        PROFILE_OFFLINE_LEASE_TIMEOUT,
    )
}

fn take_profile_offline_with_timeout(
    profile: &ProfileRoot,
    profile_root: &Path,
    operation: &'static str,
    lease_timeout: Duration,
) -> tracedecay_domain::errors::Result<ProfileOfflineAuthority> {
    use tracedecay_runtime_core::lifecycle_lease::ExclusiveLeaseAttempt;

    match tracedecay_runtime_core::lifecycle_lease::try_acquire_exclusive_for_profile(
        profile_root,
        operation,
    )? {
        ExclusiveLeaseAttempt::Acquired(lease) => Ok(ProfileOfflineAuthority::Lease(lease)),
        ExclusiveLeaseAttempt::Busy { owner_operation } => {
            let holder = owner_operation
                .as_deref()
                .map_or_else(String::new, |owner| format!(" (held by {owner})"));
            eprintln!(
                "The profile lifecycle lease is busy{holder}; stopping the managed TraceDecay \
                 daemon service to take the profile offline. Restoration of the previous service state is \
                 attempted when {operation} finishes."
            );
            match tracedecay_daemon_control::QuiescedDaemonLifecycle::acquire_with_timeout(
                profile,
                operation,
                lease_timeout,
                crate::product_runtime::PRODUCT_BUILD_VERSION,
            ) {
                Ok(guard) => {
                    eprintln!("Profile is offline for {operation}.");
                    Ok(ProfileOfflineAuthority::QuiescedDaemon(Box::new(guard)))
                }
                Err(error) => Err(tracedecay_domain::errors::TraceDecayError::Config {
                    message: format!(
                        "{operation} could not take the profile offline within its \
                         {}s lease bound: {error}. If an unmanaged daemon or another maintenance command \
                         holds the profile, stop it and re-run.",
                        lease_timeout.as_secs()
                    ),
                }),
            }
        }
    }
}

fn wipe_complete_profile_database_state(
    profile_root: &Path,
) -> tracedecay_domain::errors::Result<usize> {
    let mut leases = Vec::new();
    let mut members = PROFILE_DATABASE_PATHS
        .map(|(name, is_directory)| (PathBuf::from(name), is_directory))
        .to_vec();
    for database in PROFILE_SQLITE_DATABASES {
        leases.push(lock_offline_store_family(profile_root, database)?);
        members.extend(sqlite_store_data_members(database));
    }
    remove_checked_profile_members(profile_root, &members)
}

/// Handles the `wipe` and `wipe --all` commands.
///
/// `assume_yes` carries the global `--yes` confirmation flag. It is the same
/// non-interactive acceptance every other destructive first-party command
/// takes, so a scripted caller no longer has to feed `go!` through a pipe on
/// stdin to reach the wipe.
#[tracing::instrument(name = "cli.wipe.run", level = "trace", skip_all)]
pub(crate) async fn handle_wipe(
    profile: &ProfileRoot,
    all: bool,
    assume_yes: bool,
) -> tracedecay_domain::errors::Result<()> {
    handle_wipe_inner(profile, all, assume_yes).await
}

fn handle_wipe_inner(
    profile: &ProfileRoot,
    all: bool,
    assume_yes: bool,
) -> std::pin::Pin<
    Box<dyn std::future::Future<Output = tracedecay_domain::errors::Result<()>> + Send + 'static>,
> {
    // Erase the deeply nested wipe future before it reaches the measured
    // wrapper so every profiling feature can compute its layout.
    let profile = profile.clone();
    Box::pin(async move {
        let profile = &profile;
        let profile_root = profile.data_dir().to_path_buf();
        let home_tracedecay = Some(profile_root.clone());
        if all {
            validate_complete_wipe_profile_root(
                &profile_root,
                profile.home().map(std::path::Path::to_path_buf).as_deref(),
            )?;
        }
        if wipe_must_not_wait_for_stdin(assume_yes, io::stdin().is_terminal()) {
            return Err(tracedecay_domain::errors::TraceDecayError::Config {
                message: "wipe is irreversible and stdin is not a terminal; pass --yes to confirm. Nothing was wiped.".to_string(),
            });
        }
        // A wedged daemon never exits on its own, so the lease is acquired
        // through the bounded profile-offline sequence instead of a bare
        // fail-fast attempt whose only advice was to wait for it.
        let profile_offline = take_profile_offline(profile, &profile_root, "wipe")?;
        let outcome = wipe_under_profile_offline(
            profile,
            all,
            assume_yes,
            &profile_root,
            &home_tracedecay,
            &profile_offline,
        )
        .await;
        let restore = profile_offline.finish();
        join_outcome_and_restore(RestoreWording::ManagedService, "wipe", outcome, restore)
    })
}

/// Attaches the exact reset command to a typed reset refusal so the operator
/// never has to translate the authority name into a recovery step.
pub(crate) fn annotate_reset_required(
    error: tracedecay_domain::errors::TraceDecayError,
    project_root: Option<&Path>,
) -> tracedecay_domain::errors::TraceDecayError {
    let authority = match &error {
        tracedecay_domain::errors::TraceDecayError::ResetRequired { authority, .. } => {
            authority.as_str()
        }
        tracedecay_domain::errors::TraceDecayError::ProfileResetRequired { component, .. } => {
            component
        }
        _ => return error,
    };
    let remedy = tracedecay_mcp::reset_required_remedy(authority, project_root);
    config_error(format!("{error}\n\n{remedy}"))
}

/// The text the process boundary prints after `Error: `. A route refusal
/// with typed detail prints its reason code and one line per detail field, so
/// a parked index shows its whole cause and remedy rather than the bounded
/// sentence its message folds them into.
pub(crate) fn process_error_text(error: tracedecay_domain::errors::TraceDecayError) -> String {
    if let (Some((reason_code, _, _)), Some(detail)) = (
        error.project_route_context(),
        error.project_route_typed_detail(),
    ) {
        let mut text = format!("project route error ({reason_code})");
        for (label, value) in detail.labelled_fields() {
            text.push_str(&format!("\n{label}: {value}"));
        }
        return text;
    }
    annotate_reset_required(error, None).to_string()
}

/// How [`join_outcome_and_restore`] words a failed daemon restore.
#[derive(Clone, Copy)]
pub(crate) enum RestoreWording {
    /// Destructive profile commands: always name the managed service state.
    ManagedService,
    /// Update and restart: a lone restore error passes through unchanged.
    DaemonState,
}

/// Combines a command's outcome with the daemon-restore outcome so neither
/// failure can shadow the other.
pub(crate) fn join_outcome_and_restore<T>(
    wording: RestoreWording,
    operation: &str,
    outcome: tracedecay_domain::errors::Result<T>,
    restore: tracedecay_domain::errors::Result<()>,
) -> tracedecay_domain::errors::Result<T> {
    let Err(restore_error) = restore else {
        return outcome;
    };
    let message = match (wording, outcome) {
        (RestoreWording::ManagedService, Ok(_)) => format!(
            "{operation} completed, but the managed daemon service state could not be \
             restored: {restore_error}"
        ),
        (RestoreWording::ManagedService, Err(error)) => format!(
            "{error}; additionally the managed daemon service state could not be \
             restored: {restore_error}"
        ),
        (RestoreWording::DaemonState, Ok(_)) => return Err(restore_error),
        (RestoreWording::DaemonState, Err(operation_error)) => format!(
            "{operation} failed: {operation_error}; daemon state restoration also failed: {restore_error}"
        ),
    };
    Err(tracedecay_domain::errors::TraceDecayError::Config { message })
}

/// Non-terminal wipe must not read stdin. Irreversible deletion still requires
/// `--yes`; a hanging prompt would make the human the pipeline.
pub(crate) fn wipe_must_not_wait_for_stdin(assume_yes: bool, stdin_is_terminal: bool) -> bool {
    !assume_yes && !stdin_is_terminal
}

/// The destructive wipe body, run inside the profile-offline window. The
/// maintenance scope and registry handles drop before the caller restores the
/// daemon service.
async fn wipe_under_profile_offline(
    profile: &ProfileRoot,
    all: bool,
    assume_yes: bool,
    profile_root: &Path,
    home_tracedecay: &Option<PathBuf>,
    profile_offline: &ProfileOfflineAuthority,
) -> tracedecay_domain::errors::Result<()> {
    {
        let _database_scope = tracedecay_runtime_core::db::enter_maintenance_database_scope(
            profile_offline.lease()?,
            profile_root,
            "wipe",
        )?;
        let registry = if all {
            None
        } else {
            try_admit_profile_registry(profile_root).await?
        };

        // A complete wipe is deliberately schema-independent: the databases may
        // be corrupt or newer than this binary, and opening the state we are about
        // to destroy would make the recovery command unavailable. Local wipes keep
        // their registry-backed target classification and ledger cleanup.
        let project_paths = if all {
            Vec::new()
        } else {
            global::gather_target_projects(profile, false).await?
        };
        let mut targets = Vec::new();
        for path in &project_paths {
            let location = global::classify_project_storage_with_registry(
                profile,
                path,
                registry.as_ref(),
                home_tracedecay.as_deref(),
            )
            .await?;
            targets.push(location);
        }

        if !all && targets.is_empty() {
            eprintln!("No tracedecay projects found in current folder, parents, or children.");
            return Ok(());
        }

        global::print_flash_warning(all, &targets);

        if assume_yes {
            eprintln!("\x1b[33m--yes supplied, proceeding without the interactive prompt.\x1b[0m");
        } else if wipe_must_not_wait_for_stdin(assume_yes, io::stdin().is_terminal()) {
            // Wipe deletes stores. A non-terminal caller must pass `--yes`.
            // Reading stdin here hangs an agent whose pipe stays open.
            return Err(tracedecay_domain::errors::TraceDecayError::Config {
                message: "wipe is irreversible and stdin is not a terminal; pass --yes to confirm. Nothing was wiped.".to_string(),
            });
        } else {
            eprint!("Type \x1b[1;32mgo!\x1b[0m to confirm (anything else aborts): ");
            io::stderr().flush().ok();
            let mut answer = String::new();
            io::stdin().lock().read_line(&mut answer).map_err(|e| {
                tracedecay_domain::errors::TraceDecayError::Config {
                    message: format!("failed to read stdin: {e}"),
                }
            })?;
            if answer.trim() != "go!" {
                eprintln!("\x1b[33mAborted. Nothing was wiped.\x1b[0m");
                return Ok(());
            }
        }

        if all {
            let removed = wipe_complete_profile_database_state(profile_root)?;
            eprintln!();
            eprintln!(
                "\x1b[32mWiped complete profile database state ({removed} filesystem entries).\x1b[0m"
            );
            return Ok(());
        }

        let mut failures = Vec::new();
        let mut wiped_paths: Vec<PathBuf> = Vec::new();

        for location in &targets {
            match remove_store_directory(&location.data_root) {
                Ok(_) => wiped_paths.push(location.project_root.clone()),
                Err(error) => {
                    eprintln!(
                        "  \x1b[31m✗\x1b[0m {} ({error})",
                        location.data_root.display()
                    );
                    failures.push(format!("{} ({error})", location.data_root.display()));
                }
            }
        }

        if !wiped_paths.is_empty()
            && let Some(registry) = registry.as_ref()
        {
            registry.delete_project_paths(&wiped_paths).await?;
        }
        for path in &wiped_paths {
            eprintln!("  \x1b[32m✔\x1b[0m wiped {}", path.display());
        }
        let removed = wiped_paths.len();

        if !failures.is_empty() {
            return Err(tracedecay_domain::errors::TraceDecayError::Config {
                message: format!(
                    "local wipe failed for {} selected target(s): {}",
                    failures.len(),
                    failures.join("; ")
                ),
            });
        }

        eprintln!();
        eprintln!("\x1b[32mWiped {removed} project(s).\x1b[0m");
        Ok(())
    }
}

/// Handles the `list` and `list --all` commands.
#[tracing::instrument(name = "cli.list.run", level = "trace", skip_all)]
pub(crate) async fn handle_list(
    profile: &ProfileRoot,
    all: bool,
) -> tracedecay_domain::errors::Result<()> {
    handle_list_inner(profile, all).await
}

fn handle_list_inner(
    profile: &ProfileRoot,
    all: bool,
) -> std::pin::Pin<
    Box<dyn std::future::Future<Output = tracedecay_domain::errors::Result<()>> + Send + 'static>,
> {
    // Erase the deeply nested list future before it reaches the measured
    // wrapper so every profiling feature can compute its layout.
    let profile = profile.clone();
    Box::pin(async move {
        let profile = &profile;
        use tracedecay_runtime_core::text::format_token_count;

        let home_tracedecay = Some(profile.data_dir().to_path_buf());
        let project_paths = if all {
            global::gather_target_projects(profile, true).await?
        } else {
            global::gather_list_projects(profile).await?
        };

        if !all && project_paths.is_empty() {
            println!("No tracedecay projects found in current folder, parents, or children.");
            return Ok(());
        }

        let token_rows = match admin_cli_result(
            profile,
            None,
            AdminCliSurfaceRequestV1::RegistryProjectTokens {
                project_args: project_paths.clone(),
            },
        )
        .await?
        {
            AdminCliResultV1::RegistryProjectTokens(tokens) => tokens.projects,
            _ => return Err(admin_cli_result_mismatch("registry_project_tokens")),
        };
        let mut rows: Vec<ListRow> = Vec::with_capacity(project_paths.len());
        let mut token_errors: Vec<String> = Vec::new();
        let mut remaining_entries = MAX_FOOTPRINT_ENTRIES;

        for path in &project_paths {
            let mut location = global::classify_project_storage(profile, path)?;
            if location.status == global::ProjectStorageStatus::Stale
                && let Some(profile_root) = home_tracedecay.as_deref()
            {
                let stores = match registry_context(profile, path.clone()).await? {
                    AdminCliRegistryContextV1::Ok { stores, .. } => stores,
                    _ => Vec::new(),
                };
                if let Some(store) =
                    stores
                        .iter()
                        .filter_map(|entry| entry.get("store"))
                        .find(|store| {
                            store.get("store_kind").and_then(serde_json::Value::as_str)
                                == Some("code_project")
                        })
                    && let Some(registry_location) =
                        tracedecay_runtime_core::storage::classify_registry_storage_value(
                            path,
                            profile_root,
                            store,
                        )
                {
                    location = registry_location;
                }
            }
            let has_data = location.data_root.exists();
            let size = list_store_size_bytes(all, &location.data_root, &mut remaining_entries);
            let project_key = tracedecay_global_db::RegisteredGlobalDb::canonical_project_key(path);
            let token_row = token_rows.iter().find(|row| {
                tracedecay_global_db::RegisteredGlobalDb::canonical_project_key(&row.project)
                    == project_key
            });
            // `None` is a total this run could not read, which is not the same
            // answer as a project that has saved nothing.
            let tokens = token_row.and_then(|row| row.tokens);
            if tokens.is_none() {
                let reason = token_row
                    .and_then(|row| row.error.as_deref())
                    .unwrap_or("no token total reported for this project");
                token_errors.push(format!("{}: {reason}", path.display()));
            }
            rows.push(ListRow {
                path: path.clone(),
                status_label: location.status.label(),
                has_data,
                size,
                tokens,
            });
        }

        if all {
            append_orphan_manifest_rows(
                &mut rows,
                &project_paths,
                home_tracedecay.as_deref(),
                &mut remaining_entries,
            );
        }

        if rows.is_empty() {
            println!("No tracedecay projects tracked in the global DB.");
            return Ok(());
        }

        let total_size = rows.iter().try_fold(0u64, |acc, row| {
            row.size.map(|size| acc.saturating_add(size))
        });
        let total_tokens: u64 = rows.iter().filter_map(|row| row.tokens).sum();

        rows.sort_by(|a, b| b.tokens.cmp(&a.tokens).then_with(|| a.path.cmp(&b.path)));

        let path_w = rows
            .iter()
            .map(|r| {
                format!("{} [{}]", r.path.display(), r.status_label)
                    .chars()
                    .count()
            })
            .max()
            .unwrap_or(0);

        println!("Found {} tracedecay project(s):", rows.len());
        println!();
        for r in &rows {
            let path_str = format!("{} [{}]", r.path.display(), r.status_label);
            let pad = path_w.saturating_sub(path_str.chars().count());
            let size_str = match r.size {
                Some(size) if r.has_data => tracedecay_runtime_core::text::format_bytes(size),
                _ => "—".to_string(),
            };
            let tokens_str = match r.tokens {
                None => "unavailable".to_string(),
                Some(0) => "—".to_string(),
                Some(tokens) => format_token_count(tokens),
            };
            println!(
                "  {path_str}{pad}  {size:>10}  {tokens:>10} tokens",
                pad = " ".repeat(pad),
                size = size_str,
                tokens = tokens_str
            );
        }
        println!();
        let total_tokens_str = if total_tokens == 0 {
            "—".to_string()
        } else {
            format_token_count(total_tokens)
        };
        let unreadable = rows.iter().filter(|row| row.tokens.is_none()).count();
        let total_suffix = if unreadable == 0 {
            String::new()
        } else {
            format!(" (excludes {unreadable} project(s) with unavailable totals)")
        };
        println!(
            "Total: {} on disk · {} tokens saved{}",
            total_size.map_or_else(
                || "—".to_string(),
                tracedecay_runtime_core::text::format_bytes
            ),
            total_tokens_str,
            total_suffix
        );
        if !token_errors.is_empty() {
            eprintln!();
            eprintln!(
                "Token totals could not be read for {} project(s):",
                token_errors.len()
            );
            for error in &token_errors {
                eprintln!("  {error}");
            }
        }
        Ok(())
    })
}

fn list_store_size_bytes(
    all: bool,
    data_root: &Path,
    remaining_entries: &mut usize,
) -> Option<u64> {
    if !all {
        return None;
    }
    match std::fs::symlink_metadata(data_root) {
        Ok(metadata) if metadata.is_dir() => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Some(0),
        _ => return None,
    }
    let mut size = 0u64;
    let mut unavailable = false;
    let termination =
        walk_regular_files_with_budget(data_root, remaining_entries, &|| None, &mut |_, entry| {
            match entry {
                WalkedEntryV1::File { bytes } => size = size.saturating_add(bytes),
                WalkedEntryV1::Unavailable => unavailable = true,
            }
        });
    (termination == WalkTerminationV1::Complete && !unavailable).then_some(size)
}

#[derive(Debug)]
struct ListRow {
    path: std::path::PathBuf,
    status_label: &'static str,
    has_data: bool,
    /// `None` when this run did not completely measure the store. Default
    /// `list` skips sizing; `list --all` shares one bounded entry census.
    size: Option<u64>,
    /// `None` when this run could not read the project's saved-token total.
    tokens: Option<u64>,
}

fn append_orphan_manifest_rows(
    rows: &mut Vec<ListRow>,
    project_paths: &[std::path::PathBuf],
    profile_root: Option<&Path>,
    remaining_entries: &mut usize,
) {
    let Some(profile_root) = profile_root else {
        return;
    };
    let registered: std::collections::HashSet<String> = project_paths
        .iter()
        .map(|path| tracedecay_global_db::RegisteredGlobalDb::canonical_project_key(path))
        .collect();
    let report = tracedecay_global_db::registry_maintenance::inspect_profile_store_orphans(
        profile_root,
        tracedecay_runtime_core::tracedecay::current_timestamp(),
    );
    for plan in report.plans {
        if plan.status
            != tracedecay_global_db::registry_maintenance::RegistryOrphanRelinkStatus::Eligible
        {
            continue;
        }
        let key = tracedecay_global_db::RegisteredGlobalDb::canonical_project_key(
            &plan.project.project_root,
        );
        if registered.contains(&key) {
            continue;
        }
        let data_root = profile_root.join(&plan.store.store_relpath);
        let has_data = data_root.exists();
        let size = list_store_size_bytes(true, &data_root, remaining_entries);
        rows.push(ListRow {
            path: plan.project.project_root,
            status_label: "orphan manifest-reconstructable",
            has_data,
            size,
            tokens: Some(0),
        });
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod wipe_safety_tests {
    use super::*;

    #[test]
    fn reset_refusals_name_the_authority_and_the_exact_reset_command() {
        let profile = annotate_reset_required(
            tracedecay_domain::errors::TraceDecayError::reset_required(
                "session temporal",
                "persisted session temporal schema is the published v3 shape",
            ),
            None,
        )
        .to_string();
        assert!(profile.contains("session temporal persisted shape requires reset"));
        assert!(profile.contains("refused authority: session temporal"));
        assert!(
            profile.contains("\n  tracedecay wipe --stale --yes"),
            "{profile}"
        );

        let project = annotate_reset_required(
            tracedecay_domain::errors::TraceDecayError::reset_required(
                "project store",
                "schema v26 is incompatible",
            ),
            Some(Path::new("/repo/example")),
        )
        .to_string();
        assert!(
            project.contains("reset-project-store --project-root /repo/example --yes"),
            "{project}"
        );

        let untouched = annotate_reset_required(
            tracedecay_domain::errors::TraceDecayError::Config {
                message: "unrelated".to_owned(),
            },
            None,
        );
        assert_eq!(untouched.to_string(), "config error: unrelated");
    }

    #[test]
    fn nonterminal_wipe_without_yes_does_not_wait_on_stdin() {
        assert!(wipe_must_not_wait_for_stdin(false, false));
        assert!(!wipe_must_not_wait_for_stdin(true, false));
        assert!(!wipe_must_not_wait_for_stdin(false, true));
    }

    #[test]
    fn default_list_omits_recursive_store_size() {
        let temporary = tempfile::TempDir::new().expect("temporary stores");
        let missing = temporary.path().join("missing-store");
        let mut remaining_entries = 1;
        assert_eq!(
            list_store_size_bytes(false, &missing, &mut remaining_entries),
            None
        );
        assert_eq!(
            list_store_size_bytes(true, &missing, &mut remaining_entries),
            Some(0)
        );
        assert_eq!(remaining_entries, 1);
    }

    #[test]
    fn all_list_shares_its_size_budget_and_omits_partial_measurements() {
        let temporary = tempfile::TempDir::new().expect("temporary stores");
        let first = temporary.path().join("first");
        let second = temporary.path().join("second");
        std::fs::create_dir(&first).expect("first store");
        std::fs::create_dir(&second).expect("second store");
        std::fs::write(first.join("payload"), [1u8; 7]).expect("first payload");
        std::fs::write(second.join("one"), [2u8; 5]).expect("second payload");
        std::fs::write(second.join("two"), [3u8; 11]).expect("third payload");
        let mut remaining_entries = 2;

        assert_eq!(
            list_store_size_bytes(true, &first, &mut remaining_entries),
            Some(7)
        );
        assert_eq!(remaining_entries, 1);
        assert_eq!(
            list_store_size_bytes(true, &second, &mut remaining_entries),
            None,
            "an incomplete store walk cannot contribute an exact total"
        );
        assert_eq!(remaining_entries, 0);
    }

    #[test]
    fn all_list_omits_a_store_that_cannot_be_enumerated() {
        let temporary = tempfile::TempDir::new().expect("temporary stores");
        let file_root = temporary.path().join("not-a-directory");
        std::fs::write(&file_root, [1u8]).expect("non-directory store");
        let mut remaining_entries = 1;

        assert_eq!(
            list_store_size_bytes(true, &file_root, &mut remaining_entries),
            None,
            "unavailable entries cannot be reported as an empty store"
        );
        assert_eq!(remaining_entries, 1);
    }

    #[cfg(unix)]
    #[test]
    fn all_list_keeps_failed_root_metadata_unknown() {
        let temporary = tempfile::TempDir::new().expect("temporary stores");
        let file_parent = temporary.path().join("not-a-directory");
        std::fs::write(&file_parent, [1u8]).expect("non-directory parent");
        let data_root = file_parent.join("store");
        assert!(!data_root.exists());
        assert!(data_root.try_exists().is_err());
        let mut remaining_entries = 1;

        assert_eq!(
            list_store_size_bytes(true, &data_root, &mut remaining_entries),
            None,
            "a failed root inspection does not prove an absent store"
        );
        assert_eq!(remaining_entries, 1);
    }

    #[test]
    fn complete_wipe_accepts_an_exact_canonical_profile_directory() {
        let profile = tempfile::TempDir::new().expect("create temporary profile");
        let profile = profile
            .path()
            .canonicalize()
            .expect("canonicalize temporary profile");
        let home = profile
            .parent()
            .expect("temporary profile has a parent")
            .to_path_buf();

        validate_complete_wipe_profile_root(&profile, Some(&home))
            .expect("exact private profile root is safe to wipe");
    }

    #[test]
    fn complete_wipe_rejects_relative_user_home_and_filesystem_roots() {
        let profile = tempfile::TempDir::new().expect("create temporary profile");
        let profile = profile
            .path()
            .canonicalize()
            .expect("canonicalize temporary profile");
        let filesystem_root = profile
            .ancestors()
            .last()
            .expect("absolute path has a filesystem root");

        let parent = profile.parent().expect("temporary profile has a parent");
        for (candidate, home, expected) in [
            (
                Path::new("relative-profile"),
                None,
                "config error: complete profile wipe requires an absolute profile root, got \
                 'relative-profile'"
                    .to_owned(),
            ),
            (
                profile.as_path(),
                Some(profile.as_path()),
                format!(
                    "config error: complete profile wipe root '{}' must not be the user home or \
                     one of its ancestors",
                    profile.display()
                ),
            ),
            (
                parent,
                Some(profile.as_path()),
                format!(
                    "config error: complete profile wipe root '{}' must not be the user home or \
                     one of its ancestors",
                    parent.display()
                ),
            ),
            (
                filesystem_root,
                None,
                format!(
                    "config error: complete profile wipe root '{}' must be an exact canonical \
                     non-filesystem-root directory",
                    filesystem_root.display()
                ),
            ),
        ] {
            let error = validate_complete_wipe_profile_root(candidate, home).unwrap_err();
            assert_eq!(error.to_string(), expected);
        }
    }

    #[test]
    fn restore_failures_keep_each_wording() {
        let failed = |message: &str| -> tracedecay_domain::errors::Result<()> {
            Err(tracedecay_domain::errors::TraceDecayError::Config {
                message: message.to_owned(),
            })
        };
        let joined = |wording, outcome| {
            join_outcome_and_restore(wording, "op", outcome, failed("restore"))
                .unwrap_err()
                .to_string()
        };
        for (wording, outcome, expected) in [
            (
                RestoreWording::ManagedService,
                Ok(()),
                "config error: op completed, but the managed daemon service state could not be \
                 restored: config error: restore",
            ),
            (
                RestoreWording::ManagedService,
                failed("boom"),
                "config error: config error: boom; additionally the managed daemon service state \
                 could not be restored: config error: restore",
            ),
            (RestoreWording::DaemonState, Ok(()), "config error: restore"),
            (
                RestoreWording::DaemonState,
                failed("boom"),
                "config error: op failed: config error: boom; daemon state restoration also \
                 failed: config error: restore",
            ),
        ] {
            assert_eq!(joined(wording, outcome), expected);
        }
        assert_eq!(
            join_outcome_and_restore(RestoreWording::DaemonState, "op", Ok(7), Ok(())).unwrap(),
            7
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn offline_acquisition_failure_reports_combined_restore_failure_without_false_claim() {
        use tracedecay_runtime_core::config::HostProgramSearchPathGuard;
        use tracedecay_runtime_core::lifecycle_lease::acquire_shared_for_profile;
        use tracedecay_runtime_core::test_executable::write_executable_script;

        let root = tempfile::TempDir::new().expect("temporary fixture root");
        let home = root.path().join("home");
        let config_home = root.path().join("config");
        let fake_bin = root.path().join("bin");
        std::fs::create_dir_all(&fake_bin).expect("fake binary directory");
        let profile = tracedecay_runtime_core::config::ProfileRoot::under_home(&home)
            .with_xdg_config_home(&config_home);
        std::fs::create_dir_all(profile.data_dir()).expect("profile directory");

        let service_path = config_home.join("systemd/user/tracedecay.service");
        std::fs::create_dir_all(service_path.parent().expect("unit parent"))
            .expect("systemd unit directory");
        let custom_socket = root.path().join("custom-offline.sock");
        std::fs::write(
            &service_path,
            format!(
                "[Service]\nExecStart=/old/tracedecay daemon run --socket {}\n",
                custom_socket.display()
            ),
        )
        .expect("installed unit");

        let systemctl = fake_bin.join("systemctl");
        let config_home = config_home.display();
        let script = format!(
            "#!/bin/sh\n\
             [ \"$2\" = show ] && {{ unit=\"{config_home}/systemd/user/$5\"; [ -e \"$unit\" ] && printf '%s\\n' \"$unit\"; exit 0; }}\n\
             [ \"$2\" = is-enabled ] && echo enabled\n\
             [ \"$2\" = is-active ] && echo active\n\
             if [ \"$2\" = start ]; then echo simulated restore failure >&2; exit 7; fi\n\
             exit 0\n"
        );
        write_executable_script(&systemctl, script).expect("fake systemctl");
        let _path_guard = HostProgramSearchPathGuard::set(&fake_bin);

        let holder = acquire_shared_for_profile(profile.data_dir(), "test daemon")
            .expect("shared daemon lease");
        let marker = profile.data_dir().join("keep.txt");
        std::fs::write(&marker, b"keep").expect("write refusal marker");
        let error =
            take_profile_offline_with_timeout(&profile, profile.data_dir(), "wipe", Duration::ZERO)
                .err()
                .expect("a held lease and failed restore must fail closed");
        drop(holder);

        let message = error.to_string();
        assert!(
            message.contains("wipe could not take the profile offline within its 0s lease bound"),
            "{message}"
        );
        assert!(
            message.contains("cannot start wipe")
                && message.contains("another lifecycle operation is already active"),
            "{message}"
        );
        assert!(
            message.contains("daemon state restoration also failed")
                && message.contains("simulated restore failure"),
            "{message}"
        );
        assert!(
            !message.contains("The previous daemon service state was restored"),
            "a failed combined acquisition must not claim restoration: {message}"
        );
        assert!(marker.exists(), "failed admission must precede deletion");
    }

    #[cfg(unix)]
    #[test]
    fn complete_wipe_rejects_a_leaf_symlink() {
        use std::os::unix::fs::symlink;

        let parent = tempfile::TempDir::new().expect("create temporary parent");
        let parent_path = parent.path().canonicalize().expect("canonical parent");
        let profile = parent_path.join("profile");
        let profile_link = parent_path.join("profile-link");
        let dangling = parent_path.join("dangling");
        std::fs::create_dir(&profile).expect("create real profile");
        symlink(&profile, &profile_link).expect("create profile symlink");
        symlink(parent_path.join("missing"), &dangling).expect("create dangling symlink");

        assert_eq!(
            validate_complete_wipe_profile_root(&profile_link, None)
                .unwrap_err()
                .to_string(),
            format!(
                "config error: complete profile wipe root '{}' must be a regular directory, not a \
                 symlink",
                profile_link.display()
            )
        );
        validate_complete_wipe_profile_root(&profile, None)
            .expect("the symlink target is a real root");
        assert_eq!(
            verify_store_path_absent(&dangling).unwrap_err().to_string(),
            format!(
                "config error: store removal did not remove expected namespace entry '{}'",
                dangling.display()
            ),
            "a dangling symlink remains a namespace entry"
        );
    }
}
