//! Type-erased read bridge to a project graph already mounted by the daemon.
//!
//! These definitions used to live in `crate::mcp::server`, which made the
//! dashboard depend on the MCP layer for a seam it only ever consumed as an
//! injected `Option<…>` field on [`crate::DashboardState`]. The dependency is
//! inverted here: this crate owns the contract, and the root crate (MCP server
//! construction, daemon dashboard admission) supplies the implementation when
//! it builds dashboard state. Project selectors must not reconstruct graph
//! ownership from registry paths.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use tracedecay_automation_runtime::automation::host_io::HostIo;
use tracedecay_configuration::{RetentionConfig, UserSettingsDaemonClient};
use tracedecay_runtime_core::config::ProfileRoot;
use tracedecay_runtime_core::db::Database;
use tracedecay_runtime_core::storage::StoreLayout;

/// Immutable project values captured by the composition root for dashboard
/// state construction.
#[derive(Clone)]
pub struct DashboardProjectContext {
    /// The profile that owns the dashboard's daemon: its data directory,
    /// home, and global database.
    pub profile: ProfileRoot,
    pub store_layout: StoreLayout,
    pub dashboard_db_path: PathBuf,
    pub dashboard_database: Arc<Database>,
    pub retention_config: RetentionConfig,
    pub host_io: HostIo,
    pub user_settings_client: Arc<dyn UserSettingsDaemonClient>,
}

pub struct RetainedProjectGraph {
    pub context: Arc<DashboardProjectContext>,
    pub admission: Option<Arc<dyn crate::graph::CodeGraphReadAdmissionPort>>,
    pub projection: Option<Arc<dyn crate::graph::CodeGraphProjectionReadPort>>,
    pub route_live: Option<Arc<AtomicBool>>,
}

pub(crate) fn retained_route_is_live(live: Option<&Arc<AtomicBool>>) -> bool {
    live.is_none_or(|live| live.load(Ordering::Acquire))
}

pub type RetainedProjectGraphFuture = std::pin::Pin<
    Box<
        dyn std::future::Future<
                Output = tracedecay_domain::errors::Result<Option<RetainedProjectGraph>>,
            > + Send
            + 'static,
    >,
>;

#[derive(Clone)]
pub struct RetainedProjectGraphRequest {
    pub owner: Option<tracedecay_global_db::ProjectRegistryContext>,
    pub registered_root: PathBuf,
    pub requested_worktree_root: PathBuf,
    pub requested_git_common_dir: Option<PathBuf>,
    pub requested_branch: Option<String>,
    /// None: unconstrained root lookup; Some(None): exact root scope;
    /// Some(Some(prefix)): exact scoped owner lookup after retirement.
    pub requested_scope_prefix: Option<Option<String>>,
}

impl RetainedProjectGraphRequest {
    pub fn for_registered_project(
        owner: tracedecay_global_db::ProjectRegistryContext,
        requested_worktree_root: PathBuf,
    ) -> Self {
        Self {
            registered_root: PathBuf::from(&owner.project.canonical_root),
            requested_git_common_dir: tracedecay_runtime_core::worktree::git_common_dir(
                &requested_worktree_root,
            ),
            requested_branch: tracedecay_runtime_core::branch::current_branch(
                &requested_worktree_root,
            ),
            requested_worktree_root,
            requested_scope_prefix: None,
            owner: Some(owner),
        }
    }

    pub fn for_mounted_root(root: PathBuf) -> Self {
        Self {
            requested_git_common_dir: tracedecay_runtime_core::worktree::git_common_dir(&root),
            requested_branch: tracedecay_runtime_core::branch::current_branch(&root),
            registered_root: root.clone(),
            requested_worktree_root: root,
            requested_scope_prefix: None,
            owner: None,
        }
    }

    /// Resolve a replacement for one already-bound scope, not an arbitrary
    /// server mounted on the same worktree root.
    pub fn for_mounted_scope(root: PathBuf, scope_prefix: Option<String>) -> Self {
        Self {
            requested_scope_prefix: Some(scope_prefix),
            ..Self::for_mounted_root(root)
        }
    }

    /// An unconstrained dashboard lookup may select any uniquely mounted
    /// owner; a retired connection must only rebind to its exact scope.
    pub fn accepts_scope(&self, scope_prefix: Option<&str>) -> bool {
        self.requested_scope_prefix
            .as_ref()
            .is_none_or(|expected| expected.as_deref() == scope_prefix)
    }
}

/// Implemented by the root crate (`crate::mcp::server`, `crate::daemon`) and
/// handed to dashboard state at construction.
pub type RetainedProjectGraphResolver =
    Arc<dyn Fn(RetainedProjectGraphRequest) -> RetainedProjectGraphFuture + Send + Sync + 'static>;
