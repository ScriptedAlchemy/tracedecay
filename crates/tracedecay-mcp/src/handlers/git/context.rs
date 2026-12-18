//! `tracedecay_diff_context`, `tracedecay_changelog`, `tracedecay_commit_context`, and `tracedecay_pr_context`.

use super::super::bounded_search::SetFlagOnDrop;
use super::super::dependency_hints;
use super::super::graph::user_line;
use super::affected::collect_verified_affected_test_files;
use super::pr_context_cursor::{
    PrContextCursorBinding, PrContextCursorComparison, decode_pr_context_cursor,
    encode_pr_context_cursor, pr_context_cursor_authority, pr_context_request_binding,
};
use super::shell::{
    classify_file_role, default_pr_base_ref, git_diff_file_changes, git_pr_comparison_controlled,
};
use super::*;
use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tracedecay_application::git_intelligence::{
    GitChangeSelection, NativeGitIntelligence, analyze_source_changes,
};
use tracedecay_code_extraction::LanguageRegistry;
use tracedecay_code_index::graph_projection::CodeGraphSymbolSummaryV1;
use tracedecay_contracts::git::{GIT_QUERY_DEFAULT_MAX_BYTES, GitHistoryRequest};
use tracedecay_contracts::retrieval::{
    ChangelogCompleteV1, ChangelogPartialV1, ChangelogSurfaceRequestV1, CoChangeUnavailableV1,
    CommitCategoryV1, CommitContextSummaryV1, CommitContextSurfaceRequestV1, CommitFileRoleV1,
    CommitSymbolEntryV1, CommitSymbolV1, ConfigSummaryKindV1, ConfigSummaryV1, DiffContextResultV1,
    DiffContextSurfaceRequestV1, GitComparedSymbolV1, GitContextSymbolV1, GitReadCompleteV1,
    GitReadPartialV1, GitReadUnavailableV1, MissingCoChangePartnerV1, PrAnalysisCoverageV1,
    PrContextCompleteV1, PrContextGraphPendingV1, PrContextSurfaceRequestV1,
    PrContextSymbolsUnavailableV1, PrCoverageSelectionV1, PrSelectionCoverageV1,
    PrSymbolChangesCompleteV1, PrSymbolEntryV1, PrSymbolPageV1, PrSymbolSelectionV1,
    SymbolChangesCompleteV1, SymbolChangesUnavailableV1,
};
use tracedecay_contracts::retrieval::{
    GitContextComparisonV1, GitContextFileComparisonV1, GitContextSourceCoverageV1,
    GitContextSourceGapV1, GitContextSourceSideV1,
};
use tracedecay_contracts::{InvocationAnalyticsV1, PrContextAnalyticsV1, PrContextStageTimingsV1};
use tracedecay_domain::{CanonicalRelationEdgeV1, RelationEdgeKindV1, SymbolOccurrenceId};
use tracedecay_domain::{GitDiffScopeV1, IndexPathPolicyV1};
use tracedecay_graph_query::VerifiedGraphQuery;
use tracedecay_runtime_core::cancellation::CancellationToken;
use tracedecay_runtime_core::git::GitCommandBounds;
use tracedecay_runtime_core::git::co_change::missing_co_change_partners;

const VERIFIED_GRAPH_MAX_SYMBOLS: usize = 500_000;
const VERIFIED_GRAPH_MAX_RELATIONS: usize = 2_000_000;

struct SemanticSymbolDiff {
    base_generation: String,
    head_generation: String,
    added: Vec<tracedecay_query::code_search::CodeIndexBranchSymbolV1>,
    removed: Vec<tracedecay_query::code_search::CodeIndexBranchSymbolV1>,
    modified: Vec<tracedecay_query::code_search::CodeIndexBranchSymbolV1>,
}

struct SemanticSymbolDiffUnavailable {
    reason: &'static str,
    retryable: bool,
}

impl SemanticSymbolDiffUnavailable {
    fn coverage(&self) -> SymbolChangesUnavailableV1 {
        SymbolChangesUnavailableV1 {
            status: GitReadUnavailableV1::Unavailable,
            reason: self.reason.to_owned(),
            retryable: self.retryable,
        }
    }
}

fn exact_local_branch(reference: &str, active_branch: Option<&str>) -> Option<String> {
    match reference {
        "HEAD" => active_branch.map(str::to_owned),
        reference if reference.starts_with("refs/heads/") => reference
            .strip_prefix("refs/heads/")
            .filter(|branch| !branch.is_empty())
            .map(str::to_owned),
        reference
            if !reference.is_empty()
                && !reference.starts_with("refs/")
                && !reference.contains(['~', '^', ':']) =>
        {
            Some(reference.to_owned())
        }
        _ => None,
    }
}

fn local_branch_read_reason(
    error: &tracedecay_contracts::branch_snapshots::LocalBranchSnapshotErrorV1,
) -> SemanticSymbolDiffUnavailable {
    use tracedecay_contracts::branch_snapshots::LocalBranchSnapshotErrorV1;
    let (reason, retryable) = match error {
        LocalBranchSnapshotErrorV1::InvalidReference { .. } => ("branch_ref_invalid", false),
        LocalBranchSnapshotErrorV1::NotFound { .. } => ("branch_ref_not_found", false),
        LocalBranchSnapshotErrorV1::RepositoryUnavailable => ("repository_unavailable", true),
        LocalBranchSnapshotErrorV1::ReferenceUnavailable { .. }
        | LocalBranchSnapshotErrorV1::EnumerationUnavailable => ("branch_refs_unavailable", true),
        LocalBranchSnapshotErrorV1::InvalidLimit => ("invalid_request", false),
        LocalBranchSnapshotErrorV1::CapacityExceeded { .. } => {
            ("branch_read_capacity_unavailable", true)
        }
        LocalBranchSnapshotErrorV1::Cancelled => ("cancelled", false),
        LocalBranchSnapshotErrorV1::TimedOut => ("timed_out", true),
    };
    SemanticSymbolDiffUnavailable { reason, retryable }
}

fn compared_symbol(
    symbol: &tracedecay_query::code_search::CodeIndexBranchSymbolV1,
) -> GitComparedSymbolV1 {
    GitComparedSymbolV1 {
        id: symbol.symbol_occurrence_id.as_str().to_owned(),
        name: symbol.name.clone(),
        qualified_name: symbol.qualified_name.clone(),
        kind: symbol.kind.clone(),
        file: symbol.file.clone(),
        content_digest: symbol.content_digest.clone(),
    }
}

async fn exact_semantic_symbol_diff(
    ctx: &McpToolContext<'_>,
    base_ref: &str,
    head_ref: &str,
    expected_base_revision: Option<&str>,
    expected_head_revision: Option<&str>,
    graph_generation: Option<&tracedecay_domain::CodeGenerationId>,
) -> std::result::Result<SemanticSymbolDiff, SemanticSymbolDiffUnavailable> {
    use tracedecay_query::code_search::{
        CODE_INDEX_BRANCH_DIFF_MAX_RESULTS_V1, CodeIndexBranchChangeV1,
        CodeIndexBranchDiffOutcomeV1, CodeIndexBranchDiffRequestV1,
        CodeIndexSearchUnavailableReasonV1,
    };

    let Some(base_branch) = exact_local_branch(base_ref, ctx.active_branch()) else {
        return Err(SemanticSymbolDiffUnavailable {
            reason: "exact_local_branch_required",
            retryable: false,
        });
    };
    let Some(head_branch) = exact_local_branch(head_ref, ctx.active_branch()) else {
        return Err(SemanticSymbolDiffUnavailable {
            reason: "exact_local_branch_required",
            retryable: false,
        });
    };
    let control = tracedecay_contracts::branch_snapshots::LocalBranchReadControlV1 {
        max_refs: 1,
        after: None,
        deadline: ctx.deadline().cloned(),
        cancellation: ctx.cancellation().cloned(),
    };
    let project_root = ctx.project_root().to_path_buf();
    let resolution_base = base_branch.clone();
    let resolution_head = head_branch.clone();
    let revisions = blocking_git_span_controlled(
        "semantic branch revisions",
        ctx.cancellation().cloned(),
        ctx.deadline().cloned(),
        move |_| {
            let base = tracedecay_query::native_git::local_branch_revision_controlled(
                &project_root,
                &resolution_base,
                &control,
            )?;
            let head = tracedecay_query::native_git::local_branch_revision_controlled(
                &project_root,
                &resolution_head,
                &control,
            )?;
            Ok::<_, tracedecay_contracts::branch_snapshots::LocalBranchSnapshotErrorV1>((
                base, head,
            ))
        },
    )
    .await
    .map_err(|_| SemanticSymbolDiffUnavailable {
        reason: "branch_read_failed",
        retryable: true,
    })?
    .map_err(|error| local_branch_read_reason(&error))?;
    if expected_base_revision.is_some_and(|expected| revisions.0.commit.as_str() != expected)
        || expected_head_revision.is_some_and(|expected| revisions.1.commit.as_str() != expected)
    {
        return Err(SemanticSymbolDiffUnavailable {
            reason: "comparison_revision_not_indexed_as_local_branch",
            retryable: false,
        });
    }
    let Some(executor) = ctx.code_index_branch_diff_executor() else {
        return Err(SemanticSymbolDiffUnavailable {
            reason: CodeIndexSearchUnavailableReasonV1::CapabilityUnavailable.as_str(),
            retryable: false,
        });
    };
    let base_reference = tracedecay_domain::RefId::new(format!("refs/heads/{base_branch}"))
        .map_err(|_| SemanticSymbolDiffUnavailable {
            reason: "branch_ref_invalid",
            retryable: false,
        })?;
    let head_reference = tracedecay_domain::RefId::new(format!("refs/heads/{head_branch}"))
        .map_err(|_| SemanticSymbolDiffUnavailable {
            reason: "branch_ref_invalid",
            retryable: false,
        })?;
    let mut cursor = None;
    let mut added = Vec::new();
    let mut removed = Vec::new();
    let mut modified = Vec::new();
    let (base_generation, head_generation) = loop {
        let outcome = executor(CodeIndexBranchDiffRequestV1 {
            graph_generation: graph_generation.cloned(),
            project_root: ctx.project_root().to_path_buf(),
            base_reference: base_reference.clone(),
            base_revision: revisions.0.commit.clone(),
            base_tree: revisions.0.tree.clone(),
            head_reference: head_reference.clone(),
            head_revision: revisions.1.commit.clone(),
            head_tree: revisions.1.tree.clone(),
            file_filter: None,
            kind_filter: None,
            limit: CODE_INDEX_BRANCH_DIFF_MAX_RESULTS_V1,
            cursor,
            authority: ctx.code_index_search_authority().cloned(),
            deadline: ctx.deadline().cloned(),
            cancellation: ctx.cancellation().cloned(),
        })
        .await;
        let (changes, generations, next) = match outcome {
            CodeIndexBranchDiffOutcomeV1::Complete(complete) => (
                complete.changes,
                (complete.base_generation, complete.head_generation),
                None,
            ),
            CodeIndexBranchDiffOutcomeV1::Partial(partial) => (
                partial.changes,
                (partial.base_generation, partial.head_generation),
                Some(partial.next_cursor),
            ),
            CodeIndexBranchDiffOutcomeV1::CursorRefused(mismatch) => {
                return Err(SemanticSymbolDiffUnavailable {
                    reason: mismatch.code(),
                    retryable: false,
                });
            }
            CodeIndexBranchDiffOutcomeV1::Unavailable(unavailable) => {
                let retryable = matches!(
                    unavailable.reason,
                    CodeIndexSearchUnavailableReasonV1::GenerationUnavailable
                        | CodeIndexSearchUnavailableReasonV1::CapacityUnavailable
                );
                return Err(SemanticSymbolDiffUnavailable {
                    reason: unavailable.reason.as_str(),
                    retryable,
                });
            }
        };
        for change in changes {
            match change {
                CodeIndexBranchChangeV1::Added { symbol } => added.push(symbol),
                CodeIndexBranchChangeV1::Removed { symbol } => removed.push(symbol),
                CodeIndexBranchChangeV1::Changed { head, .. } => modified.push(head),
            }
        }
        match next {
            Some(next) => cursor = Some(next),
            None => break generations,
        }
    };
    Ok(SemanticSymbolDiff {
        base_generation,
        head_generation,
        added,
        removed,
        modified,
    })
}

/// Resolve the immutable branch snapshot for the exact compared head. A
/// scheduler's revision label alone cannot prove that a dirty-worktree graph
/// contains the committed source.
pub(super) async fn pr_context_graph_matches_head(
    ctx: &McpToolContext<'_>,
    head_ref: &str,
    head_oid: &str,
    generation: &tracedecay_domain::CodeGenerationId,
) -> std::result::Result<bool, String> {
    exact_semantic_symbol_diff(
        ctx,
        head_ref,
        head_ref,
        Some(head_oid),
        Some(head_oid),
        Some(generation),
    )
    .await
    .map(|diff| diff.head_generation == generation.as_str())
    .map_err(|unavailable| unavailable.reason.to_owned())
}

fn symbol_path(symbol: &CodeGraphSymbolSummaryV1) -> Result<&str> {
    symbol
        .binding
        .as_ref()
        .and_then(|binding| binding.logical_path.as_deref())
        .ok_or_else(|| {
            TraceDecayError::project_route(
                "verified-code-graph-symbol-binding-incomplete",
                false,
                format!(
                    "symbol {} has no admitted logical file binding",
                    symbol.occurrence.as_str()
                ),
            )
        })
}

fn symbol_metadata(
    symbol: &CodeGraphSymbolSummaryV1,
) -> Result<&tracedecay_code_index::lineage::LineageSymbolRecordV1> {
    symbol.metadata.as_ref().ok_or_else(|| {
        TraceDecayError::project_route(
            "verified-code-graph-symbol-metadata-incomplete",
            false,
            format!(
                "symbol {} has no admitted lineage metadata",
                symbol.occurrence.as_str()
            ),
        )
    })
}

fn context_symbol(symbol: &CodeGraphSymbolSummaryV1) -> Result<GitContextSymbolV1> {
    let metadata = symbol_metadata(symbol)?;
    Ok(GitContextSymbolV1 {
        id: symbol.occurrence.as_str().to_owned(),
        name: metadata.simple_name.as_str().to_owned(),
        kind: metadata.kind.as_str().to_owned(),
        file: symbol_path(symbol)?.to_owned(),
        line: user_line(metadata.start_line),
    })
}

struct CoChangeEvidence {
    missing: Vec<MissingCoChangePartnerV1>,
    unavailable: Option<CoChangeUnavailableV1>,
}

pub(super) struct CancelGitReadOnDrop(
    pub(super) tracedecay_runtime_core::cancellation::CancellationToken,
);

impl Drop for CancelGitReadOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

async fn co_change_evidence(
    ctx: &McpToolContext<'_>,
    history: String,
    tree: String,
    changed_files: Vec<String>,
) -> CoChangeEvidence {
    let unavailable = |reason: String, retryable: bool| CoChangeEvidence {
        missing: Vec::new(),
        unavailable: Some(CoChangeUnavailableV1 { reason, retryable }),
    };
    let cancel = tracedecay_runtime_core::cancellation::CancellationToken::new();
    let _cancel_on_drop = CancelGitReadOnDrop(cancel.clone());
    let mut bounds = GitCommandBounds {
        cancel: Some(cancel.clone()),
        ..Default::default()
    };
    if let Some(deadline) = ctx.deadline() {
        let Some(remaining) = tracedecay_daemon_protocol::deadline_remaining(deadline) else {
            return unavailable("Git co-change request deadline exceeded".to_owned(), true);
        };
        bounds.deadline = bounds.deadline.min(std::time::Instant::now() + remaining);
    }
    let root = ctx.project_root().to_path_buf();
    let mut worker = std::pin::pin!(tracedecay_runtime_core::native_runtime::spawn_blocking(
        move || missing_co_change_partners(&root, &history, &tree, &changed_files, &bounds)
    ));
    let joined = match ctx.cancellation() {
        Some(signal) => tokio::select! {
            biased;
            joined = &mut worker => joined,
            () = signal.cancelled() => {
                cancel.cancel();
                worker.await
            }
        },
        None => worker.await,
    };
    match joined {
        Ok(Ok(partners)) => CoChangeEvidence {
            missing: partners
                .into_iter()
                .map(|partner| MissingCoChangePartnerV1 {
                    file: partner.file,
                    partner_of: partner.partner_of,
                    co_changes: partner.co_changes as u64,
                    partner_of_changes: partner.partner_of_changes as u64,
                })
                .collect(),
            unavailable: None,
        },
        Ok(Err(error)) => {
            let retryable = error.project_route_context().map_or(
                !matches!(&error, TraceDecayError::HostCliUnavailable { .. }),
                |context| context.1,
            );
            unavailable(error.to_string(), retryable)
        }
        Err(join_error) => unavailable(format!("co-change task failed: {join_error}"), true),
    }
}

struct BlastRow {
    name: String,
    id: SymbolOccurrenceId,
    is_test_marker: bool,
    file_is_test: bool,
    report: bool,
}

fn blast_row(symbol: &CodeGraphSymbolSummaryV1) -> Result<BlastRow> {
    let metadata = symbol_metadata(symbol)?;
    let path = symbol_path(symbol)?;
    Ok(BlastRow {
        name: metadata.simple_name.as_str().to_owned(),
        id: symbol.occurrence.clone(),
        is_test_marker: tracedecay_code_index::is_test_marker(metadata),
        file_is_test: tracedecay_code_index::is_test_file(path),
        report: matches!(
            metadata.kind.as_str(),
            "function"
                | "method"
                | "struct_method"
                | "abstract_method"
                | "constructor"
                | "arrow_function"
                | "procedure"
        ),
    })
}

/// Names in `rows` order that no test reaches when `complete` is true.
///
/// A counted symbol is reached when it lives in a test file, a test
/// annotation points at it, or a reached symbol calls or uses it. An
/// unfinished caller walk is `incomplete` and names nothing.
fn blast_test_gate(
    rows: &[BlastRow],
    calls: &[(&str, &str)],
    annotates: &[(&str, &str)],
    complete: bool,
) -> tracedecay_contracts::retrieval::TestGateV1 {
    use tracedecay_contracts::retrieval::TestGateV1;
    if !complete {
        return TestGateV1::incomplete();
    }
    let markers = rows
        .iter()
        .filter(|row| row.is_test_marker)
        .map(|row| row.id.as_str())
        .collect::<std::collections::HashSet<_>>();
    let mut reached = rows
        .iter()
        .filter(|row| row.file_is_test && row.report)
        .map(|row| row.id.as_str())
        .collect::<std::collections::HashSet<_>>();
    for (from, to) in annotates {
        if markers.contains(from) {
            reached.insert(*to);
        }
    }
    let mut frontier = reached.iter().copied().collect::<Vec<_>>();
    while let Some(caller) = frontier.pop() {
        for (from, to) in calls {
            if *from == caller && reached.insert(*to) {
                frontier.push(*to);
            }
        }
    }
    let untested = rows
        .iter()
        .filter(|row| row.report && !reached.contains(row.id.as_str()))
        .map(|row| row.name.clone())
        .collect::<Vec<_>>();
    if untested.is_empty() {
        TestGateV1::pass()
    } else {
        TestGateV1::fail(untested)
    }
}

fn all_symbols_in_files(
    graph: &VerifiedGraphQuery,
    files: &HashSet<String>,
) -> Result<Vec<CodeGraphSymbolSummaryV1>> {
    if files.is_empty() {
        return Ok(Vec::new());
    }
    let page = graph.symbols_in_logical_files_page(
        files,
        None,
        VERIFIED_GRAPH_MAX_SYMBOLS,
        VERIFIED_GRAPH_MAX_SYMBOLS,
    )?;
    if page.has_more {
        return Err(TraceDecayError::project_route(
            "verified-code-graph-symbol-budget-exhausted",
            false,
            "the requested Git context exceeds the verified graph symbol budget",
        ));
    }
    Ok(page.symbols)
}

/// Runs one synchronous gix span on the blocking pool.
///
/// Repo open, tree diff, status classification, and rev-walk are all
/// synchronous and unbounded on a large or pathological repository. Running
/// them inline on a runtime worker starves every other request sharing that
/// worker. The sharper problem makes the carried git dispatch deadline
/// unenforceable: a timeout can only preempt at an await point, so an inline
/// blocking call runs to completion regardless. Awaiting the blocking pool
/// restores exactly that composition, which `compute_pr_context` already
/// relied on.
async fn blocking_git_span<T, F>(label: &str, work: F) -> Result<T>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    tracedecay_runtime_core::native_runtime::spawn_blocking(work)
        .await
        .map_err(|join_error| TraceDecayError::Config {
            message: format!("git {label} task failed: {join_error}"),
        })
}

#[derive(Clone)]
struct BlockingGitWorkerState {
    cancelled: Arc<AtomicBool>,
    exited: Arc<AtomicBool>,
}

impl BlockingGitWorkerState {
    fn new() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            exited: Arc::new(AtomicBool::new(false)),
        }
    }
}

pub(super) async fn blocking_git_span_controlled<T, F>(
    label: &str,
    request_cancellation: Option<tracedecay_contracts::CancellationSignal>,
    request_deadline: Option<tracedecay_contracts::Deadline>,
    work: F,
) -> Result<T>
where
    F: FnOnce(&dyn Fn() -> bool) -> T + Send + 'static,
    T: Send + 'static,
{
    blocking_git_span_controlled_with_state(
        label,
        request_cancellation,
        request_deadline,
        BlockingGitWorkerState::new(),
        work,
    )
    .await
}

async fn blocking_git_span_controlled_with_state<T, F>(
    label: &str,
    request_cancellation: Option<tracedecay_contracts::CancellationSignal>,
    request_deadline: Option<tracedecay_contracts::Deadline>,
    state: BlockingGitWorkerState,
    work: F,
) -> Result<T>
where
    F: FnOnce(&dyn Fn() -> bool) -> T + Send + 'static,
    T: Send + 'static,
{
    let cancel_on_drop = SetFlagOnDrop::new(Arc::clone(&state.cancelled));
    let worker_cancelled = Arc::clone(&state.cancelled);
    let worker_exited = Arc::clone(&state.exited);
    let worker_request_cancellation = request_cancellation.clone();
    let worker_request_deadline = request_deadline.clone();
    let joined = tracedecay_runtime_core::native_runtime::spawn_blocking(move || {
        let _mark_exited = SetFlagOnDrop::new(worker_exited);
        let checkpoint = || {
            worker_cancelled.load(Ordering::Acquire)
                || worker_request_cancellation
                    .as_ref()
                    .is_some_and(tracedecay_contracts::CancellationSignal::is_cancelled)
                || worker_request_deadline.as_ref().is_some_and(|deadline| {
                    tracedecay_daemon_protocol::deadline_remaining(deadline).is_none()
                })
        };
        work(&checkpoint)
    })
    .await
    .map_err(|join_error| TraceDecayError::Config {
        message: format!("git {label} task failed: {join_error}"),
    })?;
    drop(cancel_on_drop);
    debug_assert!(state.exited.load(Ordering::Acquire));
    Ok(joined)
}

#[tracing::instrument(name = "mcp.git.diff_context.total", level = "trace", skip_all)]
pub async fn compute_diff_context<F>(
    ctx: &McpToolContext<'_>,
    graph: F,
    args: Value,
) -> Result<GraphToolCompletionV1>
where
    F: Future<Output = Result<VerifiedGraphQuery>>,
{
    let request: DiffContextSurfaceRequestV1 =
        decode_primitive_request(&args, "tracedecay_diff_context")?;
    let depth = clamped_depth(request.depth, 2, 10);
    let graph = graph.await?;
    ctx.verify_graph_scope(&graph)?;

    let mut modified_symbols: Vec<GitContextSymbolV1> = Vec::new();
    let mut modified_seen: HashSet<String> = HashSet::new();
    let mut blast: Vec<BlastRow> = Vec::new();
    let mut impacted_symbols: Vec<GitContextSymbolV1> = Vec::new();
    let mut impacted_seen: HashSet<String> = HashSet::new();
    let mut affected_tests: HashSet<String> = HashSet::new();
    let mut all_touched_files: Vec<String> = Vec::new();
    // Callers can (and in the wild do) pass the same path twice, e.g. when
    // synthesising the list from a directory walk that double-counts symlinked
    // or canonicalised entries. Dedup early so downstream loops don't emit
    // the same node N times for the same path.
    let files = unique_file_paths(request.files.iter().map(String::as_str));

    let requested_paths = files.iter().cloned().collect::<HashSet<_>>();
    let requested_symbols = {
        let _span = tracing::trace_span!("mcp.git.diff_context.symbols").entered();
        all_symbols_in_files(&graph, &requested_paths)?
    };

    // First pass: gather all modified symbols.
    let mut modified_ids: Vec<SymbolOccurrenceId> = Vec::new();
    for symbol in &requested_symbols {
        let path = symbol_path(symbol)?;
        all_touched_files.push(path.to_owned());
        // The occurrence identity is the generation-pinned deduplication key.
        if !modified_seen.insert(symbol.occurrence.as_str().to_owned()) {
            continue;
        }
        modified_symbols.push(context_symbol(symbol)?);
        blast.push(blast_row(symbol)?);
        modified_ids.push(symbol.occurrence.clone());
    }

    // Single multi-source BFS over the union of impact radii. Sharing a
    // `visited` set means each downstream node is walked at most once, even
    // when many modified symbols reach it through diamond dependencies, the
    // old per-symbol loop re-traversed the same subtree N times.
    let impacted = if modified_ids.is_empty() {
        tracedecay_code_index::graph_projection::CodeGraphImpactBatchV1 {
            impacted: Vec::new(),
            complete: true,
        }
    } else {
        {
            let _span = tracing::trace_span!("mcp.git.diff_context.impact").entered();
            graph.impact(
                &modified_ids,
                &[RelationEdgeKindV1::Calls, RelationEdgeKindV1::Uses],
                u32::try_from(depth).map_err(|error| TraceDecayError::Config {
                    message: format!("invalid diff context impact depth: {error}"),
                })?,
                PR_CONTEXT_MAX_IMPACT_NODES,
                PR_CONTEXT_MAX_IMPACT_EDGES,
            )?
        }
    };
    let impacted_paths = impacted
        .impacted
        .iter()
        .map(|impacted| symbol_path(&impacted.summary).map(str::to_owned))
        .collect::<Result<HashSet<_>>>()?;
    let annotation_paths = requested_paths
        .union(&impacted_paths)
        .cloned()
        .collect::<HashSet<_>>();
    let files_with_inline_tests = {
        let _span = tracing::trace_span!("mcp.git.diff_context.test_annotations").entered();
        graph.test_annotated_logical_files(
            &annotation_paths,
            VERIFIED_GRAPH_MAX_SYMBOLS,
            VERIFIED_GRAPH_MAX_RELATIONS,
        )?
    };
    let has_tests = |path: &str| {
        tracedecay_code_index::is_test_file(path) || files_with_inline_tests.contains(path)
    };
    for impacted_symbol in &impacted.impacted {
        let impacted_node = &impacted_symbol.summary;
        // Drop seeds: callers want impacted symbols distinct from the
        // modified ones, mirroring the old per-node `if impacted.id == node.id`.
        if modified_seen.contains(impacted_node.occurrence.as_str()) {
            continue;
        }
        if !impacted_seen.insert(impacted_node.occurrence.as_str().to_owned()) {
            continue;
        }
        impacted_symbols.push(context_symbol(impacted_node)?);
        blast.push(blast_row(impacted_node)?);
        let path = symbol_path(impacted_node)?;
        if has_tests(path) {
            affected_tests.insert(path.to_owned());
        }
    }

    let traversal = tracing::Instrument::instrument(
        collect_verified_affected_test_files(&graph, &files, depth, None),
        tracing::trace_span!("mcp.git.diff_context.affected"),
    )
    .await?;
    affected_tests.extend(traversal.test_distances.into_keys());

    let mut tests_sorted: Vec<String> = affected_tests.into_iter().collect();
    tests_sorted.sort();

    let co_change = tracing::Instrument::instrument(
        co_change_evidence(ctx, "HEAD".to_owned(), "HEAD".to_owned(), files.clone()),
        tracing::trace_span!("mcp.git.diff_context.co_change"),
    )
    .await;

    let touched_files = unique_file_paths(
        all_touched_files
            .iter()
            .map(String::as_str)
            .chain(files.iter().map(String::as_str)),
    );

    let mut caller_edges: Vec<CanonicalRelationEdgeV1> = Vec::new();
    let test_gate = if blast.is_empty() {
        if impacted.complete {
            tracedecay_contracts::retrieval::TestGateV1::pass()
        } else {
            tracedecay_contracts::retrieval::TestGateV1::incomplete()
        }
    } else {
        let ids = blast.iter().map(|row| row.id.clone()).collect::<Vec<_>>();
        let edges = graph.edges_among(
            &ids,
            &[RelationEdgeKindV1::Calls, RelationEdgeKindV1::Uses],
            PR_CONTEXT_MAX_IMPACT_EDGES,
        )?;
        caller_edges = edges;
        if !impacted.complete {
            tracedecay_contracts::retrieval::TestGateV1::incomplete()
        } else {
            let calls = caller_edges
                .iter()
                .map(|edge| (edge.from_occurrence.as_str(), edge.to_occurrence.as_str()))
                .collect::<Vec<_>>();
            let annotations = graph.callers_truncated(
                &ids,
                &[RelationEdgeKindV1::Annotates],
                PR_CONTEXT_MAX_IMPACT_EDGES,
            )?;
            let annotation_count = annotations.iter().map(Vec::len).sum::<usize>();
            if annotation_count >= PR_CONTEXT_MAX_IMPACT_EDGES {
                tracedecay_contracts::retrieval::TestGateV1::incomplete()
            } else {
                for annotation in annotations.iter().flatten() {
                    if tracedecay_code_index::is_test_marker(symbol_metadata(&annotation.neighbor)?)
                    {
                        blast.push(blast_row(&annotation.neighbor)?);
                    }
                }
                let annotates = annotations
                    .iter()
                    .flatten()
                    .map(|annotation| {
                        (
                            annotation.edge.from_occurrence.as_str(),
                            annotation.edge.to_occurrence.as_str(),
                        )
                    })
                    .collect::<Vec<_>>();
                blast_test_gate(&blast, &calls, &annotates, true)
            }
        }
    };
    let mut known_symbols = modified_symbols.clone();
    known_symbols.extend(impacted_symbols.iter().cloned());
    let signature_root = ctx.project_root().to_path_buf();
    let signature_symbols = modified_symbols.clone();
    let signature_edits = blocking_git_span("signature-edit", move || {
        crate::handlers::edit_check::signature_edits(
            &signature_root,
            &signature_symbols,
            &known_symbols,
            &caller_edges,
        )
    })
    .await??;
    let budget_tokens = request.budget_tokens;
    let mut result = DiffContextResultV1 {
        comparison: Some(GitContextComparisonV1::ProposedFiles),
        changed_files: files,
        modified_symbols,
        impacted_symbols_count: impacted_symbols.len(),
        impacted_symbols,
        impact_complete: impacted.complete,
        affected_tests: tests_sorted,
        missing_co_change_partners: co_change.missing,
        co_change_unavailable: co_change.unavailable,
        freshness: None,
        token_budget: None,
        test_gate,
        signature_edits,
    };
    if let Some(budget) = budget_tokens {
        let shares = crate::handlers::token_budget::quotas(budget, &[30, 40, 15, 15]);
        let sections = vec![
            crate::handlers::token_budget::trim_section(
                "modified_symbols",
                &mut result.modified_symbols,
                shares[0],
            )?,
            crate::handlers::token_budget::trim_section(
                "impacted_symbols",
                &mut result.impacted_symbols,
                shares[1],
            )?,
            crate::handlers::token_budget::trim_section(
                "affected_tests",
                &mut result.affected_tests,
                shares[2],
            )?,
            crate::handlers::token_budget::trim_section(
                "missing_co_change_partners",
                &mut result.missing_co_change_partners,
                shares[3],
            )?,
        ];
        result.impacted_symbols_count = result.impacted_symbols.len();
        result.token_budget = Some(crate::handlers::token_budget::cut(budget, sections)?);
    }
    Ok(graph_tool_completion(
        GraphToolResultV1::DiffContext(result),
        touched_files,
    ))
}

/// Changelog is git-first: the tree diff is the answer, and symbol enrichment
/// comes from `exact_semantic_symbol_diff`, which reports its own typed
/// coverage when the code index is unavailable. The computation therefore
/// takes no verified graph query at all, a repository that git itself refuses
/// must report its typed git error rather than whatever state the graph
/// projection mount is in.
#[tracing::instrument(name = "mcp.git.changelog.total", level = "trace", skip_all)]
pub async fn compute_changelog(
    ctx: &McpToolContext<'_>,
    args: Value,
) -> Result<GraphToolCompletionV1> {
    let ChangelogSurfaceRequestV1 { from_ref, to_ref } =
        decode_primitive_request(&args, "tracedecay_changelog")?;

    // Use gix to diff the two trees, off the request runtime's workers.
    let changes = {
        let project_root = ctx.project_root().to_path_buf();
        let from_ref = from_ref.clone();
        let to_ref = to_ref.clone();
        match tracing::Instrument::instrument(
            blocking_git_span("tree diff", move || {
                git_diff_file_changes(&project_root, &from_ref, &to_ref)
            }),
            tracing::trace_span!("mcp.git.changelog.diff"),
        )
        .await?
        {
            Ok(files) => files,
            Err(message) => {
                return Ok(graph_tool_completion(
                    GraphToolResultV1::Changelog(ChangelogResultV1::GitFailure(git_failure(
                        GitToolOperationV1::Diff,
                        message,
                    ))),
                    Vec::new(),
                ));
            }
        }
    };
    let changed_files: Vec<String> = changes.iter().map(|change| change.path.clone()).collect();
    let touched_files: Vec<String> = changed_files.clone();

    let symbol_diff = tracing::Instrument::instrument(
        exact_semantic_symbol_diff(ctx, &from_ref, &to_ref, None, None, None),
        tracing::trace_span!("mcp.git.changelog.symbol_diff"),
    )
    .await;
    let result = match symbol_diff {
        Ok(diff) => ChangelogResultV1::Complete(ChangelogCompleteV1 {
            status: GitReadCompleteV1::Complete,
            from_ref,
            to_ref,
            changed_file_count: changed_files.len(),
            changed_files,
            base_generation: diff.base_generation,
            head_generation: diff.head_generation,
            symbols_added: diff.added.iter().map(compared_symbol).collect(),
            symbols_removed: diff.removed.iter().map(compared_symbol).collect(),
            symbols_modified: diff.modified.iter().map(compared_symbol).collect(),
            symbol_changes_coverage: SymbolChangesCompleteV1 {
                status: GitReadCompleteV1::Complete,
            },
            freshness: None,
        }),
        Err(unavailable) => ChangelogResultV1::Partial(ChangelogPartialV1 {
            status: GitReadPartialV1::Partial,
            from_ref,
            to_ref,
            changed_file_count: changed_files.len(),
            changed_files,
            symbols_added: Vec::new(),
            symbols_removed: Vec::new(),
            symbols_modified: Vec::new(),
            symbol_changes_coverage: unavailable.coverage(),
            freshness: None,
        }),
    };
    Ok(graph_tool_completion(
        GraphToolResultV1::Changelog(result),
        touched_files,
    ))
}

/// Commit context reads selected Git source, so it does not await an unrelated
/// graph projection. Staged and worktree selection share the PR comparison owner.
#[tracing::instrument(name = "mcp.git.commit_context.total", level = "trace", skip_all)]
pub async fn compute_commit_context(
    ctx: &McpToolContext<'_>,
    args: Value,
) -> Result<GraphToolCompletionV1> {
    let request: CommitContextSurfaceRequestV1 =
        decode_primitive_request(&args, "tracedecay_commit_context")?;
    let staged_only = request.staged_only.unwrap_or(false);
    let controls = PrContextControls {
        deadline: ctx.deadline().cloned(),
        cancellation: ctx.cancellation().cloned(),
    };
    controls.checkpoint()?;
    let cancel = CancellationToken::new();
    let _cancel_on_drop = CancelGitReadOnDrop(cancel.clone());
    let deadline = ctx
        .deadline()
        .and_then(tracedecay_daemon_protocol::deadline_remaining)
        .map(|remaining| std::time::Instant::now() + remaining);
    let git = NativeGitIntelligence::new(
        ctx.project_root(),
        ctx.admitted_scope().repository_id.clone(),
        ctx.admitted_scope().worktree_id.clone(),
    )
    .with_execution_bounds(
        deadline,
        Some(cancel.clone()),
        GIT_QUERY_DEFAULT_MAX_BYTES as usize,
    );
    let policy = ctx.index_path_policy().clone();
    let mut work = std::pin::pin!(blocking_git_span_controlled(
        "commit source",
        controls.cancellation.clone(),
        controls.deadline.clone(),
        move |cancelled| commit_source_summary(&git, staged_only, &policy, cancelled)
    ));
    let summary = match ctx.cancellation() {
        Some(signal) => {
            tokio::select! { biased; result = &mut work => result, () = signal.cancelled() => { cancel.cancel(); work.await } }
        }
        None => work.await,
    }?;
    controls.checkpoint()?;
    match summary {
        Ok(summary) => {
            let touched = summary
                .changed_files
                .iter()
                .map(|file| file.file.clone())
                .collect();
            Ok(graph_tool_completion(
                GraphToolResultV1::CommitContext(CommitContextResultV1::Summary(Box::new(summary))),
                touched,
            ))
        }
        Err((operation, message)) => Ok(graph_tool_completion(
            GraphToolResultV1::CommitContext(CommitContextResultV1::GitFailure(git_failure(
                operation, message,
            ))),
            Vec::new(),
        )),
    }
}

fn commit_source_summary(
    git: &NativeGitIntelligence,
    staged_only: bool,
    policy: &IndexPathPolicyV1,
    cancelled: &dyn Fn() -> bool,
) -> std::result::Result<CommitContextSummaryV1, (GitToolOperationV1, String)> {
    let checkpoint = || {
        if cancelled() {
            return Err((
                GitToolOperationV1::Diff,
                "Commit source comparison cancelled or expired".to_owned(),
            ));
        }
        git.checkpoint()
            .map_err(|error| (GitToolOperationV1::Diff, error.to_string()))
    };
    checkpoint()?;
    let selection = if staged_only {
        GitChangeSelection::Diff(GitDiffScopeV1::Staged)
    } else {
        GitChangeSelection::HeadToWorktree
    };
    let comparison = git
        .compare_changes(&selection)
        .map_err(|error| (GitToolOperationV1::Diff, error.to_string()))?;
    let registry = LanguageRegistry::new();
    let mut file_roles = Vec::new();
    let mut symbols_by_role = BTreeMap::<GitFileRoleV1, Vec<CommitSymbolEntryV1>>::new();
    let mut gaps = Vec::new();
    for file in &comparison.files {
        checkpoint()?;
        let role = classify_file_role(&file.path, &HashSet::new());
        let mut provenance = GitContextFileComparisonV1 {
            change: file.change,
            previous_file: file.original_path.clone(),
            before_blob: file.old_blob.clone(),
            after_blob: file.new_blob.clone(),
        };
        let mut count = 0;
        match git.compare_file(&comparison, file, policy) {
            Ok(source) => {
                // A staged deletion can leave an untracked replacement whose
                // captured bytes equal HEAD. Only an admitted source read can
                // establish this net no-op; excluded/unreadable files retain
                // their inventory row and explicit gap.
                if matches!(
                    comparison.selection,
                    GitContextComparisonV1::HeadToWorktree { .. }
                ) && file.change == tracedecay_domain::GitChangeKindV1::Modified
                    && file.old_mode == file.new_mode
                    && source.before_blob == source.after_blob
                {
                    continue;
                }
                provenance.before_blob.clone_from(&source.before_blob);
                provenance.after_blob.clone_from(&source.after_blob);
                match analyze_source_changes(&registry, file, &source) {
                    Ok(analysis) => {
                        count = analysis.declarations.len();
                        if analysis.ambiguous_groups > 0 {
                            gaps.push(GitContextSourceGapV1 {
                                file: file.path.clone(),
                                reason: format!(
                                    "{} changed overload groups cannot be paired",
                                    analysis.ambiguous_groups
                                ),
                            });
                        }
                        if analysis.outside.is_some() {
                            gaps.push(GitContextSourceGapV1 { file: file.path.clone(), reason: "Changed text outside retained declarations; inspect the selected file diff.".to_owned() });
                        }
                        if role == GitFileRoleV1::Config {
                            if count > 0 {
                                symbols_by_role.entry(role).or_default().push(
                                    CommitSymbolEntryV1::ConfigSummary(ConfigSummaryV1 {
                                        file: file.path.clone(),
                                        kind: ConfigSummaryKindV1::ConfigSummary,
                                        config_keys: count,
                                    }),
                                );
                            }
                        } else {
                            for changed in analysis.declarations {
                                let (declaration, side) = match (changed.before, changed.after) {
                                    (_, Some(after)) => (after, GitContextSourceSideV1::After),
                                    (Some(before), None) => {
                                        (before, GitContextSourceSideV1::Before)
                                    }
                                    (None, None) => continue,
                                };
                                symbols_by_role.entry(role).or_default().push(
                                    CommitSymbolEntryV1::Symbol(CommitSymbolV1 {
                                        name: declaration.node.name,
                                        kind: declaration.node.kind.as_str().to_owned(),
                                        file: declaration.path,
                                        line: user_line(declaration.node.start_line),
                                        change: Some(changed.change),
                                        source_side: Some(side),
                                    }),
                                );
                            }
                        }
                    }
                    Err(reason) => gaps.push(GitContextSourceGapV1 {
                        file: file.path.clone(),
                        reason,
                    }),
                }
            }
            Err(error) => {
                if error.is_terminal() {
                    return Err((GitToolOperationV1::Diff, error.to_string()));
                }
                gaps.push(GitContextSourceGapV1 {
                    file: file.path.clone(),
                    reason: error.to_string(),
                });
            }
        }
        file_roles.push(CommitFileRoleV1 {
            file: file.path.clone(),
            role,
            symbols: count,
            comparison: Some(provenance),
        });
    }
    checkpoint()?;
    let recent_commits = git
        .history(&GitHistoryRequest {
            max_count: 5,
            first_parent: true,
            ..GitHistoryRequest::default()
        })
        .map_err(|error| (GitToolOperationV1::Log, error.to_string()))?
        .commits
        .into_iter()
        .map(|commit| commit.subject)
        .collect();
    checkpoint()?;
    let has_tests = file_roles
        .iter()
        .any(|file| file.role == GitFileRoleV1::Test);
    let has_source = file_roles
        .iter()
        .any(|file| file.role == GitFileRoleV1::Source);
    let category = if file_roles.is_empty() {
        None
    } else {
        Some(match (has_source, has_tests) {
            (true, true) => CommitCategoryV1::SourceAndTests,
            (true, false) => CommitCategoryV1::Source,
            (false, true) => CommitCategoryV1::Test,
            (false, false) => CommitCategoryV1::Chore,
        })
    };
    let summary = if file_roles.is_empty() {
        if staged_only {
            "No staged changes.".to_owned()
        } else {
            "No HEAD-to-working-tree changes.".to_owned()
        }
    } else {
        format!(
            "{} changed file(s); {} changed declaration/config entries",
            file_roles.len(),
            symbols_by_role.values().map(Vec::len).sum::<usize>()
        )
    };
    let source_coverage = GitContextSourceCoverageV1 {
        complete: gaps.is_empty() && !comparison.coverage.leaves_state_unread(),
        git: comparison.coverage.clone(),
        gaps,
        consistency: comparison.consistency(),
    };
    Ok(CommitContextSummaryV1 {
        comparison: Some(comparison.selection),
        source_coverage: Some(source_coverage),
        changed_files: file_roles,
        symbols_by_role,
        suggested_category: category,
        recent_commits,
        summary,
        freshness: None,
    })
}

const PR_CONTEXT_DEFAULT_SYMBOLS: usize = 200;
const PR_CONTEXT_MAX_SYMBOLS: usize = 500;
const PR_CONTEXT_MAX_IMPACT_NODES: usize = 1_000;
const PR_CONTEXT_MAX_IMPACT_EDGES: usize = 2_000;
const PR_CONTEXT_MAX_IMPACT_BYTES: usize = 2 * 1024 * 1024;

#[derive(Clone)]
pub(super) struct PrContextControls {
    pub(super) deadline: Option<tracedecay_contracts::Deadline>,
    pub(super) cancellation: Option<tracedecay_contracts::CancellationSignal>,
}

impl PrContextControls {
    pub(super) fn checkpoint(&self) -> Result<()> {
        if self
            .cancellation
            .as_ref()
            .is_some_and(tracedecay_contracts::CancellationSignal::is_cancelled)
        {
            return Err(TraceDecayError::project_route(
                "pr_context_cancelled",
                true,
                "PR context was cancelled",
            ));
        }
        if self.deadline.as_ref().is_some_and(|deadline| {
            tracedecay_daemon_protocol::deadline_remaining(deadline).is_none()
        }) {
            return Err(TraceDecayError::project_route(
                "tool_dispatch_deadline_exceeded",
                true,
                "PR context exceeded its dispatch deadline",
            ));
        }
        Ok(())
    }
}

fn elapsed_micros(started: std::time::Instant) -> u64 {
    tracedecay_runtime_core::tracedecay::saturating_duration_micros(started.elapsed())
}

fn pr_context_impact_snapshot(
    graph: &VerifiedGraphQuery,
    seed_nodes: &[CodeGraphSymbolSummaryV1],
    max_depth: usize,
    prior_budget: PrContextImpactBudget,
    controls: &PrContextControls,
) -> Result<PrContextImpact> {
    let mut impact = PrContextImpact {
        nodes_admitted: prior_budget.nodes_admitted,
        direct_call_edges_admitted: prior_budget.direct_call_edges_admitted,
        bytes_admitted: prior_budget.bytes_admitted,
        ..PrContextImpact::default()
    };
    let mut visited = HashSet::new();
    let mut frontier = Vec::new();
    for node in seed_nodes {
        let bytes = pr_context_node_bytes(node);
        if impact.nodes_admitted >= PR_CONTEXT_MAX_IMPACT_NODES
            || impact.bytes_admitted.saturating_add(bytes) > PR_CONTEXT_MAX_IMPACT_BYTES
        {
            impact.partial = true;
            continue;
        }
        impact.bytes_admitted = impact.bytes_admitted.saturating_add(bytes);
        impact.nodes_admitted = impact.nodes_admitted.saturating_add(1);
        visited.insert(node.occurrence.clone());
        frontier.push(node.occurrence.clone());
        impact.nodes.push(node.clone());
    }
    if frontier.is_empty() {
        return Ok(impact);
    }
    let remaining_edges =
        PR_CONTEXT_MAX_IMPACT_EDGES.saturating_sub(impact.direct_call_edges_admitted);
    let remaining_nodes = PR_CONTEXT_MAX_IMPACT_NODES.saturating_sub(impact.nodes_admitted);
    if remaining_edges == 0 || remaining_nodes == 0 {
        impact.partial = true;
        return Ok(impact);
    }
    controls.checkpoint()?;
    let incoming_calls = graph.callers(&frontier, &[RelationEdgeKindV1::Calls], remaining_edges)?;
    for edge in incoming_calls.into_iter().flatten() {
        controls.checkpoint()?;
        let bytes = pr_context_edge_bytes(&edge);
        if impact.bytes_admitted.saturating_add(bytes) > PR_CONTEXT_MAX_IMPACT_BYTES {
            impact.partial = true;
            break;
        }
        impact.bytes_admitted = impact.bytes_admitted.saturating_add(bytes);
        impact.direct_call_edges_admitted = impact.direct_call_edges_admitted.saturating_add(1);
        impact.incoming_calls.push(edge);
    }
    let depth = u32::try_from(max_depth).map_err(|error| TraceDecayError::Config {
        message: format!("invalid PR context impact depth: {error}"),
    })?;
    let graph_impact = graph.impact(
        &frontier,
        &[RelationEdgeKindV1::Calls, RelationEdgeKindV1::Uses],
        depth,
        remaining_nodes,
        remaining_edges,
    )?;
    impact.partial |= !graph_impact.complete;
    for impacted in graph_impact.impacted {
        controls.checkpoint()?;
        if !visited.insert(impacted.summary.occurrence.clone()) {
            continue;
        }
        let bytes = pr_context_node_bytes(&impacted.summary);
        if impact.bytes_admitted.saturating_add(bytes) > PR_CONTEXT_MAX_IMPACT_BYTES {
            impact.partial = true;
            continue;
        }
        impact.bytes_admitted = impact.bytes_admitted.saturating_add(bytes);
        impact.nodes_admitted = impact.nodes_admitted.saturating_add(1);
        impact.nodes.push(impacted.summary);
    }
    Ok(impact)
}

#[derive(Clone, Copy, Default)]
struct PrContextImpactBudget {
    nodes_admitted: usize,
    direct_call_edges_admitted: usize,
    bytes_admitted: usize,
}

#[derive(Default)]
struct PrContextImpact {
    nodes: Vec<CodeGraphSymbolSummaryV1>,
    incoming_calls: Vec<tracedecay_code_index::graph_projection::CodeGraphSemanticEdgeV1>,
    nodes_admitted: usize,
    direct_call_edges_admitted: usize,
    bytes_admitted: usize,
    partial: bool,
}

fn pr_context_node_bytes(node: &CodeGraphSymbolSummaryV1) -> usize {
    node.occurrence
        .as_str()
        .len()
        .saturating_add(node.metadata.as_ref().map_or(0, |metadata| {
            metadata
                .simple_name
                .len()
                .saturating_add(metadata.qualified_name.len())
                .saturating_add(metadata.signature.as_ref().map_or(0, String::len))
        }))
        .saturating_add(
            node.binding
                .as_ref()
                .and_then(|binding| binding.logical_path.as_ref())
                .map_or(0, String::len),
        )
}

fn pr_context_edge_bytes(
    edge: &tracedecay_code_index::graph_projection::CodeGraphSemanticEdgeV1,
) -> usize {
    edge.edge
        .from_occurrence
        .as_str()
        .len()
        .saturating_add(edge.edge.to_occurrence.as_str().len())
        .saturating_add("calls".len())
}

pub(super) fn graph_enrichment_is_transient(error: &TraceDecayError) -> bool {
    matches!(
        error.project_route_context(),
        Some(("code-graph-unavailable" | "code-graph-stale", true, _))
    )
}

const PR_CONTEXT_GRAPH_PENDING_MESSAGE: &str = "Verified graph results pending while the generation warms; Git comparison results are available.";
const PR_CONTEXT_HEAD_GENERATION_MISMATCH_MESSAGE: &str =
    "Git comparison is available, but the verified graph is not the compared head generation.";
const PR_CONTEXT_SYMBOLS_UNAVAILABLE_MESSAGE: &str =
    "Git comparison is available, but exact base/head symbol comparison is unavailable.";

/// The git comparison every PR-context outcome reports.
struct PrContextGitEvidence {
    base: String,
    head: String,
    base_oid: String,
    head_oid: String,
    merge_base: String,
    commits: Vec<GitCommitSubjectV1>,
    changes: Vec<GitFileChangeV1>,
    co_change: CoChangeEvidence,
}

impl PrContextGitEvidence {
    fn symbols_unavailable(
        self,
        message: &str,
        graph_generation: String,
        coverage: SymbolChangesUnavailableV1,
    ) -> PrContextResultV1 {
        PrContextResultV1::SymbolsUnavailable(Box::new(PrContextSymbolsUnavailableV1 {
            status: GitReadPartialV1::Partial,
            message: message.to_owned(),
            base: self.base,
            head: self.head,
            base_oid: self.base_oid,
            head_oid: self.head_oid,
            merge_base: self.merge_base,
            graph_generation,
            commits: self.commits,
            files_changed: self.changes.len(),
            changes: self.changes,
            missing_co_change_partners: self.co_change.missing,
            co_change_unavailable: self.co_change.unavailable,
            symbols_added: 0,
            symbols_removed: 0,
            symbols_modified: 0,
            added: Vec::new(),
            removed: Vec::new(),
            modified: Vec::new(),
            symbol_changes_coverage: coverage,
            next_cursor: None,
            freshness: None,
            token_budget: None,
        }))
    }
}

#[tracing::instrument(name = "mcp.pr_context.total", level = "trace", skip_all)]
pub async fn compute_pr_context<F>(
    ctx: &McpToolContext<'_>,
    graph: F,
    args: Value,
) -> Result<GraphToolCompletionV1>
where
    F: Future<Output = Result<VerifiedGraphQuery>>,
{
    let request: PrContextSurfaceRequestV1 =
        decode_primitive_request(&args, "tracedecay_pr_context")?;
    let controls = PrContextControls {
        deadline: ctx.deadline().cloned(),
        cancellation: ctx.cancellation().cloned(),
    };
    controls.checkpoint()?;
    let total_started = std::time::Instant::now();
    let mut timings = PrContextStageTimingsV1::default();
    let base = request
        .base_ref
        .unwrap_or_else(|| default_pr_base_ref(ctx.project_root()));
    let head = request.head_ref.unwrap_or_else(|| "HEAD".to_owned());

    let stage_started = std::time::Instant::now();
    let comparison = {
        let project_root = ctx.project_root().to_path_buf();
        let base_ref = base.clone();
        let head_ref = head.clone();
        match tracing::Instrument::instrument(
            blocking_git_span_controlled(
                "PR comparison",
                controls.cancellation.clone(),
                controls.deadline.clone(),
                move |cancelled| {
                    git_pr_comparison_controlled(&project_root, &base_ref, &head_ref, cancelled)
                },
            ),
            tracing::trace_span!("mcp.pr_context.git"),
        )
        .await?
        {
            Ok(comparison) => comparison,
            Err(message) => {
                controls.checkpoint()?;
                return Ok(graph_tool_completion(
                    GraphToolResultV1::PrContext(PrContextResultV1::GitFailure(git_failure(
                        GitToolOperationV1::Diff,
                        super::with_pr_project_identity(ctx, &message),
                    ))),
                    Vec::new(),
                ));
            }
        }
    };
    controls.checkpoint()?;
    timings.git = elapsed_micros(stage_started);
    let GitPrComparison {
        base_oid,
        head_oid,
        merge_base,
        mut changes,
        commits,
    } = comparison;
    changes.sort_by(|left, right| {
        left.path
            .cmp(&right.path)
            .then_with(|| left.status.cmp(&right.status))
    });
    let changed_files: Vec<String> = changes.iter().map(|change| change.path.clone()).collect();
    let changed_paths = changed_files.iter().cloned().collect::<HashSet<_>>();
    // History up to the merge base is the evidence; the compared change set
    // is what it is checked against, and partners must survive at head.
    let co_change = tracing::Instrument::instrument(
        co_change_evidence(
            ctx,
            merge_base.clone(),
            head_oid.clone(),
            changed_files.clone(),
        ),
        tracing::trace_span!("mcp.pr_context.co_change"),
    )
    .await;
    controls.checkpoint()?;

    let maximum_symbols = request
        .maximum_symbols
        .and_then(|value| usize::try_from(value).ok())
        .unwrap_or(PR_CONTEXT_DEFAULT_SYMBOLS)
        .clamp(1, PR_CONTEXT_MAX_SYMBOLS);
    let encoded_cursor = request.cursor.as_deref();
    let evidence = PrContextGitEvidence {
        base,
        head,
        base_oid,
        head_oid,
        merge_base,
        commits,
        changes,
        co_change,
    };

    let stage_started = std::time::Instant::now();
    let graph = match tracing::Instrument::instrument(
        graph,
        tracing::trace_span!("mcp.pr_context.graph_admission"),
    )
    .await
    {
        Ok(graph) => {
            ctx.verify_graph_scope(&graph)?;
            graph
        }
        Err(error) if encoded_cursor.is_some() || !graph_enrichment_is_transient(&error) => {
            return Err(error);
        }
        Err(error) => {
            timings.graph = elapsed_micros(stage_started);
            let test_files_changed = evidence
                .changes
                .iter()
                .filter(|change| tracedecay_code_index::is_test_file(&change.path))
                .map(|change| change.path.clone())
                .collect::<Vec<_>>();
            let symbol_page = PrSymbolPageV1 {
                limit: maximum_symbols,
                returned: 0,
                has_more: false,
                complete: false,
                selection: PrSymbolSelectionV1::Unavailable,
                continuation_available: false,
            };
            let unavailable_coverage = PrSelectionCoverageV1 {
                complete: false,
                selection: PrCoverageSelectionV1::Unavailable,
            };
            let result = PrContextGraphPendingV1 {
                status: GitReadPartialV1::Partial,
                message: PR_CONTEXT_GRAPH_PENDING_MESSAGE.to_owned(),
                base: evidence.base,
                head: evidence.head,
                base_oid: evidence.base_oid,
                head_oid: evidence.head_oid,
                merge_base: evidence.merge_base,
                graph_generation: None,
                commits: evidence.commits,
                files_changed: evidence.changes.len(),
                changes: evidence.changes,
                missing_co_change_partners: evidence.co_change.missing,
                co_change_unavailable: evidence.co_change.unavailable,
                symbols_added: 0,
                symbols_modified: 0,
                added: Vec::new(),
                modified: Vec::new(),
                next_cursor: None,
                symbol_page: symbol_page.clone(),
                analysis_coverage: PrAnalysisCoverageV1 {
                    seed_symbols_analyzed: 0,
                    symbols_returned: 0,
                    symbols_complete: false,
                    impact_nodes_admitted: 0,
                    impact_nodes_returned: 0,
                    direct_call_edges_admitted: 0,
                    impact_bytes_admitted: 0,
                    impact_partial: true,
                    complete: false,
                },
                test_files_changed,
                affected_tests: Vec::new(),
                affected_tests_coverage: unavailable_coverage.clone(),
                impacted_modules: Vec::new(),
                impacted_modules_coverage: unavailable_coverage,
                verified_graph_evidence: dependency_hints::unavailable_evidence(&error),
                freshness: None,
                token_budget: None,
            };
            timings.total = elapsed_micros(total_started);
            tracing::info!(
                tool = "tracedecay_pr_context",
                files = changed_files.len(),
                symbols = 0,
                timings = ?timings,
                "PR context returned Git evidence while graph enrichment was unavailable"
            );
            return Ok(pr_context_completion(
                PrContextResultV1::GraphPending(Box::new(result)),
                changed_files,
                timings,
                symbol_page,
            ));
        }
    };
    timings.graph = elapsed_micros(stage_started);

    let stage_started = std::time::Instant::now();
    let symbol_diff = match tracing::Instrument::instrument(
        exact_semantic_symbol_diff(
            ctx,
            &evidence.base,
            &evidence.head,
            Some(evidence.merge_base.as_str()),
            Some(evidence.head_oid.as_str()),
            None,
        ),
        tracing::trace_span!("mcp.pr_context.symbol_diff"),
    )
    .await
    {
        Ok(diff) if diff.head_generation == graph.generation().as_str() => diff,
        Ok(_) => {
            let result = evidence.symbols_unavailable(
                PR_CONTEXT_HEAD_GENERATION_MISMATCH_MESSAGE,
                graph.generation().as_str().to_owned(),
                SymbolChangesUnavailableV1 {
                    status: GitReadUnavailableV1::Unavailable,
                    reason: "head_generation_mismatch".to_owned(),
                    retryable: true,
                },
            );
            return Ok(graph_tool_completion(
                GraphToolResultV1::PrContext(result),
                changed_files,
            ));
        }
        Err(unavailable) => {
            let result = evidence.symbols_unavailable(
                PR_CONTEXT_SYMBOLS_UNAVAILABLE_MESSAGE,
                graph.generation().as_str().to_owned(),
                unavailable.coverage(),
            );
            return Ok(graph_tool_completion(
                GraphToolResultV1::PrContext(result),
                changed_files,
            ));
        }
    };
    controls.checkpoint()?;
    timings.symbol_diff = Some(elapsed_micros(stage_started));

    let graph_generation = graph.generation().as_str().to_owned();
    // Byte-exact worktree identity: a lossy string would let two distinct
    // non-UTF-8 roots mint interchangeable cursors.
    let project_root =
        tracedecay_runtime_core::os_str_bytes::native_os_str_bytes(ctx.project_root().as_os_str());
    let cursor_binding = PrContextCursorBinding::new(
        ctx,
        &project_root,
        PrContextCursorComparison {
            base_oid: &evidence.base_oid,
            head_oid: &evidence.head_oid,
            merge_base: &evidence.merge_base,
            graph_generation: &graph_generation,
            maximum_symbols,
            changes: &evidence.changes,
        },
    );
    let cursor_authority = match ctx.authorized_project_session_db() {
        Some(_) => Some(
            tracing::Instrument::instrument(
                pr_context_cursor_authority(ctx, &cursor_binding),
                tracing::trace_span!("mcp.pr_context.cursor_authority"),
            )
            .await?,
        ),
        None if encoded_cursor.is_some() => {
            return Err(TraceDecayError::Config {
                message: "PR context cursor authority is unavailable".to_owned(),
            });
        }
        None => None,
    };
    let request_binding =
        pr_context_request_binding(&evidence.base, &evidence.head, maximum_symbols)?;
    let cursor_position = match (encoded_cursor, cursor_authority.as_ref()) {
        (Some(cursor), Some((snapshot, authenticator))) => Some(decode_pr_context_cursor(
            cursor,
            snapshot,
            &request_binding,
            authenticator,
        )?),
        _ => None,
    };
    let prior_impact_budget =
        cursor_position
            .as_ref()
            .map_or_else(PrContextImpactBudget::default, |position| {
                PrContextImpactBudget {
                    nodes_admitted: position.impact_nodes_admitted,
                    direct_call_edges_admitted: position.direct_call_edges_admitted,
                    bytes_admitted: position.impact_bytes_admitted,
                }
            });

    let mut test_files_changed: Vec<String> = Vec::new();
    let mut impacted_modules: HashSet<String> = HashSet::new();

    // Pre-compute files with inline test modules.
    let stage_started = std::time::Instant::now();
    let mut files_with_inline_tests = {
        let _span = tracing::trace_span!("mcp.pr_context.test_annotations.changed").entered();
        graph.test_annotated_logical_files(
            &changed_paths,
            VERIFIED_GRAPH_MAX_SYMBOLS,
            VERIFIED_GRAPH_MAX_RELATIONS,
        )?
    };
    controls.checkpoint()?;
    timings.test_annotations = Some(elapsed_micros(stage_started));
    let added_ids = symbol_diff
        .added
        .iter()
        .map(|symbol| symbol.symbol_occurrence_id.as_str())
        .collect::<HashSet<_>>();
    let modified_ids = symbol_diff
        .modified
        .iter()
        .map(|symbol| symbol.symbol_occurrence_id.as_str())
        .collect::<HashSet<_>>();
    for change in &evidence.changes {
        if tracedecay_code_index::is_test_file(&change.path)
            || files_with_inline_tests.contains(&change.path)
        {
            test_files_changed.push(change.path.clone());
        }
    }
    test_files_changed.sort();
    test_files_changed.dedup();

    let stage_started = std::time::Instant::now();
    // Page the exact changed occurrences, then hydrate only the selected head
    // symbols. Paging every symbol in a changed file spends the page allowance
    // on unchanged code and can return empty pages before the actual changes.
    enum Candidate<'a> {
        Head(&'a tracedecay_query::code_search::CodeIndexBranchSymbolV1),
        Removed(&'a tracedecay_query::code_search::CodeIndexBranchSymbolV1),
    }
    impl Candidate<'_> {
        fn occurrence(&self) -> &SymbolOccurrenceId {
            match self {
                Self::Head(symbol) | Self::Removed(symbol) => &symbol.symbol_occurrence_id,
            }
        }
    }
    let mut candidates = symbol_diff
        .added
        .iter()
        .chain(&symbol_diff.modified)
        .map(Candidate::Head)
        .chain(symbol_diff.removed.iter().map(Candidate::Removed))
        .filter(|candidate| {
            cursor_position
                .as_ref()
                .is_none_or(|position| candidate.occurrence() > &position.after)
        })
        .collect::<Vec<_>>();
    candidates.sort_by(|left, right| left.occurrence().cmp(right.occurrence()));
    let mut symbol_has_more = candidates.len() > maximum_symbols;
    candidates.truncate(maximum_symbols);
    controls.checkpoint()?;
    timings.symbol_page = Some(elapsed_micros(stage_started));
    let shares = request
        .budget_tokens
        .map(|budget| crate::handlers::token_budget::quotas(budget, &[22, 13, 22, 13, 18, 12]));
    let mut symbol_tokens = [0_u32; 3];
    let mut symbol_totals = [0_u32; 3];
    let mut symbol_shown = [0_u32; 3];
    let mut available_config_summaries = HashSet::new();
    for candidate in &candidates {
        match candidate {
            Candidate::Removed(_) => symbol_totals[1] += 1,
            Candidate::Head(symbol) => {
                let section = if added_ids.contains(symbol.symbol_occurrence_id.as_str()) {
                    0
                } else if modified_ids.contains(symbol.symbol_occurrence_id.as_str()) {
                    2
                } else {
                    continue;
                };
                let path = symbol.file.as_str();
                if classify_file_role(path, &files_with_inline_tests) != GitFileRoleV1::Config
                    || available_config_summaries.insert((section, path))
                {
                    symbol_totals[section] += 1;
                }
            }
        }
    }
    let mut next_page_key = None;
    let mut added = Vec::new();
    let mut removed = Vec::new();
    let mut modified = Vec::new();
    let mut nodes = Vec::new();
    let mut config_key_counts = HashMap::<(bool, String), usize>::new();
    for candidate in candidates {
        controls.checkpoint()?;
        let occurrence = candidate.occurrence().clone();
        match candidate {
            Candidate::Removed(symbol) => {
                let entry = compared_symbol(symbol);
                let cost = if shares.is_some() {
                    crate::handlers::token_budget::estimated_tokens(&entry)?
                } else {
                    0
                };
                if shares.as_ref().is_some_and(|shares| {
                    symbol_shown[1] > 0 && symbol_tokens[1].saturating_add(cost) > shares[1]
                }) {
                    symbol_has_more = true;
                    break;
                }
                symbol_tokens[1] = symbol_tokens[1].saturating_add(cost);
                symbol_shown[1] += 1;
                removed.push(entry);
            }
            Candidate::Head(changed_symbol) => {
                let symbol = graph
                    .symbol_summary(&changed_symbol.symbol_occurrence_id)?
                    .ok_or_else(|| {
                        TraceDecayError::project_route(
                            "pr-context-changed-symbol-unavailable",
                            false,
                            format!(
                                "changed symbol {} is missing from the compared head graph",
                                changed_symbol.symbol_occurrence_id.as_str(),
                            ),
                        )
                    })?;
                let path = symbol_path(&symbol)?;
                let is_added = added_ids.contains(symbol.occurrence.as_str());
                let is_modified = modified_ids.contains(symbol.occurrence.as_str());
                if !is_added && !is_modified {
                    next_page_key = Some(occurrence);
                    continue;
                }
                let section = if is_added { 0 } else { 2 };
                let config_key = (is_added, path.to_owned());
                let config_count = config_key_counts.get(&config_key).copied().unwrap_or(0);
                let is_config =
                    classify_file_role(path, &files_with_inline_tests) == GitFileRoleV1::Config;
                let entry = if is_config {
                    PrSymbolEntryV1::ConfigSummary(ConfigSummaryV1 {
                        file: path.to_owned(),
                        kind: ConfigSummaryKindV1::ConfigSummary,
                        config_keys: config_count + 1,
                    })
                } else {
                    PrSymbolEntryV1::Symbol(context_symbol(&symbol)?)
                };
                let replacing_summary = is_config && config_count > 0;
                let prior_cost = if replacing_summary && shares.is_some() {
                    crate::handlers::token_budget::estimated_tokens(
                        &PrSymbolEntryV1::ConfigSummary(ConfigSummaryV1 {
                            file: path.to_owned(),
                            kind: ConfigSummaryKindV1::ConfigSummary,
                            config_keys: config_count,
                        }),
                    )?
                } else {
                    0
                };
                let cost = if shares.is_some() {
                    crate::handlers::token_budget::estimated_tokens(&entry)?
                } else {
                    0
                };
                let tokens = symbol_tokens[section]
                    .saturating_sub(prior_cost)
                    .saturating_add(cost);
                let replacing_only_row = replacing_summary && symbol_shown[section] == 1;
                if shares.as_ref().is_some_and(|shares| {
                    symbol_shown[section] > 0 && !replacing_only_row && tokens > shares[section]
                }) {
                    symbol_has_more = true;
                    break;
                }
                symbol_tokens[section] = tokens;
                if !replacing_summary {
                    symbol_shown[section] += 1;
                }
                if is_config {
                    config_key_counts.insert(config_key, config_count + 1);
                } else {
                    if is_added {
                        added.push(entry);
                    } else {
                        modified.push(entry);
                    }
                    nodes.push(symbol);
                }
            }
        }
        next_page_key = Some(occurrence);
    }
    let mut config_summaries = config_key_counts.into_iter().collect::<Vec<_>>();
    config_summaries.sort_by(|left, right| (!left.0.0, &left.0.1).cmp(&(!right.0.0, &right.0.1)));
    for ((is_added, path), config_keys) in config_summaries {
        let summary = PrSymbolEntryV1::ConfigSummary(ConfigSummaryV1 {
            file: path,
            kind: ConfigSummaryKindV1::ConfigSummary,
            config_keys,
        });
        if is_added {
            added.push(summary);
        } else {
            modified.push(summary);
        }
    }
    let returned_symbols = added
        .len()
        .saturating_add(removed.len())
        .saturating_add(modified.len());

    // Find transitively affected test files
    let stage_started = std::time::Instant::now();
    let mut affected_tests: HashSet<String> = HashSet::new();
    let mut impact = {
        let _span = tracing::trace_span!("mcp.pr_context.impact").entered();
        pr_context_impact_snapshot(&graph, &nodes, 2, prior_impact_budget, &controls)?
    };
    // Removed symbols no longer have caller edges in the head graph. Until
    // base-side consumers are analyzed, an empty impact result cannot claim
    // complete coverage, including on later pages of the same comparison.
    impact.partial |= !symbol_diff.removed.is_empty();
    controls.checkpoint()?;
    let impact_paths: Vec<String> = impact
        .nodes
        .iter()
        .map(|node| symbol_path(node).map(str::to_owned))
        .collect::<Result<Vec<_>>>()?;
    let impact_path_set = impact_paths.iter().cloned().collect::<HashSet<_>>();
    files_with_inline_tests.extend({
        let _span = tracing::trace_span!("mcp.pr_context.test_annotations.impacted").entered();
        graph.test_annotated_logical_files(
            &impact_path_set,
            VERIFIED_GRAPH_MAX_SYMBOLS,
            VERIFIED_GRAPH_MAX_RELATIONS,
        )?
    });
    let impacted_by_id: HashMap<&str, &CodeGraphSymbolSummaryV1> = impact
        .nodes
        .iter()
        .map(|node| (node.occurrence.as_str(), node))
        .collect();
    for edge in &impact.incoming_calls {
        if let Some(caller) = impacted_by_id.get(edge.edge.from_occurrence.as_str())
            && !changed_paths.contains(symbol_path(caller)?)
        {
            let caller_path = symbol_path(caller)?;
            let dir = caller_path
                .rfind('/')
                .map_or(caller_path, |index| &caller_path[..index]);
            impacted_modules.insert(dir.to_owned());
        }
    }
    for impacted in &impact.nodes {
        let path = symbol_path(impacted)?;
        if !changed_paths.contains(path)
            && (tracedecay_code_index::is_test_file(path) || files_with_inline_tests.contains(path))
        {
            affected_tests.insert(path.to_owned());
        }
    }
    timings.impact = Some(elapsed_micros(stage_started));

    let mut impacted_sorted: Vec<String> = impacted_modules.into_iter().collect();
    impacted_sorted.sort();
    let mut affected_sorted: Vec<String> = affected_tests.into_iter().collect();
    affected_sorted.sort();

    let stage_started = std::time::Instant::now();
    let symbol_complete = !symbol_has_more;
    let impact_complete = symbol_complete && !impact.partial;
    let next_cursor = if symbol_complete {
        None
    } else {
        let key = next_page_key
            .as_ref()
            .ok_or_else(|| TraceDecayError::Config {
                message: "PR context page has more symbols without a continuation key".to_owned(),
            })?;
        let (snapshot, authenticator) =
            cursor_authority
                .as_ref()
                .ok_or_else(|| TraceDecayError::Config {
                    message: "PR context cursor authority is unavailable".to_owned(),
                })?;
        Some(encode_pr_context_cursor(
            key,
            impact.nodes_admitted,
            impact.direct_call_edges_admitted,
            impact.bytes_admitted,
            snapshot,
            &request_binding,
            authenticator,
        )?)
    };
    let symbol_page = PrSymbolPageV1 {
        limit: maximum_symbols,
        returned: returned_symbols,
        has_more: symbol_has_more,
        complete: symbol_complete,
        selection: PrSymbolSelectionV1::StablePrefix,
        continuation_available: symbol_has_more,
    };
    let bounded_coverage = PrSelectionCoverageV1 {
        complete: impact_complete,
        selection: PrCoverageSelectionV1::DeterministicBoundedPrefix,
    };
    let mut result = PrContextCompleteV1 {
        status: GitReadCompleteV1::Complete,
        base: evidence.base,
        head: evidence.head,
        base_oid: evidence.base_oid,
        head_oid: evidence.head_oid,
        merge_base: evidence.merge_base,
        graph_generation,
        commits: evidence.commits,
        files_changed: evidence.changes.len(),
        changes: evidence.changes,
        missing_co_change_partners: evidence.co_change.missing,
        co_change_unavailable: evidence.co_change.unavailable,
        symbols_added: added.len(),
        symbols_removed: removed.len(),
        symbols_modified: modified.len(),
        added,
        removed,
        modified,
        symbol_changes_coverage: PrSymbolChangesCompleteV1 {
            status: GitReadCompleteV1::Complete,
            base_generation: symbol_diff.base_generation,
            head_generation: symbol_diff.head_generation,
        },
        next_cursor,
        symbol_page: symbol_page.clone(),
        analysis_coverage: PrAnalysisCoverageV1 {
            seed_symbols_analyzed: nodes.len(),
            symbols_returned: returned_symbols,
            symbols_complete: symbol_complete,
            impact_nodes_admitted: impact.nodes_admitted,
            impact_nodes_returned: impact.nodes.len(),
            direct_call_edges_admitted: impact.direct_call_edges_admitted,
            impact_bytes_admitted: impact.bytes_admitted,
            impact_partial: impact.partial,
            complete: impact_complete,
        },
        test_files_changed,
        affected_tests: affected_sorted,
        affected_tests_coverage: bounded_coverage.clone(),
        impacted_modules: impacted_sorted,
        impacted_modules_coverage: bounded_coverage,
        freshness: None,
        token_budget: None,
    };
    if let (Some(budget), Some(shares)) = (request.budget_tokens, shares) {
        let mut sections = ["added", "removed", "modified"]
            .into_iter()
            .enumerate()
            .map(
                |(index, section)| crate::handlers::token_budget::SectionCut {
                    section,
                    total: symbol_totals[index],
                    shown: symbol_shown[index],
                    est_tokens: symbol_tokens[index],
                    over_ceiling: symbol_tokens[index] > shares[index],
                },
            )
            .collect::<Vec<_>>();
        sections.push(crate::handlers::token_budget::trim_section(
            "affected_tests",
            &mut result.affected_tests,
            shares[3],
        )?);
        sections.push(crate::handlers::token_budget::trim_section(
            "impacted_modules",
            &mut result.impacted_modules,
            shares[4],
        )?);
        sections.push(crate::handlers::token_budget::trim_section(
            "missing_co_change_partners",
            &mut result.missing_co_change_partners,
            shares[5],
        )?);
        if sections[3].shown < sections[3].total {
            result.affected_tests_coverage.complete = false;
        }
        if sections[4].shown < sections[4].total {
            result.impacted_modules_coverage.complete = false;
        }
        result.analysis_coverage.complete &=
            result.affected_tests_coverage.complete && result.impacted_modules_coverage.complete;
        result.token_budget = Some(crate::handlers::token_budget::cut(budget, sections)?);
    }
    timings.assemble = Some(elapsed_micros(stage_started));
    timings.total = elapsed_micros(total_started);
    tracing::info!(
        tool = "tracedecay_pr_context",
        files = changed_files.len(),
        symbols = returned_symbols,
        timings = ?timings,
        "PR context stage timings"
    );

    Ok(pr_context_completion(
        PrContextResultV1::Complete(Box::new(result)),
        changed_files,
        timings,
        symbol_page,
    ))
}

fn pr_context_completion(
    result: PrContextResultV1,
    touched_files: Vec<String>,
    stage_timings_us: PrContextStageTimingsV1,
    symbol_coverage: PrSymbolPageV1,
) -> GraphToolCompletionV1 {
    let mut completion = graph_tool_completion(GraphToolResultV1::PrContext(result), touched_files);
    completion.analytics = Some(InvocationAnalyticsV1 {
        pr_context: Some(PrContextAnalyticsV1 {
            stage_timings_us,
            symbol_coverage,
        }),
        ..InvocationAnalyticsV1::default()
    });
    completion
}

#[cfg(test)]
mod blocking_git_span_tests {
    use super::{
        BlockingGitWorkerState, blocking_git_span, blocking_git_span_controlled_with_state,
    };
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[tokio::test]
    async fn a_blocking_span_does_not_starve_the_runtime_worker() {
        // Single-threaded runtime: another task can only make progress if the
        // synchronous work is genuinely off the worker. Running it inline would
        // leave `progressed` false when the span returns.
        let progressed = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&progressed);
        let ticker = tokio::spawn(async move {
            flag.store(true, Ordering::Release);
        });
        let value = blocking_git_span("test", || {
            std::thread::sleep(std::time::Duration::from_millis(100));
            7_u8
        })
        .await
        .expect("the join must succeed");
        assert_eq!(value, 7);
        assert!(
            progressed.load(Ordering::Acquire),
            "a concurrent task must have run while the gix span was blocking"
        );
        ticker.await.expect("ticker joins");
    }

    #[test]
    fn a_git_span_runs_and_reports_a_panic_from_a_plain_thread() {
        let (value, panicked) = tracedecay_runtime_core::native_runtime::block_on(async {
            (
                blocking_git_span("test", || 7_u8).await,
                blocking_git_span("panic test", || -> u8 { panic!("gix exploded") }).await,
            )
        })
        .expect("the native runtime drives the span");

        assert_eq!(value.expect("the span returns its value"), 7);
        assert!(
            matches!(
                &panicked,
                Err(tracedecay_domain::errors::TraceDecayError::Config { message })
                    if message.starts_with("git panic test task failed")
            ),
            "{panicked:?}"
        );
    }

    #[tokio::test]
    async fn dropping_a_cancelled_git_span_stops_the_live_worker() {
        let state = BlockingGitWorkerState::new();
        let observed = state.clone();
        let span = blocking_git_span_controlled_with_state(
            "live cancellation test",
            None,
            None,
            state,
            move |cancelled| {
                while !cancelled() {
                    std::thread::yield_now();
                }
            },
        );
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(20), span)
                .await
                .is_err(),
            "the deadline must drop the in-flight join"
        );
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            while !observed.exited.load(Ordering::Acquire) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("cancelled blocking worker exits promptly");
    }

    #[tokio::test]
    async fn request_cancellation_joins_the_live_git_worker() {
        let cancellation =
            tracedecay_contracts::CancellationSignal::active("cancel.git-worker-test")
                .expect("valid cancellation");
        let canceller = cancellation.clone();
        let state = BlockingGitWorkerState::new();
        let observed = state.clone();
        let trigger = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            canceller.cancel(tracedecay_domain::UtcMicros(1));
        });
        blocking_git_span_controlled_with_state(
            "request cancellation test",
            Some(cancellation),
            None,
            state,
            move |cancelled| {
                while !cancelled() {
                    std::thread::yield_now();
                }
            },
        )
        .await
        .expect("cancelled worker joins");
        trigger.await.expect("cancellation trigger joins");
        assert!(observed.exited.load(Ordering::Acquire));
    }
}

#[cfg(test)]
mod blast_gate_tests {
    use super::{BlastRow, blast_test_gate};
    use tracedecay_domain::SymbolOccurrenceId;

    fn row(name: &str, file_is_test: bool, report: bool, marker: bool) -> BlastRow {
        BlastRow {
            name: name.to_owned(),
            id: SymbolOccurrenceId::new(name).expect("id"),
            is_test_marker: marker,
            file_is_test,
            report,
        }
    }

    #[test]
    fn an_untested_caller_is_named_and_a_tested_callee_is_not() {
        let rows = [
            row("checks", false, true, false),
            row("test", false, false, true),
            row("parse", false, true, false),
            row("save", false, true, false),
        ];
        let calls = [("checks", "parse"), ("save", "parse")];
        let annotates = [("test", "checks")];
        let gate = blast_test_gate(&rows, &calls, &annotates, true);
        assert_eq!(gate.verdict, "fail");
        assert_eq!(gate.exit_code, 4);
        assert_eq!(gate.untested, ["save"]);

        let covered = [("checks", "parse"), ("checks", "save")];
        let covered_gate = blast_test_gate(&rows, &covered, &annotates, true);
        assert_eq!(covered_gate.verdict, "pass");
        assert_eq!(covered_gate.exit_code, 0);
        assert_eq!(covered_gate.untested.len(), 0);
        let unfinished = blast_test_gate(&rows, &calls, &annotates, false);
        assert_eq!(unfinished.verdict, "incomplete");
        assert_eq!(unfinished.exit_code, 0);
        assert_eq!(unfinished.untested.len(), 0);
    }
}

// ── Cross-branch tools ─────────────────────────────────────────────────

#[cfg(test)]
mod commit_source_tests {
    use super::super::test_support::test_git;
    use super::*;
    use tracedecay_domain::{RepositoryId, WorktreeId};

    fn adapter(root: &std::path::Path) -> NativeGitIntelligence {
        NativeGitIntelligence::new(
            root,
            RepositoryId::new("repository.commit-source").unwrap(),
            WorktreeId::new("worktree.commit-source").unwrap(),
        )
    }

    fn git_oid(root: &std::path::Path, revision: &str) -> String {
        let output =
            std::process::Command::new(tracedecay_runtime_core::git::try_git_program().unwrap())
                .args(["rev-parse", revision])
                .current_dir(root)
                .output()
                .unwrap();
        assert!(output.status.success());
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    }

    fn policy() -> IndexPathPolicyV1 {
        IndexPathPolicyV1::new(Vec::new(), Vec::new()).unwrap()
    }

    fn symbols(summary: &CommitContextSummaryV1) -> Vec<&CommitSymbolV1> {
        summary
            .symbols_by_role
            .values()
            .flatten()
            .filter_map(|entry| match entry {
                CommitSymbolEntryV1::Symbol(symbol) => Some(symbol),
                CommitSymbolEntryV1::ConfigSummary(_) => None,
            })
            .collect()
    }

    #[test]
    fn staged_context_uses_changed_index_declarations_without_a_graph() {
        let repo = tempfile::tempdir().unwrap();
        let root = repo.path();
        test_git(root, &["init", "-b", "main"]);
        let unchanged = "fn unchanged() {}\n#[cfg(test)] mod tests { #[test] fn existing() {} }\n";
        std::fs::write(
            root.join("lib.rs"),
            format!("pub fn changed() -> u32 {{ 1 }}\n{unchanged}"),
        )
        .unwrap();
        test_git(root, &["add", "."]);
        test_git(root, &["commit", "-m", "base"]);
        std::fs::write(
            root.join("lib.rs"),
            format!("pub fn changed() -> u64 {{ 2 }}\n{unchanged}"),
        )
        .unwrap();
        test_git(root, &["add", "lib.rs"]);
        let staged_blob = git_oid(root, ":lib.rs");
        std::fs::write(root.join("lib.rs"), "pub fn dirty_worktree() {}\n").unwrap();
        let summary = commit_source_summary(&adapter(root), true, &policy(), &|| false).unwrap();
        assert_eq!(summary.changed_files.len(), 1);
        assert_eq!(summary.changed_files[0].role, GitFileRoleV1::Source);
        assert_eq!(
            summary.changed_files[0]
                .comparison
                .as_ref()
                .unwrap()
                .after_blob
                .as_ref()
                .unwrap()
                .as_str(),
            staged_blob.trim()
        );
        let changed = symbols(&summary);
        assert_eq!(changed.len(), 1);
        assert_eq!(changed[0].name, "changed");
        assert_eq!(changed[0].line, 1);
        assert_eq!(changed[0].source_side, Some(GitContextSourceSideV1::After));
        assert_eq!(
            changed[0].change,
            Some(tracedecay_contracts::retrieval::GitDeclarationChangeKindV1::SignatureChanged)
        );
        assert!(summary.freshness.is_none());
    }

    #[test]
    fn initial_context_includes_untracked_source_and_binary_gaps() {
        let repo = tempfile::tempdir().unwrap();
        let root = repo.path();
        test_git(root, &["init", "-b", "main"]);
        std::fs::write(root.join("new.rs"), "pub fn initial() {}\n").unwrap();
        std::fs::write(root.join("opaque.bin"), b"binary\0bytes").unwrap();
        let summary = commit_source_summary(&adapter(root), false, &policy(), &|| false).unwrap();
        assert_eq!(summary.changed_files.len(), 2);
        assert_eq!(symbols(&summary)[0].name, "initial");
        assert!(matches!(
            summary.comparison,
            Some(GitContextComparisonV1::HeadToWorktree { head: None })
        ));
        let coverage = summary.source_coverage.unwrap();
        assert!(!coverage.complete);
        assert!(
            coverage
                .gaps
                .iter()
                .any(|gap| gap.file == "opaque.bin" && gap.reason.contains("binary"))
        );
        assert_eq!(summary.recent_commits, Vec::<String>::new());
    }

    #[test]
    fn default_context_reports_net_head_to_worktree_changes() {
        let repo = tempfile::tempdir().unwrap();
        let root = repo.path();
        test_git(root, &["init", "-b", "main"]);
        let original = "fn value() -> u32 { 1 }\n";
        std::fs::write(root.join("lib.rs"), original).unwrap();
        test_git(root, &["add", "."]);
        test_git(root, &["commit", "-m", "base"]);
        std::fs::write(root.join("lib.rs"), "fn value() -> u32 { 2 }\n").unwrap();
        test_git(root, &["add", "lib.rs"]);
        std::fs::write(root.join("lib.rs"), original).unwrap();
        let adapter = adapter(root);
        let default = commit_source_summary(&adapter, false, &policy(), &|| false).unwrap();
        assert_eq!(default.changed_files, Vec::new());
        assert_eq!(default.summary, "No HEAD-to-working-tree changes.");
        let staged = commit_source_summary(&adapter, true, &policy(), &|| false).unwrap();
        assert_eq!(staged.changed_files.len(), 1);
        assert_eq!(symbols(&staged).len(), 1);
        assert!(matches!(
            staged.comparison,
            Some(GitContextComparisonV1::Staged { .. })
        ));
        // Index deletion plus an untracked copy of HEAD is also a net no-op.
        test_git(root, &["rm", "--cached", "-f", "lib.rs"]);
        let unchanged_replacement =
            commit_source_summary(&adapter, false, &policy(), &|| false).unwrap();
        assert_eq!(unchanged_replacement.changed_files, Vec::new());
        assert_eq!(
            unchanged_replacement.summary,
            "No HEAD-to-working-tree changes."
        );
        assert!(unchanged_replacement.source_coverage.unwrap().complete);
        let staged_deletion = commit_source_summary(&adapter, true, &policy(), &|| false).unwrap();
        assert_eq!(staged_deletion.changed_files.len(), 1);
        assert_eq!(
            staged_deletion.changed_files[0]
                .comparison
                .as_ref()
                .unwrap()
                .change,
            tracedecay_domain::GitChangeKindV1::Deleted
        );
        assert_eq!(
            symbols(&staged_deletion)[0].source_side,
            Some(GitContextSourceSideV1::Before)
        );
        let excluded = IndexPathPolicyV1::new(vec!["lib.rs".to_owned()], Vec::new()).unwrap();
        let withheld = commit_source_summary(&adapter, false, &excluded, &|| false).unwrap();
        assert_eq!(withheld.changed_files.len(), 1);
        assert!(
            withheld.source_coverage.unwrap().gaps[0]
                .reason
                .contains("excluded")
        );
    }

    #[test]
    fn configured_exclusions_cover_rename_origins_in_pr_and_commit_context() {
        let repo = tempfile::tempdir().unwrap();
        let root = repo.path();
        test_git(root, &["init", "-b", "main"]);
        std::fs::create_dir(root.join("private")).unwrap();
        std::fs::create_dir(root.join("public")).unwrap();
        std::fs::write(root.join("private/api.rs"), "pub fn secret() {}\n").unwrap();
        test_git(root, &["add", "."]);
        test_git(root, &["commit", "-m", "base"]);
        let base = git_oid(root, "HEAD");
        test_git(root, &["mv", "private/api.rs", "public/api.rs"]);
        let policy = IndexPathPolicyV1::new(vec!["private/**".to_owned()], Vec::new()).unwrap();
        let summary = commit_source_summary(&adapter(root), true, &policy, &|| false).unwrap();
        assert_eq!(summary.changed_files.len(), 1);
        assert_eq!(
            summary.changed_files[0]
                .comparison
                .as_ref()
                .unwrap()
                .previous_file
                .as_deref(),
            Some("private/api.rs")
        );
        assert_eq!(
            symbols(&summary),
            Vec::<&tracedecay_contracts::retrieval::CommitSymbolV1>::new()
        );
        assert!(
            summary.source_coverage.as_ref().unwrap().gaps[0]
                .reason
                .contains("excluded")
        );
        test_git(root, &["commit", "-m", "move"]);
        let head = git_oid(root, "HEAD");
        let brief = super::super::pr_context_source::compare_source(
            &adapter(root),
            base.trim(),
            head.trim(),
            &policy,
            &|| false,
        )
        .unwrap();
        assert_eq!(brief.changes.len(), 1);
        assert_eq!(brief.entries, Vec::new());
        assert_eq!(
            brief.source.state,
            tracedecay_contracts::retrieval::PrContextSourceStateV1::Partial
        );
        assert!(brief.source.detail.contains("1 files excluded"));
        assert!(brief.changes[0].additions.is_none());
    }
}
