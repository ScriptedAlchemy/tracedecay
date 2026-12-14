//! Query-facing MCP scope resolution through the application boundary types.
//!
//! Authority: `docs/superpowers/plans/v2/01-domain-request-context.md` (this
//! slice converges the query-facing MCP tool-handler surface) and
//! `docs/superpowers/plans/2026-07-28-v2-delivery-root-crate-breakup.md`
//! (global constraints: every partial/unavailable/ambiguous state stays
//! explicit and fails closed).
//!
//! Query-facing tool entry points resolve their project scope ONCE, through
//! the already-authorized registry context, into the transport-neutral
//! `tracedecay_contracts::ResolvedScope`. The session-memory boundary first
//! authorizes and canonicalizes the registered or linked-worktree root; the
//! composition root then invokes the code-index daemon's identity authority
//! for the exact repository/worktree IDs before any retained route lookup.
//! Every failure state stays explicit: a CWD-relative root, a non-canonical
//! registry identity, an unauthorized sibling root, or an inconsistent scope
//! digest fails closed, the MCP surface never substitutes another project.

use std::fmt;
use std::path::{Path, PathBuf};

use crate::project_route::{ProjectRouteFailure, ProjectRouteFailureKind};
use tracedecay_contracts::ResolvedScope;
use tracedecay_global_db::ProjectRegistryContext;
use tracedecay_runtime_core::cancellation::MonotonicDeadline;
use tracedecay_session_memory::context::{ApplicationScopeError, RegisteredScopeResolver};

/// The explicit failure states when a query-facing MCP entry point resolves
/// its exact application scope. Every variant fails closed: no path, CWD, or
/// sibling-root fallback exists at this boundary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum QueryScopeError {
    /// The requested root is not absolute; resolving it against the process
    /// CWD would be the CWD fallback the plan forbids.
    RelativeRoot {
        /// The offending requested root.
        requested_root: String,
    },
    /// The registry's project id is not a canonical domain identifier; the
    /// surface never normalizes it into one.
    NonCanonicalProjectId {
        /// The offending registry identity.
        project_id: String,
    },
    /// The requested root lives outside the registered canonical root and
    /// belongs to a different repository (a linked worktree of the same
    /// repository remains authorized; an unrelated sibling root is not).
    UnauthorizedSiblingRoot {
        /// The registered canonical root.
        registered_root: String,
        /// The offending requested root.
        requested_root: String,
    },
    /// The boundary crossing itself (identity derivation or the application
    /// contract) rejected the resolution.
    Resolution(String),
    /// The resolved scope failed its own validation; a stale or tampered
    /// digest must never cross the boundary.
    InconsistentScope(String),
}

impl QueryScopeError {
    /// Maps the failure onto the project-route taxonomy so callers report the
    /// same explicit route failures the transport already distinguishes.
    pub fn into_route_failure(self) -> ProjectRouteFailure {
        let kind = match self {
            Self::RelativeRoot { .. }
            | Self::NonCanonicalProjectId { .. }
            | Self::UnauthorizedSiblingRoot { .. } => ProjectRouteFailureKind::NotAuthorized,
            Self::Resolution(_) | Self::InconsistentScope(_) => {
                ProjectRouteFailureKind::Unavailable
            }
        };
        ProjectRouteFailure {
            kind,
            detail: self.to_string(),
        }
    }
}

impl fmt::Display for QueryScopeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::RelativeRoot { requested_root } => write!(
                formatter,
                "requested root '{requested_root}' is not absolute; query scope resolution fails closed without a CWD fallback"
            ),
            Self::NonCanonicalProjectId { project_id } => write!(
                formatter,
                "registry project id '{project_id}' is not canonical; query scope resolution fails closed without normalization"
            ),
            Self::UnauthorizedSiblingRoot {
                registered_root,
                requested_root,
            } => write!(
                formatter,
                "requested root '{requested_root}' resolves outside registered root '{registered_root}' and names a different repository; refusing to serve a sibling root implicitly"
            ),
            Self::Resolution(message) => {
                write!(formatter, "application scope resolution failed: {message}")
            }
            Self::InconsistentScope(message) => write!(
                formatter,
                "resolved scope failed validation and must not cross the boundary: {message}"
            ),
        }
    }
}

impl std::error::Error for QueryScopeError {}

impl From<ApplicationScopeError> for QueryScopeError {
    fn from(error: ApplicationScopeError) -> Self {
        match error {
            ApplicationScopeError::RelativeRoot { requested_root } => {
                Self::RelativeRoot { requested_root }
            }
            ApplicationScopeError::UnauthorizedSiblingRoot {
                registered_root,
                requested_root,
            } => Self::UnauthorizedSiblingRoot {
                registered_root,
                requested_root,
            },
            ApplicationScopeError::InconsistentScope(message) => Self::InconsistentScope(message),
            other => Self::Resolution(other.to_string()),
        }
    }
}

/// Resolves the exact application scope for one already-authorized registry
/// context and requested root.
///
/// `owner` is the registry authority's context for the selected project;
/// `requested_root` is the worktree root the call will actually serve (the
/// registered root, a path inside it, or a linked worktree of the same
/// repository). The lower boundary authorizes and canonicalizes the root
/// without minting a second repository/worktree namespace. This composition
/// root then delegates identity to the daemon code-index authority and
/// revalidates the resulting digest. Resolution fails closed rather than
/// falling back to the CWD, another registered project, or a sibling
/// repository.
pub fn resolve_query_scope(
    owner: &ProjectRegistryContext,
    requested_root: &Path,
) -> Result<(PathBuf, ResolvedScope), QueryScopeError> {
    let project_id = query_project_id(owner)?;
    let scope_root = RegisteredScopeResolver::canonical_scope_root(
        Path::new(&owner.project.canonical_root),
        requested_root,
        &project_id,
    )?;
    validated_query_scope(scope_root, &project_id)
}

/// Resolve a selected route off the async executor. The authorization walk
/// can share another caller's discovery, including a non-repository answer
/// that is never cached. Marker reads and identity derivation share its budget.
pub async fn resolve_query_scope_bounded(
    owner: &ProjectRegistryContext,
    requested_root: &Path,
    deadline: MonotonicDeadline,
) -> Result<(PathBuf, ResolvedScope), QueryScopeError> {
    let project_id = query_project_id(owner)?;
    let registered = PathBuf::from(&owner.project.canonical_root);
    let requested = requested_root.to_owned();
    tracedecay_runtime_core::git_discovery::bounded_repository_probe(
        requested_root,
        deadline,
        move || {
            let scope_root = RegisteredScopeResolver::canonical_scope_root_blocking(
                &registered,
                &requested,
                &project_id,
            )?;
            validated_query_scope(scope_root, &project_id)
        },
    )
    .await
    .map_err(|reason| QueryScopeError::Resolution(format!("repository discovery {reason}")))?
}

fn query_project_id(
    owner: &ProjectRegistryContext,
) -> Result<tracedecay_domain::ProjectId, QueryScopeError> {
    tracedecay_domain::ProjectId::new(owner.project.project_id.clone()).map_err(|_| {
        QueryScopeError::NonCanonicalProjectId {
            project_id: owner.project.project_id.clone(),
        }
    })
}

fn validated_query_scope(
    scope_root: PathBuf,
    project_id: &tracedecay_domain::ProjectId,
) -> Result<(PathBuf, ResolvedScope), QueryScopeError> {
    let resolved =
        tracedecay_code_index_runtime::resolved_scope_for_project(&scope_root, project_id)
            .map_err(|error| QueryScopeError::Resolution(error.to_string()))?;
    resolved
        .validate()
        .map_err(|error| QueryScopeError::InconsistentScope(error.to_string()))?;
    Ok((scope_root, resolved))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::path::Path;
    use std::process::Command;

    use tempfile::TempDir;
    use tracedecay_runtime_core::path_safety::{canonical_existing_identity, plain_git_args};

    use super::{QueryScopeError, resolve_query_scope as resolve_query_scope_with_root};
    use tracedecay_global_db::{CodeProjectRecord, ProjectRegistryContext};

    fn resolve_query_scope(
        owner: &ProjectRegistryContext,
        requested_root: &Path,
    ) -> Result<tracedecay_contracts::ResolvedScope, QueryScopeError> {
        resolve_query_scope_with_root(owner, requested_root).map(|(_, scope)| scope)
    }

    fn git(root: &Path, args: &[&str]) {
        let output = Command::new("git")
            .current_dir(root)
            .args(plain_git_args(args))
            .output()
            .expect("git runs");
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn init_repo(root: &Path) {
        git(root, &["init", "-q", "-b", "main"]);
        git(root, &["config", "user.email", "t@t.com"]);
        git(root, &["config", "user.name", "T"]);
        std::fs::write(root.join("lib.rs"), "pub fn a() {}\n").expect("write");
        git(root, &["add", "."]);
        git(root, &["commit", "-q", "-m", "initial"]);
    }

    fn write_identity_marker(root: &Path, project_id: &str) {
        let written =
            tracedecay_runtime_core::storage::write_repository_identity_marker(root, project_id)
                .expect("write repository identity marker");
        assert!(
            written,
            "repository identity marker must land in the git common dir of '{}'",
            root.display()
        );
    }

    fn owner_for(canonical_root: &Path, project_id: &str) -> ProjectRegistryContext {
        ProjectRegistryContext {
            project: CodeProjectRecord {
                project_id: project_id.to_string(),
                canonical_root: canonical_root.to_string_lossy().into_owned(),
                display_root: canonical_root.to_string_lossy().into_owned(),
                git_common_dir: None,
                git_remote_url: None,
                default_branch: Some("main".to_string()),
                created_at: 1,
                last_seen_at: 2,
            },
            aliases: Vec::new(),
            stores: Vec::new(),
        }
    }

    #[tokio::test]
    async fn selected_scope_joins_a_concurrent_non_repository_walk() {
        use tracedecay_runtime_core::git_repository as git;
        let temp = TempDir::new().unwrap();
        let root = canonical_existing_identity(temp.path()).unwrap();
        let owner = owner_for(
            &root,
            &tracedecay_runtime_core::storage::default_profile_project_id(&root),
        );
        let expected = resolve_query_scope_with_root(&owner, &root).unwrap();
        let mut block = git::block_repository_discovery_for_test(&root);
        git::hold_repository_discovery_clock_for_test(&root);
        let walk = std::thread::spawn({
            let root = root.clone();
            move || git::repository_topology(&root)
        });
        block.wait_entered().await;
        let resolution = tokio::spawn({
            let root = root.clone();
            async move {
                super::resolve_query_scope_bounded(
                    &owner,
                    &root,
                    super::MonotonicDeadline::at(
                        std::time::Instant::now() + std::time::Duration::from_secs(2),
                    ),
                )
                .await
            }
        });
        git::wait_for_topology_callers_for_test(&root, 1, || u64::from(resolution.is_finished()))
            .await;
        let joined = git::repository_topology_wait_count_for_test(&root);
        block.release();
        let topology = walk.join().unwrap();
        let result = resolution.await.unwrap();
        git::reset_repository_discovery_for_test(&root);
        assert!(matches!(
            topology,
            Err(git::GitRepositoryError::NotARepository { .. })
        ));
        assert_eq!(joined, 1);
        assert_eq!(result.unwrap(), expected);
    }

    #[tokio::test]
    async fn selected_scope_defers_when_the_walk_outlives_its_budget() {
        use tracedecay_runtime_core::git_repository as git;
        let temp = TempDir::new().unwrap();
        let root = canonical_existing_identity(temp.path()).unwrap();
        let owner = owner_for(
            &root,
            &tracedecay_runtime_core::storage::default_profile_project_id(&root),
        );
        let block = git::block_repository_discovery_for_test(&root);
        // The parked-walk hook expires the discovery budget deterministically.
        let deadline = super::MonotonicDeadline::at(
            std::time::Instant::now() + std::time::Duration::from_secs(30),
        );
        let result = super::resolve_query_scope_bounded(&owner, &root, deadline).await;
        block.release();
        git::reset_repository_discovery_for_test(&root);
        let failure = result.unwrap_err().into_route_failure();
        assert_eq!(
            failure.kind,
            crate::project_route::ProjectRouteFailureKind::Unavailable
        );
        assert!(failure.detail.contains("deadline exceeded"));
    }

    #[test]
    fn subdirectory_request_converges_to_registered_canonical_root() {
        let temp = TempDir::new().unwrap();
        let root = canonical_existing_identity(temp.path()).unwrap();
        init_repo(&root);
        write_identity_marker(&root, "project.mcp-scope-test");
        let subdir = root.join("src/deep");
        std::fs::create_dir_all(&subdir).unwrap();
        let owner = owner_for(&root, "project.mcp-scope-test");

        let (resolved_root, from_subdir) = resolve_query_scope_with_root(&owner, &subdir).unwrap();
        assert_eq!(resolved_root, root);
        let from_root = resolve_query_scope(&owner, &root).unwrap();

        assert_eq!(
            from_subdir, from_root,
            "a path inside the registered root must resolve the canonical root's scope"
        );
    }

    #[tokio::test]
    async fn enrolled_monorepo_package_retains_its_path_local_scope() {
        let temp = TempDir::new().unwrap();
        let repository = temp.path().canonicalize().unwrap();
        init_repo(&repository);
        write_identity_marker(&repository, "project.enclosing-repository");
        let package = repository.join("packages/app");
        let subdirectory = package.join("src/deep");
        std::fs::create_dir_all(&subdirectory).unwrap();
        let project_id = tracedecay_runtime_core::storage::default_profile_project_id(&package);
        assert_ne!(project_id, "project.enclosing-repository");
        let profile = TempDir::new().unwrap();
        let (registry, _registry_owner) =
            tracedecay_global_db::tests::harness::open_registered_test_database_fixture(
                &profile.path().join("profile.db"),
                tracedecay_runtime_core::db::TestDatabaseRuntimeScope::ProfileSessions,
            )
            .await
            .unwrap();
        registry
            .upsert_code_project(&project_id, &package, None, None, Some("main"))
            .await
            .unwrap();
        let owner = registry
            .project_registry_context_by_id(&project_id)
            .await
            .unwrap()
            .unwrap();
        let (root, scope) = resolve_query_scope_with_root(&owner, &subdirectory).unwrap();
        assert_eq!(root, canonical_existing_identity(&package).unwrap());
        assert_eq!(scope.project_id.as_str(), project_id);
        assert_eq!(scope, resolve_query_scope(&owner, &package).unwrap());
        assert_ne!(
            scope,
            resolve_query_scope(
                &owner_for(&repository, "project.enclosing-repository"),
                &repository
            )
            .unwrap()
        );
    }

    #[test]
    fn relative_requested_root_fails_closed_without_cwd_fallback() {
        let temp = TempDir::new().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let owner = owner_for(&root, "project.mcp-scope-test");

        let error = resolve_query_scope(&owner, Path::new("relative/root")).unwrap_err();

        assert!(
            matches!(error, QueryScopeError::RelativeRoot { .. }),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn noncanonical_project_id_fails_closed_without_normalization() {
        let temp = TempDir::new().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let owner = owner_for(&root, " project.mcp-scope-test");

        let error = resolve_query_scope(&owner, &root).unwrap_err();

        assert!(
            matches!(error, QueryScopeError::NonCanonicalProjectId { .. }),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn sibling_root_of_another_repository_fails_closed() {
        let temp = TempDir::new().unwrap();
        let registered = temp.path().join("registered");
        std::fs::create_dir_all(&registered).unwrap();
        let registered = registered.canonicalize().unwrap();
        init_repo(&registered);
        write_identity_marker(&registered, "project.mcp-scope-test");
        let owner = owner_for(&registered, "project.mcp-scope-test");
        for foreign in [
            temp.path().join("sibling"),
            registered.join(".claude/foreign"),
        ] {
            std::fs::create_dir_all(&foreign).unwrap();
            init_repo(&foreign);
            write_identity_marker(&foreign, "project.foreign");
            let error = resolve_query_scope(&owner, &foreign).unwrap_err();
            assert!(
                matches!(error, QueryScopeError::UnauthorizedSiblingRoot { .. }),
                "a resolution naming a different repository must fail closed: {error}"
            );
        }
    }

    #[test]
    fn linked_worktree_of_the_same_repository_resolves_its_own_worktree_scope() {
        let temp = TempDir::new().unwrap();
        let root = temp.path().join("main-checkout");
        std::fs::create_dir_all(&root).unwrap();
        init_repo(&root);
        let root = root.canonicalize().unwrap();
        write_identity_marker(&root, "project.mcp-scope-test");
        let linked = root.join(".claude/worktrees/linked-feature");
        git(
            &root,
            &[
                "worktree",
                "add",
                linked.to_string_lossy().as_ref(),
                "-b",
                "feature",
            ],
        );
        let linked = canonical_existing_identity(&linked).unwrap();
        let owner = owner_for(&root, "project.mcp-scope-test");

        let main_scope = resolve_query_scope(&owner, &root).unwrap();
        let (resolved_root, linked_scope) = resolve_query_scope_with_root(&owner, &linked).unwrap();
        assert_eq!(resolved_root, linked);
        let subdir = linked.join("src/deep");
        std::fs::create_dir_all(&subdir).unwrap();
        assert_eq!(
            resolve_query_scope_with_root(&owner, &subdir).unwrap(),
            (linked.clone(), linked_scope.clone())
        );

        assert_eq!(
            main_scope.repository_id, linked_scope.repository_id,
            "a linked worktree shares the repository identity"
        );
        assert_ne!(
            main_scope.worktree_id, linked_scope.worktree_id,
            "a linked worktree is its own exact worktree scope"
        );
        assert_eq!(
            linked_scope
                .reference
                .as_ref()
                .map(tracedecay_domain::RefId::as_str),
            Some("refs/heads/feature"),
        );
        linked_scope.validate().unwrap();
    }

    #[test]
    fn dotdot_request_resolves_the_same_worktree_scope_as_daemon_authority() {
        let temp = TempDir::new().unwrap();
        let root = temp.path().join("main-checkout");
        std::fs::create_dir_all(&root).unwrap();
        init_repo(&root);
        let root = root.canonicalize().unwrap();
        write_identity_marker(&root, "project.mcp-scope-test");
        let linked = temp.path().join("linked-feature");
        git(
            &root,
            &[
                "worktree",
                "add",
                linked.to_string_lossy().as_ref(),
                "-b",
                "feature-dotdot",
            ],
        );
        let linked = linked.canonicalize().unwrap();
        let requested = root.join("../linked-feature");
        let owner = owner_for(&root, "project.mcp-scope-test");
        let project_id = tracedecay_domain::ProjectId::new("project.mcp-scope-test").unwrap();

        let scope = resolve_query_scope(&owner, &requested).unwrap();
        let daemon_scope =
            tracedecay_code_index_runtime::resolved_scope_for_project(&linked, &project_id)
                .unwrap();

        assert_eq!(
            scope, daemon_scope,
            "dotdot spelling must not anchor identity to the lexical parent worktree"
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlink_request_resolves_the_same_worktree_scope_as_daemon_authority() {
        use std::os::unix::fs::symlink;

        let temp = TempDir::new().unwrap();
        let root = temp.path().join("main-checkout");
        std::fs::create_dir_all(&root).unwrap();
        init_repo(&root);
        let root = root.canonicalize().unwrap();
        write_identity_marker(&root, "project.mcp-scope-test");
        let linked = temp.path().join("linked-feature");
        git(
            &root,
            &[
                "worktree",
                "add",
                linked.to_string_lossy().as_ref(),
                "-b",
                "feature-symlink",
            ],
        );
        let linked = linked.canonicalize().unwrap();
        let requested = root.join("linked-alias");
        symlink(&linked, &requested).unwrap();
        let owner = owner_for(&root, "project.mcp-scope-test");
        let project_id = tracedecay_domain::ProjectId::new("project.mcp-scope-test").unwrap();

        let scope = resolve_query_scope(&owner, &requested).unwrap();
        let daemon_scope =
            tracedecay_code_index_runtime::resolved_scope_for_project(&linked, &project_id)
                .unwrap();

        assert_eq!(
            scope, daemon_scope,
            "symlink spelling must not anchor identity to the lexical parent worktree"
        );
    }

    #[test]
    fn scope_failures_map_onto_explicit_route_failure_kinds() {
        use crate::project_route::ProjectRouteFailureKind;

        let relative = QueryScopeError::RelativeRoot {
            requested_root: "relative".to_string(),
        }
        .into_route_failure();
        assert_eq!(relative.kind, ProjectRouteFailureKind::NotAuthorized);
        assert!(!relative.kind.retryable());

        let sibling = QueryScopeError::UnauthorizedSiblingRoot {
            registered_root: "/registered".to_string(),
            requested_root: "/sibling".to_string(),
        }
        .into_route_failure();
        assert_eq!(sibling.kind, ProjectRouteFailureKind::NotAuthorized);

        let resolution = QueryScopeError::Resolution("identity".to_string()).into_route_failure();
        assert_eq!(resolution.kind, ProjectRouteFailureKind::Unavailable);
        assert!(resolution.kind.retryable());
    }
}
