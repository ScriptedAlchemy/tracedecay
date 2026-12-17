//! Runtime pin surfaces and control-plane config helpers.
//!
//! Retrieval-profile evaluation stays in `tracedecay-application::config::retrieval`.
//! The re-export rows below are surfaces `tracedecay-global-db` and
//! `tracedecay-domain` already own, kept under the `crate::config::…`
//! spelling so call sites share one import path.

pub mod analyzer;
pub mod git_review;
pub mod model;
pub mod scope_control;

pub use tracedecay_global_db::configuration::{registry, resolver};

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use tracedecay_automation::Result as AutomationResult;
use tracedecay_automation::config::{AdmittedAutomationConfig, admit_config};
use tracedecay_domain::configuration::{
    AUTOMATION_SETTINGS_SETTING_KEY, AutomationSettingsV1, ConfigurationRevisionId,
    ConfigurationSnapshotV1, ConfigurationValueV1, INDEX_EXCLUDE_SETTING_KEY,
    INDEX_EXTRACT_DOCSTRINGS_SETTING_KEY, INDEX_INCLUDE_SETTING_KEY,
    INDEX_INCLUDE_SUBMODULES_SETTING_KEY, INDEX_MAX_FILE_SIZE_SETTING_KEY,
    INDEX_NATIVE_GRAPH_ACTIVATION_SETTING_KEY, INDEX_TRACK_CALL_SITES_SETTING_KEY,
    LCM_SUMMARIZER_EXECUTABLES_SETTING_KEY, LcmSummarizerExecutablesV1, SYNC_AUTO_INIT_SETTING_KEY,
    SYNC_AUTO_WATCH_SETTING_KEY, SYNC_BACKSTOP_INTERVAL_MINS_SETTING_KEY,
    SYNC_BRANCH_GC_DAYS_SETTING_KEY, SYNC_READ_COOLDOWN_SECS_SETTING_KEY,
    SYNC_READ_REFRESH_SETTING_KEY, SYNC_SESSION_START_STALE_THRESHOLD_SECS_SETTING_KEY,
    SYNC_SESSION_START_SYNC_SETTING_KEY, SYNC_WATCH_DEBOUNCE_MS_SETTING_KEY,
    SYNC_WATCH_LINKED_WORKTREES_SETTING_KEY, SYNC_WATCH_MAX_DELAY_MS_SETTING_KEY,
    SYNC_WATCH_MAX_PROJECTS_SETTING_KEY, SettingKey, TELEMETRY_TIMINGS_SETTING_KEY,
    USER_SESSION_COMPACTION_DAYS_SETTING_KEY, USER_SESSION_HISTORY_IMPORT_ENABLED_SETTING_KEY,
    USER_SESSION_RETENTION_DAYS_SETTING_KEY, USER_SESSION_RETENTION_ENABLED_SETTING_KEY,
};
use tracedecay_domain::errors::{
    AutomationErrorMessage, RETIRED_PR_TRACKING_CONFIGURATION_AUTHORITY, Result, TraceDecayError,
};
use tracedecay_domain::{IndexPathPolicyV1, ProjectId};
use tracedecay_global_db::configuration::contracts::ConfigurationCurrentStateV1;
use tracedecay_global_db::configuration::contracts::types::ConfigurationError;
use tracedecay_global_db::{RegisteredGlobalDb, RegisteredGlobalDbLeaseV1};

use model::{RetentionConfig, SyncConfig, TelemetryConfig};

/// Settings decoded from one resolved configuration snapshot.
#[derive(Debug, Clone, PartialEq)]
pub struct RuntimeTraceDecayConfig {
    pub automation: Arc<AutomationSettingsV1>,
    /// `index.exclude.v1` and `index.include.v1`, compiled once: the path
    /// policy the code index, its freshness proof, and source walks share.
    pub index_paths: IndexPathPolicyV1,
    /// Maximum file size in bytes; larger files are skipped.
    pub max_file_size: u64,
    pub extract_docstrings: bool,
    pub track_call_sites: bool,
    /// Whether the persistent native code graph may activate. Disabling it
    /// leaves exact and lexical retrieval available.
    pub native_graph_activation: bool,
    /// The host CLIs on-demand LCM summarization may launch. Every provider
    /// is unconfigured until an operator names its executable; the daemon
    /// never resolves one from `PATH` or its environment.
    pub lcm_summarizers: LcmSummarizerExecutablesV1,
    pub sync: SyncConfig,
    pub telemetry: TelemetryConfig,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RuntimeConfigurationTarget {
    /// Data directory of the profile that owns this project's configuration
    /// store. One checkout registered in two profiles has one `project_id`,
    /// so only the pair names a store.
    pub profile_root: PathBuf,
    pub project_id: ProjectId,
    pub project_root: PathBuf,
}

/// The owning profile and project of a registered project store. The store
/// lives in its profile's shard for the project, so its path names the owner.
pub fn registered_configuration_owner(
    database: &RegisteredGlobalDb,
) -> Result<(PathBuf, ProjectId)> {
    let project_id = database
        .binding()
        .shard_id
        .scope
        .project_id()
        .ok_or_else(|| config_error("registered database is not a project store"))?;
    database
        .db_path()
        .parent()
        .and_then(|store_root| {
            tracedecay_runtime_core::storage::profile_root_of_sharded_data_root(
                store_root,
                project_id.as_str(),
            )
        })
        .map(|profile_root| (profile_root.to_path_buf(), project_id.clone()))
        .ok_or_else(|| {
            config_error(format!(
                "registered database '{}' is not a profile shard of project '{}'",
                database.db_path().display(),
                project_id.as_str()
            ))
        })
}

/// One validated binding of a configuration revision to the runtime settings
/// decoded from it.
///
/// The fields are private: [`Self::new`] is the only constructor and it
/// decodes the snapshot exactly once, so a pin can never pair a snapshot with
/// settings it did not produce. Publication and cached reads share both
/// the snapshot and its decoded settings, including the compiled path policy.
#[derive(Clone, Debug)]
pub struct PinnedRuntimeConfiguration {
    target: RuntimeConfigurationTarget,
    revision_id: ConfigurationRevisionId,
    snapshot: Arc<ConfigurationSnapshotV1>,
    config: Arc<RuntimeTraceDecayConfig>,
    automation_admission: Arc<AutomationResult<Arc<AdmittedAutomationConfig>>>,
}

impl PinnedRuntimeConfiguration {
    /// Decodes `snapshot` into the runtime settings. Missing or wrongly typed
    /// required settings are rejected rather than defaulted.
    pub fn new(
        target: RuntimeConfigurationTarget,
        revision_id: ConfigurationRevisionId,
        snapshot: ConfigurationSnapshotV1,
    ) -> Result<Self> {
        let config = runtime_config_from_snapshot(&snapshot)?;
        let automation_admission = Arc::new(admit_config(&config.automation).map(Arc::new));
        Ok(Self {
            target,
            revision_id,
            snapshot: Arc::new(snapshot),
            config: Arc::new(config),
            automation_admission,
        })
    }

    pub fn target(&self) -> &RuntimeConfigurationTarget {
        &self.target
    }

    pub fn revision_id(&self) -> &ConfigurationRevisionId {
        &self.revision_id
    }

    pub fn snapshot(&self) -> &ConfigurationSnapshotV1 {
        &self.snapshot
    }

    pub fn config(&self) -> &RuntimeTraceDecayConfig {
        &self.config
    }

    /// Keep the decoded startup settings without retaining the entire revision.
    pub fn into_config(self) -> Arc<RuntimeTraceDecayConfig> {
        self.config
    }

    /// Schedule admission belongs to automation, not project availability.
    /// Raw settings remain readable and repairable when persisted timing is
    /// invalid. Both the admission and its refusal are retained across clones.
    pub fn admitted_automation(&self) -> Result<Arc<AdmittedAutomationConfig>> {
        self.automation_admission
            .as_ref()
            .as_ref()
            .map(Arc::clone)
            .map_err(|error| AutomationErrorMessage::new(error.to_string()).into())
    }

    /// The same revision and settings routed under another root of the same
    /// registered project. The root is display/routing context only, so
    /// nothing is decoded again.
    pub fn with_project_root(mut self, project_root: &Path) -> Self {
        self.target.project_root = project_root.to_path_buf();
        self
    }

    /// The revision/snapshot pair as the store-level current state, for
    /// callers that own it by value. The snapshot is copied only while
    /// another pin still shares it.
    pub fn into_current_state(self) -> ConfigurationCurrentStateV1 {
        ConfigurationCurrentStateV1 {
            revision_id: self.revision_id,
            snapshot: Arc::unwrap_or_clone(self.snapshot),
        }
    }
}

/// A resolved revision paired with the exact registered database that supplied it.
pub struct OpenedRuntimeConfiguration {
    pub(crate) configuration: PinnedRuntimeConfiguration,
    pub(crate) registered_database: RegisteredGlobalDbLeaseV1,
}

impl OpenedRuntimeConfiguration {
    pub fn new(
        configuration: PinnedRuntimeConfiguration,
        registered_database: RegisteredGlobalDbLeaseV1,
    ) -> Self {
        Self {
            configuration,
            registered_database,
        }
    }

    /// Release the database lease when a caller only needs the resolved pin.
    pub fn into_pin(self) -> PinnedRuntimeConfiguration {
        self.configuration
    }
}

/// Process-wide pin cache used by daemon invocation after project-open
/// publishes a snapshot. Opening durable configuration from a registered
/// store stays with the composition root, which owns that store.
pub trait PinnedRuntimeConfigurationCachePort: Send + Sync {
    fn publish(&self, configuration: PinnedRuntimeConfiguration) -> Result<()>;

    /// The pin `profile_root` published for an already-authoritative
    /// registered project, for daemon work (session shards, background
    /// convergence) that has a project identity but no route root.
    fn cached_for_project(
        &self,
        profile_root: &Path,
        project_id: &ProjectId,
    ) -> Result<PinnedRuntimeConfiguration>;

    /// The pin `profile_root` published for the checkout at `project_root`,
    /// retargeted to that root, for readers that hold a route root but no
    /// project identity.
    fn cached_for_root(
        &self,
        profile_root: &Path,
        project_root: &Path,
    ) -> Result<PinnedRuntimeConfiguration>;
}

static PINNED_RUNTIME_CONFIGURATION_CACHE: OnceLock<Arc<dyn PinnedRuntimeConfigurationCachePort>> =
    OnceLock::new();

pub fn install_pinned_runtime_configuration_cache(
    cache: Arc<dyn PinnedRuntimeConfigurationCachePort>,
) -> Result<()> {
    PINNED_RUNTIME_CONFIGURATION_CACHE
        .set(cache)
        .map_err(|_| config_error("pinned runtime configuration cache is already installed"))
}

fn pinned_runtime_configuration_cache() -> Result<&'static dyn PinnedRuntimeConfigurationCachePort>
{
    PINNED_RUNTIME_CONFIGURATION_CACHE
        .get()
        .map(Arc::as_ref)
        .ok_or_else(|| config_error("pinned runtime configuration cache is not installed"))
}

pub fn publish_pinned_runtime_configuration(
    configuration: PinnedRuntimeConfiguration,
) -> Result<()> {
    pinned_runtime_configuration_cache()?.publish(configuration)
}

/// The configuration the profile at `profile_root` published for
/// `project_root`.
pub fn cached_runtime_configuration(
    profile_root: &Path,
    project_root: &Path,
) -> Result<PinnedRuntimeConfiguration> {
    pinned_runtime_configuration_cache()?.cached_for_root(profile_root, project_root)
}

/// The summarizer executables the daemon published for the project store
/// `database` is. A missing cache or pin is a typed configuration error, not
/// an unconfigured provider: the caller decides whether that means "pending".
pub fn lcm_summarizer_executables_for_database(
    database: &RegisteredGlobalDb,
) -> Result<LcmSummarizerExecutablesV1> {
    let (profile_root, project_id) = registered_configuration_owner(database)?;
    Ok(pinned_runtime_configuration_cache()?
        .cached_for_project(&profile_root, &project_id)?
        .config()
        .lcm_summarizers
        .clone())
}

/// Converts a complete typed snapshot into the runtime settings every
/// configuration consumer shares. There are no defaults, file reads, or
/// environment reads: an absent or mistyped required setting is an error.
#[tracing::instrument(name = "configuration.runtime.materialize", level = "trace", skip_all)]
fn runtime_config_from_snapshot(
    snapshot: &ConfigurationSnapshotV1,
) -> Result<RuntimeTraceDecayConfig> {
    snapshot.validate().map_err(|error| {
        config_error(format!("invalid resolved configuration snapshot: {error}"))
    })?;
    Ok(RuntimeTraceDecayConfig {
        automation: match required_setting(snapshot, AUTOMATION_SETTINGS_SETTING_KEY)? {
            ConfigurationValueV1::AutomationSettings(settings) => {
                Arc::new(settings.as_ref().clone())
            }
            _ => return Err(config_error("expected automation settings")),
        },
        index_paths: IndexPathPolicyV1::new(
            required_string_list(snapshot, INDEX_EXCLUDE_SETTING_KEY)?,
            required_string_list(snapshot, INDEX_INCLUDE_SETTING_KEY)?,
        )
        .map_err(|error| config_error(format!("resolved index path policy is invalid: {error}")))?
        .with_submodules(required_bool(
            snapshot,
            INDEX_INCLUDE_SUBMODULES_SETTING_KEY,
        )?),
        max_file_size: required_unsigned(snapshot, INDEX_MAX_FILE_SIZE_SETTING_KEY)?,
        extract_docstrings: required_bool(snapshot, INDEX_EXTRACT_DOCSTRINGS_SETTING_KEY)?,
        track_call_sites: required_bool(snapshot, INDEX_TRACK_CALL_SITES_SETTING_KEY)?,
        native_graph_activation: required_bool(
            snapshot,
            INDEX_NATIVE_GRAPH_ACTIVATION_SETTING_KEY,
        )?,
        lcm_summarizers: required_lcm_summarizer_executables(snapshot)?,
        sync: SyncConfig {
            auto_watch: required_bool(snapshot, SYNC_AUTO_WATCH_SETTING_KEY)?,
            watch_linked_worktrees: required_bool(
                snapshot,
                SYNC_WATCH_LINKED_WORKTREES_SETTING_KEY,
            )?,
            watch_debounce_ms: required_unsigned(snapshot, SYNC_WATCH_DEBOUNCE_MS_SETTING_KEY)?,
            watch_max_delay_ms: required_unsigned(snapshot, SYNC_WATCH_MAX_DELAY_MS_SETTING_KEY)?,
            watch_max_projects: required_usize(snapshot, SYNC_WATCH_MAX_PROJECTS_SETTING_KEY)?,
            read_refresh: required_bool(snapshot, SYNC_READ_REFRESH_SETTING_KEY)?,
            read_cooldown_secs: required_unsigned(snapshot, SYNC_READ_COOLDOWN_SECS_SETTING_KEY)?,
            session_start_sync: required_bool(snapshot, SYNC_SESSION_START_SYNC_SETTING_KEY)?,
            session_start_stale_threshold_secs: required_unsigned(
                snapshot,
                SYNC_SESSION_START_STALE_THRESHOLD_SECS_SETTING_KEY,
            )?,
            backstop_interval_mins: required_unsigned(
                snapshot,
                SYNC_BACKSTOP_INTERVAL_MINS_SETTING_KEY,
            )?,
            branch_gc_days: required_unsigned(snapshot, SYNC_BRANCH_GC_DAYS_SETTING_KEY)?,
            auto_init: required_bool(snapshot, SYNC_AUTO_INIT_SETTING_KEY)?,
            // Session policy is profile-owned and is overlaid by the
            // maintenance owner from the registered profile snapshot.
            retention: RetentionConfig::default(),
        },
        telemetry: TelemetryConfig {
            timings: required_bool(snapshot, TELEMETRY_TIMINGS_SETTING_KEY)?,
        },
    })
}

/// Automatic history import is pinned once at daemon startup. Explicit imports
/// and live transcript projection retain their existing admission authorities.
pub fn session_history_import_enabled_from_profile_snapshot(
    snapshot: &ConfigurationSnapshotV1,
) -> Result<bool> {
    snapshot.validate().map_err(|error| {
        config_error(format!("invalid resolved configuration snapshot: {error}"))
    })?;
    required_bool(snapshot, USER_SESSION_HISTORY_IMPORT_ENABLED_SETTING_KEY)
}

/// Session retention is profile-owned: every project and the profile session
/// store consume the same explicit policy. Zero days disables that phase;
/// deletion still requires durable summary lineage in the retention kernel.
pub fn session_retention_from_profile_snapshot(
    snapshot: &ConfigurationSnapshotV1,
) -> Result<tracedecay_lcm::LcmRetentionConfig> {
    snapshot.validate().map_err(|error| {
        config_error(format!("invalid resolved configuration snapshot: {error}"))
    })?;
    let window = |key| -> Result<Option<u32>> {
        let days = u32::try_from(required_unsigned(snapshot, key)?)
            .map_err(|_| config_error(format!("retention setting '{key}' exceeds u32 days")))?;
        Ok((days != 0).then_some(days))
    };
    Ok(tracedecay_lcm::LcmRetentionConfig {
        enabled: required_bool(snapshot, USER_SESSION_RETENTION_ENABLED_SETTING_KEY)?,
        offload_after_days: window(USER_SESSION_COMPACTION_DAYS_SETTING_KEY)?,
        drop_after_days: window(USER_SESSION_RETENTION_DAYS_SETTING_KEY)?,
        ..tracedecay_lcm::LcmRetentionConfig::default()
    })
}

fn setting_key(key_name: &str) -> Result<SettingKey> {
    SettingKey::new(key_name)
        .map_err(|error| config_error(format!("invalid runtime setting key '{key_name}': {error}")))
}

/// Typed readers over a resolved snapshot. Every runtime materializer (this
/// crate's shared settings and the daemon-only policy the composition root
/// layers on top) reads through these, so a missing or mistyped setting is
/// reported identically wherever it is consumed.
pub fn required_setting<'a>(
    snapshot: &'a ConfigurationSnapshotV1,
    key_name: &str,
) -> Result<&'a ConfigurationValueV1> {
    let key = setting_key(key_name)?;
    snapshot.effective_values.get(&key).ok_or_else(|| {
        config_error(format!(
            "resolved configuration snapshot is missing required setting '{key_name}'",
        ))
    })
}

pub fn required_bool(snapshot: &ConfigurationSnapshotV1, key_name: &str) -> Result<bool> {
    match required_setting(snapshot, key_name)? {
        ConfigurationValueV1::Boolean(value) => Ok(*value),
        value => Err(config_error(format!(
            "resolved configuration setting '{key_name}' has wrong type: expected boolean, got {:?}",
            value.kind()
        ))),
    }
}

pub fn required_unsigned(snapshot: &ConfigurationSnapshotV1, key_name: &str) -> Result<u64> {
    match required_setting(snapshot, key_name)? {
        ConfigurationValueV1::Unsigned(value) => Ok(*value),
        value => Err(config_error(format!(
            "resolved configuration setting '{key_name}' has wrong type: expected unsigned, got {:?}",
            value.kind()
        ))),
    }
}

pub fn required_usize(snapshot: &ConfigurationSnapshotV1, key_name: &str) -> Result<usize> {
    let value = required_unsigned(snapshot, key_name)?;
    usize::try_from(value).map_err(|_| {
        config_error(format!(
            "resolved configuration setting '{key_name}' does not fit this platform",
        ))
    })
}

pub fn required_string_list(
    snapshot: &ConfigurationSnapshotV1,
    key_name: &str,
) -> Result<Vec<String>> {
    match required_setting(snapshot, key_name)? {
        ConfigurationValueV1::StringList(value) => Ok(value.clone()),
        value => Err(config_error(format!(
            "resolved configuration setting '{key_name}' has wrong type: expected string list, got {:?}",
            value.kind()
        ))),
    }
}

fn required_lcm_summarizer_executables(
    snapshot: &ConfigurationSnapshotV1,
) -> Result<LcmSummarizerExecutablesV1> {
    match required_setting(snapshot, LCM_SUMMARIZER_EXECUTABLES_SETTING_KEY)? {
        ConfigurationValueV1::LcmSummarizerExecutables(value) => Ok(value.clone()),
        value => Err(config_error(format!(
            "resolved configuration setting '{LCM_SUMMARIZER_EXECUTABLES_SETTING_KEY}' has wrong type: expected lcm summarizer executables, got {:?}",
            value.kind()
        ))),
    }
}

fn config_error(message: impl Into<String>) -> TraceDecayError {
    TraceDecayError::Config {
        message: message.into(),
    }
}

/// Map store/control-plane errors onto the typed daemon configuration failure.
///
/// Reset-required states stay resets; every other store failure is a
/// configuration authority miss. Callers must not add a catch-all that
/// collapses those.
pub fn map_configuration_error(error: ConfigurationError) -> TraceDecayError {
    match error {
        ConfigurationError::RetiredPrTrackingResetRequired => TraceDecayError::reset_required(
            RETIRED_PR_TRACKING_CONFIGURATION_AUTHORITY,
            error.to_string(),
        ),
        ConfigurationError::ResetRequired { reason } => {
            TraceDecayError::reset_required("configuration", reason)
        }
        error => config_error(format!("configuration authority unavailable: {error}")),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use std::sync::Arc;

    use tracedecay_domain::ProjectId;
    use tracedecay_domain::configuration::{
        AUTOMATION_SETTINGS_SETTING_KEY, ConfigurationLayerIdV1, ConfigurationRevisionId,
        ConfigurationSnapshotV1, ConfigurationValueV1, INDEX_MAX_FILE_SIZE_SETTING_KEY,
        SYNC_READ_COOLDOWN_SECS_SETTING_KEY, SYNC_WATCH_DEBOUNCE_MS_SETTING_KEY,
        SYNC_WATCH_LINKED_WORKTREES_SETTING_KEY, SYNC_WATCH_MAX_PROJECTS_SETTING_KEY, SettingKey,
        UserProfileId,
    };
    use tracedecay_domain::errors::TraceDecayError;

    use super::{PinnedRuntimeConfiguration, RuntimeConfigurationTarget, registry, resolver};

    fn target() -> RuntimeConfigurationTarget {
        RuntimeConfigurationTarget {
            profile_root: PathBuf::from("/profile"),
            project_id: ProjectId::new("project.pinned-runtime".to_owned()).unwrap(),
            project_root: PathBuf::from("/project"),
        }
    }

    fn revision() -> ConfigurationRevisionId {
        ConfigurationRevisionId::new("configuration.revision.pinned-runtime").unwrap()
    }

    fn resolved(entries: BTreeMap<SettingKey, ConfigurationValueV1>) -> ConfigurationSnapshotV1 {
        let layers = if entries.is_empty() {
            Vec::new()
        } else {
            vec![resolver::ConfigurationLayerV1 {
                layer: ConfigurationLayerIdV1::Project {
                    project_id: target().project_id,
                },
                revision_id: revision(),
                entries,
            }]
        };
        resolver::resolve_configuration(&registry::ConfigurationRegistry::core().unwrap(), &layers)
            .unwrap()
            .snapshot
    }

    fn config_message(error: TraceDecayError) -> String {
        match error {
            TraceDecayError::Config { message } => message,
            other => panic!("expected a typed configuration error, got {other:?}"),
        }
    }

    #[test]
    fn profile_history_import_policy_requires_an_explicit_boolean() {
        let registry = registry::ConfigurationRegistry::profile().unwrap();
        let snapshot = resolver::resolve_configuration(&registry, &[])
            .unwrap()
            .snapshot;
        let key = SettingKey::new(super::USER_SESSION_HISTORY_IMPORT_ENABLED_SETTING_KEY).unwrap();
        assert!(super::session_history_import_enabled_from_profile_snapshot(&snapshot).unwrap());
        let mut snapshot = resolver::resolve_configuration(
            &registry,
            &[resolver::ConfigurationLayerV1 {
                layer: ConfigurationLayerIdV1::UserProfile {
                    profile_id: UserProfileId::new("profile.history-import-policy").unwrap(),
                },
                revision_id: revision(),
                entries: BTreeMap::from([(key.clone(), ConfigurationValueV1::Boolean(false))]),
            }],
        )
        .unwrap()
        .snapshot;
        assert!(!super::session_history_import_enabled_from_profile_snapshot(&snapshot).unwrap());
        snapshot
            .effective_values
            .insert(key.clone(), ConfigurationValueV1::Unsigned(0));
        // Unrepinned content changes must fail the snapshot identity check.
        assert!(super::session_history_import_enabled_from_profile_snapshot(&snapshot).is_err());
        let mut snapshot =
            ConfigurationSnapshotV1::new(snapshot.effective_values, snapshot.provenance).unwrap();
        let wrong_type = super::session_history_import_enabled_from_profile_snapshot(&snapshot)
            .expect_err("the decoder must refuse an unsigned value even with a valid identity");
        assert!(config_message(wrong_type).contains("wrong type: expected boolean"));
        snapshot.effective_values.remove(&key);
        snapshot.provenance.remove(&key);
        let snapshot =
            ConfigurationSnapshotV1::new(snapshot.effective_values, snapshot.provenance).unwrap();
        let missing = super::session_history_import_enabled_from_profile_snapshot(&snapshot)
            .expect_err("a missing key cannot invent an enabled default");
        assert!(config_message(missing).contains("missing"));
    }

    #[test]
    fn profile_retention_policy_applies_explicit_windows_and_disable_without_defaults() {
        let registry = registry::ConfigurationRegistry::profile().unwrap();
        let mut snapshot = resolver::resolve_configuration(&registry, &[])
            .unwrap()
            .snapshot;
        let default = super::session_retention_from_profile_snapshot(&snapshot).unwrap();
        assert_eq!(default, tracedecay_lcm::LcmRetentionConfig::default());
        snapshot.effective_values.insert(
            SettingKey::new(super::USER_SESSION_RETENTION_DAYS_SETTING_KEY).unwrap(),
            ConfigurationValueV1::Unsigned(7),
        );
        snapshot.effective_values.insert(
            SettingKey::new(super::USER_SESSION_COMPACTION_DAYS_SETTING_KEY).unwrap(),
            ConfigurationValueV1::Unsigned(0),
        );
        assert!(
            super::session_retention_from_profile_snapshot(&snapshot).is_err(),
            "changed policy values cannot retain the previous snapshot identity"
        );
        let mut snapshot =
            ConfigurationSnapshotV1::new(snapshot.effective_values, snapshot.provenance).unwrap();
        let configured = super::session_retention_from_profile_snapshot(&snapshot).unwrap();
        assert_eq!(configured.drop_after_days, Some(7));
        assert_eq!(configured.offload_after_days, None);
        assert!(configured.enabled);
        snapshot.effective_values.insert(
            SettingKey::new(super::USER_SESSION_RETENTION_ENABLED_SETTING_KEY).unwrap(),
            ConfigurationValueV1::Boolean(false),
        );
        let mut snapshot =
            ConfigurationSnapshotV1::new(snapshot.effective_values, snapshot.provenance).unwrap();
        assert!(
            !super::session_retention_from_profile_snapshot(&snapshot)
                .unwrap()
                .enabled
        );
        snapshot
            .effective_values
            .remove(&SettingKey::new(super::USER_SESSION_RETENTION_DAYS_SETTING_KEY).unwrap());
        snapshot
            .provenance
            .remove(&SettingKey::new(super::USER_SESSION_RETENTION_DAYS_SETTING_KEY).unwrap());
        let snapshot =
            ConfigurationSnapshotV1::new(snapshot.effective_values, snapshot.provenance).unwrap();
        assert!(super::session_retention_from_profile_snapshot(&snapshot).is_err());
    }

    #[test]
    fn submodule_policy_is_default_off_and_materializes_the_project_override() {
        let default =
            PinnedRuntimeConfiguration::new(target(), revision(), resolved(BTreeMap::new()))
                .unwrap();
        assert!(!default.config().index_paths.includes_submodules());
        let entries = BTreeMap::from([(
            SettingKey::new(super::INDEX_INCLUDE_SUBMODULES_SETTING_KEY).unwrap(),
            ConfigurationValueV1::Boolean(true),
        )]);
        let configured =
            PinnedRuntimeConfiguration::new(target(), revision(), resolved(entries)).unwrap();
        assert!(configured.config().index_paths.includes_submodules());
        assert!(
            configured
                .config()
                .index_paths
                .without_generated_dir_defaults()
                .includes_submodules()
        );
    }

    #[test]
    fn pin_rejects_a_snapshot_missing_a_required_setting() {
        let complete = resolved(BTreeMap::new());
        let key = SettingKey::new(INDEX_MAX_FILE_SIZE_SETTING_KEY).unwrap();
        let mut values = complete.effective_values.clone();
        let mut provenance = complete.provenance.clone();
        values.remove(&key);
        provenance.remove(&key);
        let incomplete = ConfigurationSnapshotV1::new(values, provenance).unwrap();

        let message = config_message(
            PinnedRuntimeConfiguration::new(target(), revision(), incomplete).unwrap_err(),
        );
        assert!(
            message.contains(INDEX_MAX_FILE_SIZE_SETTING_KEY) && message.contains("missing"),
            "missing required settings must name the key, not default it: {message}"
        );
    }

    #[test]
    fn pin_decodes_daemon_sync_settings_and_rejects_their_absence() {
        let complete = resolved(BTreeMap::new());
        let pinned =
            PinnedRuntimeConfiguration::new(target(), revision(), complete.clone()).unwrap();
        let key = SettingKey::new(SYNC_WATCH_DEBOUNCE_MS_SETTING_KEY).unwrap();
        assert_eq!(
            complete.effective_values.get(&key),
            Some(&ConfigurationValueV1::Unsigned(
                pinned.config().sync.watch_debounce_ms
            ))
        );

        let mut values = complete.effective_values.clone();
        let mut provenance = complete.provenance.clone();
        values.remove(&key);
        provenance.remove(&key);
        let incomplete = ConfigurationSnapshotV1::new(values, provenance).unwrap();
        let message = config_message(
            PinnedRuntimeConfiguration::new(target(), revision(), incomplete).unwrap_err(),
        );
        assert!(
            message.contains(SYNC_WATCH_DEBOUNCE_MS_SETTING_KEY) && message.contains("missing"),
            "{message}"
        );
    }

    #[test]
    fn pin_decodes_supported_sync_settings() {
        let complete = resolved(BTreeMap::from([
            (
                SettingKey::new(SYNC_WATCH_LINKED_WORKTREES_SETTING_KEY).unwrap(),
                ConfigurationValueV1::Boolean(true),
            ),
            (
                SettingKey::new(SYNC_WATCH_DEBOUNCE_MS_SETTING_KEY).unwrap(),
                ConfigurationValueV1::Unsigned(750),
            ),
            (
                SettingKey::new(SYNC_WATCH_MAX_PROJECTS_SETTING_KEY).unwrap(),
                ConfigurationValueV1::Unsigned(12),
            ),
            (
                SettingKey::new(SYNC_READ_COOLDOWN_SECS_SETTING_KEY).unwrap(),
                ConfigurationValueV1::Unsigned(45),
            ),
        ]));
        let snapshot = complete;

        let pinned = PinnedRuntimeConfiguration::new(target(), revision(), snapshot).unwrap();

        assert!(pinned.config().sync.watch_linked_worktrees);
        assert_eq!(pinned.config().sync.watch_debounce_ms, 750);
        assert_eq!(pinned.config().sync.watch_max_projects, 12);
        assert_eq!(pinned.config().sync.read_cooldown_secs, 45);
        assert!(pinned.config().sync.read_refresh);
    }

    #[test]
    fn pin_rejects_a_required_setting_with_the_wrong_type() {
        let complete = resolved(BTreeMap::new());
        let key = SettingKey::new(INDEX_MAX_FILE_SIZE_SETTING_KEY).unwrap();
        let mut values = complete.effective_values.clone();
        values.insert(key, ConfigurationValueV1::Boolean(true));
        let mistyped = ConfigurationSnapshotV1::new(values, complete.provenance.clone()).unwrap();

        let message = config_message(
            PinnedRuntimeConfiguration::new(target(), revision(), mistyped).unwrap_err(),
        );
        assert!(
            message.contains("expected unsigned"),
            "type mismatches must be reported as such: {message}"
        );
    }

    #[test]
    fn pin_rejects_missing_mistyped_and_noncanonical_automation_settings() {
        let key = SettingKey::new(AUTOMATION_SETTINGS_SETTING_KEY).unwrap();
        let mut missing = resolved(BTreeMap::new());
        missing.effective_values.remove(&key);
        missing.provenance.remove(&key);
        assert!(matches!(
            PinnedRuntimeConfiguration::new(target(), revision(), missing),
            Err(TraceDecayError::Config { .. })
        ));
        let mut mistyped = resolved(BTreeMap::new());
        mistyped
            .effective_values
            .insert(key.clone(), ConfigurationValueV1::Boolean(false));
        assert!(matches!(
            PinnedRuntimeConfiguration::new(target(), revision(), mistyped),
            Err(TraceDecayError::Config { .. })
        ));
        let mut noncanonical = resolved(BTreeMap::new());
        let mut settings = tracedecay_automation::config::AutomationSettingsV1::default();
        settings.tasks.memory_curator.schedule = Some(" hourly ".to_owned());
        noncanonical.effective_values.insert(
            key,
            ConfigurationValueV1::AutomationSettings(Box::new(settings)),
        );
        assert!(matches!(
            PinnedRuntimeConfiguration::new(target(), revision(), noncanonical),
            Err(TraceDecayError::Config { .. })
        ));
    }

    #[test]
    fn retargeting_shares_the_snapshot_and_keeps_the_revision() {
        let pinned =
            PinnedRuntimeConfiguration::new(target(), revision(), resolved(BTreeMap::new()))
                .unwrap();
        let snapshot_id = pinned.snapshot().snapshot_id.clone();

        let moved = pinned
            .clone()
            .with_project_root(&PathBuf::from("/elsewhere"));

        assert_eq!(moved.target().project_id, target().project_id);
        assert_eq!(moved.target().project_root, PathBuf::from("/elsewhere"));
        assert_eq!(moved.revision_id(), pinned.revision_id());
        assert_eq!(moved.snapshot().snapshot_id, snapshot_id);
        assert!(
            std::ptr::eq(moved.snapshot(), pinned.snapshot()),
            "a retargeted pin must share, not copy, its snapshot"
        );
        assert!(std::ptr::eq(moved.config(), pinned.config()));
        let settings = moved.into_config();
        assert!(std::ptr::eq(settings.as_ref(), pinned.config()));
    }

    #[test]
    fn pin_retains_schedule_admission_without_refusing_raw_settings() {
        let key =
            SettingKey::new(tracedecay_domain::configuration::AUTOMATION_SETTINGS_SETTING_KEY)
                .unwrap();
        let mut settings = tracedecay_automation::config::AutomationSettingsV1::default();
        settings.tasks.memory_curator.schedule = Some("every 10m".to_owned());
        settings.tasks.memory_curator.interval_secs = Some(5);
        let snapshot = resolved(BTreeMap::from([(
            key.clone(),
            ConfigurationValueV1::AutomationSettings(Box::new(settings.clone())),
        )]));
        let pin = PinnedRuntimeConfiguration::new(target(), revision(), snapshot).unwrap();
        let task = tracedecay_automation::backend::AgentTaskKind::MemoryCurator;
        assert_eq!(
            pin.admitted_automation().unwrap().schedule(task),
            Some(tracedecay_automation::config::AutomationSchedule::Interval { every_secs: 600 })
        );
        for _ in 0..4 {
            assert_eq!(pin.clone().config().automation, pin.config().automation);
            assert!(Arc::ptr_eq(
                &pin.clone().admitted_automation().unwrap(),
                &pin.admitted_automation().unwrap(),
            ));
        }
        for schedule in ["interval", "after lunch"] {
            settings.tasks.memory_curator.schedule = Some(schedule.to_owned());
            settings.tasks.memory_curator.interval_secs = None;
            let snapshot = resolved(BTreeMap::from([(
                key.clone(),
                ConfigurationValueV1::AutomationSettings(Box::new(settings.clone())),
            )]));
            let pin = PinnedRuntimeConfiguration::new(target(), revision(), snapshot).unwrap();
            assert_eq!(pin.config().automation.as_ref(), &settings);
            assert!(matches!(
                pin.admitted_automation(),
                Err(TraceDecayError::Automation(_))
            ));
            assert!(matches!(
                pin.clone().admitted_automation(),
                Err(TraceDecayError::Automation(_))
            ));
        }
    }
}
