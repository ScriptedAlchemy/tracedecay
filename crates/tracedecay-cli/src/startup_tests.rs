use super::{
    AnalyticsAction, Cli, CommandFamily, Commands, DAEMON_CPU_THREADS_ENV,
    DEFAULT_MAX_DAEMON_CPU_THREADS, HookResponseCommand, HostBundleCliOptions, PackageHookAction,
    RAYON_NUM_THREADS_ENV, ScoopPackageHookAction, StderrTracingDefault, async_worker_threads,
    command_profile_label, daemon_cpu_threads_from, is_one_shot_daemon_client,
    normalize_tool_reserved_global_flags, should_skip_agent_install_check,
    should_skip_startup_maintenance, stderr_tracing_default, try_print_cli_version,
    validate_host_bundle_options,
};
use crate::hook_capture_cmd;
use clap::{CommandFactory, Parser};
use std::ffi::OsString;
use std::iter;
use std::path::PathBuf;
use tracedecay_session_memory::user_config::UserConfig;

fn parse_command(args: &[&str]) -> Commands {
    Cli::try_parse_from(iter::once("tracedecay").chain(args.iter().copied()))
        .expect("command must parse")
        .command
        .expect("subcommand must be present")
}

fn parsed_command_profile_label(args: &[&str]) -> String {
    let matches = Cli::command()
        .try_get_matches_from(iter::once("tracedecay").chain(args.iter().copied()))
        .expect("command must parse");
    command_profile_label(&matches)
}

#[test]
fn command_identity_uses_the_exact_clap_subcommand_path() {
    assert_eq!(
        parsed_command_profile_label(&["daemon", "install-service", "--no-start"]),
        "daemon.install-service"
    );
    assert_eq!(
        parsed_command_profile_label(&["branch", "list"]),
        "branch.list"
    );
    assert_eq!(
        parsed_command_profile_label(&[
            "storage",
            "reset-project-store",
            "--project-root",
            "/tmp/project",
            "--yes",
        ]),
        "storage.reset-project-store"
    );
    assert_eq!(parsed_command_profile_label(&["hook-stop"]), "hook-stop");
    let hook_command = parse_command(&["hook-stop"]);
    assert_eq!(
        CommandFamily::for_command(&hook_command),
        CommandFamily::Hook(HookResponseCommand::Stop)
    );
    assert_eq!(
        CommandFamily::for_command(&hook_command).as_profile_label(),
        "hook"
    );
}

fn validate_parsed_host_bundle_options(args: &[&str]) -> Result<(), String> {
    let cli = Cli::try_parse_from(iter::once("tracedecay").chain(args.iter().copied()))
        .unwrap_or_else(|error| panic!("{args:?} must parse before scoped validation: {error}"));
    let command = cli.command.expect("subcommand must be present");
    let options = HostBundleCliOptions {
        component: cli.component,
        dry_run: cli.dry_run,
        yes: cli.yes,
        adopt: cli.adopt,
    };
    validate_host_bundle_options(&command, CommandFamily::for_command(&command), &options)
        .map_err(|error| error.to_string())
}

#[test]
fn update_previews_accept_dry_run_without_host_mutation_flags() {
    for command in ["update", "upgrade"] {
        assert_eq!(
            validate_parsed_host_bundle_options(&[command, "--dry-run"]),
            Ok(())
        );
        assert_eq!(
            validate_parsed_host_bundle_options(&[command, "--dry-run", "--no-reinstall"]),
            Ok(())
        );
        assert!(validate_parsed_host_bundle_options(&[command, "--yes"]).is_err());
        assert!(
            validate_parsed_host_bundle_options(&[command, "--dry-run", "--component", "core"])
                .is_err()
        );
        assert!(should_skip_startup_maintenance(&parse_command(&[command])));
    }
}

#[test]
fn destructive_non_lifecycle_commands_accept_only_their_own_confirmation_flags() {
    for accepted in [
        &["wipe", "--yes"][..],
        &["projects", "forget", "proj_123", "--yes"][..],
        &["projects", "forget", "proj_123", "--dry-run"][..],
        &["sessions", "git-sync", "--dry-run"][..],
        &[
            "storage",
            "reset-project-store",
            "--project-root",
            "/tmp/p",
            "--yes",
        ][..],
        &[
            "storage",
            "reset-retired-pr-tracking",
            "--project-root",
            "/tmp/p",
            "--yes",
        ][..],
        &["projects", "list"][..],
    ] {
        assert_eq!(
            validate_parsed_host_bundle_options(accepted),
            Ok(()),
            "{accepted:?}"
        );
    }
    for (rejected, message) in [
        (&["wipe", "--dry-run"][..], "wipe accepts --yes to confirm"),
        (
            &["sessions", "git-sync", "--dry-run", "--component", "core"][..],
            "sessions git-sync accepts --dry-run to preview",
        ),
        (
            &[
                "projects",
                "forget",
                "proj_123",
                "--yes",
                "--component",
                "core",
            ][..],
            "projects forget accepts --yes to confirm and --dry-run to preview",
        ),
        (
            &[
                "storage",
                "reset-project-store",
                "--project-root",
                "/tmp/p",
                "--dry-run",
            ][..],
            "storage resets accept --yes to confirm",
        ),
        (
            &["projects", "list", "--yes"][..],
            "--component, --dry-run, --yes, and --adopt are only valid with install",
        ),
    ] {
        let error = validate_parsed_host_bundle_options(rejected)
            .expect_err("lifecycle-only flag must be refused");
        assert!(error.contains(message), "{rejected:?}: {error}");
    }
}

#[test]
fn default_component_set_adoption_requires_confirmation() {
    for args in [
        &[
            "tracedecay",
            "install",
            "--agent",
            "cursor",
            "--yes",
            "--adopt",
        ][..],
        &["tracedecay", "update-plugin", "--yes", "--adopt"][..],
        &["tracedecay", "reinstall", "--yes", "--adopt"][..],
    ] {
        let cli = Cli::try_parse_from(args).expect("documented adoption invocation must parse");
        let command = cli.command.expect("adoption subcommand");
        let options = HostBundleCliOptions {
            component: cli.component,
            dry_run: cli.dry_run,
            yes: cli.yes,
            adopt: cli.adopt,
        };
        validate_host_bundle_options(&command, CommandFamily::for_command(&command), &options)
            .expect("confirmed default component-set adoption must pass validation");
        assert!(options.component.is_none() && options.yes && options.adopt);
    }
}

/// Help offers the MCP component.
#[test]
fn component_help_lists_the_mcp_choice() {
    let help = Cli::command().render_long_help().to_string();
    assert!(help.contains("context-mcp"), "{help}");
}

#[test]
fn adoption_without_confirmation_is_refused() {
    let cli = Cli::try_parse_from(["tracedecay", "update-plugin", "--adopt"])
        .expect("global adoption flag must parse before scoped validation");
    let command = cli.command.expect("update-plugin subcommand");
    let options = HostBundleCliOptions {
        component: cli.component,
        dry_run: cli.dry_run,
        yes: cli.yes,
        adopt: cli.adopt,
    };
    let error =
        validate_host_bundle_options(&command, CommandFamily::for_command(&command), &options)
            .expect_err("adoption without --yes must fail closed");
    assert!(error.to_string().contains("--adopt requires --yes"));
}

#[test]
fn unrelated_and_uninstall_commands_reject_adoption() {
    for args in [
        &["tracedecay", "status", "--yes", "--adopt"][..],
        &[
            "tracedecay",
            "uninstall",
            "--agent",
            "cursor",
            "--yes",
            "--adopt",
        ][..],
    ] {
        let cli =
            Cli::try_parse_from(args).expect("global flags must parse before scoped validation");
        let command = cli.command.expect("subcommand");
        let options = HostBundleCliOptions {
            component: cli.component,
            dry_run: cli.dry_run,
            yes: cli.yes,
            adopt: cli.adopt,
        };
        assert!(
            validate_host_bundle_options(&command, CommandFamily::for_command(&command), &options)
                .is_err(),
            "adoption must not leak onto unrelated or uninstall commands"
        );
    }
}

#[test]
fn daemon_cpu_pool_is_bounded_by_default_and_operator_tunable() {
    assert_eq!(
        daemon_cpu_threads_from(96, None).unwrap(),
        DEFAULT_MAX_DAEMON_CPU_THREADS
    );
    assert_eq!(daemon_cpu_threads_from(8, None).unwrap(), 8);
    assert_eq!(
        daemon_cpu_threads_from(96, Some((DAEMON_CPU_THREADS_ENV, "32"))).unwrap(),
        32
    );
    assert_eq!(
        daemon_cpu_threads_from(96, Some((RAYON_NUM_THREADS_ENV, "24"))).unwrap(),
        24
    );
    assert_eq!(
        daemon_cpu_threads_from(96, Some((RAYON_NUM_THREADS_ENV, "0"))).unwrap(),
        DEFAULT_MAX_DAEMON_CPU_THREADS
    );
    assert_eq!(
        daemon_cpu_threads_from(96, Some((RAYON_NUM_THREADS_ENV, "invalid"))).unwrap(),
        DEFAULT_MAX_DAEMON_CPU_THREADS
    );
    assert!(
        daemon_cpu_threads_from(96, Some((DAEMON_CPU_THREADS_ENV, "0")))
            .unwrap_err()
            .contains(DAEMON_CPU_THREADS_ENV)
    );
}

#[test]
fn representative_commands_route_to_their_dispatch_family() {
    let cases = [
        (
            Commands::Init {
                path: None,
                path_flag: None,
                adopt_project: None,
                wait: false,
            },
            CommandFamily::Project,
        ),
        (
            Commands::Tool {
                project: None,
                name: Some("status".to_string()),
                args: Vec::new(),
            },
            CommandFamily::Runtime,
        ),
        (
            Commands::Reinstall {
                local: false,
                agent: None,
            },
            CommandFamily::Agent,
        ),
        (
            Commands::HookResponse(HookResponseCommand::Stop),
            CommandFamily::Hook(HookResponseCommand::Stop),
        ),
        (
            Commands::PackageHook {
                action: PackageHookAction::Scoop {
                    action: ScoopPackageHookAction::Prepare {
                        package_id: "tracedecay".to_string(),
                        state_file: PathBuf::from("scoop-state.json"),
                    },
                },
            },
            CommandFamily::Update,
        ),
        (
            Commands::CurrentCounter { path: None },
            CommandFamily::Configuration,
        ),
        (Commands::Monitor, CommandFamily::Diagnostics),
        (
            Commands::Analytics {
                action: AnalyticsAction::Sync,
            },
            CommandFamily::Knowledge,
        ),
    ];

    for (command, expected) in cases {
        assert_eq!(CommandFamily::for_command(&command), expected);
    }
}

#[test]
fn hook_commands_default_to_a_silent_stderr_subscriber() {
    for command in [
        Commands::HookResponse(HookResponseCommand::Stop),
        Commands::HookResponse(HookResponseCommand::CursorPostToolUse),
        Commands::HookResponse(HookResponseCommand::CodexSessionStart),
    ] {
        assert_eq!(
            stderr_tracing_default(Some(&command)),
            StderrTracingDefault::Silent,
            "hook stderr belongs to the host and must stay quiet by default"
        );
    }
}

#[test]
fn non_hook_commands_keep_warnings_on_stderr() {
    assert_eq!(
        stderr_tracing_default(Some(&Commands::Monitor)),
        StderrTracingDefault::Warn
    );
    assert_eq!(stderr_tracing_default(None), StderrTracingDefault::Warn);
}

#[test]
fn explicit_agent_config_commands_skip_startup_maintenance() {
    assert!(should_skip_startup_maintenance(&Commands::Install {
        agent: Some("kiro".to_string()),
        local: false,
        no_dashboard: false,
        automation: false,
        git_hook: false,
        catalog_profile: None,
    }));
    assert!(should_skip_startup_maintenance(&Commands::Reinstall {
        local: false,
        agent: None,
    }));
    assert!(should_skip_startup_maintenance(&Commands::UpdatePlugin {
        local: false,
        agent: None,
    }));
    assert!(should_skip_startup_maintenance(&Commands::Upgrade {
        no_reinstall: false
    }));
    assert!(should_skip_startup_maintenance(&Commands::Update {
        no_reinstall: false
    }));
    assert!(should_skip_startup_maintenance(&Commands::PostUpdate {
        no_reinstall: false,
        lifecycle_lease_token: None,
    }));
    assert!(should_skip_startup_maintenance(&Commands::PackageHook {
        action: PackageHookAction::Scoop {
            action: ScoopPackageHookAction::Restore {
                package_id: "tracedecay-beta".to_string(),
                state_file: PathBuf::from("scoop-state.json"),
            },
        },
    }));
    assert!(should_skip_startup_maintenance(&Commands::Uninstall {
        agent: Some("kiro".to_string()),
        local: false,
    }));
}

#[test]
fn tool_fallback_skips_network_and_agent_startup_maintenance() {
    let command = Commands::Tool {
        project: None,
        name: Some("message_search".to_string()),
        args: Vec::new(),
    };
    assert!(should_skip_startup_maintenance(&command));
    assert!(should_skip_agent_install_check(&command));
    assert!(is_one_shot_daemon_client(Some(&command)));
}

#[test]
fn status_is_a_one_shot_daemon_client() {
    let command = parse_command(&["status", "--json"]);
    assert!(should_skip_startup_maintenance(&command));
    assert!(should_skip_agent_install_check(&command));
    assert!(is_one_shot_daemon_client(Some(&command)));
    assert!(!is_one_shot_daemon_client(Some(&parse_command(&[
        "init",
        "/tmp/project"
    ]))));
}

#[test]
fn long_lived_commands_run_at_least_two_native_workers() {
    for args in [&["daemon", "run"][..], &["serve"]] {
        assert!(
            async_worker_threads(Some(&parse_command(args))) >= 2,
            "{args:?}"
        );
    }
    for args in [&["status"][..], &["tool", "tracedecay_status"]] {
        assert_eq!(
            async_worker_threads(Some(&parse_command(args))),
            1,
            "{args:?}"
        );
    }
}

#[test]
fn lone_version_flags_are_recognized_without_clap() {
    use std::ffi::OsString;
    let version = |args: &[&str]| {
        let argv = std::iter::once("tracedecay")
            .chain(args.iter().copied())
            .map(OsString::from)
            .collect::<Vec<_>>();
        try_print_cli_version(&argv)
    };
    assert!(version(&["--version"]).is_some());
    assert!(version(&["-V"]).is_some());
    assert!(
        version(&[]).is_none(),
        "bare argv must still go through clap"
    );
    assert!(
        version(&["--version", "status"]).is_none(),
        "mixed argv must still go through clap"
    );
}

#[test]
fn tool_dry_run_is_forwarded_from_the_global_clap_flag() {
    let mut cli = Cli::try_parse_from([
        "tracedecay",
        "tool",
        "storage_status",
        "--dry-run",
        "--args",
        "-",
    ])
    .expect("tool invocation");
    assert!(cli.dry_run);

    normalize_tool_reserved_global_flags(&mut cli);

    assert!(!cli.dry_run);
    assert!(matches!(
        cli.command,
        Some(Commands::Tool { args, .. })
            if args == ["--args", "-", "--dry-run"]
    ));
}

#[test]
fn nested_inspection_commands_skip_agent_install_check() {
    let commands = [
        &["memory", "status"][..],
        &["sessions", "search", "needle"][..],
        &[
            "sessions",
            "refresh",
            "status",
            "--project-id",
            "project-123",
            "--session-id",
            "session-123",
            "--provider",
            "claude",
            "--source",
            "1",
            "--target",
            "2",
            "--handle",
            "refresh-123",
        ][..],
        &["branch", "list"][..],
        &["channel"][..],
        &["automation", "config", "get", "--json"][..],
    ];

    for args in commands {
        let command = parse_command(args);
        assert!(
            should_skip_agent_install_check(&command),
            "{args:?} must not run the unrelated agent-install check"
        );
        assert!(
            !should_skip_startup_maintenance(&command),
            "{args:?} must retain ordinary startup maintenance"
        );
    }
}

#[test]
fn mutating_inspection_families_keep_full_startup_policy() {
    for args in [
        &["channel", "beta"][..],
        &["automation", "config", "enable"][..],
        &["automation", "config", "disable"][..],
        &["automation", "config", "set", "--timeout-secs", "60"][..],
        &[
            "automation",
            "skills",
            "create",
            "--id",
            "skill-123",
            "--title",
            "Title",
            "--summary",
            "Summary",
            "--routing-description",
            "Use when checking the startup command route.",
            "--category",
            "testing",
            "--body",
            "Body",
        ][..],
        &[
            "automation",
            "skills",
            "update",
            "skill-123",
            "--title",
            "Updated",
        ][..],
        &["automation", "skills", "disable", "skill-123"][..],
        &["automation", "skills", "archive", "skill-123"][..],
        &["automation", "skills", "restore", "skill-123"][..],
    ] {
        let command = parse_command(args);
        assert!(
            !should_skip_agent_install_check(&command),
            "{args:?} must retain the agent-install check"
        );
        assert!(
            !should_skip_startup_maintenance(&command),
            "{args:?} must retain ordinary startup maintenance"
        );
    }
}

#[test]
fn agent_install_health_check_is_selective() {
    // The ordinary-command check is read-only. Explicit lifecycle commands
    // manage their own host writes, and hot paths skip even the check.
    assert!(should_skip_agent_install_check(&Commands::Serve {
        path: None,
        timings: false,
        full_tool_list: false,
        catalog_profile: None,
    }));
    assert!(should_skip_agent_install_check(&Commands::Install {
        agent: Some("cursor".to_string()),
        local: false,
        no_dashboard: false,
        automation: false,
        git_hook: false,
        catalog_profile: None,
    }));
    assert!(should_skip_agent_install_check(&Commands::Reinstall {
        local: false,
        agent: None,
    }));
    assert!(should_skip_agent_install_check(&Commands::UpdatePlugin {
        local: false,
        agent: None,
    }));
    assert!(should_skip_agent_install_check(&Commands::Upgrade {
        no_reinstall: false
    }));
    assert!(should_skip_agent_install_check(&Commands::Update {
        no_reinstall: false
    }));
    assert!(should_skip_agent_install_check(&Commands::PostUpdate {
        no_reinstall: false,
        lifecycle_lease_token: None,
    }));
    assert!(should_skip_agent_install_check(&Commands::Uninstall {
        agent: Some("cursor".to_string()),
        local: false,
    }));
    assert!(should_skip_agent_install_check(&Commands::Doctor {
        json: false
    }));

    let cli = Cli::try_parse_from(["tracedecay", "init", "."])
        .unwrap_or_else(|error| panic!("init entrypoint must parse: {error}"));
    let command = cli.command.expect("entrypoint command");
    assert!(
        !should_skip_agent_install_check(&command),
        "init should retain the read-only install health check"
    );

    for (label, args) in [
        ("status", &["tracedecay", "status", "--json"][..]),
        (
            "automation config get",
            &["tracedecay", "automation", "config", "get", "--json"][..],
        ),
        ("wipe", &["tracedecay", "wipe", "--all", "--yes"][..]),
    ] {
        let cli = Cli::try_parse_from(args)
            .unwrap_or_else(|error| panic!("{label} entrypoint must parse: {error}"));
        let command = cli.command.expect("entrypoint command");
        assert!(
            should_skip_agent_install_check(&command),
            "{label} must skip the unrelated agent-install health check"
        );
    }

    let storage_reset = Cli::try_parse_from([
        "tracedecay",
        "storage",
        "reset-project-store",
        "--project-root",
        "/tmp/some-project",
        "--yes",
    ])
    .expect("storage reset entrypoint must parse")
    .command
    .expect("storage reset command");
    assert!(
        should_skip_agent_install_check(&storage_reset),
        "storage reset must bypass the startup preamble entirely"
    );
}

#[test]
fn post_update_full_reinstall_advances_both_version_markers() {
    // `post-update` ran the full tracked-agent install pass (see
    // `update_cmd::run_post_update_tasks`) and recorded it by advancing both
    // markers; the next ordinary command must not repeat that work via the
    // startup silent reinstall. The markers may only be advanced *after* the
    // full install pass, advancing them for a plugin-artifact-only refresh
    // would silently skip config-managed agents on minor/major bumps.
    let running = "6.1.0";
    let mut config = UserConfig {
        installed_agents: vec!["cursor".to_string()],
        previous_version: "6.0.0".to_string(),
        ..UserConfig::default()
    };

    assert!(config.mark_version_installed(running));
    assert_eq!(config.previous_version, running);
    assert_eq!(config.last_installed_version, running);
    // Idempotent: a second post-update run has nothing left to record.
    assert!(!config.mark_version_installed(running));
}

#[test]
fn claude_and_kiro_hooks_skip_startup_maintenance() {
    // Claude and Kiro lifecycle hooks are agent-invoked hot-path
    // commands, exactly like the Cursor/Codex hooks already in the
    // skip-list. They must skip the pre-command startup maintenance so they
    // stay fast on every tool-use/prompt/stop event (#84).
    assert!(should_skip_startup_maintenance(&Commands::HookResponse(
        HookResponseCommand::Stop
    )));
    assert!(should_skip_startup_maintenance(&Commands::HookResponse(
        HookResponseCommand::KiroPromptSubmit
    )));
}

#[test]
fn every_supported_hook_token_has_exact_typed_routing_and_skips_startup() {
    const CAPTURE_ONLY: [&str; 9] = [
        "hook-claude-subagent-start",
        "hook-cursor-pre-compact",
        "hook-cursor-after-file-edit",
        "hook-cursor-session-end",
        "hook-cursor-after-shell",
        "hook-cursor-workspace-open",
        "hook-cursor-stop",
        "hook-codex-subagent-start",
        "hook-codex-stop",
    ];
    let command = Cli::command();
    for hook in CAPTURE_ONLY {
        assert!(
            command.find_subcommand(hook).is_none(),
            "{hook} must not be duplicated as a Clap response route"
        );
        for argument in ["unexpected-argument", "--help"] {
            let code = hook_capture_cmd::try_run(&[
                OsString::from("tracedecay"),
                OsString::from(hook),
                OsString::from(argument),
            ]);
            assert_eq!(
                code,
                Some(1),
                "{hook} must retain pre-main no-argument handling for {argument}"
            );
        }
    }
    let expected_routes = [
        ("hook-stop", HookResponseCommand::Stop),
        (
            "hook-claude-session-start",
            HookResponseCommand::ClaudeSessionStart,
        ),
        (
            "hook-claude-post-tool-use",
            HookResponseCommand::ClaudePostToolUse,
        ),
        (
            "hook-claude-post-compact",
            HookResponseCommand::ClaudePostCompact,
        ),
        (
            "hook-kiro-prompt-submit",
            HookResponseCommand::KiroPromptSubmit,
        ),
        (
            "hook-cursor-post-tool-use",
            HookResponseCommand::CursorPostToolUse,
        ),
        (
            "hook-cursor-session-start",
            HookResponseCommand::CursorSessionStart,
        ),
        (
            "hook-codex-session-start",
            HookResponseCommand::CodexSessionStart,
        ),
        (
            "hook-codex-user-prompt-submit",
            HookResponseCommand::CodexUserPromptSubmit,
        ),
        (
            "hook-codex-post-tool-use",
            HookResponseCommand::CodexPostToolUse,
        ),
        (
            "hook-codex-post-compact",
            HookResponseCommand::CodexPostCompact,
        ),
        (
            "hook-hermes-terminal-receipt",
            HookResponseCommand::HermesTerminalReceipt,
        ),
        ("hook-kimi-event", HookResponseCommand::KimiEvent),
        ("hook-opencode-event", HookResponseCommand::OpenCodeEvent),
        (
            "hook-opencode-tool-after",
            HookResponseCommand::OpenCodeToolAfter,
        ),
        ("hook-pi-event", HookResponseCommand::PiEvent),
        ("hook-droid-event", HookResponseCommand::DroidEvent),
    ];
    let mut clap_hooks: Vec<&str> = command
        .get_subcommands()
        .map(clap::Command::get_name)
        .filter(|name| name.starts_with("hook-"))
        .collect();
    let mut expected_response = expected_routes
        .iter()
        .map(|(name, _)| *name)
        .collect::<Vec<_>>();
    expected_response.sort_unstable();
    clap_hooks.sort_unstable();
    assert_eq!(clap_hooks, expected_response);
    for (name, _) in expected_routes {
        let subcommand = command
            .find_subcommand(name)
            .unwrap_or_else(|| panic!("{name} must remain a hidden Clap route"));
        assert!(subcommand.is_hide_set(), "{name} must stay hidden");
    }

    for (hook, expected) in expected_routes {
        let command = parse_command(&[hook]);
        assert!(
            matches!(
                &command,
                Commands::HookResponse(actual) if *actual == expected
            ),
            "{hook} must parse to {expected:?}"
        );
        assert_eq!(
            CommandFamily::for_command(&command),
            CommandFamily::Hook(expected),
            "{hook} must carry its typed hook route"
        );
        assert!(
            should_skip_startup_maintenance(&command),
            "{hook} runs startup maintenance"
        );
        assert!(
            should_skip_agent_install_check(&command),
            "{hook} runs the agent install check"
        );
        assert_eq!(
            hook_capture_cmd::try_run(&[OsString::from("tracedecay"), OsString::from(hook)]),
            None,
            "{hook} must bypass pre-main capture and reach Clap"
        );
        let unexpected_arg =
            Cli::try_parse_from(["tracedecay", hook, "--unexpected-hook-argument"])
                .err()
                .expect("unit hook routes reject arguments");
        assert_eq!(
            unexpected_arg.kind(),
            clap::error::ErrorKind::UnknownArgument,
            "{hook} must retain strict no-argument validation"
        );
        let help = Cli::try_parse_from(["tracedecay", hook, "--help"])
            .err()
            .expect("hidden hook routes still own their help output");
        assert_eq!(
            help.kind(),
            clap::error::ErrorKind::DisplayHelp,
            "{hook} must retain Clap help behavior"
        );
    }
}

// These tests intentionally stay on pure parse/dispatch guard seams. Direct
// invocation of blocking or destructive run arms (serve/dashboard/upgrade,
// install mutations, status network paths, and hook process outcomes) is
// documented in docs/archive/MAIN-RUN-DISPATCH-NOTE.md §5 and remains covered, where
// appropriate, by spawn-the-binary integration tests instead.

#[test]
fn copy_producing_commands_are_unknown_beside_their_surviving_siblings() {
    let remote = [
        "--endpoint",
        "https://brain.example/remote/",
        "--credential-file",
        "cred.bin",
        "--request-file",
        "request.json",
    ];
    let with_remote_args = |action: &'static str| {
        let mut args = vec!["remote", action];
        args.extend(remote);
        args
    };
    for args in [
        vec!["storage", "backup", "--to", "/tmp/out", "--backup-id", "b1"],
        vec![
            "storage",
            "rehearse-backup",
            "--backup",
            "/tmp/b1",
            "--restore",
            "/tmp/r1",
        ],
        vec!["profile", "backup"],
        with_remote_args("backup"),
        with_remote_args("restore"),
    ] {
        let error = Cli::try_parse_from(iter::once("tracedecay").chain(args.iter().copied()))
            .err()
            .unwrap_or_else(|| panic!("{args:?} must not parse"));
        assert_eq!(
            error.kind(),
            clap::error::ErrorKind::InvalidSubcommand,
            "{args:?}"
        );
    }
    assert!(matches!(
        parse_command(&["storage", "report"]),
        Commands::Storage { .. }
    ));
    assert!(matches!(
        parse_command(&with_remote_args("failover")),
        Commands::Remote { .. }
    ));
}

#[test]
fn query_commands_accept_json_output() {
    assert!(matches!(
        parse_command(&[
            "sessions",
            "sync-status",
            "--idempotency-key",
            "k",
            "--json"
        ]),
        Commands::Sessions {
            action: crate::cli::SessionsAction::SyncStatus { json: true, .. }
        }
    ));
    assert!(matches!(
        parse_command(&["sessions", "search", "query", "--json"]),
        Commands::Sessions {
            action: crate::cli::SessionsAction::Search(ref args)
        } if args.json
    ));
    assert!(matches!(
        parse_command(&["branch", "list", "--json"]),
        Commands::Branch {
            action: crate::cli::BranchAction::List { json: true, .. }
        }
    ));
}

#[test]
fn serve_selects_a_catalog_profile_by_its_short_name() {
    for args in [
        &["tracedecay", "serve", "--catalog-profile=compact"][..],
        &["tracedecay", "serve", "--catalog-profile", "compact"][..],
    ] {
        let cli = Cli::try_parse_from(args)
            .unwrap_or_else(|error| panic!("{args:?} must parse: {error}"));
        let Some(Commands::Serve {
            catalog_profile: Some(profile),
            ..
        }) = cli.command
        else {
            panic!("{args:?} must select a catalog profile");
        };
        assert_eq!(profile.name(), "compact");
    }
    let error = Cli::try_parse_from(["tracedecay", "serve", "--catalog-profile=profile.compact"])
        .err()
        .expect("a catalog profile ID is not its short name");
    assert!(
        error
            .to_string()
            .contains(r#"unknown catalog profile "profile.compact""#),
        "{error}"
    );
}

#[test]
fn every_launch_an_install_writes_parses_as_that_serve_profile() {
    let catalog =
        tracedecay_daemon_service::application_surface::application_surface_binding_catalog_ref()
            .expect("binding catalog");
    for name in ["default", "compact", "administrative", "host-limited"] {
        let profile =
            tracedecay_contracts::catalog_composition::CatalogProfileName::parse(catalog, name)
                .expect("catalog profile");
        let written =
            tracedecay_agent_hosts::agents::serve_args::ServeArgs::from(profile).to_vec(&[]);
        let cli = Cli::try_parse_from(iter::once("tracedecay".to_owned()).chain(written.clone()))
            .unwrap_or_else(|error| panic!("{written:?} must parse: {error}"));
        let Some(Commands::Serve {
            catalog_profile, ..
        }) = cli.command
        else {
            panic!("{written:?} must be a serve command");
        };
        let expected = (name != "default").then_some(name);
        assert_eq!(
            catalog_profile.as_ref().map(|profile| profile.name()),
            expected,
            "{written:?}"
        );
    }
}
