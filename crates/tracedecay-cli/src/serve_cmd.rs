//! `tracedecay serve`: a database-free stdio proxy to the managed daemon.

use std::io::Write;
use std::path::Path;
use tracedecay_runtime_core::config::ProfileRoot;

use tracedecay_contracts::catalog_composition::CatalogProfileName;
use tracedecay_domain::errors::Result;
use tracedecay_project::project::TraceDecay;

/// Returns the first plausible unexpanded `${...}` template variable in a
/// `--path` argument (e.g. `${workspaceFolder}`), or `None` when the value
/// contains no template syntax. The brace contents must look like a variable
/// name, a leading ASCII letter followed by word/`.`/`-` characters,
/// optionally with a `:`-introduced modifier such as a default value, so
/// degenerate forms (`${}`, `${ }`, `${a/b}`) and directories that merely
/// contain `$` are not misclassified. A matching value is overwhelmingly more
/// likely to be an unexpanded host template than a real directory name, so
/// callers treat it as "no path given".
pub fn unexpanded_template_variable(path: &str) -> Option<&str> {
    let mut search_from = 0;
    while let Some(offset) = path[search_from..].find("${") {
        let start = search_from + offset;
        let inner_start = start + 2;
        let end = inner_start + path[inner_start..].find('}')?;
        if plausible_template_contents(&path[inner_start..end]) {
            return Some(&path[start..=end]);
        }
        search_from = inner_start;
    }
    None
}

fn plausible_template_contents(contents: &str) -> bool {
    // Variable name, optionally followed by a `:`-introduced modifier
    // (e.g. `${workspaceFolder:-/tmp/fallback}`); only the name is validated.
    let name = contents.split(':').next().unwrap_or_default();
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// Filters a `serve --path` CLI argument that the MCP host failed to expand.
///
/// Some hosts pass config template variables like `${workspaceFolder}`
/// through literally instead of expanding them (Cursor's headless
/// agent-session MCP scopes do this; see `plugin/README-cursor.md`). Such a
/// value is discarded with a stderr warning so daemon routing can fall back
/// to project discovery and MCP initialize roots without treating the literal
/// template as a project path.
pub fn sanitize_serve_path_arg(path: Option<String>) -> Option<String> {
    let raw = path?;
    let Some(variable) = unexpanded_template_variable(&raw) else {
        return Some(raw);
    };
    // The host may have spawned us with stderr closed; a failed diagnostic
    // write must not take the server down.
    let _ = writeln!(
        std::io::stderr(),
        "warning: --path '{raw}' contains the unexpanded template variable '{variable}' \
         (the MCP host did not expand it); ignoring --path and falling back to project discovery"
    );
    None
}

/// Parses `--catalog-profile` against the catalog snapshot's own profiles.
/// Only a serve given the flag composes the snapshot.
pub(crate) fn parse_catalog_profile(
    name: &str,
) -> std::result::Result<CatalogProfileName, Box<dyn std::error::Error + Send + Sync>> {
    let catalog =
        tracedecay_daemon_service::application_surface::application_surface_binding_catalog_ref()?;
    Ok(CatalogProfileName::parse(catalog, name)?)
}

/// Runs the `serve` command as a database-free proxy to the managed daemon.
#[tracing::instrument(name = "cli.serve.proxy", level = "trace", skip_all)]
pub async fn run_serve(
    profile: &ProfileRoot,
    path_arg: Option<String>,
    timings: bool,
    full_tool_list: bool,
    catalog_profile: Option<CatalogProfileName>,
) -> Result<()> {
    let original_cwd = std::env::current_dir().ok();
    let socket_path = tracedecay_daemon_control::default_socket_path(profile.data_dir())?;
    if !tracedecay::daemon::should_proxy_serve_to_daemon(profile, &socket_path).await {
        return Err(tracedecay_daemon_service::logging::unavailable_error(
            profile,
            &socket_path,
        ));
    }
    let handshake = proxy_serve_handshake(profile, path_arg, original_cwd.as_deref(), timings)?;
    // The setting is read beside the proxy, not before it: an experimental
    // advisory must never delay or take down MCP, for example on a loaded
    // daemon or when serve and the daemon disagree on the configuration surface.
    let (hints_enabled, repeated_query_hints) = tokio::sync::watch::channel(false);
    // The read composes the application catalog and its schemas, about 100 ms
    // of CPU, so it gets its own thread: on a native worker it stalled the
    // reactor that delivers the daemon's replies to this root.
    let hints_profile = profile.clone();
    let hints_read = std::thread::Builder::new()
        .name("tracedecay-serve-hints".to_owned())
        .spawn(move || {
            match tracedecay_runtime_core::native_runtime::block_on(Box::pin(
                crate::commands::repeated_query_hints_enabled(&hints_profile),
            )) {
                Ok(Ok(enabled)) => {
                    hints_enabled.send_replace(enabled);
                }
                Ok(Err(error)) => {
                    tracing::warn!(%error, "repeated-query hints are off: setting read failed");
                }
                Err(error) => {
                    tracing::warn!(%error, "repeated-query hints are off: setting read did not start");
                }
            }
        });
    if let Err(error) = hints_read {
        tracing::warn!(%error, "repeated-query hints are off: setting read did not start");
    }
    tracedecay::daemon::proxy_stdio_to_daemon(
        &socket_path,
        &handshake,
        None,
        full_tool_list,
        catalog_profile.as_ref(),
        repeated_query_hints,
    )
    .await
    .map_err(|error| {
        tracedecay_daemon_control::with_unavailable_daemon_advice(profile, &socket_path, error)
    })
}

/// Builds daemon routing metadata without opening a project or global
/// database. A running daemon is the sole database owner for this serve
/// process; it performs the open (and the same config-gated git auto-init)
/// after receiving the handshake.
fn proxy_serve_handshake(
    profile: &ProfileRoot,
    path_arg: Option<String>,
    original_cwd: Option<&Path>,
    timings: bool,
) -> Result<tracedecay_daemon_protocol::DaemonHandshake> {
    let unexpanded_template_path = path_arg
        .as_deref()
        .and_then(unexpanded_template_variable)
        .is_some();
    let path = sanitize_serve_path_arg(path_arg);
    let explicit_path = path.is_some();
    let mut resolved_path = if explicit_path {
        tracedecay_configuration::resolve_path(path)
    } else {
        tracedecay_configuration::resolve_path_with_discovery(profile, None)
    };

    let ambient_discovery = !explicit_path && profile.is_ambient_project_root(&resolved_path);
    let initialized =
        !ambient_discovery && TraceDecay::is_initialized_in_profile(profile, &resolved_path);
    // `serve` is a database-free proxy. It may consult only an already-pinned
    // in-memory snapshot.
    // A never-opened project has no pinned snapshot, so the cache lookup
    // fails. Follow the schema default (auto-init enabled) in that case rather
    // than failing closed: otherwise a discovery-mode client sitting in an
    // unindexed git worktree would surrender routing to MCP initialize roots
    // (or the daemon's own cwd) instead of initializing the client's cwd. This
    // mirrors the same default fallback in resolve_daemon_initialize_route.
    let auto_init_root = (!ambient_discovery
        && !initialized
        && tracedecay_project::config::cached_runtime_configuration(
            profile.data_dir(),
            &resolved_path,
        )
        .map_or_else(
            |_| tracedecay_configuration::SyncConfig::default().auto_init,
            |configuration| configuration.config().sync.auto_init,
        ))
    .then(|| tracedecay_runtime_core::worktree::git_worktree_root(&resolved_path))
    .flatten()
    .filter(|root| !profile.is_ambient_project_root(root));
    if let Some(root) = auto_init_root.as_ref() {
        resolved_path.clone_from(root);
    }

    let project_path = (!ambient_discovery).then_some(resolved_path);
    let scope_prefix = project_path
        .as_deref()
        .and_then(|project_path| serve_scope_prefix(original_cwd, project_path));
    let telemetry_timings = timings
        || project_path.as_deref().is_some_and(|path| {
            tracedecay_project::config::cached_runtime_configuration(profile.data_dir(), path)
                .is_ok_and(|configuration| configuration.config().telemetry.timings)
        });
    let mut handshake = tracedecay::daemon::handshake_for_current_client(
        profile,
        project_path,
        scope_prefix,
        telemetry_timings,
        auto_init_root.is_some(),
    )?;
    // An explicit path remains authoritative. A literal host template means
    // the host failed to provide that path, so initialize roots must replace
    // any incidental process-cwd discovery (for example Cursor launching the
    // MCP process from $HOME). Ordinary discovery-mode clients retain cwd
    // precedence when cwd resolved or can be auto-initialized.
    handshake.allow_initialize_root_routing = unexpanded_template_path
        || (!explicit_path && (!initialized || ambient_discovery) && auto_init_root.is_none());
    Ok(handshake)
}

/// The scope prefix for a serve session: the relative path from the project
/// root to the directory serve was launched from, when the latter is inside
/// the project.
fn serve_scope_prefix(original_cwd: Option<&Path>, project_root: &Path) -> Option<String> {
    original_cwd.and_then(|cwd| {
        cwd.strip_prefix(project_root)
            .ok()
            .filter(|rel| !rel.as_os_str().is_empty())
            .map(|rel| rel.to_string_lossy().into_owned())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracedecay_runtime_core::native_runtime;

    /// `serve` reads the hint setting through the installed process runtime.
    #[test]
    fn repeated_query_hints_read_settles_on_the_process_runtime() {
        let home = tempfile::tempdir().expect("temporary home");
        let profile = ProfileRoot::under_home(home.path());
        let read_failed = native_runtime::block_on(Box::pin(async move {
            assert!(tokio::runtime::Handle::try_current().is_ok());
            crate::commands::repeated_query_hints_enabled(&profile)
                .await
                .is_err()
        }))
        .expect("native runtime");

        assert!(
            read_failed,
            "no daemon serves this profile, so the read fails without panicking"
        );
    }

    #[test]
    fn detects_template_variable_with_default_value_syntax() {
        assert_eq!(
            unexpanded_template_variable("${workspaceFolder:-/tmp/fallback}"),
            Some("${workspaceFolder:-/tmp/fallback}")
        );
    }

    #[test]
    fn detects_template_variable_embedded_in_a_longer_path() {
        assert_eq!(
            unexpanded_template_variable("${workspaceFolder}/packages/core"),
            Some("${workspaceFolder}")
        );
        assert_eq!(
            unexpanded_template_variable("/home/user/${workspaceFolderBasename}/src"),
            Some("${workspaceFolderBasename}")
        );
    }

    #[test]
    fn dollar_signs_without_brace_syntax_are_not_templates() {
        // Real directories can contain `$`, only `${...}` is template syntax.
        assert_eq!(unexpanded_template_variable("/tmp/pri$ce/data"), None);
        assert_eq!(unexpanded_template_variable("$workspaceFolder"), None);
        assert_eq!(unexpanded_template_variable("/tmp/{braces}/x"), None);
        assert_eq!(unexpanded_template_variable("/tmp/trailing$"), None);
    }

    #[test]
    fn unterminated_template_syntax_is_not_a_template() {
        assert_eq!(unexpanded_template_variable("/tmp/${unclosed"), None);
    }

    #[test]
    fn degenerate_brace_forms_are_not_templates() {
        // Empty / whitespace / path-like brace contents are not plausible
        // variable names, so a directory literally named that way stays a
        // real path.
        assert_eq!(unexpanded_template_variable("${}"), None);
        assert_eq!(unexpanded_template_variable("${ }"), None);
        assert_eq!(unexpanded_template_variable("/tmp/${a/b}/x"), None);
        assert_eq!(unexpanded_template_variable("${1invalid}"), None);
        assert_eq!(unexpanded_template_variable("${_underscore}"), None);
    }

    #[test]
    fn later_plausible_template_wins_over_earlier_degenerate_braces() {
        assert_eq!(
            unexpanded_template_variable("/tmp/${ }/x/${workspaceFolder}"),
            Some("${workspaceFolder}")
        );
    }

    #[test]
    fn sanitize_keeps_plain_paths_and_none() {
        assert_eq!(
            sanitize_serve_path_arg(Some("/home/user/project".to_string())),
            Some("/home/user/project".to_string())
        );
        assert_eq!(
            sanitize_serve_path_arg(Some("/tmp/pri$ce".to_string())),
            Some("/tmp/pri$ce".to_string())
        );
        assert_eq!(sanitize_serve_path_arg(None), None);
    }

    #[test]
    fn sanitize_discards_unexpanded_template_paths() {
        assert_eq!(
            sanitize_serve_path_arg(Some("${workspaceFolder}".to_string())),
            None
        );
        assert_eq!(
            sanitize_serve_path_arg(Some("${workspaceFolder}/nested".to_string())),
            None
        );
    }
}
