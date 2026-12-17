use super::*;
use serde_json::{Value, json};
use tracedecay_contracts::{
    ApplicationProblem, ApplicationProblemEnvelope, OpaqueCursor, PageRequest, RequestId,
    ResultContractRef, SafeDiagnostic,
};
use tracedecay_daemon_protocol::{
    BindingResolution, CatalogBindingResolver, ResolvedBinding, decode_retained_request,
};
use tracedecay_daemon_service::application_surface::{
    application_surface_catalog_ref, parse_http_application_surface_request,
    resolve_application_surface_dispatch_with_controls,
};
use tracedecay_tool_catalog::{
    BindingId, BindingSurface, ProfileId, SchemaId, SurfaceOperationName,
};

fn defs() -> &'static [ToolDefinition] {
    tracedecay_mcp::get_tool_definitions().expect("tool definitions")
}

fn def(name: &str) -> ToolDefinition {
    defs()
        .iter()
        .find(|d| d.name == format!("tracedecay_{name}"))
        .cloned()
        .unwrap()
}

#[test]
fn search_flags_bind_query_from_the_one_tool_schema() {
    let definition =
        tracedecay_mcp::cli_tool_definition("tracedecay_search").expect("search CLI definition");
    let parsed = parse_invocation(&definition, &["findable_symbol".to_string()]).unwrap();
    assert_eq!(parsed.tool_args, json!({ "query": "findable_symbol" }));
}

fn source_lines_selectors() -> [Value; 2] {
    [
        json!({
            "file": "file.source-lines",
            "span": {"start_byte": 0, "end_byte": 10},
            "meta": {
                "temporal": {"kind": "current"},
                "page": {"page_size": 1, "cursor": null},
                "projection": "evidence", "order": "source_position"
            }
        }),
        json!({
            "revision": "a".repeat(40), "file": "src/name with  spaces.rs",
            "start_line": 1, "end_line": 10
        }),
    ]
}

#[test]
fn source_lines_flags_parse_both_selectors_with_transport_format() {
    let definition = def("source_lines");
    for mut request in source_lines_selectors() {
        request["format"] = json!("json");
        let arguments = request
            .as_object()
            .unwrap()
            .iter()
            .flat_map(|(key, value)| {
                [
                    format!("--{}", key.replace('_', "-")),
                    value
                        .as_str()
                        .map_or_else(|| value.to_string(), str::to_owned),
                ]
            })
            .collect::<Vec<_>>();
        let parsed = parse_invocation(&definition, &arguments).expect("complete source selector");
        assert_eq!(parsed.tool_args, request);
    }
}

#[test]
fn source_lines_whole_payload_dry_runs_read_stdin_once_across_alternatives() {
    let definition = def("source_lines");
    for request in source_lines_selectors() {
        let mut reads = 0;
        let parsed = parse_invocation_with_stdin(
            &definition,
            &["--args".to_owned(), "-".to_owned(), "--dry-run".to_owned()],
            || {
                reads += 1;
                Ok(request.to_string())
            },
        )
        .expect("either complete selector supports dry-run");
        assert_eq!(parsed.tool_args, request);
        assert!(parsed.dry_run);
        assert_eq!(reads, 1);
    }
}

#[test]
fn source_lines_dry_runs_refuse_mixed_and_incomplete_selectors() {
    let definition = def("source_lines");
    let [indexed, revision] = source_lines_selectors();
    let mut mixed = revision.clone();
    mixed["span"] = indexed["span"].clone();
    mixed["meta"] = indexed["meta"].clone();
    let mut incomplete = revision;
    incomplete.as_object_mut().unwrap().remove("end_line");
    let mut unsupported_selector = source_lines_selectors()[1].clone();
    unsupported_selector["project_selector"] = json!({"project_id": "project.source-lines"});
    for request in [mixed, incomplete, unsupported_selector] {
        let error = parse_invocation(
            &definition,
            &[
                "--args".to_owned(),
                request.to_string(),
                "--dry-run".to_owned(),
            ],
        )
        .expect_err("no complete request shape matches");
        assert!(error.to_string().contains("one complete request shape"));
    }
}

#[test]
fn one_of_object_requests_use_each_branchs_argument_types_and_required_fields() {
    let mut definition = def("source_lines");
    let alternatives = definition
        .input_schema
        .as_object_mut()
        .unwrap()
        .remove("anyOf")
        .expect("source selector alternatives");
    definition.input_schema["oneOf"] = alternatives;
    let revision = source_lines_selectors()[1].clone();
    let parsed = parse_invocation(
        &definition,
        &[
            "--revision".to_owned(),
            "a".repeat(40),
            "--file".to_owned(),
            "src/name with  spaces.rs".to_owned(),
            "--start-line".to_owned(),
            "1".to_owned(),
            "--end-line".to_owned(),
            "10".to_owned(),
        ],
    )
    .expect("closed oneOf object selector");
    assert_eq!(parsed.tool_args, revision);
    assert!(
        parse_invocation(
            &definition,
            &[
                "--file".to_owned(),
                "src/lib.rs".to_owned(),
                "--dry-run".to_owned()
            ]
        )
        .is_err()
    );
}

fn source_edit_reconciliation_request(fields: Value) -> Value {
    let mut request = json!({
        "original_operation": "use-case.application.source-edit.str-replace",
        "effect_id": "effect.source-edit.retained",
        "idempotency_key": "source-edit.original",
        "attempt_idempotency_key": "source-edit.reconciliation",
        "input_digest": format!("sha256:{}", "a".repeat(64)),
        "confirm": fields["disposition"] != "inspect",
    });
    request
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    request
}

#[test]
fn reconciliation_flags_select_the_complete_discriminated_request_shape() {
    let definition = def("source_edit_reconcile");
    let digest = format!("sha256:{}", "b".repeat(64));
    for fields in [
        json!({"disposition": "inspect"}),
        json!({"disposition": "confirm_unchanged"}),
        json!({"disposition": "confirm_committed", "committed_state": digest}),
        json!({"disposition": "acknowledge_partial", "observed_state": digest}),
    ] {
        let request = source_edit_reconciliation_request(fields);
        let mut arguments = request
            .as_object()
            .unwrap()
            .iter()
            .flat_map(|(key, value)| {
                [
                    format!("--{}", key.replace('_', "-")),
                    value
                        .as_str()
                        .map_or_else(|| value.to_string(), str::to_owned),
                ]
            })
            .collect::<Vec<_>>();
        arguments.push("--dry-run".to_owned());
        let parsed = parse_invocation(&definition, &arguments).expect("complete variant");
        assert!(parsed.dry_run);
        assert_eq!(parsed.tool_args, request);
        tracedecay_daemon_protocol::parse_source_edit_arguments(
            tracedecay_tool_catalog::ApplicationSurfaceOperation::SourceEditReconcile,
            &parsed.tool_args,
        )
        .expect("canonical dispatcher accepts the selector and caller attestation");
        let decoded: tracedecay_contracts::source_edit::SourceEditReconcileSurfaceRequestV1 =
            serde_json::from_value(parsed.tool_args).expect("canonical request");
        assert_eq!(serde_json::to_value(decoded).unwrap(), request);
    }
}

#[test]
fn reconciliation_dry_runs_reject_missing_and_wrong_variant_fields() {
    let definition = def("source_edit_reconcile");
    let digest = format!("sha256:{}", "b".repeat(64));
    for fields in [
        json!({"disposition": "confirm_committed"}),
        json!({"disposition": "acknowledge_partial"}),
        json!({"disposition": "inspect", "committed_state": digest}),
        json!({"disposition": "confirm_unchanged", "observed_state": digest}),
        json!({"disposition": "unknown"}),
        json!({"disposition": "confirm_unchanged", "confirm": false}),
    ] {
        let request = source_edit_reconciliation_request(fields);
        assert!(
            tracedecay_daemon_protocol::parse_source_edit_arguments(
                tracedecay_tool_catalog::ApplicationSurfaceOperation::SourceEditReconcile,
                &request,
            )
            .is_err()
        );
        let error = parse_invocation(
            &definition,
            &[
                "--args".to_owned(),
                request.to_string(),
                "--dry-run".to_owned(),
            ],
        )
        .expect_err("the discriminator must match the branch being validated");
        assert!(error.to_string().contains("one complete request shape"));
    }
}

#[test]
fn canonicalizes_prefix_and_dashes() {
    assert_eq!(
        canonical_tool_name("tracedecay_search"),
        "tracedecay_search"
    );
    assert_eq!(canonical_tool_name("dead-code"), "tracedecay_dead_code");
}

#[test]
fn whole_payload_invocation_parses_without_a_tool_definition() {
    let parsed = parse_whole_payload_invocation_with_stdin(
        &[
            "--project".to_owned(),
            "/tmp/project".to_owned(),
            "--args".to_owned(),
            r#"{"format":"json","include_branch_diagnostics":false}"#.to_owned(),
            "--json".to_owned(),
        ],
        || panic!("inline JSON must not read stdin"),
    )
    .expect("whole-payload invocation")
    .expect("whole-payload fast path");

    assert_eq!(
        parsed.tool_args,
        json!({"format": "json", "include_branch_diagnostics": false})
    );
    assert_eq!(parsed.project.as_deref(), Some("/tmp/project"));
    assert!(parsed.raw_json);
    assert!(!parsed.dry_run);
    assert!(!parsed.show_help);
}

#[test]
fn multi_root_execute_accepts_its_emitted_continuation_object() {
    let digest = |byte: char| {
        tracedecay_domain::ManifestDigest::new(format!("sha256:{}", byte.to_string().repeat(64)))
            .expect("test digest")
    };
    let generation = tracedecay_domain::RootScopeOutcomeV1::new(
        digest('b'),
        tracedecay_domain::ScopeOutcome::<Option<tracedecay_domain::RootGenerationV1>>::Denied,
    )
    .expect("denied root generation");
    let emitted = tracedecay_contracts::MultiRootContinuationV1::new(
        digest('a'),
        vec![generation.clone()],
        vec![tracedecay_domain::RootScopeOutcomeV1::new(
            digest('b'),
            tracedecay_domain::ScopeOutcome::<Option<tracedecay_contracts::OpaqueCursor>>::Denied,
        )
        .expect("denied root cursor")],
        digest('c'),
        digest('d'),
        1,
    )
    .expect("page-zero continuation");
    let continuation = serde_json::to_value(emitted).expect("emitted continuation JSON");
    let arguments = json!({
        "scope_set_id": "scope-set.cli-replay",
        "scope_set_revision": 1,
        "scope_set_digest": format!("sha256:{}", "a".repeat(64)),
        "operation": {"kind": "query", "request": {}},
        "page": 1,
        "continuation": continuation
    });

    let parsed = parse_invocation_with_stdin(
        &def("multi_root_execute"),
        &["--args".to_owned(), arguments.to_string()],
        || panic!("inline JSON must not read stdin"),
    )
    .expect("the public CLI must replay the continuation emitted by page zero");

    assert_eq!(parsed.tool_args["continuation"], continuation);
}

#[test]
fn whole_payload_invocation_defers_schema_dependent_flags() {
    for args in [
        vec!["--query".to_owned(), "needle".to_owned()],
        vec!["--args".to_owned(), "{}".to_owned(), "--dry-run".to_owned()],
        vec!["--help".to_owned()],
    ] {
        assert!(
            parse_whole_payload_invocation_with_stdin(&args, || {
                panic!("schema-dependent invocations must not read stdin")
            })
            .expect("schema-dependent invocation detection")
            .is_none(),
            "{args:?} must retain the schema-driven path"
        );
    }

    for args in [
        vec!["--args".to_owned(), "-".to_owned(), "--help".to_owned()],
        vec!["--args".to_owned(), "-".to_owned(), "--dry-run".to_owned()],
        vec!["--dry-run".to_owned(), "--args".to_owned(), "-".to_owned()],
    ] {
        let mut stdin_reads = 0;
        assert!(
            parse_whole_payload_invocation_with_stdin(&args, || {
                stdin_reads += 1;
                Ok("{}".to_owned())
            })
            .expect("schema-dependent invocation detection")
            .is_none()
        );
        assert_eq!(
            stdin_reads, 0,
            "fast-path detection must leave stdin for the schema-driven parser: {args:?}"
        );
    }
}

#[test]
fn rejects_non_numeric_flag() {
    let d = def("search");
    let err = parse_invocation(
        &d,
        &["foo".to_string(), "--limit".to_string(), "abc".to_string()],
    )
    .unwrap_err();
    let msg = format!("{err}");
    assert!(
        msg.contains("number") || msg.contains("integer"),
        "got: {msg}"
    );
}

#[test]
fn args_escape_hatch_reads_at_file() {
    let d = def("search");
    let dir = tempfile::tempdir().unwrap();
    // Payload comfortably above Linux's 128 KiB MAX_ARG_STRLEN to prove
    // the @file path carries what a literal argv string cannot.
    let big = "x".repeat(200 * 1024);
    let path = dir.path().join("payload.json");
    std::fs::write(&path, format!(r#"{{"query":"{big}","limit":7}}"#)).unwrap();
    let parsed =
        parse_invocation(&d, &["--args".to_string(), format!("@{}", path.display())]).unwrap();
    assert_eq!(parsed.tool_args["limit"], json!(7));
    assert_eq!(
        parsed.tool_args["query"].as_str().map(str::len),
        Some(big.len())
    );
}

#[test]
fn args_escape_hatch_reads_stdin_dash() {
    let d = def("search");
    let parsed = parse_invocation_with_stdin(&d, &["--args".to_string(), "-".to_string()], || {
        Ok(r#"{"query":"stdin","limit":9}"#.to_string())
    })
    .unwrap();
    assert_eq!(parsed.tool_args, json!({ "query": "stdin", "limit": 9 }));
}

#[test]
fn args_escape_hatch_reads_bare_path() {
    // `--args` is a whole-payload arg, so a bare file path works without the
    // `@` sigil used by per-key file values.
    let d = def("search");
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("payload.json");
    std::fs::write(&path, r#"{"query":"bare","limit":4}"#).unwrap();
    let parsed = parse_invocation(&d, &["--args".to_string(), path.display().to_string()]).unwrap();
    assert_eq!(parsed.tool_args, json!({ "query": "bare", "limit": 4 }));
}

#[test]
fn args_escape_hatch_missing_bare_file_errors() {
    let d = def("search");
    let err = parse_invocation(
        &d,
        &[
            "--args".to_string(),
            "/nonexistent/tracedecay-args.json".to_string(),
        ],
    )
    .unwrap_err();
    let msg = format!("{err}");
    assert!(msg.contains("--args:"), "got: {msg}");
    assert!(msg.contains("readable file"), "got: {msg}");
    assert!(
        msg.contains("/nonexistent/tracedecay-args.json"),
        "got: {msg}"
    );
}

#[test]
fn args_escape_hatch_missing_at_file_errors() {
    let d = def("search");
    let err = parse_invocation(
        &d,
        &[
            "--args".to_string(),
            "@/nonexistent/tracedecay-args.json".to_string(),
        ],
    )
    .unwrap_err();
    let msg = format!("{err}");
    assert!(msg.contains("failed to read @"), "got: {msg}");
}

#[test]
fn reserved_flags_extracted() {
    let d = def("search");
    let parsed = parse_invocation(
        &d,
        &[
            "foo".to_string(),
            "--json".to_string(),
            "--project".to_string(),
            "/tmp/x".to_string(),
        ],
    )
    .unwrap();
    assert!(parsed.raw_json);
    assert_eq!(parsed.project.as_deref(), Some("/tmp/x"));
}

#[test]
fn array_value_collected_via_repetition() {
    let d = def("affected");
    let parsed = parse_invocation(
        &d,
        &[
            "--files".to_string(),
            "src/a.rs".to_string(),
            "--files".to_string(),
            "src/b.rs".to_string(),
        ],
    )
    .unwrap();
    // After parse, the second occurrence wraps into an array. finalize is
    // only called via the run path; here we just observe the merged shape.
    let files = &parsed.tool_args["files"];
    assert!(files.is_array(), "expected array, got {files}");
    let arr = files.as_array().unwrap();
    assert_eq!(arr.len(), 2);
}

#[test]
fn finalize_arrays_splits_csv() {
    let d = def("affected");
    let mut map = Map::new();
    map.insert("files".to_string(), json!("src/a.rs,src/b.rs,src/c.rs"));
    finalize_arrays(&d, &mut map);
    let arr = map["files"].as_array().unwrap();
    assert_eq!(arr.len(), 3);
    assert_eq!(arr[0], json!("src/a.rs"));
    assert_eq!(arr[2], json!("src/c.rs"));
}

#[test]
fn explicit_project_lcm_dispatch_allows_first_touch_init() {
    let profile_home = tempfile::tempdir().unwrap();
    let profile = &tracedecay_runtime_core::config::ProfileRoot::under_home(profile_home.path());
    // An explicit absolute --project must pass through untouched; a bare
    // `/tmp/project` is drive-relative on Windows and would be re-rooted on
    // the current drive, which is not the property under test.
    let project = if cfg!(windows) {
        r"C:\tmp\project"
    } else {
        "/tmp/project"
    };
    let dispatch = DaemonToolDispatch::project_scoped(
        profile,
        Some(project.to_string()),
        "tracedecay_lcm_status",
    );

    assert!(dispatch.allow_init);
    assert_eq!(dispatch.project_path, Some(PathBuf::from(project)));
}

#[test]
fn user_storage_scope_dispatch_never_invents_a_project_from_cwd() {
    let profile_home = tempfile::tempdir().unwrap();
    let profile = &tracedecay_runtime_core::config::ProfileRoot::under_home(profile_home.path());
    let dispatch = DaemonToolDispatch::for_tool(
        profile,
        None,
        "tracedecay_lcm_status",
        &mut json!({
            "provider": "claude",
            "storage_scope": "user",
        }),
    );

    assert_eq!(dispatch.project_path, None);
    assert!(!dispatch.allow_init);
}

const REGISTRY_READ_TOOLS: [&str; 3] = [
    "tracedecay_project_list",
    "tracedecay_project_search",
    "tracedecay_project_context",
];

/// An initialised root is one whose repository carries the `.git/`-side
/// identity marker and whose profile holds the shard it names (or a
/// path-local profile store); the repo-local `.tracedecay/tracedecay.db`
/// layout no longer exists.
fn mark_initialised_project(profile: &tracedecay_runtime_core::config::ProfileRoot, root: &Path) {
    tracedecay_runtime_core::storage::pin_fixture_repository_identity(root, "proj_dispatch")
        .expect("pin fixture repository identity");
    std::fs::create_dir_all(tracedecay_runtime_core::storage::profile_sharded_data_root(
        profile.data_dir(),
        "proj_dispatch",
    ))
    .expect("create fixture profile shard");
}

#[test]
fn registry_read_dispatch_stays_projectless_without_an_initialised_project() {
    let profile_home = tempfile::tempdir().unwrap();
    let profile = &tracedecay_runtime_core::config::ProfileRoot::under_home(profile_home.path());
    let uninitialised = tempfile::tempdir().expect("tempdir");
    let uninitialised_arg = uninitialised.path().to_string_lossy().into_owned();
    for tool_name in REGISTRY_READ_TOOLS {
        let dispatch = DaemonToolDispatch::for_tool(
            profile,
            Some(uninitialised_arg.clone()),
            tool_name,
            &mut json!({}),
        );
        assert_eq!(
            dispatch.project_path, None,
            "{tool_name}: an uninitialised --project must not become a project handshake"
        );
        assert!(!dispatch.allow_init, "{tool_name}");
        assert!(
            !uninitialised.path().join(".tracedecay").exists(),
            "{tool_name}: registry reads must never create a project store"
        );
    }

    // A project-bound tool keeps the explicit project and the daemon's
    // typed refusal for an uninitialised root.
    let project_bound = DaemonToolDispatch::for_tool(
        profile,
        Some(uninitialised_arg.clone()),
        "tracedecay_status",
        &mut json!({}),
    );
    assert_eq!(
        project_bound.project_path,
        Some(tracedecay_configuration::resolve_path(Some(
            uninitialised_arg.clone()
        )))
    );

    // An initialised explicit project still routes through that project so
    // the listing can mark it active.
    let initialised = tempfile::tempdir().expect("tempdir");
    mark_initialised_project(profile, initialised.path());
    let dispatch = DaemonToolDispatch::for_tool(
        profile,
        Some(initialised.path().to_string_lossy().into_owned()),
        "tracedecay_project_list",
        &mut json!({}),
    );
    assert_eq!(
        dispatch.project_path.as_deref(),
        Some(initialised.path()),
        "an initialised --project keeps the project route"
    );
    assert!(!dispatch.allow_init);
}

#[test]
fn registry_read_dispatch_hands_a_missing_explicit_project_to_the_daemon() {
    let profile_home = tempfile::tempdir().unwrap();
    let profile = &tracedecay_runtime_core::config::ProfileRoot::under_home(profile_home.path());
    // (a) A `--project` that does not exist is not "no project": it travels
    // verbatim so the daemon returns its typed project-route refusal, exactly
    // as it does for every project-scoped tool.
    let missing = tempfile::tempdir().expect("tempdir");
    let missing_path = missing.path().join("does-not-exist");
    let missing_arg = missing_path.to_string_lossy().into_owned();
    for tool_name in REGISTRY_READ_TOOLS {
        let mut args = json!({});
        let dispatch =
            DaemonToolDispatch::for_tool(profile, Some(missing_arg.clone()), tool_name, &mut args);
        assert_eq!(
            dispatch.project_path,
            Some(tracedecay_configuration::resolve_path(Some(
                missing_arg.clone()
            ))),
            "{tool_name}: a missing --project must not be silently dropped"
        );
        assert!(!dispatch.allow_init, "{tool_name}");
        assert_eq!(
            args,
            json!({}),
            "{tool_name}: a missing --project must not be seeded as a registry selector"
        );
    }
    let project_bound = DaemonToolDispatch::for_tool(
        profile,
        Some(missing_arg.clone()),
        "tracedecay_status",
        &mut json!({}),
    );
    assert_eq!(
        project_bound.project_path,
        DaemonToolDispatch::for_tool(
            profile,
            Some(missing_arg),
            "tracedecay_project_list",
            &mut json!({})
        )
        .project_path,
        "registry reads and project-scoped tools must agree on a missing --project"
    );
}

#[test]
fn registry_read_dispatch_honours_an_explicit_ambient_root_verbatim() {
    // (b) The ambient-root filter protects cwd discovery from walking into the
    // user profile; it must not erase a project the caller named explicitly.
    let home = tempfile::tempdir().expect("tempdir");
    let profile = &tracedecay_runtime_core::config::ProfileRoot::under_home(home.path());
    mark_initialised_project(profile, home.path());
    let home_arg = home.path().to_string_lossy().into_owned();
    assert!(
        profile.is_ambient_project_root(home.path()),
        "the profile home must be an ambient root"
    );
    let discovered = profile.discover_project_root(home.path());
    let explicit = DaemonToolDispatch::for_tool(
        profile,
        Some(home_arg),
        "tracedecay_project_list",
        &mut json!({}),
    );

    assert_eq!(
        discovered, None,
        "cwd discovery keeps filtering the ambient user profile"
    );
    assert_eq!(
        explicit.project_path.as_deref(),
        Some(home.path()),
        "an explicit initialised --project is the project connection even when ambient"
    );
    assert!(!explicit.allow_init);
}

#[test]
fn registry_context_dispatch_seeds_path_from_an_uninitialised_explicit_project() {
    let profile_home = tempfile::tempdir().unwrap();
    let profile = &tracedecay_runtime_core::config::ProfileRoot::under_home(profile_home.path());
    // (c) `project_context --project <uninitialised dir>` names the project to
    // describe: it becomes the `path` selector instead of a missing-parameter
    // refusal. Callers who already chose a selector keep it.
    let uninitialised = tempfile::tempdir().expect("tempdir");
    let uninitialised_arg = uninitialised.path().to_string_lossy().into_owned();
    let expected_path = tracedecay_configuration::resolve_path(Some(uninitialised_arg.clone()))
        .to_string_lossy()
        .into_owned();

    let mut seeded = json!({});
    let dispatch = DaemonToolDispatch::for_tool(
        profile,
        Some(uninitialised_arg.clone()),
        "tracedecay_project_context",
        &mut seeded,
    );
    assert_eq!(dispatch.project_path, None);
    assert!(!dispatch.allow_init);
    assert_eq!(seeded, json!({ "path": expected_path }));

    let mut explicit_path = json!({ "path": "/srv/other" });
    DaemonToolDispatch::for_tool(
        profile,
        Some(uninitialised_arg.clone()),
        "tracedecay_project_context",
        &mut explicit_path,
    );
    assert_eq!(explicit_path, json!({ "path": "/srv/other" }));

    let mut explicit_selector = json!({ "project_selector": { "project_id": "p1" } });
    DaemonToolDispatch::for_tool(
        profile,
        Some(uninitialised_arg.clone()),
        "tracedecay_project_context",
        &mut explicit_selector,
    );
    assert_eq!(
        explicit_selector,
        json!({ "project_selector": { "project_id": "p1" } })
    );

    // Only `project_context` reads a `path` selector; the listing tools stay
    // untouched.
    for tool_name in ["tracedecay_project_list", "tracedecay_project_search"] {
        let mut args = json!({});
        DaemonToolDispatch::for_tool(
            profile,
            Some(uninitialised_arg.clone()),
            tool_name,
            &mut args,
        );
        assert_eq!(args, json!({}), "{tool_name}");
    }

    // An initialised explicit project connects through the project instead,
    // and the daemon defaults `path` to the served root itself.
    let initialised = tempfile::tempdir().expect("tempdir");
    mark_initialised_project(profile, initialised.path());
    let mut args = json!({});
    let dispatch = DaemonToolDispatch::for_tool(
        profile,
        Some(initialised.path().to_string_lossy().into_owned()),
        "tracedecay_project_context",
        &mut args,
    );
    assert_eq!(dispatch.project_path.as_deref(), Some(initialised.path()));
    assert_eq!(args, json!({}));
}

#[test]
fn profile_scoped_session_refresh_dispatch_is_projectless() {
    let profile_home = tempfile::tempdir().unwrap();
    let profile = &tracedecay_runtime_core::config::ProfileRoot::under_home(profile_home.path());
    for tool_name in [
        "tracedecay_session_refresh_begin",
        "tracedecay_session_refresh_status",
        "tracedecay_session_refresh_cancel",
    ] {
        let dispatch = DaemonToolDispatch::for_tool(
            profile,
            Some("/explicit/project".to_owned()),
            tool_name,
            &mut json!({ "scope": { "kind": "profile" } }),
        );
        assert_eq!(dispatch.project_path, None, "{tool_name}");
        assert!(!dispatch.allow_init, "{tool_name}");

        let project_scoped = DaemonToolDispatch::for_tool(
            profile,
            Some("/explicit/project".to_owned()),
            tool_name,
            &mut json!({ "scope": { "kind": "project" } }),
        );
        assert_eq!(
            project_scoped.project_path,
            Some(tracedecay_configuration::resolve_path(Some(
                "/explicit/project".to_owned()
            ))),
            "{tool_name}"
        );
    }
    // A non-refresh tool with an object `scope` is not a profile request: it
    // keeps its explicit project.
    let dispatch = DaemonToolDispatch::for_tool(
        profile,
        Some("/explicit/project".to_owned()),
        "tracedecay_message_search",
        &mut json!({ "scope": { "kind": "profile" } }),
    );
    assert_eq!(
        dispatch.project_path,
        Some(tracedecay_configuration::resolve_path(Some(
            "/explicit/project".to_owned()
        )))
    );
}

// --- Validation gate and corrective-error contract ---

#[test]
fn unknown_key_errors_with_did_you_mean_and_valid_keys() {
    let d = def("search");
    let err = parse_invocation(
        &d,
        &[
            "--query".to_string(),
            "gamma".to_string(),
            "--limt".to_string(),
            "2".to_string(),
        ],
    )
    .unwrap_err();
    let msg = format!("{err}");
    assert!(msg.contains("unknown parameter `--limt`"), "got: {msg}");
    assert!(msg.contains("did you mean `--limit`?"), "got: {msg}");
    assert!(msg.contains("--query (required)"), "got: {msg}");
}

#[test]
fn invalid_enum_errors_with_allowed_values() {
    let d = def("gini");
    let err = parse_invocation(&d, &["--metric".to_string(), "bogus".to_string()]).unwrap_err();
    let msg = format!("{err}");
    assert!(msg.contains("`bogus` is not one of:"), "got: {msg}");
    assert!(msg.contains("complexity"), "got: {msg}");
    assert!(msg.contains("fan_in"), "got: {msg}");
}

/// The fact category vocabulary reaches the schema through a `$defs`
/// reference inside a nullable `anyOf`; client-side validation must resolve
/// it and reject an unknown value with the admitted list.
#[test]
fn invalid_ref_enum_errors_with_allowed_values() {
    let d = def("fact_store_add");
    let err = parse_invocation(
        &d,
        &[
            "--content".to_string(),
            "categorized fact".to_string(),
            "--category".to_string(),
            "pitfall".to_string(),
        ],
    )
    .unwrap_err();
    let msg = format!("{err}");
    assert!(msg.contains("`pitfall` is not one of:"), "got: {msg}");
    for admitted in [
        "general",
        "user_pref",
        "project",
        "tool",
        "decision",
        "code_area",
    ] {
        assert!(msg.contains(admitted), "missing `{admitted}` in: {msg}");
    }
}

#[test]
fn args_payload_missing_required_errors() {
    let d = def("search");
    let err =
        parse_invocation(&d, &["--args".to_string(), r#"{"limit":3}"#.to_string()]).unwrap_err();
    let msg = format!("{err}");
    assert!(
        msg.contains("missing required parameter `--query`"),
        "got: {msg}"
    );
}

#[test]
fn args_payload_wrong_type_errors() {
    let d = def("search");
    let err = parse_invocation(
        &d,
        &[
            "--args".to_string(),
            r#"{"query":["not","a","string"]}"#.to_string(),
        ],
    )
    .unwrap_err();
    let msg = format!("{err}");
    assert!(msg.contains("--query expects a JSON string"), "got: {msg}");
}

#[test]
fn args_payload_required_null_errors() {
    let d = def("search");
    let err =
        parse_invocation(&d, &["--args".to_string(), r#"{"query":null}"#.to_string()]).unwrap_err();
    let msg = format!("{err}");
    assert!(msg.contains("--query expects a JSON string"), "got: {msg}");
}

#[test]
fn args_payload_optional_null_is_absent() {
    let d = def("lcm_expand_query");
    let parsed = parse_invocation(
        &d,
        &[
            "--args".to_string(),
            r#"{"provider":"claude","session_id":"s1","prompt":"what changed?","query":null}"#
                .to_string(),
        ],
    )
    .unwrap();
    assert!(parsed.tool_args["query"].is_null());
}

#[test]
fn dispatch_routing_keys_bypass_unknown_key_gate() {
    // LCM response handles can target a separate live project, and
    // integration layers may forward cwd; these must keep flowing through the
    // gate.
    let d = def("fact_store_list");
    let parsed = parse_invocation(
        &d,
        &[
            "--args".to_string(),
            r#"{"response_handle_project_root":"/tmp/r","cwd":"/tmp"}"#.to_string(),
        ],
    )
    .unwrap();
    assert_eq!(
        parsed.tool_args["response_handle_project_root"],
        json!("/tmp/r")
    );
    assert_eq!(parsed.tool_args["cwd"], json!("/tmp"));
}

#[test]
fn lcm_storage_scope_flag_lands_in_tool_args_and_rejects_unknown_scopes() {
    let d = def("lcm_status");
    let parsed = parse_invocation(&d, &["--storage-scope".to_string(), "user".to_string()])
        .expect("storage scope flag should parse");
    assert_eq!(parsed.tool_args["storage_scope"], json!("user"));

    let err =
        parse_invocation(&d, &["--storage-scope".to_string(), "shared".to_string()]).unwrap_err();
    let msg = format!("{err}");
    assert!(msg.contains("`shared` is not one of:"), "got: {msg}");
    assert!(msg.contains("project"), "got: {msg}");
}

#[test]
fn comma_split_array_of_pairs_gets_corrective_error() {
    let d = def("multi_str_replace");
    let err = parse_invocation(
        &d,
        &[
            "--path".to_string(),
            "lib.rs".to_string(),
            "--replacements".to_string(),
            "alpha,gamma".to_string(),
        ],
    )
    .unwrap_err();
    let msg = format!("{err}");
    assert!(msg.contains("array of arrays"), "got: {msg}");
    assert!(msg.contains("--args -"), "got: {msg}");
}

#[test]
fn per_key_non_json_object_gets_corrective_type_error() {
    let d = def("message_search");
    let err = parse_invocation(
        &d,
        &[
            "--query".to_string(),
            "zeta".to_string(),
            "--project-selector".to_string(),
            "other".to_string(),
        ],
    )
    .unwrap_err();
    let msg = format!("{err}");
    assert!(msg.contains("expects a JSON object"), "got: {msg}");
    assert!(msg.contains("--args"), "got: {msg}");
}

#[test]
fn key_equals_value_form_accepted() {
    let d = def("search");
    let parsed =
        parse_invocation(&d, &["--query=foo".to_string(), "--limit=3".to_string()]).unwrap();
    assert_eq!(parsed.tool_args, json!({ "query": "foo", "limit": 3 }));
}

#[test]
fn fact_feedback_bare_helpful_flag_does_not_swallow_note_flag() {
    let d = def("fact_feedback");
    let parsed = parse_invocation(
        &d,
        &[
            "--fact-id".to_string(),
            "5".to_string(),
            "--action".to_string(),
            "helpful".to_string(),
            "--reason".to_string(),
            "great context".to_string(),
        ],
    )
    .unwrap();
    assert_eq!(
        parsed.tool_args,
        json!({ "fact_id": "5", "action": "helpful", "reason": "great context" })
    );
}

#[test]
fn bare_boolean_flag_before_next_flag_does_not_swallow_it() {
    let d = def("context");
    let parsed = parse_invocation(
        &d,
        &[
            "how".to_string(),
            "--include-code".to_string(),
            "--json".to_string(),
        ],
    )
    .unwrap();
    assert!(parsed.raw_json);
    assert_eq!(
        parsed.tool_args,
        json!({ "task": "how", "include_code": true })
    );
}

#[test]
fn boolean_flag_with_invalid_explicit_value_still_errors() {
    let d = def("context");
    let err = parse_invocation(
        &d,
        &[
            "how".to_string(),
            "--include-code".to_string(),
            "maybe".to_string(),
        ],
    )
    .unwrap_err();
    let msg = format!("{err}");
    assert!(msg.contains("expected a boolean"), "got: {msg}");
    assert!(msg.contains("--include-code true"), "got: {msg}");
}

#[test]
fn single_dash_known_flag_gets_did_you_mean() {
    let d = def("search");
    let err = parse_invocation(&d, &["-query".to_string(), "foo".to_string()]).unwrap_err();
    let msg = format!("{err}");
    assert!(msg.contains("did you mean `--query`?"), "got: {msg}");
}

#[test]
fn missing_required_error_includes_usage_example() {
    let d = def("search");
    let err = parse_invocation(&d, &[]).unwrap_err();
    let msg = format!("{err}");
    assert!(
        msg.contains("missing required parameter `--query`"),
        "got: {msg}"
    );
    assert!(msg.contains("tracedecay tool search --query"), "got: {msg}");
}

#[test]
fn dry_run_flag_remains_reserved_when_the_tool_does_not_declare_it() {
    let d = def("search");
    let parsed = parse_invocation(&d, &["foo".to_string(), "--dry-run".to_string()]).unwrap();
    assert!(parsed.dry_run);
    assert_eq!(parsed.tool_args, json!({ "query": "foo" }));
}

#[test]
fn dry_run_flag_is_forwarded_when_the_tool_declares_it() {
    let d = def("str_replace");
    let parsed = parse_invocation(
        &d,
        &[
            "--path".to_string(),
            "src/lib.rs".to_string(),
            "--old-str".to_string(),
            "old".to_string(),
            "--new-str".to_string(),
            "new".to_string(),
            "--dry-run".to_string(),
            "true".to_string(),
        ],
    )
    .unwrap();

    assert!(!parsed.dry_run);
    assert_eq!(parsed.tool_args["dry_run"], json!(true));
}

#[test]
fn unknown_tool_suggestion_finds_nearest_name() {
    let suggestion = nearest_tool_name("tracedecay_dead_coed", defs());
    assert_eq!(suggestion.as_deref(), Some("dead_code"));
}

#[test]
fn validation_skips_opaque_schemas() {
    // A definition without properties must be treated as opaque: no unknown
    // key rejection, so dynamic tools can't be bricked by the walker.
    let d = ToolDefinition {
        name: "tracedecay_opaque".to_string(),
        description: String::new(),
        input_schema: json!({ "type": "object" }),
        annotations: None,
        meta: None,
    };
    let parsed = parse_invocation(
        &d,
        &["--args".to_string(), r#"{"anything":"goes"}"#.to_string()],
    )
    .unwrap();
    assert_eq!(parsed.tool_args["anything"], json!("goes"));
}

#[test]
fn join_content_text_joins_warning_and_payload() {
    // A prepended warning block must not shadow the payload+metrics block;
    // the CLI historically printed only content[0].text and dropped this.
    let value = json!({
        "content": [
            { "type": "text", "text": "warning: index is stale" },
            { "type": "text", "text": "actual payload\ntracedecay_metrics: 123" }
        ]
    });
    assert_eq!(
        join_content_text(&value),
        "warning: index is stale\n\nactual payload\ntracedecay_metrics: 123"
    );
}

#[test]
fn join_content_text_routes_the_trailer_and_footer_to_stderr() {
    // `--format json` payloads are parsed from stdout as one document; the
    // stale-graph trailer and the token accounting are separate blocks that
    // must not trail the payload (run 34296614024: "Extra data: line 4
    // column 1").
    let value = json!({
        "content": [
            { "type": "text", "text": r#"{"code":[],"coverage":{"exact":"complete"}}"# },
            { "type": "text", "text": "\ncode_graph_freshness: stale, serving the last complete generation g.7" },
            { "type": "text", "text": "\ntracedecay_metrics: before=151600 after=3721" }
        ]
    });
    let stdout = join_content_text(&value);
    assert_eq!(stdout, r#"{"code":[],"coverage":{"exact":"complete"}}"#);
    assert!(serde_json::from_str::<Value>(&stdout).is_ok());
    assert_eq!(
        beside_result_blocks(&value),
        vec![
            "code_graph_freshness: stale, serving the last complete generation g.7".to_owned(),
            "tracedecay_metrics: before=151600 after=3721".to_owned(),
        ]
    );
    assert!(beside_result_blocks(&json!({ "content": [] })).is_empty());
}

#[test]
fn join_content_text_skips_empty_blocks() {
    let value = json!({
        "content": [
            { "type": "text", "text": "" },
            { "type": "text", "text": "payload" }
        ]
    });
    assert_eq!(join_content_text(&value), "payload");
}

#[test]
fn join_content_text_empty_when_no_content() {
    assert_eq!(join_content_text(&json!({})), "");
    assert_eq!(join_content_text(&json!({ "content": [] })), "");
}

/// `main` maps `Ok` to exit 0 and any `Err` to a failing `ExitCode`, so the
/// outcome these assertions inspect *is* the process exit status.
#[test]
fn successful_tool_result_exits_zero() {
    let markdown = json!({
        "content": [{ "type": "text", "text": "**success:** true\n**files:** []" }]
    });
    let json_success = json!({
        "content": [{
            "type": "text",
            "text": "{\"success\":true,\"files\":[]}"
        }],
        "isError": false
    });
    assert!(
        tool_result_process_outcome(&markdown, "tracedecay_str_replace").is_ok(),
        "a successful markdown tool result must keep exit 0"
    );
    assert!(
        tool_result_process_outcome(&json_success, "tracedecay_str_replace").is_ok(),
        "an explicit isError:false JSON result must keep exit 0"
    );
    let typed = json!({"success": true, "files": []});
    assert_eq!(
        rendered_tool_output(
            &ToolResult::new(markdown, Vec::new()).with_structured_result(typed.clone()),
            CliToolOutput::Text
        )
        .unwrap(),
        "**success:** true\n**files:** []"
    );
    let json_stdout = rendered_tool_output(
        &ToolResult::new(json_success.clone(), Vec::new()).with_structured_result(typed.clone()),
        CliToolOutput::Document,
    )
    .unwrap();
    // Compact `--json` escapes the nested `content[0].text` JSON string.
    // Parse the complete document back and compare it structurally instead of
    // searching for an unescaped substring that valid output cannot contain.
    assert!(
        !json_stdout.contains('\n'),
        "--json must be one compact line: {json_stdout}"
    );
    let reparsed: Value = serde_json::from_str(&json_stdout)
        .unwrap_or_else(|error| panic!("JSON stdout must itself be valid JSON: {error}"));
    assert_eq!(
        reparsed,
        json!({
            "content": json_success["content"],
            "isError": false,
            "structuredContent": typed,
        }),
        "JSON stdout is the tool result with the typed answer: {json_stdout}"
    );
}

#[test]
fn json_document_preserves_large_typed_listing() {
    let files = (0..2000)
        .map(|index| {
            json!({
                "path": format!("src/pipe_overflow_{index:04}.rs"),
                "symbols": 1,
                "bytes": 20
            })
        })
        .collect::<Vec<_>>();
    let typed = json!({ "count": 2000, "layout": "flat", "files": files });
    let result = ToolResult::new(
        json!({
            "content": [{
                "type": "text",
                "text": "## Files\nindexed files: 2000"
            }],
            "isError": false
        }),
        Vec::new(),
    )
    .with_structured_result(typed.clone());
    let compact = rendered_tool_output(&result, CliToolOutput::Document).unwrap();
    assert!(
        !compact.contains('\n'),
        "--json must stay one compact line: {compact}"
    );
    assert!(
        compact.len() > 65_536,
        "full --json must keep the typed listing above 64KiB: {}",
        compact.len()
    );
    let parsed: Value = serde_json::from_str(&compact).unwrap();
    assert_eq!(parsed["isError"], false);
    assert_eq!(parsed["structuredContent"], typed);
}

/// An answer rendered without its typed result cannot print the `--json`
/// document, rather than printing one with no `structuredContent`.
#[test]
fn json_answer_without_its_typed_result_is_refused() {
    let answer = ToolResult::new(
        json!({"content": [{"type": "text", "text": "ok"}]}),
        Vec::new(),
    );
    assert_eq!(
        rendered_tool_output(&answer, CliToolOutput::Document)
            .unwrap_err()
            .to_string(),
        "config error: the tool rendered its answer without its typed result"
    );
    assert_eq!(
        rendered_tool_output(&answer, CliToolOutput::Text).unwrap(),
        "ok"
    );
}

#[test]
fn application_error_tool_result_exits_nonzero() {
    // The exact envelope `tracedecay tool str_replace` returns for an
    // `old_str` that is not in the file: the payload is a normal result and
    // the daemon marks the outcome `isError`.
    let failed = json!({
        "content": [{
            "type": "text",
            "text": "{\"success\":false,\"message\":\"old_str not found in README.md\"}"
        }],
        "isError": true
    });
    let failed = ToolResult::new(failed, Vec::new());
    let stdout_json = rendered_tool_output(&failed, CliToolOutput::Document).unwrap();
    let stdout_text = rendered_tool_output(&failed, CliToolOutput::Text).unwrap();
    assert!(
        stdout_json.contains("old_str not found in README.md"),
        "{stdout_json}"
    );
    assert_eq!(
        serde_json::from_str::<Value>(&stdout_json).expect("tool output is valid JSON"),
        failed.value
    );
    assert_eq!(
        stdout_text,
        "{\"success\":false,\"message\":\"old_str not found in README.md\"}"
    );

    let error = tool_result_process_outcome(&failed.value, "tracedecay_str_replace")
        .expect_err("an application failure must fail the CLI process");
    // stderr names the refusal without scraping the payload already on stdout.
    assert_eq!(
        error.to_string(),
        "tracedecay_str_replace refused the request"
    );
}

/// A truthful *degraded* answer is not a failure. Retrieval lanes that report
/// themselves `unavailable` inside an otherwise successful payload, partial
/// coverage, and warming generations all keep exit 0, only an outcome the
/// daemon itself marked `isError` changes the status.
#[test]
fn typed_unavailable_coverage_inside_a_successful_result_stays_exit_zero() {
    let markdown = json!({
        "content": [{
            "type": "text",
            "text": "### Coverage\nPartial recall. Some retrieval lanes did not answer:\n\
                     - exact: unavailable (generation_rebuilding)\n\
                     - graph: unavailable (generation_rebuilding)"
        }]
    });
    let warming_json = json!({
        "content": [{
            "type": "text",
            "text": "{\"coverage\":\"partial\",\"exact\":\"unavailable\",\"reason\":\"generation_rebuilding\"}"
        }]
    });
    let nested_is_error = json!({
        "content": [{
            "type": "text",
            "text": "{\"isError\":true,\"message\":\"nested marker is not the daemon flag\"}"
        }]
    });
    assert!(
        tool_result_process_outcome(&markdown, "tracedecay_context").is_ok(),
        "a degraded but successfully reported answer must not fail the process"
    );
    assert!(
        tool_result_process_outcome(&warming_json, "tracedecay_context").is_ok(),
        "a JSON warming/partial payload without top-level isError must keep exit 0"
    );
    assert!(
        tool_result_process_outcome(&nested_is_error, "tracedecay_context").is_ok(),
        "only the daemon's top-level isError flag may change the process status"
    );
}

#[test]
fn a_diff_with_an_untested_symbol_fails_the_gate_and_names_it() {
    let payload = json!({
        "structuredContent": {
            "test_gate": {
                "verdict": "fail",
                "untested": ["parse", "save"]
            }
        }
    });
    let error = tool_result_process_outcome(&payload, "tracedecay_diff_context")
        .expect_err("an untested blast radius must fail the process");
    match error {
        tracedecay_domain::errors::TraceDecayError::ToolRefused(refusal) => {
            assert_eq!(refusal.code.as_deref(), Some("test_gate"));
            assert_eq!(
                refusal.reason.as_deref(),
                Some("untested blast radius: parse, save")
            );
        }
        other => panic!("expected a test-gate refusal, got {other}"),
    }
    let passing = json!({
        "structuredContent": { "test_gate": { "verdict": "pass", "untested": [] } }
    });
    assert!(tool_result_process_outcome(&passing, "tracedecay_diff_context").is_ok());
}

#[test]
fn typed_unavailable_coverage_keeps_its_payload_on_stdout() {
    let markdown = json!({
        "content": [{
            "type": "text",
            "text": "### Coverage\nPartial recall. Some retrieval lanes did not answer:\n\
                     - exact: unavailable (generation_rebuilding)\n\
                     - graph: unavailable (generation_rebuilding)"
        }]
    });
    let warming_json = json!({
        "content": [{
            "type": "text",
            "text": "{\"coverage\":\"partial\",\"exact\":\"unavailable\",\"reason\":\"generation_rebuilding\"}"
        }]
    });
    let typed =
        json!({"coverage": "partial", "exact": "unavailable", "reason": "generation_rebuilding"});
    assert!(
        rendered_tool_output(&ToolResult::new(markdown, Vec::new()), CliToolOutput::Text)
            .unwrap()
            .contains("unavailable (generation_rebuilding)"),
        "markdown stdout must keep the typed degraded payload"
    );
    assert!(
        rendered_tool_output(
            &ToolResult::new(warming_json, Vec::new()).with_structured_result(typed),
            CliToolOutput::Document
        )
        .unwrap()
        .contains("generation_rebuilding"),
        "JSON stdout must keep the typed warming payload"
    );
}

#[test]
fn application_error_without_a_json_message_still_exits_nonzero() {
    // Markdown-rendering handlers have no JSON `message` field; the status
    // still changes from top-level `isError`, and the rendered payload stays
    // on stdout instead of being scraped into stderr.
    let failed = json!({
        "content": [{ "type": "text", "text": "**success:** false\n**outcome:** failed" }],
        "isError": true
    });
    let rendered = ToolResult::new(failed.clone(), Vec::new());
    assert_eq!(
        rendered_tool_output(&rendered, CliToolOutput::Text).unwrap(),
        "**success:** false\n**outcome:** failed"
    );
    assert!(
        rendered_tool_output(&rendered, CliToolOutput::Document)
            .unwrap()
            .contains("**success:** false"),
        "JSON stdout must keep the exact markdown daemon payload"
    );

    let error = tool_result_process_outcome(&failed, "tracedecay_run_affected_tests")
        .expect_err("an application failure must fail the CLI process");
    assert_eq!(
        error.to_string(),
        "tracedecay_run_affected_tests refused the request"
    );
}

#[test]
fn application_problem_makes_the_tool_command_fail() {
    let profile_home = tempfile::tempdir().unwrap();
    let profile = &tracedecay_runtime_core::config::ProfileRoot::under_home(profile_home.path());
    let request_id = RequestId::new("request.cli.configuration-conflict").unwrap();
    let result = ApplicationSurfaceInvocationResult {
        operation: ApplicationSurfaceOperation::ConfigurationSet,
        binding_id: BindingId::new("binding.cli.configuration-set.v1").unwrap(),
        result: Err(ApplicationProblemEnvelope::new(
            ResultContractRef::new(SchemaId::new("schema.test.result").unwrap(), 1).unwrap(),
            request_id,
            ApplicationProblem::unavailable(
                SafeDiagnostic::new(
                    "configuration_revision_conflict",
                    "The expected configuration revision is stale",
                )
                .unwrap(),
            ),
        )
        .expect("construct canonical configuration conflict problem")),
        requested_format: RequestedOutputFormat::Json,
    };

    let error = print_cli_application_surface(
        profile,
        None,
        Instant::now() + Duration::from_secs(5),
        result,
        CliToolOutput::Document,
    )
    .expect_err("a canonical application problem must fail the CLI process");
    assert_eq!(
        error.to_string(),
        "tracedecay_configuration_set refused the request (configuration_revision_conflict): \
         The expected configuration revision is stale"
    );
}

#[test]
fn configuration_project_layer_requires_explicit_project_id() {
    let operation = ApplicationSurfaceOperation::ConfigurationSet;
    let parse = |payload: &Value| {
        let parsed = parse_whole_payload_invocation(&[
            "--args".to_owned(),
            payload.to_string(),
            "--json".to_owned(),
        ])
        .expect("whole-payload CLI arguments")
        .expect("whole-payload invocation");
        let (request, format, output) =
            cli_surface_invocation(operation.mcp_tool_name(), parsed.tool_args, parsed.raw_json)
                .expect("transport arguments");
        assert_eq!(format, RequestedOutputFormat::Json);
        assert_eq!(output, CliToolOutput::Document);
        parse_application_surface_request(operation, request)
            .map_err(ApplicationSurfaceAdapterError::into_trace_decay_error)
    };
    let mut payload = json!({
        "layer": {"kind": "project"},
        "key": "telemetry.timings.v1",
        "value": {"kind": "boolean", "value": true},
        "expected_revision": "revision.cli-project-layer",
        "idempotency_key": "configuration.cli-project-layer"
    });

    let error = parse(&payload).expect_err("a project layer requires its identity");
    assert_eq!(
        error.project_route_context(),
        Some((
            "application_surface_invalid_request",
            false,
            "application surface request does not match its reviewed schema: \
             configuration surface request is invalid: missing field `project_id`",
        )),
    );

    payload["layer"]["project_id"] = json!("project.cli-configuration");
    let request = parse(&payload).expect("the same request with a project id is valid");
    let tracedecay_daemon_protocol::ApplicationSurfaceRequest::Configuration(
        tracedecay_contracts::ConfigurationWireRequestV1::Set(request),
    ) = request
    else {
        panic!("configuration_set must retain its canonical request");
    };
    assert_eq!(serde_json::to_value(request).unwrap(), payload);
}

/// Documented read-only invocations from `tracedecay tool <name> --help`, each
/// paired with the `format: "json"` presentation key the help text advertises.
fn documented_json_invocations() -> Vec<(&'static str, Value)> {
    vec![
        ("tracedecay_storage_status", json!({})),
        // `health_read` takes no parameters at all, so the documented
        // invocation is the empty object on every transport.
        ("tracedecay_health_read", json!({})),
        ("tracedecay_git_status", json!({})),
        ("tracedecay_git_diff", json!({})),
        ("tracedecay_git_history", json!({"count": 3})),
        (
            "tracedecay_source_outline",
            json!({"file": "src/update_cmd.rs"}),
        ),
    ]
}

fn with_format(mut args: Value, format: &str) -> Value {
    args.as_object_mut()
        .expect("documented invocations are objects")
        .insert("format".to_owned(), json!(format));
    args
}

#[test]
fn documented_format_argument_never_reaches_the_reviewed_request() {
    for (tool_name, args) in documented_json_invocations() {
        let operation = ApplicationSurfaceOperation::from_tool_name(tool_name)
            .unwrap_or_else(|| panic!("{tool_name} is an application surface operation"));

        let (request, format, _) =
            cli_surface_invocation(tool_name, with_format(args.clone(), "json"), false)
                .unwrap_or_else(|error| {
                    panic!("{tool_name} rejected a documented argument: {error}")
                });
        assert_eq!(format, RequestedOutputFormat::Json, "{tool_name}");
        assert_eq!(request, args, "{tool_name}");

        parse_application_surface_request(operation, request).unwrap_or_else(|error| {
            panic!("{tool_name} did not match its reviewed schema: {error}")
        });
    }
}

/// One request the way each transport carries it. CLI and MCP share the
/// argument object, page controls included; HTTP carries the page in its
/// query string, so its body omits exactly the fields the query supplies.
struct TransportEquivalentRequest {
    tool_name: &'static str,
    arguments: Value,
    http_body: Value,
    http_page: PageRequest,
}

fn http_page(page_size: u32, cursor: Option<&str>) -> PageRequest {
    PageRequest::new(
        page_size,
        cursor.map(|cursor| OpaqueCursor::new(cursor).expect("cursor")),
    )
    .expect("page")
}

fn transport_equivalent_requests() -> Vec<TransportEquivalentRequest> {
    let mut requests: Vec<TransportEquivalentRequest> = documented_json_invocations()
        .into_iter()
        .map(|(tool_name, arguments)| TransportEquivalentRequest {
            tool_name,
            http_body: arguments.clone(),
            arguments,
            http_page: http_page(10, None),
        })
        .collect();
    // Diagnostics retains its shipped flat CLI/MCP shape, while HTTP accepts
    // the canonical request and carries page controls in the query.
    requests.push(TransportEquivalentRequest {
        tool_name: "tracedecay_diagnostics",
        arguments: json!({
            "scope": "file",
            "path": "src/update_cmd.rs",
            "maximum_diagnostics": 25,
            "cursor": "diagnostics-page-2",
        }),
        http_body: json!({"scope": {"file": "src/update_cmd.rs"}}),
        http_page: http_page(25, Some("diagnostics-page-2")),
    });
    // Callable-code continuations ride in `meta.cursor`; the HTTP query cursor
    // must be the same continuation, not a second channel.
    let symbol_search = json!({
        "query": "ApplicationSurfaceOperation",
        "scope": {"path_prefix": "src"},
        "lazy_index_ignored_dependencies": false,
        "meta": {"projection": "evidence", "order": "source_position"},
    });
    let mut symbol_search_arguments = symbol_search.clone();
    symbol_search_arguments["meta"]["cursor"] = json!("symbols-page-2");
    requests.push(TransportEquivalentRequest {
        tool_name: "tracedecay_code_symbol_search",
        arguments: symbol_search_arguments,
        http_body: symbol_search,
        http_page: http_page(10, Some("symbols-page-2")),
    });
    requests
}

/// The canonical session refresh request in both owner scopes. The daemon
/// decodes exactly this shape on every transport; the CLI and MCP arguments
/// are the HTTP body plus the presentation-only `format`.
fn session_refresh_equivalent_requests() -> Vec<TransportEquivalentRequest> {
    let session = json!({ "id": "session.refresh" });
    let target = json!({
        "temporal_mode": { "kind": "current" },
        "grain": "logical_message",
        "frontier": { "observed_through": 9, "committed_through": 4 }
    });
    let profile_scope = json!({ "kind": "profile" });
    let project_scope = json!({ "kind": "project" });
    let mut requests = Vec::new();
    for (tool_name, scope, session, handle) in [
        (
            "tracedecay_session_refresh_begin",
            profile_scope.clone(),
            session.clone(),
            Value::Null,
        ),
        (
            "tracedecay_session_refresh_status",
            profile_scope.clone(),
            session.clone(),
            json!("srh_profile"),
        ),
        (
            "tracedecay_session_refresh_cancel",
            profile_scope,
            session.clone(),
            json!("srh_profile"),
        ),
        (
            "tracedecay_session_refresh_begin",
            project_scope.clone(),
            session.clone(),
            Value::Null,
        ),
        (
            "tracedecay_session_refresh_status",
            project_scope,
            session,
            json!("srh_project"),
        ),
    ] {
        let body = json!({
            "scope": scope,
            "session": session,
            "source": { "scope": "codex" },
            "target": target,
            "handle": handle,
        });
        requests.push(TransportEquivalentRequest {
            tool_name,
            arguments: body.clone(),
            http_body: body,
            http_page: http_page(10, None),
        });
    }
    requests
}

/// The binding the daemon's composed catalog resolves for `tool_name` on
/// `surface`, for the default profile at the production protocol revision.
fn catalog_binding(surface: BindingSurface, tool_name: &str) -> Option<ResolvedBinding> {
    let operation = ApplicationSurfaceOperation::from_tool_name(tool_name)
        .unwrap_or_else(|| panic!("{tool_name} names no application operation"));
    CatalogBindingResolver::new(application_surface_catalog_ref().expect("application catalog"))
        .resolve_binding(
            surface,
            &BindingResolution {
                profile_id: ProfileId::new(tracedecay_contracts::APPLICATION_DEFAULT_PROFILE_ID)
                    .expect("default profile"),
                operation: SurfaceOperationName::new(operation.name_for_surface(surface))
                    .expect("operation name"),
                protocol_revision: 1,
                negotiated_features: std::collections::BTreeSet::new(),
            },
        )
}

/// The retained half of the transport equivalence: CLI and MCP normalize
/// through the shared argument adapter and, like the HTTP body, land on
/// `decode_request` for the exact operation. All three must decode the same
/// canonical `RetainedSurfaceRequestV1` and bind one request/result contract.
fn assert_retained_transports_decode_one_canonical_request(
    equivalent: &TransportEquivalentRequest,
    operation: tracedecay_contracts::RetainedSurfaceOperation,
) {
    let tool_name = equivalent.tool_name;
    let (cli_body, cli_format, _) = cli_surface_invocation(
        tool_name,
        with_format(equivalent.arguments.clone(), "json"),
        false,
    )
    .unwrap_or_else(|error| panic!("{tool_name} CLI normalization failed: {error}"));
    let mcp = adapt_application_tool_request(
        tool_name,
        with_format(equivalent.arguments.clone(), "json"),
    )
    .unwrap_or_else(|error| panic!("{tool_name} MCP normalization failed: {error}"));
    assert_eq!(cli_format, RequestedOutputFormat::Json, "{tool_name}");
    assert_eq!(
        mcp.requested_format,
        RequestedOutputFormat::Json,
        "{tool_name}"
    );

    let decoded = [
        (BindingSurface::Cli, cli_body),
        (BindingSurface::Mcp, mcp.request),
        (BindingSurface::Http, equivalent.http_body.clone()),
    ]
    .map(|(surface, body)| {
        let request = decode_retained_request(operation, body)
            .unwrap_or_else(|error| panic!("{tool_name} {surface:?} request: {error}"));
        assert_eq!(request.operation(), operation, "{tool_name} {surface:?}");
        let binding = catalog_binding(surface, tool_name)
            .unwrap_or_else(|| panic!("{tool_name} has no {surface:?} catalog binding"));
        (
            surface,
            serde_json::to_value(&request).expect("decoded request"),
            binding.request_schema,
            binding.result_schema,
        )
    });
    let (_, cli_request, cli_request_schema, cli_result_schema) = &decoded[0];
    let expected_scope = equivalent.arguments["scope"]["kind"]
        .as_str()
        .expect("fixture scope kind");
    assert_eq!(
        cli_request["request"]["scope"]["kind"], expected_scope,
        "{tool_name}: the canonical request must carry the owner scope unchanged"
    );
    for (surface, request, request_schema, result_schema) in &decoded[1..] {
        assert_eq!(
            request, cli_request,
            "{tool_name}: {surface:?} decoded a different canonical request than the CLI"
        );
        assert_eq!(
            request_schema, cli_request_schema,
            "{tool_name}: {surface:?} bound a different request contract than the CLI"
        );
        assert_eq!(
            result_schema, cli_result_schema,
            "{tool_name}: {surface:?} bound a different result contract than the CLI"
        );
    }
}

/// The same request, decoded by every transport, must reach the same reviewed
/// request and result contract as the same canonical
/// [`ApplicationSurfaceRequest`]. CLI and MCP decode through the shared
/// argument adapter; HTTP decodes through its own body-plus-query projection.
/// A transport that grew its own request shape would fail here before any
/// daemon was involved. Retained operations (the session refresh lifecycle in
/// both owner scopes) take the retained decoder for the same proof.
#[test]
fn cli_mcp_and_http_decode_one_canonical_request() {
    for equivalent in session_refresh_equivalent_requests() {
        let operation =
            tracedecay_contracts::RetainedSurfaceOperation::from_tool_name(equivalent.tool_name)
                .unwrap_or_else(|| panic!("{} is a retained operation", equivalent.tool_name));
        assert_retained_transports_decode_one_canonical_request(&equivalent, operation);
    }
    for equivalent in transport_equivalent_requests() {
        let tool_name = equivalent.tool_name;
        let operation = ApplicationSurfaceOperation::from_tool_name(tool_name)
            .unwrap_or_else(|| panic!("{tool_name} is an application surface operation"));

        let (cli_body, cli_format, _) = cli_surface_invocation(
            tool_name,
            with_format(equivalent.arguments.clone(), "json"),
            false,
        )
        .unwrap_or_else(|error| panic!("{tool_name} CLI normalization failed: {error}"));
        let mcp = adapt_application_tool_request(
            tool_name,
            with_format(equivalent.arguments.clone(), "json"),
        )
        .unwrap_or_else(|error| panic!("{tool_name} MCP normalization failed: {error}"));
        assert_eq!(cli_format, RequestedOutputFormat::Json, "{tool_name}");
        assert_eq!(
            mcp.requested_format,
            RequestedOutputFormat::Json,
            "{tool_name}"
        );

        let decoded = [
            (
                BindingSurface::Cli,
                parse_application_surface_request(operation, cli_body)
                    .unwrap_or_else(|error| panic!("{tool_name} CLI request: {error}")),
            ),
            (
                BindingSurface::Mcp,
                parse_application_surface_request(operation, mcp.request)
                    .unwrap_or_else(|error| panic!("{tool_name} MCP request: {error}")),
            ),
            (
                BindingSurface::Http,
                parse_http_application_surface_request(
                    operation,
                    equivalent.http_body.clone(),
                    &equivalent.http_page,
                )
                .unwrap_or_else(|error| panic!("{tool_name} HTTP request: {error}")),
            ),
        ];

        let mut contracts = Vec::new();
        for (surface, request) in decoded {
            let request_value = serde_json::to_value(&request).expect("decoded request");
            let dispatched = resolve_application_surface_dispatch_with_controls(
                surface,
                operation,
                RequestId::new(format!(
                    "request.{}.{}",
                    format!("{surface:?}").to_ascii_lowercase(),
                    operation.as_str()
                ))
                .expect("request id"),
                request,
                equivalent.http_page.clone(),
                None,
                CancellationSignal::active(format!("cancel.{}", operation.as_str()))
                    .expect("cancellation"),
                RequestedOutputFormat::Json,
            )
            .unwrap_or_else(|error| panic!("{tool_name} {surface:?} dispatch: {error}"));
            assert_eq!(
                serde_json::to_value(&dispatched.invocation.invocation.request)
                    .expect("dispatched request"),
                request_value,
                "{tool_name} {surface:?} dispatch must carry the decoded request unchanged"
            );
            contracts.push((
                surface,
                request_value,
                dispatched.invocation.request_schema.clone(),
                dispatched.invocation.result_schema.clone(),
            ));
        }
        let (_, cli_request, cli_request_schema, cli_result_schema) = &contracts[0];
        for (surface, request, request_schema, result_schema) in &contracts[1..] {
            assert_eq!(
                request, cli_request,
                "{tool_name}: {surface:?} decoded a different canonical request than the CLI"
            );
            assert_eq!(
                request_schema, cli_request_schema,
                "{tool_name}: {surface:?} bound a different request contract than the CLI"
            );
            assert_eq!(
                result_schema, cli_result_schema,
                "{tool_name}: {surface:?} bound a different result contract than the CLI"
            );
        }
    }
}

#[test]
fn json_flag_and_json_format_select_the_same_output() {
    let (flag_request, flag_format, _) =
        cli_surface_invocation("tracedecay_storage_status", json!({}), true).expect("flag");
    let (format_request, format_format, _) = cli_surface_invocation(
        "tracedecay_storage_status",
        json!({"format": "json"}),
        false,
    )
    .expect("format");

    assert_eq!(flag_format, RequestedOutputFormat::Json);
    assert_eq!(format_format, RequestedOutputFormat::Json);
    assert_eq!(flag_request, format_request);
}

#[test]
fn application_surface_rejects_invalid_output_formats() {
    for format in [json!("yaml"), json!(42), Value::Null] {
        let error = cli_surface_invocation(
            "tracedecay_storage_status",
            json!({"format": format}),
            false,
        )
        .expect_err("format outside the schema must fail");
        assert!(matches!(
            error,
            ApplicationSurfaceAdapterError::InvalidSurfaceRequest { .. }
        ));
    }
}

/// A `status` wait that ends `timed_out` is the retryable readiness refusal
/// the process exits 75 on, naming the last state; one that cannot reach its
/// state is the non-retryable refusal naming the reason; one that reached
/// exits 0.
#[test]
fn tool_status_exit_follows_the_wait_outcome() {
    let status = |wait: Value| {
        json!({
            "content": [{"type": "text", "text": "## Project Status"}],
            "structuredContent": {"wait": wait},
        })
    };
    let refusal = |wait: Value| {
        tool_result_process_outcome(&status(wait), "tracedecay_status")
            .expect_err("an unreached wait exits non-zero")
    };

    let timed_out = refusal(json!({"outcome": "timed_out", "last_state": "warming"}));
    assert!(matches!(
        &timed_out,
        TraceDecayError::ToolRefused(refusal)
            if refusal.code.as_deref() == Some(CODE_INDEX_READINESS_WAIT_TIMED_OUT)
    ));
    assert_eq!(
        timed_out.to_string(),
        format!(
            "tracedecay_status refused the request ({CODE_INDEX_READINESS_WAIT_TIMED_OUT}): \
             wait: timed_out; last state: warming"
        )
    );
    assert!(!timed_out.to_string().contains("reached"));
    assert_eq!(
        refusal(json!({"outcome": "unavailable", "reason": "scheduler_not_mounted"})).to_string(),
        format!(
            "tracedecay_status refused the request ({CODE_INDEX_READINESS_WAIT_UNAVAILABLE}): \
             wait_for cannot reach the requested state: scheduler_not_mounted"
        )
    );
    tool_result_process_outcome(&status(json!({"outcome": "reached"})), "tracedecay_status")
        .expect("a reached wait exits 0");
}

#[test]
fn tool_listing_has_no_catch_all_group() {
    let listing = render_tool_list(defs());
    let mut groups: BTreeMap<&str, usize> = BTreeMap::new();
    let mut current = None;
    for line in listing.lines() {
        if let Some(group) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
            current = Some(group);
        } else if line.starts_with("  ")
            && let Some(group) = current
        {
            *groups.entry(group).or_default() += 1;
        }
    }
    let listed: usize = groups.values().sum();
    assert_eq!(
        listed,
        defs().len(),
        "every tool is listed once: {groups:?}"
    );
    let ceiling = listed / 3;
    for (group, count) in &groups {
        assert!(
            *count <= ceiling,
            "group [{group}] holds {count} of {listed} tools, more than a third: {groups:?}"
        );
    }
}

#[test]
fn first_line_truncates_on_a_char_boundary() {
    let description = format!(
        "{}é tail that pushes the line past the width",
        "a".repeat(88)
    );
    let line = first_line(&description);
    assert!(line.chars().count() <= 90, "{line}");
    assert!(line.ends_with('…'), "{line}");
}
