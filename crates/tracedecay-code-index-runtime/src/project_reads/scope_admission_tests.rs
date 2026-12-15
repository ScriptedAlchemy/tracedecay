//! Checkout-identity admission coverage for the project code-graph read port.
//!
//! The port retains the `ResolvedScope` that was live at project open. A
//! request scope is resolved against live HEAD, so after any ordinary
//! `git switch` the two carry different branch labels (and therefore
//! different scope digests) while naming the same physical checkout. The
//! port must keep serving that checkout and must still deny a genuinely
//! different worktree.

use std::collections::BTreeSet;
use std::path::Path;
use std::process::Command;

use tempfile::TempDir;
use tracedecay_code_index::intake::content_digest;
use tracedecay_contracts::{
    CancellationContext, CapabilityGrantId, CapabilityGrantSnapshot, Deadline, DisclosureClass,
    RequestContext, RequestId, ResolvedScope,
};
use tracedecay_domain::{
    ActorId, FileOccurrenceId, LanguageId, ManifestDigest, ProjectId, RefId, SanitizedCodeFileV1,
    SnapshotFileDispositionV1, UtcMicros, WorktreeId,
};
use tracedecay_graph_query::{CodeGraphOpenPolicy, CodeGraphReadError, CodeGraphReadRequest};
use tracedecay_tool_catalog::{CapabilityId, UseCaseId};

use super::{VERIFIED_SOURCE_MAX_BYTES, checkout_source, project_code_graph_projection_read_port};
use crate::code_index_scheduler::{
    CodeIndexOwnerSignalsV1, CodeIndexSchedulerRegistryV1, LatestCompleteCodeIndexV1,
};

const PROJECT_ID: &str = "project.project-open-code-graph-scope";

#[test]
fn checkout_source_refuses_changed_and_oversized_file_bytes() {
    let root = TempDir::new().expect("fixture root");
    git(root.path(), &["init", "-q"]);
    let original = b"pub fn scope_anchor() -> u32 { 7 }\n";
    write(root.path(), "src/lib.rs", original);
    git(root.path(), &["add", "src/lib.rs"]);
    let occurrence = SanitizedCodeFileV1 {
        file_occurrence_id: FileOccurrenceId::new("file.source-proof").expect("file occurrence"),
        logical_path: "src/lib.rs".to_owned(),
        language: Some(LanguageId::new("rust").expect("language")),
        content_digest: content_digest(original),
        disposition: SnapshotFileDispositionV1::Present,
    };
    assert_eq!(
        checkout_source(root.path(), occurrence.clone())
            .expect("sealed source")
            .as_bytes(),
        original
    );
    write(
        root.path(),
        "src/lib.rs",
        b"pub fn scope_anchor() -> u32 { 8 }\n",
    );
    assert!(matches!(
        checkout_source(root.path(), occurrence.clone()),
        Err(CodeGraphReadError::Stale { .. })
    ));
    write(
        root.path(),
        "src/lib.rs",
        &vec![b' '; VERIFIED_SOURCE_MAX_BYTES + 1],
    );
    assert!(
        matches!(checkout_source(root.path(), occurrence), Err(CodeGraphReadError::Unavailable { detail }) if detail.contains("byte limit"))
    );
}

struct Fixture {
    root: TempDir,
    _store: TempDir,
    registry: CodeIndexSchedulerRegistryV1,
    /// The scope that was live when the route opened: the sealed label.
    retained_scope: ResolvedScope,
}

impl Fixture {
    async fn mount() -> Self {
        let root = TempDir::new().expect("fixture root");
        git(root.path(), &["init", "-q", "-b", "main"]);
        git(root.path(), &["config", "user.name", "TraceDecay Test"]);
        git(
            root.path(),
            &["config", "user.email", "tracedecay@example.invalid"],
        );
        write(
            root.path(),
            "src/lib.rs",
            b"pub fn scope_anchor() -> u32 { 7 }\n",
        );
        git(root.path(), &["add", "."]);
        git(root.path(), &["commit", "-qm", "fixture"]);

        let store = TempDir::new().expect("store root");
        let registry = CodeIndexSchedulerRegistryV1::new(1);
        registry
            .mount_worktree(project_id(), root.path(), store.path().to_path_buf())
            .await
            .expect("mount code-index scheduler");
        let latest = wait_for_ready_root_generation(&registry, root.path()).await;
        let generation = latest.generation();
        let snapshot = generation.snapshot();
        let retained_scope = ResolvedScope::new(
            generation.manifest().project_id.clone(),
            snapshot.repository.clone(),
            snapshot.worktree.clone().expect("worktree identity"),
            snapshot.reference.clone(),
        )
        .expect("resolved scope");

        Self {
            root,
            _store: store,
            registry,
            retained_scope,
        }
    }

    fn root(&self) -> &Path {
        self.root.path()
    }

    /// The same checkout under a branch label the retained scope has moved
    /// past, the shape every request has after an ordinary `git switch`.
    fn moved_label_scope(&self) -> ResolvedScope {
        ResolvedScope::new(
            self.retained_scope.project_id.clone(),
            self.retained_scope.repository_id.clone(),
            self.retained_scope.worktree_id.clone(),
            Some(RefId::new("refs/heads/moved-after-open").expect("moved reference")),
        )
        .expect("moved scope")
    }

    fn foreign_worktree_scope(&self) -> ResolvedScope {
        ResolvedScope::new(
            self.retained_scope.project_id.clone(),
            self.retained_scope.repository_id.clone(),
            WorktreeId::new("worktree.some-other-checkout").expect("worktree id"),
            self.retained_scope.reference.clone(),
        )
        .expect("foreign scope")
    }
}

/// A branch-label move on the same checkout must pass the port's scope
/// admission. This fixture runs a bare scheduler registry with no persistent
/// Grafeo activation authority, and interactive reads deliberately have no
/// in-memory fallback, so a fully served read is unreachable here and both
/// scopes terminate at the typed not-activated state. The assertion is the
/// admission decision itself: the moved label reaches activation (the same
/// terminal the retained scope gets) instead of the scope denial a foreign
/// worktree receives. The full served moved-label journey is proven against
/// real activation by
/// `code_index_scheduler::tests::serving::moved_reference_label_still_serves_the_exact_worktree_as_current`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn moved_branch_label_still_opens_the_exact_checkouts_graph_read() {
    let fixture = Fixture::mount().await;
    let port = project_code_graph_projection_read_port(
        fixture.registry.clone(),
        fixture.root().to_path_buf(),
        fixture.retained_scope.clone(),
    );
    let moved = fixture.moved_label_scope();
    assert_ne!(
        moved, fixture.retained_scope,
        "the moved label must produce a distinct full scope (label and digest)"
    );

    let retained_context = request_context(fixture.retained_scope.clone(), "retained-label");
    let retained_terminal = port
        .open(CodeGraphReadRequest::from_context(
            &retained_context,
            UtcMicros(1),
        ))
        .await
        .expect_err(
            "this fixture has no persistent activation, so even the retained scope stops there",
        );
    assert!(
        !matches!(retained_terminal, CodeGraphReadError::Denied),
        "the retained scope must never be scope-denied: {retained_terminal:?}"
    );

    let context = request_context(moved, "moved-label");
    let moved_terminal = port
        .open(CodeGraphReadRequest::from_context(&context, UtcMicros(1)))
        .await
        .expect_err("same fixture, same activation terminal");
    assert!(
        !matches!(moved_terminal, CodeGraphReadError::Denied),
        "a branch-label move on the same worktree must pass scope admission: {moved_terminal:?}"
    );
    assert_eq!(
        format!("{retained_terminal:?}"),
        format!("{moved_terminal:?}"),
        "the moved label must terminate exactly where the retained scope does"
    );

    fixture.registry.shutdown().await;
}

/// The fresh-enrollment journey defect this pins: a seated complete
/// generation stopped serving its exact scope the moment the next rebuild
/// started. A new tip commit drifts the checkout, the ready gate's currency
/// probe truthfully disproves the seat, and the background worker owns the
/// scheduler for its whole 10–15 minute pass, but the seat still holds the
/// last complete generation, and the serving contract ("retrieval serves the
/// last complete generation while the scheduler rebuilds") applies to graph
/// reads exactly as it does to search. The port must fall back to the seat
/// and terminate at the same activation terminal the ready path reaches in
/// this bare fixture (no persistent activation authority), never at the
/// `not ready for the exact project root` refusal that orphaned exact-scope
/// retrieval for entire regeneration windows.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_seated_generation_keeps_serving_its_exact_scope_while_the_scheduler_rebuilds() {
    let fixture = Fixture::mount().await;
    let port = project_code_graph_projection_read_port(
        fixture.registry.clone(),
        fixture.root().to_path_buf(),
        fixture.retained_scope.clone(),
    );

    // Baseline terminal: the ready path in this fixture stops at the typed
    // interactive-store terminal, not at scope or readiness refusals.
    let baseline_context = request_context(fixture.retained_scope.clone(), "seated-baseline");
    let baseline_terminal = port
        .open(CodeGraphReadRequest::from_context(
            &baseline_context,
            UtcMicros(1),
        ))
        .await
        .expect_err("this fixture has no persistent activation, so the ready path stops there");

    // Enter the rebuild window: the background worker owns the scheduler for
    // its whole pass while a new tip commit has already drifted the checkout.
    let scheduler = fixture
        .registry
        .scheduler_handle(fixture.root())
        .await
        .expect("scheduler handle");
    let (held_tx, held_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let lock_thread = std::thread::spawn(move || {
        let _guard = scheduler
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        held_tx.send(()).expect("signal scheduler lock held");
        let _ = release_rx.recv();
    });
    held_rx.recv().expect("scheduler lock acquired");
    write(
        fixture.root(),
        "src/lib.rs",
        b"pub fn scope_anchor() -> u32 { 8 }\n",
    );
    git(fixture.root(), &["add", "."]);
    git(
        fixture.root(),
        &["commit", "-qm", "tip commit during rebuild"],
    );

    // The defect preconditions, asserted: the ready gate abstains for the
    // whole window while the seat still holds the complete generation.
    assert!(
        fixture
            .registry
            .latest_complete_ready_decoded_for_root_scope(fixture.root(), &fixture.retained_scope)
            .await
            .is_none(),
        "a drifted checkout under a held scheduler must not be admitted as current"
    );
    assert!(
        fixture
            .registry
            .latest_complete_serving_for_scope(&fixture.retained_scope)
            .await
            .is_some(),
        "the last complete generation stays seated through the rebuild window"
    );

    let context = request_context(fixture.retained_scope.clone(), "rebuild-window");
    let during_terminal = port
        .open(CodeGraphReadRequest::from_context(&context, UtcMicros(1)))
        .await
        .expect_err("same fixture, same activation terminal");
    assert_eq!(
        format!("{during_terminal:?}"),
        format!("{baseline_terminal:?}"),
        "a rebuild window must serve the seated generation to the same activation \
         terminal as the ready path, never withdraw exact-scope serving"
    );

    release_tx.send(()).expect("release scheduler lock");
    lock_thread.join().expect("scheduler lock thread joins");
    fixture.registry.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_different_worktree_is_still_denied_the_retained_graph_read() {
    let fixture = Fixture::mount().await;
    let port = project_code_graph_projection_read_port(
        fixture.registry.clone(),
        fixture.root().to_path_buf(),
        fixture.retained_scope.clone(),
    );
    let context = request_context(fixture.foreign_worktree_scope(), "foreign-worktree");

    for policy in [
        CodeGraphOpenPolicy::AwaitRewarm,
        CodeGraphOpenPolicy::ResidentOnly,
    ] {
        let error = port
            .open(
                CodeGraphReadRequest::from_context(&context, UtcMicros(1)).with_open_policy(policy),
            )
            .await
            .expect_err("a different worktree identity cannot borrow this route's graph");
        assert!(
            matches!(error, CodeGraphReadError::Denied),
            "foreign checkout refusal must stay a typed denial: {error:?}"
        );
        let cancelled = request_context(fixture.retained_scope.clone(), "cancelled")
            .with_cancellation(
                CancellationContext::cancelled(
                    "cancellation.code-graph-scope-cancelled",
                    UtcMicros(1),
                )
                .expect("cancelled context"),
            );
        assert_eq!(
            port.open(
                CodeGraphReadRequest::from_context(&cancelled, UtcMicros(1))
                    .with_open_policy(policy)
            )
            .await
            .expect_err("cancelled admission"),
            CodeGraphReadError::Cancelled
        );
        let expired = request_context(fixture.retained_scope.clone(), "expired")
            .with_deadline(Deadline::new(UtcMicros(1)).expect("expired deadline"));
        assert_eq!(
            port.open(
                CodeGraphReadRequest::from_context(&expired, UtcMicros(1)).with_open_policy(policy)
            )
            .await
            .expect_err("expired admission"),
            CodeGraphReadError::TimedOut
        );
    }

    fixture.registry.shutdown().await;
}

fn project_id() -> ProjectId {
    ProjectId::new(PROJECT_ID).expect("project id")
}

fn request_context(scope: ResolvedScope, suffix: &str) -> RequestContext {
    let capability =
        CapabilityId::new("capability.project-open-code-graph-scope").expect("capability");
    let use_case = UseCaseId::new("use-case.project-open-code-graph-scope").expect("use case");
    let grant = CapabilityGrantSnapshot::new(
        CapabilityGrantId::new(format!("grant.code-graph-scope-{suffix}")).expect("grant"),
        1,
        digest::<ManifestDigest>('a'),
        ActorId::new("actor.code-graph-scope-issuer").expect("issuer"),
        UtcMicros(1),
        UtcMicros(i64::MAX),
        scope.clone(),
        BTreeSet::from([capability]),
        BTreeSet::from([use_case]),
        DisclosureClass::Evidence,
    )
    .expect("grant");
    RequestContext::new(
        ActorId::new("actor.code-graph-scope-requester").expect("requester"),
        scope,
        grant,
        RequestId::new(format!("request.code-graph-scope-{suffix}")).expect("request id"),
        Deadline::new(UtcMicros(i64::MAX)).expect("deadline"),
        CancellationContext::active(format!("cancellation.code-graph-scope-{suffix}"))
            .expect("cancellation"),
    )
    .expect("request context")
}

/// Read seats, never the publication broadcast. The worker announces a
/// generation before any seat installs it, so a wait that checks the seat and
/// then subscribes misses the one broadcast whenever it lands in that window.
/// The fresh ladder abstains until the graph-bearing generation is seated
/// (the lightweight text owner publishes first), and the decoded root-scope
/// gate the port uses can trail it, so both are re-read on every owner
/// signal, subscribed before the first read.
async fn wait_for_ready_root_generation(
    registry: &CodeIndexSchedulerRegistryV1,
    project_root: &Path,
) -> LatestCompleteCodeIndexV1 {
    let mut signals = CodeIndexOwnerSignalsV1::subscribe(registry, project_root).await;
    let latest = loop {
        if let Some(latest) = registry.latest_complete_fresh(project_root).await {
            break latest;
        }
        signals
            .changed()
            .await
            .expect("the registry outlives the fixture's owner signals");
    };
    let generation = latest.generation();
    let snapshot = generation.snapshot();
    let scope = ResolvedScope::new(
        generation.manifest().project_id.clone(),
        snapshot.repository.clone(),
        snapshot.worktree.clone().expect("worktree identity"),
        snapshot.reference.clone(),
    )
    .expect("resolved scope");
    loop {
        if let Some(ready) = registry
            .latest_complete_ready_decoded_for_root_scope(project_root, &scope)
            .await
        {
            break ready;
        }
        signals
            .changed()
            .await
            .expect("the registry outlives the fixture's owner signals");
    }
}

fn git(root: &Path, arguments: &[&str]) {
    let status = Command::new(
        tracedecay_runtime_core::git::try_git_program()
            .expect("absolute git executable should resolve"),
    )
    .current_dir(root)
    .args(arguments)
    .status()
    .expect("run git fixture command");
    assert!(
        status.success(),
        "git fixture command failed: {arguments:?}"
    );
}

fn write(root: &Path, logical_path: &str, contents: &[u8]) {
    let path = root.join(logical_path);
    std::fs::create_dir_all(path.parent().expect("fixture parent")).expect("create fixture parent");
    std::fs::write(path, contents).expect("write fixture file");
}

fn digest<T>(byte: char) -> T
where
    T: TryFrom<String>,
    <T as TryFrom<String>>::Error: std::fmt::Debug,
{
    T::try_from(format!("sha256:{}", byte.to_string().repeat(64))).expect("digest")
}
