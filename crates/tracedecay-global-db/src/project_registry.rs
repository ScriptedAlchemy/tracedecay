use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;

use tracing::Instrument;

use std::fmt::Write as _;

use serde::{Deserialize, Serialize};
use tracedecay_runtime_core::db::engine::{IntoParams, QueryExecutor, Rows, Value, params};

#[cfg(any(unix, windows))]
use tracedecay_runtime_core::os_str_bytes::{NativeOsStrDecodeError, native_os_str_from_bytes};
use tracedecay_runtime_core::os_str_bytes::{native_os_str_bytes, native_os_str_platform};

use super::{
    CodeProjectRecord, GraphScopeRecord, GraphScopeUpsert, ProjectAliasRecord,
    ProjectRegistryContext, ProjectStoreResolution, RegisteredGlobalDb, StoreArtifactRecord,
    StoreArtifactUpsert, StoreInstanceRecord, StoreInstanceUpsert, global_db_operation_error,
    global_db_operation_message,
};

#[cfg(test)]
mod tests;

// Registry reap contract
//
// `plan_registry_reap` below is the only producer of these values, so the
// contract lives beside its producer. The root re-exports these names through
// its `tracedecay_global_db::*` shim.

/// Prefix marking a `project_aliases` row that keys a repository's git common
/// directory rather than a checkout path.
pub const GIT_COMMON_DIR_ALIAS_PREFIX: &str = "git-common-dir:";

pub(super) const PROJECT_REGISTRY_PERFORMANCE_INDEX_SQL: &str = "
    CREATE INDEX IF NOT EXISTS idx_code_projects_last_seen_project
        ON code_projects(last_seen_at DESC, project_id);
    CREATE INDEX IF NOT EXISTS idx_code_projects_git_common_dir
        ON code_projects(git_common_dir);
    CREATE INDEX IF NOT EXISTS idx_code_projects_canonical_root_project
        ON code_projects(canonical_root, project_id);
";

/// Which registry table a reap candidate belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReapEntryKind {
    /// A `projects` row: the cross-project savings ledger, which despite the
    /// table name is an accounting record and not a project registry.
    SavingsLedgerPath,
    /// A `project_aliases` row keyed by a filesystem path.
    ProjectAlias,
    /// A `code_projects` row: the canonical identity authority.
    CodeProject,
}

impl ReapEntryKind {
    #[must_use]
    pub fn label(self) -> &'static str {
        match self {
            Self::SavingsLedgerPath => "savings-ledger path",
            Self::ProjectAlias => "project alias",
            Self::CodeProject => "project authority",
        }
    }
}

/// One registry row whose referenced path is gone from disk.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct RegistryReapEntry {
    pub kind: ReapEntryKind,
    /// Primary key of the row: ledger path, alias key, or project id.
    pub key: String,
    /// The filesystem path that no longer exists.
    pub missing_path: String,
    pub project_id: Option<String>,
}

/// A dead-looking row that reaping deliberately leaves alone, with the reason.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RetainedRegistryEntry {
    pub entry: RegistryReapEntry,
    pub reason: String,
}

/// The outcome of classifying the registry: what may be removed and what is
/// deliberately kept. Reaping only ever deletes rows; no store directory,
/// database, or session artifact is touched by any part of this plan.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RegistryReapPlan {
    pub reapable: Vec<RegistryReapEntry>,
    pub retained: Vec<RetainedRegistryEntry>,
}

/// Why an alias- or git-remote-based store resolution produced no sole store.
///
/// Mirrors [`crate::ProjectObservationStoreError`]: absence, ambiguity, and
/// registry faults are distinct outcomes, so a caller can fail closed on a
/// broken registry read instead of treating it as "not registered".
#[derive(Debug)]
pub enum ProjectStoreResolutionError {
    /// The registry read path itself failed.
    Unavailable {
        source: tracedecay_domain::errors::TraceDecayError,
    },
    /// No registered project matches the requested alias, id, or remote.
    ProjectNotRegistered { selector: String },
    /// The remote URL cannot be normalized into a comparable identity.
    UnsupportedGitRemote { git_remote_url: String },
    /// More than one registered project claims the same git remote.
    AmbiguousProjects {
        git_remote_url: String,
        project_ids: Vec<String>,
    },
    /// The project is registered but owns no store.
    StoreNotRegistered { project_id: String },
    /// More than one store is registered for the project.
    AmbiguousStores {
        project_id: String,
        store_ids: Vec<String>,
    },
}

impl std::fmt::Display for ProjectStoreResolutionError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unavailable { source } => {
                write!(formatter, "project store registry is unavailable: {source}")
            }
            Self::ProjectNotRegistered { selector } => {
                write!(formatter, "no project is registered for '{selector}'")
            }
            Self::UnsupportedGitRemote { git_remote_url } => write!(
                formatter,
                "git remote '{git_remote_url}' cannot be normalized into a project identity"
            ),
            Self::AmbiguousProjects {
                git_remote_url,
                project_ids,
            } => write!(
                formatter,
                "git remote '{git_remote_url}' is ambiguous across project ids: {}",
                project_ids.join(", ")
            ),
            Self::StoreNotRegistered { project_id } => write!(
                formatter,
                "no store is registered for project '{project_id}'"
            ),
            Self::AmbiguousStores {
                project_id,
                store_ids,
            } => write!(
                formatter,
                "project '{project_id}' resolves to multiple stores: {}",
                store_ids.join(", ")
            ),
        }
    }
}

impl std::error::Error for ProjectStoreResolutionError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Unavailable { source } => Some(source),
            _ => None,
        }
    }
}

impl RegistryReapPlan {
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.reapable.is_empty()
    }

    /// One line per row, for a dry-run report.
    #[must_use]
    pub fn summary(&self) -> String {
        let mut out = format!(
            "{} reapable, {} retained\n",
            self.reapable.len(),
            self.retained.len()
        );
        for entry in &self.reapable {
            let _ = writeln!(
                out,
                "  reap    {} {} (missing {})",
                entry.kind.label(),
                entry.key,
                entry.missing_path
            );
        }
        for retained in &self.retained {
            let _ = writeln!(
                out,
                "  retain  {} {}, {}",
                retained.entry.kind.label(),
                retained.entry.key,
                retained.reason
            );
        }
        out
    }
}

/// The path a `project_aliases` key refers to, or `None` when the key is not
/// path-shaped (a `git-remote-name:` search alias, say) and therefore can
/// never be judged dead by checking the filesystem.
#[must_use]
pub fn alias_key_path(alias: &str) -> Option<&Path> {
    let candidate = alias
        .strip_prefix(GIT_COMMON_DIR_ALIAS_PREFIX)
        .unwrap_or(alias);
    let path = Path::new(candidate);
    path.is_absolute().then_some(path)
}

/// Whether `path` lives under the OS temporary directory.
///
/// Resolves existing ancestors so symlinked temporary directories also match
/// profile paths that have not been created yet.
#[must_use]
pub fn is_ephemeral_path(path: &Path) -> bool {
    canonical_project_path(path).starts_with(canonical_project_path(&std::env::temp_dir()))
}

/// Reason code carried by the [`TraceDecayError::ProjectRoute`] that
/// [`RegisteredGlobalDb::upsert_code_project`] returns when
/// [`ephemeral_root_rejection`] refuses a root. Callers match on this rather
/// than on the human-readable reason text.
///
/// [`TraceDecayError::ProjectRoute`]: tracedecay_domain::errors::TraceDecayError::ProjectRoute
pub const EPHEMERAL_PROJECT_ROOT_REASON_CODE: &str = "ephemeral_project_root";

/// Authority name carried by the [`TraceDecayError::ResetRequired`] that
/// [`RegisteredGlobalDb::upsert_code_project`] returns when more than one
/// project id already claims a root or its repository.
///
/// [`TraceDecayError::ResetRequired`]: tracedecay_domain::errors::TraceDecayError::ResetRequired
pub const PROJECT_REGISTRY_AUTHORITY: &str = "project registry";

/// Registry admission policy for a project root, returning the refusal reason
/// when the root must not become a durable project authority.
///
/// A checkout under the OS temporary directory is throwaway by construction,
/// `mktemp -d` fixtures, extracted archives, scratch clones, yet registering
/// one writes a `code_projects` row and a shard that outlive it by years.
/// The comparison is against the *profile*, not absolute: a hermetic profile
/// that itself lives under the temp directory is equally throwaway, so test
/// fixtures and sandboxed runs keep working. Only a durable profile refuses an
/// ephemeral root.
#[must_use]
pub fn ephemeral_root_rejection(project_root: &Path, profile_root: &Path) -> Option<String> {
    (is_ephemeral_path(project_root) && !is_ephemeral_path(profile_root)).then(|| {
        format!(
            "project root '{}' is under the OS temporary directory and cannot be \
             registered as a durable authority in profile '{}'",
            project_root.display(),
            profile_root.display()
        )
    })
}

pub(super) const NATIVE_PROJECT_PATH_ALIAS_PREFIX: &str = "tracedecay-project-path-v1";

#[derive(Clone, Copy)]
pub(super) enum ProjectIdentityAliasKind {
    ProjectRoot,
    GitCommonDir,
}

impl ProjectIdentityAliasKind {
    pub(super) fn prefix(self) -> &'static str {
        match self {
            Self::ProjectRoot => "",
            Self::GitCommonDir => "git-common-dir:",
        }
    }
}

/// The `project_aliases` keys through which a checkout no path names may
/// adopt an enrolled project.
///
/// History alone would merge forks, re-pointed templates and subtree-merged
/// libraries into one project, so a shared root commit adopts only beside
/// agreement on the remote: the same normalized `origin` as an enrolled
/// checkout, or a local `origin` that is itself an enrolled checkout. A
/// shallow clone, which cannot walk to its roots, adopts on its remote alone;
/// so does a full clone when the enrolled project has no history anchors yet.
struct AnchorProbe {
    history: Vec<String>,
    remote: Option<String>,
    local_origin: Option<String>,
}

impl AnchorProbe {
    fn new(
        anchors: &[tracedecay_runtime_core::storage::IdentityAnchor],
        origin: Option<&str>,
    ) -> Self {
        let (history, remote): (Vec<_>, Vec<_>) =
            anchors.iter().partition(|anchor| anchor.is_history());
        Self {
            history: history.iter().map(|anchor| anchor.alias_key()).collect(),
            remote: remote.first().map(|anchor| anchor.alias_key()),
            local_origin: origin
                .and_then(tracedecay_runtime_core::git::local_remote_path)
                .map(|path| project_path_alias_key(&path)),
        }
    }

    fn keys(&self) -> impl Iterator<Item = &str> {
        self.history
            .iter()
            .chain(&self.remote)
            .chain(&self.local_origin)
            .map(String::as_str)
    }

    /// The one project the anchors agree on; anchors naming two projects adopt
    /// nothing.
    async fn adopted(
        &self,
        named: &std::collections::HashMap<String, String>,
        read: &impl QueryExecutor,
    ) -> tracedecay_domain::errors::Result<Option<String>> {
        let remote = self.remote.as_ref().and_then(|key| named.get(key));
        if self.history.is_empty() {
            return Ok(remote.cloned());
        }
        let named_by_history = self
            .history
            .iter()
            .filter_map(|key| named.get(key))
            .collect::<BTreeSet<_>>();
        let projects = named_by_history.into_iter().collect::<Vec<_>>();
        if projects.is_empty() {
            if let Some(project_id) = remote
                && !has_history_anchor_in(read, project_id).await?
            {
                return Ok(Some(project_id.clone()));
            }
            return Ok(None);
        }
        let [project_id] = projects[..] else {
            return Ok(None);
        };
        let local_origin = self.local_origin.as_ref().and_then(|key| named.get(key));
        Ok(
            (remote == Some(project_id) || local_origin == Some(project_id))
                .then(|| project_id.clone()),
        )
    }
}

async fn has_history_anchor_in(
    read: &impl QueryExecutor,
    project_id: &str,
) -> tracedecay_domain::errors::Result<bool> {
    const OPERATION: &str = "resolve project history anchor";
    let mut rows = read
        .query(
            "SELECT 1 FROM project_aliases
             WHERE project_id = ?1
               AND (alias_path LIKE 'git-root-commit:%' OR alias_path LIKE 'git-subproject:%')
             LIMIT 1",
            params![project_id],
        )
        .await
        .map_err(|error| global_db_operation_error(OPERATION, error))?;
    Ok(rows
        .next()
        .await
        .map_err(|error| global_db_operation_error(OPERATION, error))?
        .is_some())
}

async fn alias_project_id(
    read: &impl QueryExecutor,
    alias: &str,
) -> tracedecay_domain::errors::Result<Option<String>> {
    const OPERATION: &str = "resolve project alias";
    let mut rows = read
        .query(
            "SELECT project_id FROM project_aliases WHERE alias_path = ?1",
            params![alias],
        )
        .await
        .map_err(|error| global_db_operation_error(OPERATION, error))?;
    let Some(row) = rows
        .next()
        .await
        .map_err(|error| global_db_operation_error(OPERATION, error))?
    else {
        return Ok(None);
    };
    row.get::<String>(0)
        .map(Some)
        .map_err(|error| global_db_operation_error(OPERATION, error))
}

/// The registered `(canonical_root, git_common_dir)` of `project_id`.
async fn registered_root(
    transaction: &super::RegisteredGlobalDbWriteTransaction<'_>,
    project_id: &str,
) -> tracedecay_domain::errors::Result<Option<(String, Option<String>)>> {
    const OPERATION: &str = "upsert code project";
    let mut rows = transaction
        .query(
            "SELECT canonical_root, git_common_dir FROM code_projects WHERE project_id = ?1",
            params![project_id],
        )
        .await
        .map_err(|error| global_db_operation_error(OPERATION, error))?;
    let Some(row) = rows
        .next()
        .await
        .map_err(|error| global_db_operation_error(OPERATION, error))?
    else {
        return Ok(None);
    };
    Ok(Some((
        row.get::<String>(0)
            .map_err(|error| global_db_operation_error(OPERATION, error))?,
        row.get::<Option<String>>(1)
            .map_err(|error| global_db_operation_error(OPERATION, error))?,
    )))
}

/// Canonical identity key for a project path, including paths that no longer
/// exist. Plain `canonicalize` fails for a checkout that has moved away, which
/// would leave the raw (symlink-aliased) old path as the lookup key and miss
/// the alias row the registry retained under the old path's canonical form.
/// Resolving the deepest existing ancestor keeps old-path lookups aligned with
/// the keys written while the path existed, so a moved project stays
/// resolvable by its former root.
pub(super) fn canonical_project_path(project_path: &Path) -> PathBuf {
    tracedecay_runtime_core::path_safety::canonical_root_identity(project_path)
}

/// Drops candidates that matched only through the repository's shared git
/// common directory and whose registered canonical root is a *different*
/// linked worktree of that repository.
///
/// A shard enrolled while its own worktree was the checkout in use keeps the
/// shared common directory, so the common-dir query alone would let it claim
/// every later checkout of the same repository. Only a candidate with no other
/// claim and a still-existing sibling-worktree root is a shard rather than an
/// authority for this checkout.
///
/// The narrowing never strands a repository: when every candidate would be
/// dropped, every candidate is returned and the caller still reports the
/// conflict. A candidate that also matched a path alias or a held marker is
/// not in `solely_from_common_dir`, so an independent claim always survives.
async fn narrow_sibling_worktree_authorities(
    transaction: &super::RegisteredGlobalDbWriteTransaction<'_>,
    candidates: BTreeSet<String>,
    solely_from_common_dir: &BTreeSet<String>,
    requested_root: &Path,
) -> tracedecay_domain::errors::Result<BTreeSet<String>> {
    let mut sibling_shards = BTreeSet::new();
    for project_id in solely_from_common_dir.intersection(&candidates) {
        let Some((registered_root, _)) = registered_root(transaction, project_id).await? else {
            continue;
        };
        let registered_root = PathBuf::from(registered_root);
        if registered_root != requested_root
            && tracedecay_runtime_core::worktree::is_linked_worktree(&registered_root)
        {
            sibling_shards.insert(project_id.clone());
        }
    }
    if sibling_shards.len() == candidates.len() {
        return Ok(candidates);
    }
    Ok(candidates.difference(&sibling_shards).cloned().collect())
}

pub(super) fn project_path_alias_key(project_path: &Path) -> String {
    let canonical = canonical_project_path(project_path);
    if let Some(path) = canonical.to_str() {
        return path.to_string();
    }
    native_project_path_alias_key(&canonical)
}

fn native_project_path_alias_key(path: &Path) -> String {
    encode_native_project_path_alias(
        native_os_str_platform(),
        &native_os_str_bytes(path.as_os_str()),
    )
}

fn decode_native_project_path(platform: &str, bytes: Vec<u8>) -> Result<PathBuf, String> {
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (platform, bytes);
        return Err("native project paths are unsupported on this platform".to_owned());
    }

    #[cfg(any(unix, windows))]
    {
        native_os_str_from_bytes(platform, bytes)
            .map(PathBuf::from)
            .map_err(|error| match error {
                NativeOsStrDecodeError::UnsupportedPlatform { platform } => {
                    format!("native project path belongs to platform '{platform}'")
                }
                NativeOsStrDecodeError::OddByteLength => {
                    "native Windows project path has odd byte length".to_owned()
                }
                NativeOsStrDecodeError::UnsupportedPlatformRuntime => {
                    "native project paths are unsupported on this platform".to_owned()
                }
            })
    }
}

pub(super) fn encode_native_project_path_alias(platform: &str, native_path: &[u8]) -> String {
    format!(
        "{NATIVE_PROJECT_PATH_ALIAS_PREFIX}-{platform}-{}",
        hex::encode(native_path)
    )
}

pub(super) fn decode_native_project_path_alias(alias: &str) -> Result<Option<PathBuf>, String> {
    if !alias.starts_with(NATIVE_PROJECT_PATH_ALIAS_PREFIX) {
        return Ok(None);
    }

    #[cfg(not(any(unix, windows)))]
    {
        Err("native project path aliases are unsupported on this platform".to_string())
    }

    #[cfg(any(unix, windows))]
    {
        let prefix = format!(
            "{NATIVE_PROJECT_PATH_ALIAS_PREFIX}-{}-",
            native_os_str_platform()
        );
        let Some(encoded) = alias.strip_prefix(&prefix) else {
            return Err("native project path alias belongs to another platform".to_string());
        };
        let bytes = hex::decode(encoded).map_err(|error| error.to_string())?;
        native_os_str_from_bytes(native_os_str_platform(), bytes)
            .map(|path| Some(PathBuf::from(path)))
            .map_err(|error| match error {
                NativeOsStrDecodeError::OddByteLength => {
                    "native Windows project path alias has odd byte length".to_owned()
                }
                NativeOsStrDecodeError::UnsupportedPlatform { .. } => {
                    "native project path alias belongs to another platform".to_owned()
                }
                NativeOsStrDecodeError::UnsupportedPlatformRuntime => {
                    "native project path aliases are unsupported on this platform".to_owned()
                }
            })
    }
}

#[tracing::instrument(name = "global_db.registry.query.validate", level = "trace", skip_all)]
pub(super) async fn validate_project_rows_have_canonical_keys(
    conn: &impl QueryExecutor,
) -> tracedecay_domain::errors::Result<()> {
    const OPERATION: &str = "validate canonical project keys";
    let mut rows = conn
        .query("SELECT path FROM projects", ())
        .await
        .map_err(|error| global_db_operation_error(OPERATION, error))?;
    while let Some(row) = rows
        .next()
        .await
        .map_err(|error| global_db_operation_error(OPERATION, error))?
    {
        let stored_path = row
            .get::<String>(0)
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let canonical_path = canonical_project_path(Path::new(&stored_path))
            .to_string_lossy()
            .into_owned();
        if stored_path != canonical_path {
            return Err(tracedecay_domain::errors::TraceDecayError::reset_required(
                PROJECT_REGISTRY_AUTHORITY,
                format!(
                    "projects.path contains non-canonical key '{stored_path}'; expected exact final key '{canonical_path}'"
                ),
            ));
        }
    }
    Ok(())
}

#[derive(Clone, Copy)]
struct ProjectRegistryDatabase<'db>(&'db RegisteredGlobalDb);

struct ProjectRegistryReadSnapshot(tracedecay_runtime_core::db::DatabaseEngineReadSnapshot);

impl<'db> ProjectRegistryDatabase<'db> {
    #[tracing::instrument(name = "global_db.registry.txn.snapshot", level = "trace", skip_all)]
    async fn read_snapshot(
        self,
        operation: &'static str,
    ) -> tracedecay_domain::errors::Result<ProjectRegistryReadSnapshot> {
        self.0
            .read_snapshot()
            .await
            .map(ProjectRegistryReadSnapshot)
            .map_err(|error| global_db_operation_error(operation, error))
    }
}

impl QueryExecutor for ProjectRegistryReadSnapshot {
    async fn query<P>(
        &self,
        sql: &str,
        params: P,
    ) -> tracedecay_runtime_core::db::engine::Result<Rows>
    where
        P: IntoParams,
    {
        QueryExecutor::query(&self.0, sql, params).await
    }
}

struct CodeProjectPathEvidence {
    project_id: String,
    canonical_root: String,
    display_root: String,
    platform: Option<String>,
    bytes: Option<Vec<u8>>,
    primary_root_last_seen_at: Option<i64>,
    last_seen_at: i64,
    current_aliases: Vec<String>,
}

pub(super) async fn list_registered_code_project_paths(
    db: &RegisteredGlobalDb,
    limit: usize,
) -> tracedecay_domain::errors::Result<Vec<PathBuf>> {
    let read = ProjectRegistryDatabase(db)
        .read_snapshot("list native code project paths")
        .await?;
    list_code_project_paths_from(&read, limit).await
}

#[tracing::instrument(name = "global_db.registry.query.list", level = "trace", skip_all)]
async fn list_code_project_paths_from(
    read: &impl QueryExecutor,
    limit: usize,
) -> tracedecay_domain::errors::Result<Vec<PathBuf>> {
    const OPERATION: &str = "list native code project paths";

    let limit = i64::try_from(limit).unwrap_or(i64::MAX);
    let mut rows = read
        .query(
            "WITH recent_projects AS (
                 SELECT project_id, canonical_root, display_root, primary_root_platform,
                        primary_root_bytes, primary_root_last_seen_at, last_seen_at
                 FROM code_projects
                 ORDER BY last_seen_at DESC, project_id
                 LIMIT ?1
             )
             SELECT recent_projects.project_id,
                    recent_projects.canonical_root,
                    recent_projects.display_root,
                    recent_projects.primary_root_platform,
                    recent_projects.primary_root_bytes,
                    recent_projects.primary_root_last_seen_at,
                    recent_projects.last_seen_at,
                    project_aliases.alias_path
             FROM recent_projects
             LEFT JOIN project_aliases
               ON project_aliases.project_id = recent_projects.project_id
              AND project_aliases.last_seen_at = recent_projects.primary_root_last_seen_at
             ORDER BY recent_projects.last_seen_at DESC,
                      recent_projects.project_id,
                      project_aliases.alias_path",
            tracedecay_runtime_core::db::engine::params![limit],
        )
        .await
        .map_err(|error| global_db_operation_error(OPERATION, error))?;
    let mut roots: Vec<CodeProjectPathEvidence> = Vec::new();
    while let Some(row) = rows
        .next()
        .await
        .map_err(|error| global_db_operation_error(OPERATION, error))?
    {
        let project_id = row
            .get::<String>(0)
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let canonical_root = row
            .get::<String>(1)
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let display_root = row
            .get::<String>(2)
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let platform = row
            .get::<Option<String>>(3)
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let bytes = row
            .get::<Option<Vec<u8>>>(4)
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let primary_root_last_seen_at = row
            .get::<Option<i64>>(5)
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let last_seen_at = row
            .get::<i64>(6)
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let alias = row
            .get::<Option<String>>(7)
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        if let Some(current) = roots.last_mut()
            && current.project_id == project_id
        {
            current.current_aliases.extend(alias);
            continue;
        }
        roots.push(CodeProjectPathEvidence {
            project_id,
            canonical_root,
            display_root,
            platform,
            bytes,
            primary_root_last_seen_at,
            last_seen_at,
            current_aliases: alias.into_iter().collect(),
        });
    }
    drop(rows);

    let mut paths = Vec::with_capacity(roots.len());
    for CodeProjectPathEvidence {
        project_id,
        canonical_root,
        display_root,
        platform,
        bytes,
        primary_root_last_seen_at,
        last_seen_at,
        current_aliases,
    } in roots
    {
        // One project's stale or malformed evidence must not make every
        // registered root unlistable, a listing consumer (transcript sweeps,
        // storage inventory) degrades to skipping that project, while doctor
        // still surfaces the row through its own registry checks. Genuine
        // storage failures (query/transaction errors) are a different class
        // of problem and must not be downgraded to a per-row skip: they
        // propagate as `Err` and abort the whole listing, matching the
        // existing contract of `project_alias_is_current` below.
        let skip = |detail: &str| {
            tracing::warn!(
                project_id = project_id.as_str(),
                %detail,
                "skipping unlistable code project root"
            );
        };
        let path = match (platform, bytes, primary_root_last_seen_at) {
            (Some(platform), Some(bytes), Some(primary_last_seen)) => {
                let path = match decode_native_project_path(&platform, bytes) {
                    Ok(path) => path,
                    Err(error) => {
                        skip(&format!("invalid primary root: {error}"));
                        continue;
                    }
                };
                let display_evidence = path.to_string_lossy();
                // Clone activity advances project recency without verifying
                // the primary root again. Its own alias must still agree with
                // the primary-root evidence from the last root verification.
                if primary_last_seen > last_seen_at
                    || (display_evidence != canonical_root && display_evidence != display_root)
                    || !current_aliases.contains(&project_path_alias_key(&path))
                {
                    skip("stale primary root");
                    continue;
                }
                path
            }
            (None, None, None) => {
                skip("missing final primary root");
                continue;
            }
            _ => {
                skip("incomplete primary root");
                continue;
            }
        };
        if !path.is_absolute() {
            skip("non-absolute root");
            continue;
        }
        paths.push(path);
    }
    Ok(paths)
}

pub(super) async fn list_registered_lossless_paths(
    db: &RegisteredGlobalDb,
    sql: &str,
    operation: &'static str,
) -> tracedecay_domain::errors::Result<Vec<PathBuf>> {
    list_lossless_paths_from(ProjectRegistryDatabase(db), sql, operation).await
}

fn list_lossless_paths_from<'a>(
    db: ProjectRegistryDatabase<'a>,
    sql: &'a str,
    operation: &'static str,
) -> Pin<Box<dyn Future<Output = tracedecay_domain::errors::Result<Vec<PathBuf>>> + Send + 'a>> {
    let span = tracing::trace_span!("global_db.registry.query.list_paths");
    Box::pin(
        async move {
            let read = db.read_snapshot(operation).await?;
            let mut rows = read
                .query(sql, ())
                .await
                .map_err(|error| global_db_operation_error(operation, error))?;
            let mut paths = Vec::new();
            while let Some(row) = rows
                .next()
                .await
                .map_err(|error| global_db_operation_error(operation, error))?
            {
                let encoded = row
                    .get::<String>(0)
                    .map_err(|error| global_db_operation_error(operation, error))?;
                let path = match decode_native_project_path_alias(&encoded) {
                    Ok(Some(path)) => Some(path),
                    Ok(None) if Path::new(&encoded).is_absolute() => Some(PathBuf::from(encoded)),
                    Ok(None) => None,
                    Err(error) => {
                        return Err(global_db_operation_message(
                            operation,
                            format!("invalid native project path alias: {error}"),
                        ));
                    }
                };
                if let Some(path) = path {
                    if !path.is_absolute() {
                        return Err(global_db_operation_message(
                            operation,
                            "native project path alias is not absolute",
                        ));
                    }
                    paths.push(path);
                }
            }
            Ok(paths)
        }
        .instrument(span),
    )
}

impl RegisteredGlobalDb {
    pub fn is_explicit_project_path_selector(selector: &str) -> bool {
        let selector = selector.trim();
        !selector.is_empty()
            && (Path::new(selector).is_absolute()
                || selector == "."
                || selector == ".."
                || selector.contains('/')
                || selector.contains('\\'))
    }

    /// Applies [`self::ephemeral_root_rejection`] against
    /// the profile this database belongs to (`<profile>/global.db`).
    fn ephemeral_root_rejection(&self, project_root: &Path) -> Option<String> {
        let profile_root = self.db_path().parent()?;
        self::ephemeral_root_rejection(project_root, profile_root)
    }

    /// Mints or refreshes the durable authority row for a code project.
    ///
    /// Every non-success is a **named** state. The previous `Option` return
    /// coerced three unrelated truths, an admission refusal, an unresolvable
    /// authority conflict, and any database fault, into one indistinguishable
    /// `None`, so no caller could tell "this root is not allowed to be an
    /// authority" from "the registry is broken right now":
    ///
    /// * [`TraceDecayError::ProjectRoute`] with reason code
    ///   `ephemeral_project_root` (not retryable): the root lives under the OS
    ///   temporary directory while the profile does not, so it must never
    ///   become a durable authority. This is a policy answer, not a failure.
    /// * [`TraceDecayError::ResetRequired`] with authority `project registry`:
    ///   two or more project ids already claim this root or its git common
    ///   directory. A candidate that matched only through the shared common
    ///   directory and whose registered root is a different linked worktree is
    ///   a sibling-worktree shard, not a claim on this checkout, and is set
    ///   aside first. Any remaining conflict would make consolidating them a
    ///   silent choice of winner, so the profile is reported as needing a reset
    ///   instead.
    /// * [`TraceDecayError::Config`]: the registered root's metadata could not
    ///   be inspected before remapping its authority. The previous directory
    ///   is not assumed to have moved when inspection fails.
    /// * [`TraceDecayError::Database`]: the registry read, write, or
    ///   post-commit read-back failed. Uncommitted work is dropped with the
    ///   transaction.
    ///
    /// [`TraceDecayError::ProjectRoute`]: tracedecay_domain::errors::TraceDecayError::ProjectRoute
    /// [`TraceDecayError::ResetRequired`]: tracedecay_domain::errors::TraceDecayError::ResetRequired
    /// [`TraceDecayError::Config`]: tracedecay_domain::errors::TraceDecayError::Config
    /// [`TraceDecayError::Database`]: tracedecay_domain::errors::TraceDecayError::Database
    pub fn upsert_code_project<'a>(
        &'a self,
        project_id: &'a str,
        project_root: &'a Path,
        git_common_dir: Option<&'a Path>,
        git_remote_url: Option<&'a str>,
        default_branch: Option<&'a str>,
    ) -> Pin<
        Box<dyn Future<Output = tracedecay_domain::errors::Result<CodeProjectRecord>> + Send + 'a>,
    > {
        Box::pin(
            async move {
                const OPERATION: &str = "upsert code project";
                // The one door through which a project authority is minted. Enforcing
                // admission here rather than at each caller means an ephemeral root
                // cannot become a durable authority even from a call site that has
                // never heard of the policy.
                if let Some(reason) = self.ephemeral_root_rejection(project_root) {
                    return Err(tracedecay_domain::errors::TraceDecayError::project_route(
                        EPHEMERAL_PROJECT_ROOT_REASON_CODE,
                        false,
                        reason,
                    ));
                }
                let now = tracedecay_runtime_core::tracedecay::current_timestamp();
                let canonical_project_root = canonical_project_path(project_root);
                let canonical_root = canonical_project_root.to_string_lossy().into_owned();
                let current_root_alias = project_path_alias_key(&canonical_project_root);
                let canonical_git_common_dir = git_common_dir.map(canonical_project_path);
                let git_common_dir_text = canonical_git_common_dir
                    .as_deref()
                    .map(|path| path.to_string_lossy().into_owned());
                let git_common_dir_alias =
                    super::repo_identity_aliases(canonical_git_common_dir.as_deref())
                        .into_iter()
                        .next();
                // Resolved in the lifecycle's order: a marker naming a store this
                // profile holds, then path and common-dir aliases, then anchors.
                let held_marker =
                    match tracedecay_runtime_core::storage::read_repository_identity_marker(
                        project_root,
                    ) {
                        Ok(Some(marker)) if self.has_store_instance(&marker.project_id).await? => {
                            Some(marker.project_id)
                        }
                        _ => None,
                    };
                let named = match held_marker.clone() {
                    Some(project_id) => Some(project_id),
                    None => match self
                        .project_id_by_path_alias(
                            project_root,
                            ProjectIdentityAliasKind::ProjectRoot,
                        )
                        .await?
                    {
                        Some(project_id) => Some(project_id),
                        None => match git_common_dir {
                            Some(git_common_dir) => {
                                self.project_id_by_path_alias(
                                    git_common_dir,
                                    ProjectIdentityAliasKind::GitCommonDir,
                                )
                                .await?
                            }
                            None => None,
                        },
                    },
                };
                // A named checkout walks only until its project records a
                // history anchor, so a profile enrolled before anchors existed
                // records them once. After that it records what a lookup of
                // this process already walked, such as a fresh clone's roots.
                let anchors = match named.as_deref() {
                    Some(project_id) if self.has_history_anchor(project_id).await? => {
                        tracedecay_runtime_core::storage::walked_repository_identity_anchors(
                            project_root,
                            git_remote_url,
                        )
                    }
                    _ => {
                        tracedecay_runtime_core::storage::repository_identity_anchors_off_executor(
                            project_root,
                            git_remote_url,
                        )
                        .await
                    }
                };
                let probe = AnchorProbe::new(&anchors, git_remote_url);
                let anchor_aliases = anchors
                    .iter()
                    .map(tracedecay_runtime_core::storage::IdentityAnchor::alias_key)
                    .collect::<Vec<_>>();
                let transaction = self
                    .begin_write_transaction()
                    .await
                    .map_err(|error| global_db_operation_error(OPERATION, error))?;

                let mut existing_authorities = BTreeSet::new();
                let mut alias_authorities = BTreeSet::new();
                let path_aliases = [
                    Some(current_root_alias.as_str()),
                    git_common_dir_alias.as_deref(),
                ];
                for alias in path_aliases.into_iter().flatten() {
                    if held_marker.is_none() {
                        alias_authorities.extend(alias_project_id(&transaction, alias).await?);
                    }
                }
                existing_authorities.extend(alias_authorities.iter().cloned());
                let mut common_dir_authorities = BTreeSet::new();
                if held_marker.is_none()
                    && let Some(git_common_dir_text) = git_common_dir_text.as_deref()
                {
                    let mut rows = transaction
                        .query(
                            "SELECT project_id FROM code_projects WHERE git_common_dir = ?1",
                            params![git_common_dir_text],
                        )
                        .await
                        .map_err(|error| global_db_operation_error(OPERATION, error))?;
                    while let Some(row) = rows
                        .next()
                        .await
                        .map_err(|error| global_db_operation_error(OPERATION, error))?
                    {
                        common_dir_authorities.insert(
                            row.get::<String>(0)
                                .map_err(|error| global_db_operation_error(OPERATION, error))?,
                        );
                    }
                }
                existing_authorities.extend(common_dir_authorities.iter().cloned());
                existing_authorities.extend(held_marker);
                // Only the common-dir query's own candidates may be narrowed: an
                // id that also matched a path alias or the marker is an
                // independent claim on this checkout.
                if !common_dir_authorities.is_empty() {
                    let solely_from_common_dir = common_dir_authorities
                        .difference(&alias_authorities)
                        .cloned()
                        .collect::<BTreeSet<_>>();
                    existing_authorities = narrow_sibling_worktree_authorities(
                        &transaction,
                        existing_authorities,
                        &solely_from_common_dir,
                        &canonical_project_root,
                    )
                    .await?;
                }
                // Anchors adopt only a clone no path names yet. Consulting them
                // otherwise would put two clones enrolled separately before
                // anchors existed into a reset-required conflict.
                if existing_authorities.is_empty() {
                    let mut named_by_anchor = std::collections::HashMap::new();
                    for key in probe.keys() {
                        if let Some(project_id) = alias_project_id(&transaction, key).await? {
                            named_by_anchor.insert(key.to_owned(), project_id);
                        }
                    }
                    existing_authorities
                        .extend(probe.adopted(&named_by_anchor, &transaction).await?);
                }
                if existing_authorities.len() > 1 {
                    // Two ids already claim this root or its repository. Picking one
                    // would fabricate a consolidation the caller never asked for, so
                    // the conflict is surfaced with the ids that produced it.
                    return Err(tracedecay_domain::errors::TraceDecayError::reset_required(
                        PROJECT_REGISTRY_AUTHORITY,
                        format!(
                            "conflicting project authorities [{}] already claim '{}'",
                            existing_authorities
                                .iter()
                                .map(String::as_str)
                                .collect::<Vec<_>>()
                                .join(", "),
                            canonical_project_root.display()
                        ),
                    ));
                }
                let authority_project_id = existing_authorities
                    .into_iter()
                    .next()
                    .unwrap_or_else(|| project_id.to_string());

                let rewrite_registered_root = authority_project_id == project_id
                    && match registered_root(&transaction, project_id).await? {
                        None => true,
                        // The first enrolled checkout stays the registered root
                        // while its directory exists; a linked worktree of it may
                        // repair it. A replacement file does not own the root.
                        Some((registered_root, registered_common_dir)) => {
                            if registered_root == canonical_root
                                || (registered_common_dir.is_some()
                                    && registered_common_dir == git_common_dir_text)
                            {
                                true
                            } else {
                                match std::fs::metadata(&registered_root) {
                                    Ok(metadata) => !metadata.is_dir(),
                                    Err(error)
                                        if error.kind() == std::io::ErrorKind::NotFound =>
                                    {
                                        true
                                    }
                                    Err(error) => {
                                        return Err(tracedecay_domain::errors::TraceDecayError::Config {
                                            message: format!(
                                                "cannot inspect registered root '{registered_root}' for project '{project_id}': {error}"
                                            ),
                                        });
                                    }
                                }
                            }
                        }
                    };
                if rewrite_registered_root {
                    transaction
                        .execute(
                            "INSERT INTO code_projects
                 (project_id, canonical_root, display_root, primary_root_platform,
                  primary_root_bytes, primary_root_last_seen_at, git_common_dir,
                  git_remote_url, default_branch, created_at, last_seen_at)
                 VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?5, ?5)
                 ON CONFLICT(project_id) DO UPDATE SET
                    canonical_root = excluded.canonical_root,
                    display_root = excluded.display_root,
                    primary_root_platform = excluded.primary_root_platform,
                    primary_root_bytes = excluded.primary_root_bytes,
                    primary_root_last_seen_at = excluded.primary_root_last_seen_at,
                    git_common_dir = excluded.git_common_dir,
                    git_remote_url = excluded.git_remote_url,
                    default_branch = excluded.default_branch,
                    last_seen_at = excluded.last_seen_at",
                            params![
                                authority_project_id.as_str(),
                                canonical_root,
                                native_os_str_platform(),
                                native_os_str_bytes(
                                    canonical_project_root.as_os_str()
                                ),
                                now,
                                git_common_dir_text,
                                git_remote_url,
                                default_branch
                            ],
                        )
                        .await
                        .map_err(|error| global_db_operation_error(OPERATION, error))?;
                } else {
                    // Only the registered root speaks for the project's remote and
                    // default branch; another clone may track a local origin.
                    transaction
                        .execute(
                            "UPDATE code_projects SET last_seen_at = ?2 WHERE project_id = ?1",
                            params![authority_project_id.as_str(), now],
                        )
                        .await
                        .map_err(|error| global_db_operation_error(OPERATION, error))?;
                }
                let mut aliases = vec![current_root_alias];
                aliases.extend(git_common_dir_alias);
                if let Some(alias) = super::git_remote_search_alias(git_remote_url) {
                    aliases.push(alias);
                }
                for alias in aliases {
                    transaction
                        .execute(
                            "INSERT INTO project_aliases (alias_path, project_id, last_seen_at)
                     VALUES (?1, ?2, ?3)
                     ON CONFLICT(alias_path) DO UPDATE SET
                        project_id = excluded.project_id,
                        last_seen_at = excluded.last_seen_at",
                            params![alias, authority_project_id.as_str(), now],
                        )
                        .await
                        .map_err(|error| global_db_operation_error(OPERATION, error))?;
                }
                // An anchor keeps the project that first recorded it, so a
                // history later grafted into another repository cannot move it.
                for alias in anchor_aliases {
                    transaction
                        .execute(
                            "INSERT INTO project_aliases (alias_path, project_id, last_seen_at)
                     VALUES (?1, ?2, ?3)
                     ON CONFLICT(alias_path) DO UPDATE SET
                        last_seen_at = excluded.last_seen_at",
                            params![alias, authority_project_id.as_str(), now],
                        )
                        .await
                        .map_err(|error| global_db_operation_error(OPERATION, error))?;
                }
                transaction
                    .commit()
                    .await
                    .map_err(|error| global_db_operation_error(OPERATION, error))?;
                // A committed authority that cannot be read back is a registry
                // inconsistency, not an "unregistered project", say so rather than
                // handing the caller an absence it would read as a clean refusal.
                let recorded: Pin<
                    Box<
                        dyn Future<
                                Output = tracedecay_domain::errors::Result<
                                    Option<CodeProjectRecord>,
                                >,
                            > + Send
                            + '_,
                    >,
                > = Box::pin(self.get_code_project(&authority_project_id));
                recorded.await?.ok_or_else(|| {
                    global_db_operation_message(
                        OPERATION,
                        format!(
                            "project '{authority_project_id}' is not readable after its \
                     registration committed"
                        ),
                    )
                })
            }
            .instrument(tracing::trace_span!("global_db.registry.persist.upsert")),
        )
    }

    /// Mints or refreshes a `project_aliases` row.
    ///
    /// Every non-success is a [`TraceDecayError::Database`] naming the
    /// `upsert project alias` operation: the previous `Option` return
    /// swallowed the write, the commit, and the post-commit read-back into
    /// one indistinguishable `None`, so a database fault read exactly like a
    /// call that (impossibly) inserted nothing.
    ///
    /// [`TraceDecayError::Database`]: tracedecay_domain::errors::TraceDecayError::Database
    pub async fn upsert_project_alias(
        &self,
        alias_path: &Path,
        project_id: &str,
    ) -> tracedecay_domain::errors::Result<ProjectAliasRecord> {
        self.upsert_project_alias_key(&project_path_alias_key(alias_path), project_id)
            .await
    }

    #[tracing::instrument(name = "global_db.registry.persist.alias", level = "trace", skip_all)]
    async fn upsert_project_alias_key(
        &self,
        alias: &str,
        project_id: &str,
    ) -> tracedecay_domain::errors::Result<ProjectAliasRecord> {
        const OPERATION: &str = "upsert project alias";
        let now = tracedecay_runtime_core::tracedecay::current_timestamp();
        let transaction = self
            .begin_write_transaction()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        transaction
            .execute(
                "INSERT INTO project_aliases (alias_path, project_id, last_seen_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(alias_path) DO UPDATE SET
                    project_id = excluded.project_id,
                    last_seen_at = excluded.last_seen_at",
                params![alias, project_id, now],
            )
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        transaction
            .commit()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let snapshot = self
            .read_snapshot()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let mut rows = snapshot
            .query(
                "SELECT alias_path, project_id, last_seen_at
                 FROM project_aliases WHERE alias_path = ?1",
                params![alias],
            )
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let row = rows
            .next()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?
            .ok_or_else(|| {
                global_db_operation_message(
                    OPERATION,
                    format!("project alias '{alias}' is not readable after its write committed"),
                )
            })?;
        Ok(ProjectAliasRecord {
            alias_path: row
                .get(0)
                .map_err(|error| global_db_operation_error(OPERATION, error))?,
            project_id: row
                .get(1)
                .map_err(|error| global_db_operation_error(OPERATION, error))?,
            last_seen_at: row
                .get(2)
                .map_err(|error| global_db_operation_error(OPERATION, error))?,
        })
    }

    /// Mints or refreshes a `store_instances` row.
    ///
    /// Every non-success is a [`TraceDecayError::Database`] naming the
    /// `upsert store instance` operation, covering the write, the commit,
    /// and the post-commit read-back through
    /// [`RegisteredGlobalDb::project_registry_context_by_id`], including the
    /// case where that context no longer names the store just written, which
    /// is a registry inconsistency and not a legitimate absence.
    ///
    /// [`TraceDecayError::Database`]: tracedecay_domain::errors::TraceDecayError::Database
    #[tracing::instrument(name = "global_db.registry.persist.store", level = "trace", skip_all)]
    pub async fn upsert_store_instance(
        &self,
        upsert: StoreInstanceUpsert,
    ) -> tracedecay_domain::errors::Result<StoreInstanceRecord> {
        const OPERATION: &str = "upsert store instance";
        let transaction = self
            .begin_write_transaction()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        transaction
            .execute(
                "INSERT INTO store_instances
                 (store_id, project_id, store_kind, storage_mode, store_relpath,
                  manifest_relpath, created_at, last_verified_at, last_write_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(store_id) DO UPDATE SET
                    project_id = excluded.project_id,
                    store_kind = excluded.store_kind,
                    storage_mode = excluded.storage_mode,
                    store_relpath = excluded.store_relpath,
                    manifest_relpath = excluded.manifest_relpath,
                    last_verified_at = excluded.last_verified_at,
                    last_write_at = excluded.last_write_at",
                params![
                    upsert.store_id.as_str(),
                    upsert.project_id.as_str(),
                    upsert.store_kind.as_str(),
                    upsert.storage_mode.as_str(),
                    upsert.store_relpath.as_str(),
                    upsert.manifest_relpath.as_deref(),
                    tracedecay_runtime_core::tracedecay::current_timestamp(),
                    upsert.last_verified_at,
                    upsert.last_write_at
                ],
            )
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        transaction
            .commit()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        self.project_registry_context_by_id(&upsert.project_id)
            .await?
            .ok_or_else(|| {
                global_db_operation_message(
                    OPERATION,
                    format!(
                        "project '{}' is not readable after its store write committed",
                        upsert.project_id
                    ),
                )
            })?
            .stores
            .into_iter()
            .map(|context| context.store)
            .find(|store| store.store_id == upsert.store_id)
            .ok_or_else(|| {
                global_db_operation_message(
                    OPERATION,
                    format!(
                        "store '{}' is not readable after its write committed",
                        upsert.store_id
                    ),
                )
            })
    }

    /// Mints or refreshes a `graph_scopes` row.
    ///
    /// Every non-success is a [`TraceDecayError::Database`] naming the
    /// `upsert graph scope` operation, on the same terms as
    /// [`RegisteredGlobalDb::upsert_store_instance`].
    ///
    /// [`TraceDecayError::Database`]: tracedecay_domain::errors::TraceDecayError::Database
    #[tracing::instrument(
        name = "global_db.registry.persist.graph_scope",
        level = "trace",
        skip_all
    )]
    pub async fn upsert_graph_scope(
        &self,
        upsert: GraphScopeUpsert,
    ) -> tracedecay_domain::errors::Result<GraphScopeRecord> {
        const OPERATION: &str = "upsert graph scope";
        let transaction = self
            .begin_write_transaction()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        transaction
            .execute(
                "INSERT INTO graph_scopes
                 (graph_scope_id, project_id, store_id, branch_name,
                  parent_scope_id, last_synced_at, writable)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(graph_scope_id) DO UPDATE SET
                    project_id = excluded.project_id,
                    store_id = excluded.store_id,
                    branch_name = excluded.branch_name,
                    parent_scope_id = excluded.parent_scope_id,
                    last_synced_at = excluded.last_synced_at,
                    writable = excluded.writable",
                params![
                    upsert.graph_scope_id.as_str(),
                    upsert.project_id.as_str(),
                    upsert.store_id.as_str(),
                    upsert.branch_name.as_str(),
                    upsert.parent_scope_id.as_deref(),
                    upsert.last_synced_at,
                    i64::from(upsert.writable)
                ],
            )
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        transaction
            .commit()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        self.project_registry_context_by_id(&upsert.project_id)
            .await?
            .ok_or_else(|| {
                global_db_operation_message(
                    OPERATION,
                    format!(
                        "project '{}' is not readable after its graph scope write committed",
                        upsert.project_id
                    ),
                )
            })?
            .stores
            .into_iter()
            .flat_map(|context| context.graph_scopes)
            .find(|scope| scope.graph_scope_id == upsert.graph_scope_id)
            .ok_or_else(|| {
                global_db_operation_message(
                    OPERATION,
                    format!(
                        "graph scope '{}' is not readable after its write committed",
                        upsert.graph_scope_id
                    ),
                )
            })
    }

    /// Mints or refreshes a `store_artifacts` row.
    ///
    /// Every non-success is a [`TraceDecayError::Database`] naming the
    /// `upsert store artifact` operation, on the same terms as
    /// [`RegisteredGlobalDb::upsert_project_alias`].
    ///
    /// [`TraceDecayError::Database`]: tracedecay_domain::errors::TraceDecayError::Database
    #[tracing::instrument(
        name = "global_db.registry.persist.artifact",
        level = "trace",
        skip_all
    )]
    pub async fn upsert_store_artifact(
        &self,
        upsert: StoreArtifactUpsert,
    ) -> tracedecay_domain::errors::Result<StoreArtifactRecord> {
        const OPERATION: &str = "upsert store artifact";
        let transaction = self
            .begin_write_transaction()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        transaction
            .execute(
                "INSERT INTO store_artifacts
                 (store_id, artifact_kind, relpath, size_bytes, schema_version, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(store_id, artifact_kind, relpath) DO UPDATE SET
                    size_bytes = excluded.size_bytes,
                    schema_version = excluded.schema_version,
                    updated_at = excluded.updated_at",
                params![
                    upsert.store_id.as_str(),
                    upsert.artifact_kind.as_str(),
                    upsert.relpath.as_str(),
                    upsert.size_bytes,
                    upsert.schema_version.as_deref(),
                    upsert.updated_at
                ],
            )
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        transaction
            .commit()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let snapshot = self
            .read_snapshot()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let mut rows = snapshot
            .query(
                "SELECT store_id, artifact_kind, relpath, size_bytes, schema_version, updated_at
                 FROM store_artifacts
                 WHERE store_id = ?1 AND artifact_kind = ?2 AND relpath = ?3",
                params![
                    upsert.store_id.as_str(),
                    upsert.artifact_kind.as_str(),
                    upsert.relpath.as_str()
                ],
            )
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let row = rows
            .next()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?
            .ok_or_else(|| {
                global_db_operation_message(
                    OPERATION,
                    format!(
                        "store artifact '{}/{}/{}' is not readable after its write committed",
                        upsert.store_id, upsert.artifact_kind, upsert.relpath
                    ),
                )
            })?;
        Ok(StoreArtifactRecord {
            store_id: row
                .get(0)
                .map_err(|error| global_db_operation_error(OPERATION, error))?,
            artifact_kind: row
                .get(1)
                .map_err(|error| global_db_operation_error(OPERATION, error))?,
            relpath: row
                .get(2)
                .map_err(|error| global_db_operation_error(OPERATION, error))?,
            size_bytes: row
                .get(3)
                .map_err(|error| global_db_operation_error(OPERATION, error))?,
            schema_version: row
                .get(4)
                .map_err(|error| global_db_operation_error(OPERATION, error))?,
            updated_at: row
                .get(5)
                .map_err(|error| global_db_operation_error(OPERATION, error))?,
        })
    }

    /// Looks up a code project's durable authority row by id.
    ///
    /// Absence is a truthful `Ok(None)`, not an error: an unregistered or
    /// deleted project id is a normal outcome callers already branch on
    /// (registry reap, cascading delete). Only a database fault along the
    /// read path is `Err`, via
    /// [`RegisteredGlobalDb::project_registry_context_by_id`]. The previous
    /// `Option` return conflated the two, so a broken registry read looked
    /// exactly like "this project was never registered".
    pub async fn get_code_project(
        &self,
        project_id: &str,
    ) -> tracedecay_domain::errors::Result<Option<CodeProjectRecord>> {
        Ok(self
            .project_registry_context_by_id(project_id)
            .await?
            .map(|context| context.project))
    }

    /// Resolves the sole registered store for a project-root alias path.
    ///
    /// Absence, ambiguity, and read faults are distinct typed outcomes: an
    /// unregistered alias is [`ProjectStoreResolutionError::ProjectNotRegistered`],
    /// a project with zero or multiple stores stays
    /// `StoreNotRegistered`/`AmbiguousStores`, and a failed registry read is
    /// `Unavailable`, never a silent "no store".
    pub async fn resolve_project_store_by_alias(
        &self,
        alias_path: &Path,
    ) -> Result<ProjectStoreResolution, ProjectStoreResolutionError> {
        let project_id = self
            .project_id_by_path_alias(alias_path, ProjectIdentityAliasKind::ProjectRoot)
            .await
            .map_err(|source| ProjectStoreResolutionError::Unavailable { source })?
            .ok_or_else(|| ProjectStoreResolutionError::ProjectNotRegistered {
                selector: alias_path.display().to_string(),
            })?;
        self.resolve_project_store_for_project_id(&project_id).await
    }

    /// Resolves the sole registered store for a git remote URL, failing closed
    /// on every non-unique outcome instead of collapsing it into absence.
    pub async fn resolve_unique_project_store_by_git_remote(
        &self,
        git_remote_url: &str,
    ) -> Result<ProjectStoreResolution, ProjectStoreResolutionError> {
        let remote = super::normalize_git_remote_url(git_remote_url).ok_or_else(|| {
            ProjectStoreResolutionError::UnsupportedGitRemote {
                git_remote_url: git_remote_url.to_string(),
            }
        })?;
        let projects = self
            .list_code_projects(usize::MAX)
            .await
            .map_err(|source| ProjectStoreResolutionError::Unavailable { source })?;
        let mut project_ids = projects
            .into_iter()
            .filter(|project| {
                project
                    .git_remote_url
                    .as_deref()
                    .and_then(super::normalize_git_remote_url)
                    .is_some_and(|stored| stored == remote)
            })
            .map(|project| project.project_id)
            .collect::<Vec<_>>();
        match project_ids.as_slice() {
            [] => Err(ProjectStoreResolutionError::ProjectNotRegistered {
                selector: git_remote_url.to_string(),
            }),
            [project_id] => self.resolve_project_store_for_project_id(project_id).await,
            _ => {
                project_ids.sort();
                Err(ProjectStoreResolutionError::AmbiguousProjects {
                    git_remote_url: git_remote_url.to_string(),
                    project_ids,
                })
            }
        }
    }

    async fn resolve_project_store_for_project_id(
        &self,
        project_id: &str,
    ) -> Result<ProjectStoreResolution, ProjectStoreResolutionError> {
        let context = self
            .project_registry_context_by_id(project_id)
            .await
            .map_err(|source| ProjectStoreResolutionError::Unavailable { source })?
            .ok_or_else(|| ProjectStoreResolutionError::ProjectNotRegistered {
                selector: project_id.to_string(),
            })?;
        let mut stores = context.stores;
        let store = match stores.len() {
            0 => {
                return Err(ProjectStoreResolutionError::StoreNotRegistered {
                    project_id: project_id.to_string(),
                });
            }
            1 => stores
                .pop()
                .ok_or_else(|| ProjectStoreResolutionError::StoreNotRegistered {
                    project_id: project_id.to_string(),
                })?,
            _ => {
                let mut store_ids = stores
                    .into_iter()
                    .map(|context| context.store.store_id)
                    .collect::<Vec<_>>();
                store_ids.sort();
                return Err(ProjectStoreResolutionError::AmbiguousStores {
                    project_id: project_id.to_string(),
                    store_ids,
                });
            }
        };
        Ok(ProjectStoreResolution {
            project: context.project,
            store: store.store,
            graph_scopes: store.graph_scopes,
            artifacts: store.artifacts,
        })
    }

    #[tracing::instrument(name = "global_db.registry.query.search", level = "trace", skip_all)]
    pub async fn try_search_code_projects(
        &self,
        query: &str,
        limit: usize,
    ) -> tracedecay_domain::errors::Result<Vec<CodeProjectRecord>> {
        const OPERATION: &str = "search registered code projects";
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let mut patterns = query
            .split_whitespace()
            .map(super::like_pattern)
            .collect::<Vec<_>>();
        if patterns.is_empty() {
            patterns.push(super::like_pattern(query));
        }
        let clauses = (1..=patterns.len())
            .map(|index| {
                format!(
                    "(cp.project_id LIKE ?{index} ESCAPE '\\'
                        OR cp.canonical_root LIKE ?{index} ESCAPE '\\'
                        OR cp.display_root LIKE ?{index} ESCAPE '\\'
                        OR COALESCE(cp.git_common_dir, '') LIKE ?{index} ESCAPE '\\'
                        OR COALESCE(cp.default_branch, '') LIKE ?{index} ESCAPE '\\'
                        OR COALESCE(pa.alias_path, '') LIKE ?{index} ESCAPE '\\')"
                )
            })
            .collect::<Vec<_>>();
        let limit_param = patterns.len() + 1;
        let sql = format!(
            "SELECT DISTINCT cp.project_id, cp.canonical_root, cp.display_root,
                    cp.git_common_dir, cp.git_remote_url, cp.default_branch,
                    cp.created_at, cp.last_seen_at
             FROM code_projects cp
             LEFT JOIN project_aliases pa ON pa.project_id = cp.project_id
             WHERE {}
             ORDER BY cp.last_seen_at DESC, cp.project_id
             LIMIT ?{limit_param}",
            clauses.join(" OR ")
        );
        let mut values = patterns.into_iter().map(Value::Text).collect::<Vec<_>>();
        values.push(Value::Integer(limit));
        let snapshot = self.read_snapshot().await?;
        let mut rows = snapshot
            .query(&sql, values)
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let mut projects = Vec::new();
        while let Some(row) = rows
            .next()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?
        {
            let project = CodeProjectRecord {
                project_id: row
                    .get(0)
                    .map_err(|error| global_db_operation_error(OPERATION, error))?,
                canonical_root: row
                    .get(1)
                    .map_err(|error| global_db_operation_error(OPERATION, error))?,
                display_root: row
                    .get(2)
                    .map_err(|error| global_db_operation_error(OPERATION, error))?,
                git_common_dir: row
                    .get(3)
                    .map_err(|error| global_db_operation_error(OPERATION, error))?,
                git_remote_url: row
                    .get(4)
                    .map_err(|error| global_db_operation_error(OPERATION, error))?,
                default_branch: row
                    .get(5)
                    .map_err(|error| global_db_operation_error(OPERATION, error))?,
                created_at: row
                    .get(6)
                    .map_err(|error| global_db_operation_error(OPERATION, error))?,
                last_seen_at: row
                    .get(7)
                    .map_err(|error| global_db_operation_error(OPERATION, error))?,
            };
            projects.push(project);
        }
        Ok(projects)
    }

    /// Resolves the sole store for a project-path alias without hiding
    /// ambiguity, query, or row-decoding failures.
    #[tracing::instrument(name = "global_db.registry.query.resolve", level = "trace", skip_all)]
    pub async fn try_resolve_project_store_record_by_alias(
        &self,
        alias_path: &Path,
    ) -> tracedecay_domain::errors::Result<Option<StoreInstanceRecord>> {
        async fn query(
            db: &RegisteredGlobalDb,
            alias: &str,
            canonical_root: Option<&str>,
        ) -> tracedecay_domain::errors::Result<Option<StoreInstanceRecord>> {
            const OPERATION: &str = "resolve project store by alias";

            let mut sql = String::from(
                "SELECT si.store_id, si.project_id, si.store_kind, si.storage_mode,
                        si.store_relpath, si.manifest_relpath, si.created_at,
                        si.last_verified_at, si.last_write_at
                 FROM project_aliases pa
                 JOIN code_projects cp ON cp.project_id = pa.project_id
                 JOIN store_instances si ON si.project_id = cp.project_id
                 WHERE pa.alias_path = ?1",
            );
            let mut values = vec![Value::Text(alias.to_string())];
            if let Some(canonical_root) = canonical_root {
                sql.push_str(
                    " AND cp.canonical_root = ?2
                      AND NOT EXISTS (
                          SELECT 1 FROM code_projects other
                          WHERE other.canonical_root = ?2
                            AND other.project_id != cp.project_id
                      )",
                );
                values.push(Value::Text(canonical_root.to_string()));
            }
            sql.push_str(" ORDER BY si.store_id");
            let snapshot = db
                .read_snapshot()
                .await
                .map_err(|error| global_db_operation_error(OPERATION, error))?;
            let mut rows = snapshot
                .query(&sql, values)
                .await
                .map_err(|error| global_db_operation_error(OPERATION, error))?;
            let Some(row) = rows
                .next()
                .await
                .map_err(|error| global_db_operation_error(OPERATION, error))?
            else {
                return Ok(None);
            };
            let store = StoreInstanceRecord {
                store_id: row
                    .get(0)
                    .map_err(|error| global_db_operation_error(OPERATION, error))?,
                project_id: row
                    .get(1)
                    .map_err(|error| global_db_operation_error(OPERATION, error))?,
                store_kind: row
                    .get(2)
                    .map_err(|error| global_db_operation_error(OPERATION, error))?,
                storage_mode: row
                    .get(3)
                    .map_err(|error| global_db_operation_error(OPERATION, error))?,
                store_relpath: row
                    .get(4)
                    .map_err(|error| global_db_operation_error(OPERATION, error))?,
                manifest_relpath: row
                    .get(5)
                    .map_err(|error| global_db_operation_error(OPERATION, error))?,
                created_at: row
                    .get(6)
                    .map_err(|error| global_db_operation_error(OPERATION, error))?,
                last_verified_at: row
                    .get(7)
                    .map_err(|error| global_db_operation_error(OPERATION, error))?,
                last_write_at: row
                    .get(8)
                    .map_err(|error| global_db_operation_error(OPERATION, error))?,
            };
            if rows
                .next()
                .await
                .map_err(|error| global_db_operation_error(OPERATION, error))?
                .is_some()
            {
                return Err(global_db_operation_message(
                    OPERATION,
                    "project identity resolves to multiple stores",
                ));
            }
            Ok(Some(store))
        }

        query(self, &project_path_alias_key(alias_path), None).await
    }

    /// Resolves the persisted store for a project by repository identity.
    ///
    /// Repository marker conflicts and registry failures propagate so callers
    /// fail closed instead of minting a second project shard.
    #[tracing::instrument(name = "global_db.registry.query.identity", level = "trace", skip_all)]
    pub async fn resolve_project_store_by_identity(
        &self,
        project_root: &Path,
        git_common_dir: Option<&Path>,
    ) -> tracedecay_domain::errors::Result<Option<ProjectStoreResolution>> {
        let identified: Pin<
            Box<dyn Future<Output = tracedecay_domain::errors::Result<Option<String>>> + Send + '_>,
        > = Box::pin(self.project_id_by_identity(project_root, git_common_dir));
        let Some(project_id) = identified.await? else {
            return Ok(None);
        };
        let context_read: Pin<
            Box<
                dyn Future<
                        Output = tracedecay_domain::errors::Result<Option<ProjectRegistryContext>>,
                    > + Send
                    + '_,
            >,
        > = Box::pin(self.project_registry_context_by_id(&project_id));
        let Some(context) = context_read.await? else {
            return Ok(None);
        };
        if context.stores.len() > 1 {
            return Err(global_db_operation_message(
                "resolve project store by identity",
                format!(
                    "project '{}' resolves to multiple stores",
                    context.project.project_id
                ),
            ));
        }
        let Some(store) = context.stores.into_iter().next() else {
            return Ok(None);
        };
        Ok(Some(ProjectStoreResolution {
            project: context.project,
            store: store.store,
            graph_scopes: store.graph_scopes,
            artifacts: store.artifacts,
        }))
    }

    pub async fn project_registry_context_by_alias(
        &self,
        alias_path: &Path,
    ) -> tracedecay_domain::errors::Result<Option<ProjectRegistryContext>> {
        let Some(project_id) = self
            .project_id_by_path_alias(alias_path, ProjectIdentityAliasKind::ProjectRoot)
            .await?
        else {
            return Ok(None);
        };
        self.project_registry_context_by_id(&project_id).await
    }

    /// Resolves one registered project context from an operator selector, a
    /// project id, a registered alias path, or a repository root whose
    /// identity marker or git common directory is registered. Path-shaped
    /// selectors skip the id lookup; id-shaped selectors skip filesystem
    /// identity probing. Shared by the daemon `registry_context` read and the
    /// offline `projects forget` maintenance path so both surfaces resolve
    /// the same selector to the same identity.
    #[tracing::instrument(name = "global_db.registry.query.selector", level = "trace", skip_all)]
    pub async fn project_registry_context_by_selector(
        &self,
        selector: &Path,
    ) -> tracedecay_domain::errors::Result<Option<ProjectRegistryContext>> {
        let selector_text = selector.to_string_lossy();
        let context = if Self::is_explicit_project_path_selector(&selector_text) {
            None
        } else {
            self.project_registry_context_by_id(&selector_text).await?
        };
        match context {
            Some(context) => Ok(Some(context)),
            None => match self.project_registry_context_by_alias(selector).await? {
                Some(context) => Ok(Some(context)),
                None if Self::is_explicit_project_path_selector(&selector_text) => {
                    let git_common_dir =
                        tracedecay_runtime_core::worktree::git_common_dir(selector);
                    self.project_registry_context_by_identity(selector, git_common_dir.as_deref())
                        .await
                }
                None => Ok(None),
            },
        }
    }

    pub async fn project_registry_context_by_identity(
        &self,
        project_root: &Path,
        git_common_dir: Option<&Path>,
    ) -> tracedecay_domain::errors::Result<Option<ProjectRegistryContext>> {
        let identified: Pin<
            Box<dyn Future<Output = tracedecay_domain::errors::Result<Option<String>>> + Send + '_>,
        > = Box::pin(self.project_id_by_identity(project_root, git_common_dir));
        let Some(project_id) = identified.await? else {
            return Ok(None);
        };
        let context: Pin<
            Box<
                dyn Future<
                        Output = tracedecay_domain::errors::Result<Option<ProjectRegistryContext>>,
                    > + Send
                    + '_,
            >,
        > = Box::pin(self.project_registry_context_by_id(&project_id));
        context.await
    }

    async fn project_id_by_identity(
        &self,
        project_root: &Path,
        git_common_dir: Option<&Path>,
    ) -> tracedecay_domain::errors::Result<Option<String>> {
        let project_ids = self
            .project_ids_by_identity(project_root, git_common_dir)
            .await?;
        match project_ids.as_slice() {
            [] => Ok(None),
            [project_id] => Ok(Some(project_id.clone())),
            _ => Err(tracedecay_domain::errors::TraceDecayError::project_route(
                "project_identity_conflict",
                false,
                format!(
                    "project '{}' resolves to conflicting project identities: {}",
                    project_root.display(),
                    project_ids.join(", ")
                ),
            )),
        }
    }

    #[tracing::instrument(
        name = "global_db.registry.query.identity_ids",
        level = "trace",
        skip_all
    )]
    pub(super) async fn project_ids_by_identity(
        &self,
        project_root: &Path,
        git_common_dir: Option<&Path>,
    ) -> tracedecay_domain::errors::Result<Vec<String>> {
        let mut project_ids = BTreeSet::new();
        // Every profile reads the same `.git/` marker; only the profile that
        // registered a store for its id may treat it as an identity.
        if let Some(marker) =
            tracedecay_runtime_core::storage::read_repository_identity_marker(project_root)?
            && self.has_store_instance(&marker.project_id).await?
        {
            project_ids.insert(marker.project_id);
        }
        if let Some(project_id) = self
            .project_id_by_path_alias(project_root, ProjectIdentityAliasKind::ProjectRoot)
            .await?
        {
            project_ids.insert(project_id);
        }
        if let Some(git_common_dir) = git_common_dir
            && let Some(project_id) = self
                .project_id_by_path_alias(git_common_dir, ProjectIdentityAliasKind::GitCommonDir)
                .await?
        {
            project_ids.insert(project_id);
        }
        if project_ids.is_empty()
            && let Some(project_id) = self.project_id_by_anchors(project_root).await?
        {
            project_ids.insert(project_id);
        }
        Ok(project_ids.into_iter().collect())
    }

    async fn project_id_by_anchors(
        &self,
        project_root: &Path,
    ) -> tracedecay_domain::errors::Result<Option<String>> {
        let Some(origin) = tracedecay_runtime_core::git::git_remote_url(project_root) else {
            return Ok(None);
        };
        let anchors = tracedecay_runtime_core::storage::repository_identity_anchors_off_executor(
            project_root,
            Some(&origin),
        )
        .await;
        let probe = AnchorProbe::new(&anchors, Some(&origin));
        let snapshot = self
            .read_snapshot()
            .await
            .map_err(|error| global_db_operation_error("resolve project history anchor", error))?;
        let mut named = std::collections::HashMap::new();
        for key in probe.keys() {
            if let Some(project_id) = alias_project_id(&snapshot, key).await? {
                named.insert(key.to_owned(), project_id);
            }
        }
        probe.adopted(&named, &snapshot).await
    }

    async fn has_history_anchor(
        &self,
        project_id: &str,
    ) -> tracedecay_domain::errors::Result<bool> {
        const OPERATION: &str = "resolve project history anchor";
        let snapshot = self
            .read_snapshot()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        has_history_anchor_in(&snapshot, project_id).await
    }

    async fn has_store_instance(
        &self,
        project_id: &str,
    ) -> tracedecay_domain::errors::Result<bool> {
        const OPERATION: &str = "resolve project store instance";
        let snapshot = self
            .read_snapshot()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let mut rows = snapshot
            .query(
                "SELECT 1 FROM store_instances WHERE project_id = ?1 LIMIT 1",
                params![project_id],
            )
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        Ok(rows
            .next()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?
            .is_some())
    }

    pub(super) async fn project_id_by_path_alias(
        &self,
        path: &Path,
        kind: ProjectIdentityAliasKind,
    ) -> tracedecay_domain::errors::Result<Option<String>> {
        let alias = format!("{}{}", kind.prefix(), project_path_alias_key(path));
        self.project_id_by_alias_key(&alias).await
    }

    #[tracing::instrument(name = "global_db.registry.query.alias", level = "trace", skip_all)]
    async fn project_id_by_alias_key(
        &self,
        alias: &str,
    ) -> tracedecay_domain::errors::Result<Option<String>> {
        const OPERATION: &str = "resolve project identity alias";
        let snapshot = self
            .read_snapshot()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let mut rows = snapshot
            .query(
                "SELECT project_id FROM project_aliases WHERE alias_path = ?1",
                params![alias],
            )
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let Some(row) = rows
            .next()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?
        else {
            return Ok(None);
        };
        row.get(0)
            .map(Some)
            .map_err(|error| global_db_operation_error(OPERATION, error))
    }

    /// Deletes registry authority rows, returning the committed row count.
    /// A failed transaction, delete, or commit is an error, never "0 deleted".
    #[tracing::instrument(name = "global_db.registry.persist.delete", level = "trace", skip_all)]
    pub async fn delete_code_projects(
        &self,
        project_ids: &[String],
    ) -> tracedecay_domain::errors::Result<usize> {
        const OPERATION: &str = "delete registered code projects";
        const CHUNK: usize = 256;
        if project_ids.is_empty() {
            return Ok(0);
        }
        let transaction = self.begin_write_transaction().await?;
        let mut total = 0_usize;
        for chunk in project_ids.chunks(CHUNK) {
            let sql = format!(
                "DELETE FROM code_projects WHERE project_id IN ({})",
                vec!["?"; chunk.len()].join(",")
            );
            let values = chunk.iter().cloned().map(Value::Text).collect::<Vec<_>>();
            let deleted = transaction
                .execute(&sql, values)
                .await
                .map_err(|error| global_db_operation_error(OPERATION, error))?;
            total = total.saturating_add(deleted as usize);
        }
        transaction
            .commit()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        Ok(total)
    }

    /// Deletes one savings-ledger row, returning how many rows went away
    /// (0 when the path was never registered, a truthful absence).
    #[tracing::instrument(
        name = "global_db.registry.persist.delete_ledger",
        level = "trace",
        skip_all
    )]
    pub async fn delete_project(
        &self,
        project_path: &Path,
    ) -> tracedecay_domain::errors::Result<usize> {
        const OPERATION: &str = "delete registered project ledger row";
        let transaction = self.begin_write_transaction().await?;
        let deleted = transaction
            .execute(
                "DELETE FROM projects WHERE path = ?1",
                params![project_path_alias_key(project_path)],
            )
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        transaction
            .commit()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        Ok(deleted as usize)
    }

    /// Deletes savings-ledger rows by path, returning the committed row count.
    #[tracing::instrument(
        name = "global_db.registry.persist.delete_paths",
        level = "trace",
        skip_all
    )]
    pub async fn delete_project_paths<P: AsRef<Path>>(
        &self,
        project_paths: &[P],
    ) -> tracedecay_domain::errors::Result<usize> {
        const OPERATION: &str = "delete registered project ledger rows";
        const CHUNK: usize = 256;
        if project_paths.is_empty() {
            return Ok(0);
        }
        let transaction = self.begin_write_transaction().await?;
        let mut total = 0_usize;
        for chunk in project_paths.chunks(CHUNK) {
            let sql = format!(
                "DELETE FROM projects WHERE path IN ({})",
                vec!["?"; chunk.len()].join(",")
            );
            let values = chunk
                .iter()
                .map(|path| Value::Text(project_path_alias_key(path.as_ref())))
                .collect::<Vec<_>>();
            let deleted = transaction
                .execute(&sql, values)
                .await
                .map_err(|error| global_db_operation_error(OPERATION, error))?;
            total = total.saturating_add(deleted as usize);
        }
        transaction
            .commit()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        Ok(total)
    }

    /// Lists registered code-project roots from one frozen runtime snapshot.
    pub async fn try_list_code_project_paths(
        &self,
        limit: usize,
    ) -> tracedecay_domain::errors::Result<Vec<PathBuf>> {
        list_registered_code_project_paths(self, limit).await
    }

    /// Returns project ledger paths with native path bytes preserved.
    pub async fn try_list_project_paths(&self) -> tracedecay_domain::errors::Result<Vec<PathBuf>> {
        list_registered_lossless_paths(
            self,
            "SELECT path FROM projects ORDER BY path",
            "list lossless project ledger paths",
        )
        .await
    }

    /// Returns registry alias paths with native path bytes preserved.
    pub async fn try_list_project_alias_paths(
        &self,
    ) -> tracedecay_domain::errors::Result<Vec<PathBuf>> {
        list_registered_lossless_paths(
            self,
            "SELECT alias_path FROM project_aliases ORDER BY alias_path",
            "list lossless project aliases",
        )
        .await
    }

    /// Classifies registry rows whose referenced path no longer exists.
    ///
    /// Dead references accumulate forever: every deleted worktree, renamed
    /// checkout, and throwaway clone leaves ledger, alias, and authority rows
    /// behind that nothing ever removes. This reports them without changing
    /// anything, so the result can be reviewed before [`apply_registry_reap`]
    /// removes the rows.
    ///
    /// A missing path is *not* evidence that data is disposable. An authority
    /// whose store directory still exists on disk is always retained with a
    /// reason: that store may hold facts, sessions, or branch graphs that
    /// exist nowhere else, and reclaiming it is a separate, verified
    /// operation. Nothing in planning or applying a reap deletes a file.
    ///
    /// [`apply_registry_reap`]: Self::apply_registry_reap
    #[tracing::instrument(name = "global_db.registry.query.reap_plan", level = "trace", skip_all)]
    pub async fn plan_registry_reap(&self) -> tracedecay_domain::errors::Result<RegistryReapPlan> {
        const OPERATION: &str = "plan registry reap";
        let snapshot = self
            .read_snapshot()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        self.classify_registry_reap(&snapshot).await
    }

    async fn classify_registry_reap(
        &self,
        snapshot: &impl QueryExecutor,
    ) -> tracedecay_domain::errors::Result<RegistryReapPlan> {
        const OPERATION: &str = "classify registry reap";
        let profile_root = self
            .db_path()
            .parent()
            .ok_or_else(|| {
                global_db_operation_message(OPERATION, "global database has no profile directory")
            })?
            .to_path_buf();
        let mut plan = RegistryReapPlan::default();

        let mut rows = snapshot
            .query("SELECT path FROM projects ORDER BY path", ())
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        while let Some(row) = rows
            .next()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?
        {
            let path: String = row
                .get(0)
                .map_err(|error| global_db_operation_error(OPERATION, error))?;
            if Path::new(&path).is_absolute() && !Path::new(&path).exists() {
                plan.reapable.push(RegistryReapEntry {
                    kind: ReapEntryKind::SavingsLedgerPath,
                    key: path.clone(),
                    missing_path: path,
                    project_id: None,
                });
            }
        }

        let mut live_roots_by_project: BTreeMap<String, usize> = BTreeMap::new();
        let mut native_path_projects = BTreeSet::new();
        let mut dead_aliases = Vec::new();
        let mut rows = snapshot
            .query(
                "SELECT alias_path, project_id FROM project_aliases ORDER BY alias_path",
                (),
            )
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        while let Some(row) = rows
            .next()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?
        {
            let alias: String = row
                .get(0)
                .map_err(|error| global_db_operation_error(OPERATION, error))?;
            let project_id: String = row
                .get(1)
                .map_err(|error| global_db_operation_error(OPERATION, error))?;
            // Anchors remain lookup data while the project exists, but are
            // not evidence that any checkout still exists.
            let missing_path = match self::alias_key_path(&alias) {
                Some(path) if !path.exists() => path.to_string_lossy().into_owned(),
                Some(_) => {
                    *live_roots_by_project.entry(project_id).or_default() += 1;
                    continue;
                }
                None => {
                    let key = alias
                        .strip_prefix(GIT_COMMON_DIR_ALIAS_PREFIX)
                        .unwrap_or(&alias);
                    if key.starts_with(NATIVE_PROJECT_PATH_ALIAS_PREFIX) {
                        native_path_projects.insert(project_id);
                    }
                    continue;
                }
            };
            dead_aliases.push(RegistryReapEntry {
                kind: ReapEntryKind::ProjectAlias,
                key: alias,
                missing_path,
                project_id: Some(project_id),
            });
        }
        plan.reapable.extend(dead_aliases);

        let mut rows = snapshot
            .query(
                "SELECT project_id, canonical_root, git_common_dir
                 FROM code_projects ORDER BY project_id",
                (),
            )
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        while let Some(row) = rows
            .next()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?
        {
            let project_id: String = row
                .get(0)
                .map_err(|error| global_db_operation_error(OPERATION, error))?;
            let canonical_root: String = row
                .get(1)
                .map_err(|error| global_db_operation_error(OPERATION, error))?;
            let git_common_dir: Option<String> = row
                .get(2)
                .map_err(|error| global_db_operation_error(OPERATION, error))?;
            if Path::new(&canonical_root).exists()
                || git_common_dir
                    .as_deref()
                    .is_some_and(|dir| Path::new(dir).exists())
                || live_roots_by_project.contains_key(&project_id)
            {
                continue;
            }
            let entry = RegistryReapEntry {
                kind: ReapEntryKind::CodeProject,
                key: project_id.clone(),
                missing_path: canonical_root,
                project_id: Some(project_id.clone()),
            };
            let store_root = tracedecay_runtime_core::storage::profile_sharded_data_root(
                &profile_root,
                &project_id,
            );
            if native_path_projects.contains(&project_id) {
                // The reap receipt carries a display string, so it cannot
                // safely recheck a native path that does not round-trip as UTF-8.
                plan.retained.push(RetainedRegistryEntry {
                    entry,
                    reason: "native path aliases require lossless reap evidence".to_owned(),
                });
            } else if store_root.exists() {
                plan.retained.push(RetainedRegistryEntry {
                    entry,
                    reason: format!(
                        "store directory '{}' still holds data; reclaiming it is a separate \
                         verified operation",
                        store_root.display()
                    ),
                });
            } else {
                plan.reapable.push(entry);
            }
        }

        Ok(plan)
    }

    /// Removes the rows in `plan.reapable`, and only those rows.
    ///
    /// Candidates are reclassified under the write transaction: new live aliases,
    /// stores, or changed row identities invalidate stale entries. Each path is
    /// checked again before deletion, and each matching row is counted once.
    /// No filesystem path is deleted, moved, or opened for writing.
    #[tracing::instrument(name = "global_db.registry.persist.reap", level = "trace", skip_all)]
    pub async fn apply_registry_reap(
        &self,
        plan: &RegistryReapPlan,
    ) -> tracedecay_domain::errors::Result<usize> {
        const OPERATION: &str = "apply registry reap";
        let transaction = self
            .begin_write_transaction()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        let mut eligible: HashSet<_> = self
            .classify_registry_reap(&transaction)
            .await?
            .reapable
            .into_iter()
            .collect();
        let mut removed = 0;
        for entry in &plan.reapable {
            if !eligible.remove(entry) || Path::new(&entry.missing_path).exists() {
                continue;
            }
            let statement = match entry.kind {
                ReapEntryKind::SavingsLedgerPath => "DELETE FROM projects WHERE path = ?1",
                ReapEntryKind::ProjectAlias => "DELETE FROM project_aliases WHERE alias_path = ?1",
                ReapEntryKind::CodeProject => "DELETE FROM code_projects WHERE project_id = ?1",
            };
            let changed_rows = transaction
                .execute(statement, params![entry.key.as_str()])
                .await
                .map_err(|error| global_db_operation_error(OPERATION, error))?;
            removed += usize::from(changed_rows != 0);
        }
        transaction
            .commit()
            .await
            .map_err(|error| global_db_operation_error(OPERATION, error))?;
        Ok(removed)
    }
}

/// Resolves enrolled checkout roots for a registered project and self-heals
/// the sanctioned `.git/` identity marker when the mount root is a git repo.
pub async fn registered_enrollment_roots(
    registry: &RegisteredGlobalDb,
    project_root: &Path,
    store_layout: &tracedecay_runtime_core::storage::StoreLayout,
    project_id: &tracedecay_domain::ProjectId,
) -> tracedecay_domain::errors::Result<Vec<PathBuf>> {
    let mut candidates = vec![
        project_root.to_path_buf(),
        store_layout.project_root.clone(),
    ];
    if let Some(context) = registry
        .project_registry_context_by_id(project_id.as_str())
        .await?
    {
        candidates.extend(super::registry_context_candidate_roots(&context));
    }

    let enrollment_root = tracedecay_runtime_core::worktree::repository_identity_root(project_root)
        .unwrap_or_else(|| project_root.to_path_buf());
    let canonical_enrollment_root = enrollment_root.canonicalize();
    if let Ok(canonical) = &canonical_enrollment_root {
        let marker = tracedecay_runtime_core::storage::read_repository_identity_marker(canonical)?;
        match tracedecay_runtime_core::storage::profile_root_of_sharded_data_root(
            &store_layout.data_root,
            project_id.as_str(),
        ) {
            Some(profile_root) => {
                tracedecay_runtime_core::storage::claim_repository_identity_marker(
                    canonical,
                    project_id.as_str(),
                    profile_root,
                )?;
            }
            None if marker.is_none() => {
                tracedecay_runtime_core::storage::write_repository_identity_marker(
                    canonical,
                    project_id.as_str(),
                )?;
            }
            None => {}
        }
    }
    let mut roots =
        tracedecay_runtime_core::storage::enrolled_project_roots(candidates, project_id)?;
    match canonical_enrollment_root {
        Ok(canonical) => {
            if roots.is_empty() {
                roots.push(canonical);
            }
        }
        Err(error) if roots.is_empty() => {
            return Err(tracedecay_domain::errors::TraceDecayError::Config {
                message: format!(
                    "could not canonicalize project enrollment root '{}': {error}",
                    enrollment_root.display()
                ),
            });
        }
        Err(_) => {}
    }
    Ok(roots)
}

#[cfg(test)]
mod root_remap_tests {
    use crate::tests::harness::RegisteredGlobalDbHarness;

    #[tokio::test]
    async fn replacement_file_at_former_root_allows_registry_remap() {
        let harness = RegisteredGlobalDbHarness::open("registry-replacement-file-remap").await;
        let db = &harness.registered;
        let storage_root = db.db_path().parent().expect("registered storage root");
        let original_root = storage_root.join("original-checkout");
        let moved_root = storage_root.join("moved-checkout");
        let project_id = "replacement-file-project";
        std::fs::create_dir_all(&original_root).expect("create original checkout");
        let original = db
            .upsert_code_project(project_id, &original_root, None, None, Some("main"))
            .await
            .expect("register original checkout");

        std::fs::rename(&original_root, &moved_root).expect("move registered checkout");
        let replacement_contents = b"unrelated replacement file";
        std::fs::write(&original_root, replacement_contents)
            .expect("replace former root with file");

        let remapped = db
            .upsert_code_project(project_id, &moved_root, None, None, Some("main"))
            .await
            .expect("remap past replacement file");
        let canonical_moved_root = moved_root.canonicalize().expect("canonical moved root");
        assert_eq!(remapped.project_id, original.project_id);
        assert_eq!(
            remapped.canonical_root,
            canonical_moved_root.to_string_lossy().into_owned()
        );
        assert_eq!(remapped.created_at, original.created_at);
        assert_eq!(
            db.get_code_project(project_id)
                .await
                .expect("read remapped authority"),
            Some(remapped)
        );
        for alias in [&original_root, &moved_root] {
            let context = db
                .project_registry_context_by_alias(alias)
                .await
                .expect("resolve checkout alias")
                .expect("checkout alias remains registered");
            assert_eq!(context.project.project_id, project_id);
        }
        assert_eq!(
            std::fs::read(&original_root).expect("read replacement file"),
            replacement_contents
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn uninspectable_former_root_refuses_registry_remap_without_writes() {
        let harness = RegisteredGlobalDbHarness::open("registry-uninspectable-root-remap").await;
        let db = &harness.registered;
        let storage_root = db.db_path().parent().expect("registered storage root");
        let original_root = storage_root.join("original-checkout");
        let moved_root = storage_root.join("moved-checkout");
        let project_id = "uninspectable-root-project";
        std::fs::create_dir_all(&original_root).expect("create original checkout");
        let original = db
            .upsert_code_project(project_id, &original_root, None, None, Some("main"))
            .await
            .expect("register original checkout");

        std::fs::rename(&original_root, &moved_root).expect("move registered checkout");
        // A self-referential symlink fails metadata inspection even when the
        // test runs as root, unlike a directory with its read permissions removed.
        std::os::unix::fs::symlink(&original_root, &original_root)
            .expect("make former root uninspectable");
        let inspection_error = std::fs::metadata(&original_root)
            .expect_err("self-referential symlink must fail inspection");
        assert_ne!(inspection_error.kind(), std::io::ErrorKind::NotFound);

        let error = db
            .upsert_code_project(project_id, &moved_root, None, None, Some("replacement"))
            .await
            .expect_err("inspection failure must refuse remapping");
        let tracedecay_domain::errors::TraceDecayError::Config { message } = error else {
            panic!("expected a configuration refusal, got {error:?}");
        };
        assert!(message.contains("cannot inspect registered root"));
        assert!(message.contains(&original.canonical_root));
        assert!(message.contains(project_id));
        assert_eq!(
            db.get_code_project(project_id)
                .await
                .expect("read unchanged authority"),
            Some(original)
        );
        assert!(
            db.project_registry_context_by_alias(&moved_root)
                .await
                .expect("check moved-root alias")
                .is_none(),
            "refused remapping must not publish the destination alias"
        );
    }
}
