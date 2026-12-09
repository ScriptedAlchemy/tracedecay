//! Exact Git ownership and managed worktree preparation/retirement.

use std::collections::HashMap;
use std::future::poll_fn;
use std::path::{Path, PathBuf};
use std::pin::pin;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::task::Poll;
use std::time::{Duration, Instant};

use tracedecay_domain::canonical_text::sha256_hex;
use tracedecay_private_fs::{FileLease, LockAdmissionError, lock_until};
use tracedecay_runtime_core::branch::BranchAddOutcome;
use tracedecay_runtime_core::native_runtime;

use super::{
    PrCommandControlV1, PrGitCommandError, run_git_with_control, successful_git_with_control,
};

const CODE_INDEX_SCHEDULER_UNAVAILABLE: &str = "code_index_scheduler_unavailable";
const GIT_AUTHORITY_UNAVAILABLE: &str = "git_authority_unavailable";
const INVALID_BRANCH_REF: &str = "invalid_branch_ref";
const BRANCH_ACTIVATION_FAILED: &str = "branch_activation_failed";
const BRANCH_LIFECYCLE_CONTENDED: &str = "branch_lifecycle_contended";

/// Outcome of a successful manual branch-head activation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManualBranchActivation {
    pub branch: String,
    pub head_sha: String,
    pub worktree: PathBuf,
    pub outcome: BranchAddOutcome,
}

/// Hex digits of a digest that name a branch or head in a worktree path or
/// ref. Git for Windows refuses `git worktree add` once the new worktree's
/// `.git` path passes `PATH_MAX - 40` (220) characters, and a full 64-digit
/// digest per component spent most of that under an ordinary profile root.
/// 64 bits keeps collisions negligible, and a collision is still refused:
/// ownership checks compare every artifact against the exact head.
const ARTIFACT_DIGEST_HEX_DIGITS: usize = 16;

fn artifact_digest(value: &str) -> String {
    let mut digest = sha256_hex(value.as_bytes());
    digest.truncate(ARTIFACT_DIGEST_HEX_DIGITS);
    digest
}

/// The exact Git and filesystem artifacts owned by one manually activated
/// branch. The raw branch name remains the Git ref identity; only the
/// filesystem path is hashed so distinct valid refs cannot alias on disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManualBranchArtifactsV1 {
    pub branch: String,
    pub worktree: PathBuf,
    pub tracking_ref: String,
    pub label: String,
    /// Digest of the raw branch name, computed once at construction; it names
    /// the lifecycle lock file, which is not a Git path.
    branch_digest: String,
}

impl ManualBranchArtifactsV1 {
    pub fn for_branch(data_root: &Path, branch: &str) -> Self {
        Self {
            branch: branch.to_owned(),
            worktree: data_root
                .join("branch-worktrees")
                .join(artifact_digest(branch)),
            tracking_ref: format!("refs/tracedecay/branch/{branch}"),
            label: format!("tracedecay/track/{branch}"),
            branch_digest: sha256_hex(branch.as_bytes()),
        }
    }

    /// Each head is staged independently so interruption cannot destroy the
    /// artifacts still named by the previously published branch provenance.
    pub fn for_head(data_root: &Path, branch: &str, head: &str) -> Self {
        let mut artifacts = Self::for_branch(data_root, branch);
        let generation = artifact_digest(head);
        artifacts
            .worktree
            .set_file_name(format!("{}-{generation}", artifact_digest(branch)));
        artifacts.tracking_ref = format!("{}-{generation}", artifacts.tracking_ref);
        artifacts.label = format!("{}-{generation}", artifacts.label);
        artifacts
    }

    /// Lifecycle locks live beside `branch-worktrees`, never inside it. The
    /// lease is taken before the branch identity is resolved, so a typed
    /// pre-mutation refusal (missing ref, unavailable Git authority) must not
    /// leave the worktree root behind as evidence of an activation that never
    /// happened, and nothing enumerating branch worktrees has to filter a
    /// non-worktree entry out.
    fn lifecycle_lock_path(&self, data_root: &Path) -> PathBuf {
        data_root
            .join("branch-lifecycle")
            .join(format!("{}.lock", self.branch_digest))
    }
}

/// Exact-branch lifecycle lease. It deliberately spans activation, worktree
/// replacement, scheduler mount, and metadata sealing, so no caller observes a
/// partially replaced branch route.
pub struct ManualBranchLifecycleLeaseV1 {
    branch: String,
    _lock: FileLease,
    _queued: tokio::sync::OwnedMutexGuard<()>,
}

impl ManualBranchLifecycleLeaseV1 {
    pub fn matches_branch(&self, branch: &str) -> bool {
        self.branch == branch
    }
}

/// Same-branch lifecycle callers queue this long before the operation fails
/// with typed, retryable [`ManualBranchActivationError::LifecycleContended`].
const MANUAL_BRANCH_LIFECYCLE_ADMISSION_DEADLINE: Duration = Duration::from_secs(60);

/// The daemon's single owner per exact branch lifecycle lock.
// ponytail: entries are never evicted; one empty mutex per branch lifecycle
// this process has touched, bounded by the branches it administers.
fn manual_branch_lifecycle_owner(lock_path: &Path) -> Arc<tokio::sync::Mutex<()>> {
    static OWNERS: OnceLock<Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    let mut owners = OWNERS
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    Arc::clone(owners.entry(lock_path.to_path_buf()).or_default())
}

/// Acquires the exact-branch lifecycle. The daemon owns branch lifecycles:
/// same-branch callers queue on its in-process owner, and the lock file
/// fences any other process. Both waits share one admission deadline.
pub async fn acquire_manual_branch_lifecycle(
    data_root: &Path,
    branch: &str,
) -> std::result::Result<ManualBranchLifecycleLeaseV1, ManualBranchActivationError> {
    acquire_manual_branch_lifecycle_until(
        data_root,
        branch,
        Instant::now() + MANUAL_BRANCH_LIFECYCLE_ADMISSION_DEADLINE,
    )
    .await
}

/// Try the same exact lifecycle lease without waiting behind an active user.
/// One-shot retirement must preserve a leased artifact for an operator retry.
pub async fn try_acquire_manual_branch_lifecycle(
    data_root: &Path,
    branch: &str,
) -> std::result::Result<ManualBranchLifecycleLeaseV1, ManualBranchActivationError> {
    acquire_manual_branch_lifecycle_until(data_root, branch, Instant::now()).await
}

async fn acquire_manual_branch_lifecycle_until(
    data_root: &Path,
    branch: &str,
    deadline: Instant,
) -> std::result::Result<ManualBranchLifecycleLeaseV1, ManualBranchActivationError> {
    let artifacts = ManualBranchArtifactsV1::for_branch(data_root, branch);
    let lock_path = artifacts.lifecycle_lock_path(data_root);
    let contended = || {
        ManualBranchActivationError::lifecycle_contended(format!(
            "branch '{branch}' lifecycle at '{}' stayed busy past its admission deadline; retry",
            lock_path.display()
        ))
    };
    let queued = {
        let mut owner = pin!(manual_branch_lifecycle_owner(&lock_path).lock_owned());
        let mut expiry = pin!(native_runtime::sleep_until(deadline));
        poll_fn(|task| match owner.as_mut().poll(task) {
            Poll::Ready(queued) => Poll::Ready(Ok(queued)),
            Poll::Pending => expiry.as_mut().poll(task).map(Err),
        })
        .await
    };
    let queued = match queued {
        Ok(queued) => queued,
        Err(Ok(())) => return Err(contended()),
        Err(Err(error)) => {
            return Err(ManualBranchActivationError::activation_failed(format!(
                "manual branch lifecycle admission deadline is unavailable: {error}"
            )));
        }
    };
    let lock_directory = lock_path.parent().ok_or_else(|| {
        ManualBranchActivationError::activation_failed(format!(
            "manual branch lifecycle lock '{}' has no parent",
            lock_path.display()
        ))
    })?;
    std::fs::create_dir_all(lock_directory).map_err(|error| {
        ManualBranchActivationError::activation_failed(format!(
            "cannot create manual branch lifecycle lock directory: {error}"
        ))
    })?;
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|error| {
            ManualBranchActivationError::activation_failed(format!(
                "cannot open manual branch lifecycle lock '{}': {error}",
                lock_path.display()
            ))
        })?;
    let lock = native_runtime::spawn_blocking(move || lock_until(&lock, deadline).map(|()| lock))
        .await
        .map_err(|error| {
            ManualBranchActivationError::activation_failed(format!(
                "manual branch lifecycle admission task failed: {error}"
            ))
        })?
        .map_err(|error| match error {
            LockAdmissionError::TimedOut => contended(),
            LockAdmissionError::Io(error) => {
                ManualBranchActivationError::activation_failed(format!(
                    "cannot lock manual branch lifecycle '{}': {error}",
                    lock_path.display()
                ))
            }
        })?;
    Ok(ManualBranchLifecycleLeaseV1 {
        branch: branch.to_owned(),
        _lock: FileLease::held(lock, "pr_tracking.manual_branch_lifecycle"),
        _queued: queued,
    })
}

/// Typed failure for manual branch-head activation. Missing scheduler or
/// identity is a project-route state, not a transport error or empty success.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManualBranchActivationError {
    /// No injected code-index scheduler, retained graph, or project identity.
    SchedulerUnavailable { detail: String },
    /// Git cannot name a worktree root for the requested project.
    GitAuthorityUnavailable { detail: String },
    /// The requested name is not a resolvable local or origin branch ref.
    InvalidBranchRef { detail: String },
    /// Worktree preparation or scheduler mount failed after admission.
    ActivationFailed { detail: String },
    /// An exact lifecycle owner is already activating, replacing, or retiring
    /// the requested branch.
    LifecycleContended { detail: String },
}

impl ManualBranchActivationError {
    /// Stable reason code for JSON-RPC / project-route mapping.
    pub fn reason_code(&self) -> &'static str {
        match self {
            Self::SchedulerUnavailable { .. } => CODE_INDEX_SCHEDULER_UNAVAILABLE,
            Self::GitAuthorityUnavailable { .. } => GIT_AUTHORITY_UNAVAILABLE,
            Self::InvalidBranchRef { .. } => INVALID_BRANCH_REF,
            Self::ActivationFailed { .. } => BRANCH_ACTIVATION_FAILED,
            Self::LifecycleContended { .. } => BRANCH_LIFECYCLE_CONTENDED,
        }
    }

    /// Whether a later retry with the same arguments can succeed.
    pub fn retryable(&self) -> bool {
        match self {
            Self::SchedulerUnavailable { .. }
            | Self::ActivationFailed { .. }
            | Self::LifecycleContended { .. }
            | Self::GitAuthorityUnavailable { .. } => true,
            Self::InvalidBranchRef { .. } => false,
        }
    }

    /// Human-readable detail carried beside [`Self::reason_code`].
    pub fn detail(&self) -> &str {
        match self {
            Self::SchedulerUnavailable { detail }
            | Self::GitAuthorityUnavailable { detail }
            | Self::InvalidBranchRef { detail }
            | Self::ActivationFailed { detail }
            | Self::LifecycleContended { detail } => detail,
        }
    }

    pub fn scheduler_unavailable(detail: impl Into<String>) -> Self {
        Self::SchedulerUnavailable {
            detail: detail.into(),
        }
    }

    pub fn git_unavailable(detail: impl Into<String>) -> Self {
        Self::GitAuthorityUnavailable {
            detail: detail.into(),
        }
    }

    pub fn invalid_ref(detail: impl Into<String>) -> Self {
        Self::InvalidBranchRef {
            detail: detail.into(),
        }
    }

    pub fn activation_failed(detail: impl Into<String>) -> Self {
        Self::ActivationFailed {
            detail: detail.into(),
        }
    }

    fn lifecycle_contended(detail: impl Into<String>) -> Self {
        Self::LifecycleContended {
            detail: detail.into(),
        }
    }
}

impl std::fmt::Display for ManualBranchActivationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.reason_code(), self.detail())
    }
}

impl std::error::Error for ManualBranchActivationError {}

pub fn resolve_branch_head(
    repo_root: &Path,
    branch: &str,
    command_control: &PrCommandControlV1,
) -> std::result::Result<String, ManualBranchActivationError> {
    let candidates = [
        format!("refs/heads/{branch}"),
        branch.to_string(),
        format!("refs/remotes/origin/{branch}"),
    ];
    for reference in candidates {
        if let ExactRefReadV1::Present(sha) =
            read_exact_ref(repo_root, &reference, command_control)?
        {
            return Ok(sha);
        }
    }
    Err(ManualBranchActivationError::invalid_ref(format!(
        "branch '{branch}' does not resolve to a git ref"
    )))
}

pub fn prepare_manual_branch_worktree(
    repo_root: &Path,
    worktree: &Path,
    tracking_ref: &str,
    label: &str,
    expected_head: &str,
    command_control: &PrCommandControlV1,
) -> std::result::Result<(), String> {
    successful_git_with_control(
        repo_root,
        &["update-ref", tracking_ref, expected_head],
        command_control,
    )
    .map_err(|error| format!("failed to publish branch tracking ref: {error}"))?;
    checkout_linked_worktree(repo_root, worktree, tracking_ref, label, command_control)
}

pub fn manual_branch_source_owns_artifacts(
    data_root: &Path,
    branch: &str,
    source: &tracedecay_runtime_core::branch_meta::BranchGraphSourceV1,
) -> bool {
    let canonical_data_root = data_root
        .canonicalize()
        .unwrap_or_else(|_| data_root.to_path_buf());
    let artifacts =
        ManualBranchArtifactsV1::for_head(&canonical_data_root, branch, &source.source_oid);
    let worktree = artifacts
        .worktree
        .canonicalize()
        .unwrap_or(artifacts.worktree);
    source.worktree_root == worktree.to_string_lossy().as_ref()
        && source.reference == format!("refs/heads/{}", artifacts.label)
        && !source.source_oid.is_empty()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ManualBranchArtifactOwnershipV1 {
    Absent,
    Exact,
    Foreign,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum ExactRefReadV1 {
    Absent,
    Present(String),
}

fn checked_path_exists(path: &Path) -> std::result::Result<bool, ManualBranchActivationError> {
    path.try_exists().map_err(|error| {
        ManualBranchActivationError::git_unavailable(format!(
            "cannot inspect manual artifact '{}': {error}",
            path.display()
        ))
    })
}

fn validated_git_oid(
    stdout: &[u8],
    reference: &str,
) -> std::result::Result<String, ManualBranchActivationError> {
    let oid = std::str::from_utf8(stdout).map_err(|error| {
        ManualBranchActivationError::git_unavailable(format!(
            "Git returned non-UTF-8 OID for '{reference}': {error}"
        ))
    })?;
    let oid = oid.trim();
    if !matches!(oid.len(), 40 | 64) || !oid.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(ManualBranchActivationError::git_unavailable(format!(
            "Git returned an invalid OID for '{reference}'"
        )));
    }
    Ok(oid.to_owned())
}

fn read_exact_ref(
    repo_root: &Path,
    reference: &str,
    command_control: &PrCommandControlV1,
) -> std::result::Result<ExactRefReadV1, ManualBranchActivationError> {
    let output = run_git_with_control(
        repo_root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            reference,
        ],
        command_control,
    )
    .map_err(|error| {
        ManualBranchActivationError::git_unavailable(format!(
            "cannot read exact Git ref '{reference}': {error}"
        ))
    })?;
    match output.status.code() {
        Some(0) => Ok(ExactRefReadV1::Present(validated_git_oid(
            &output.stdout,
            reference,
        )?)),
        Some(1) => Ok(ExactRefReadV1::Absent),
        _ => Err(ManualBranchActivationError::git_unavailable(format!(
            "cannot read exact Git ref '{reference}': Git exited with {}",
            output.status
        ))),
    }
}

fn read_worktree_head(
    worktree: &Path,
    command_control: &PrCommandControlV1,
) -> std::result::Result<ExactRefReadV1, ManualBranchActivationError> {
    let output = run_git_with_control(
        worktree,
        &["rev-parse", "--verify", "--quiet", "HEAD"],
        command_control,
    )
    .map_err(|error| {
        ManualBranchActivationError::git_unavailable(format!(
            "cannot read manual worktree HEAD '{}': {error}",
            worktree.display()
        ))
    })?;
    match output.status.code() {
        Some(0) => Ok(ExactRefReadV1::Present(validated_git_oid(
            &output.stdout,
            "HEAD",
        )?)),
        Some(1) => Ok(ExactRefReadV1::Absent),
        _ => Err(ManualBranchActivationError::git_unavailable(format!(
            "cannot read manual worktree HEAD '{}': Git exited with {}",
            worktree.display(),
            output.status
        ))),
    }
}

fn read_worktree_branch(
    worktree: &Path,
    command_control: &PrCommandControlV1,
) -> std::result::Result<Option<String>, ManualBranchActivationError> {
    let output = run_git_with_control(worktree, &["symbolic-ref", "-q", "HEAD"], command_control)
        .map_err(|error| {
        ManualBranchActivationError::git_unavailable(format!(
            "cannot read manual worktree branch '{}': {error}",
            worktree.display()
        ))
    })?;
    match output.status.code() {
        Some(0) => {
            let reference = std::str::from_utf8(&output.stdout).map_err(|error| {
                ManualBranchActivationError::git_unavailable(format!(
                    "Git returned non-UTF-8 symbolic ref for '{}': {error}",
                    worktree.display()
                ))
            })?;
            let reference = reference.trim();
            if reference.is_empty() {
                return Err(ManualBranchActivationError::git_unavailable(format!(
                    "Git returned an empty symbolic ref for '{}'",
                    worktree.display()
                )));
            }
            Ok(Some(reference.to_owned()))
        }
        Some(1) => Ok(None),
        _ => Err(ManualBranchActivationError::git_unavailable(format!(
            "cannot read manual worktree branch '{}': Git exited with {}",
            worktree.display(),
            output.status
        ))),
    }
}

fn exact_ref_ownership(
    repo_root: &Path,
    reference: &str,
    expected_head: &str,
    command_control: &PrCommandControlV1,
) -> std::result::Result<ManualBranchArtifactOwnershipV1, ManualBranchActivationError> {
    let symbolic = run_git_with_control(
        repo_root,
        &["symbolic-ref", "--quiet", reference],
        command_control,
    )
    .map_err(|error| {
        ManualBranchActivationError::git_unavailable(format!(
            "cannot inspect exact Git ref '{reference}': {error}"
        ))
    })?;
    match symbolic.status.code() {
        Some(0) => return Ok(ManualBranchArtifactOwnershipV1::Foreign),
        Some(1) => {}
        _ => {
            return Err(ManualBranchActivationError::git_unavailable(format!(
                "cannot inspect exact Git ref '{reference}': Git exited with {}",
                symbolic.status
            )));
        }
    }
    match read_exact_ref(repo_root, reference, command_control)? {
        ExactRefReadV1::Absent => Ok(ManualBranchArtifactOwnershipV1::Absent),
        ExactRefReadV1::Present(head) if head == expected_head => {
            Ok(ManualBranchArtifactOwnershipV1::Exact)
        }
        ExactRefReadV1::Present(_) => Ok(ManualBranchArtifactOwnershipV1::Foreign),
    }
}

/// Prove that deleting these exact refs cannot strand another worktree's HEAD.
/// The main HEAD and every linked worktree's Git metadata must be readable;
/// an incomplete census never authorizes cleanup. `owned_worktree` is allowed
/// only before removing that exact checkout, and must be `None` before refs
/// themselves are deleted.
pub fn refs_are_unattached_outside_worktree(
    repo_root: &Path,
    references: &[&str],
    owned_worktree: Option<&Path>,
    command_control: &PrCommandControlV1,
) -> std::result::Result<bool, ManualBranchActivationError> {
    let unavailable = |error: String| {
        ManualBranchActivationError::git_unavailable(format!(
            "cannot prove exclusive worktree ref ownership: {error}"
        ))
    };
    let owned_worktree = owned_worktree
        .and_then(|path| path.canonicalize().ok())
        .or_else(|| owned_worktree.map(Path::to_path_buf));
    if command_control.is_cancelled() {
        return Err(unavailable("request cancelled".to_owned()));
    }
    let repository = tracedecay_runtime_core::git_open::open(repo_root)
        .map_err(|error| unavailable(error.to_string()))?;
    let main = repository
        .main_repo()
        .map_err(|error| unavailable(error.to_string()))?;
    let owns_name = |name: &gix::refs::FullNameRef| {
        references
            .iter()
            .any(|reference| name.as_bstr() == reference.as_bytes())
    };
    let head_owns_ref = |repository: &gix::Repository| -> std::io::Result<bool> {
        let Some(name) = repository
            .head_name()
            .map_err(|error| std::io::Error::other(error.to_string()))?
        else {
            return Ok(false);
        };
        if owns_name(name.as_ref()) {
            return Ok(true);
        }
        let Some(mut referent) = repository
            .try_find_reference(name.as_bstr())
            .map_err(|error| std::io::Error::other(error.to_string()))?
        else {
            // An unrelated unborn HEAD cannot depend on an owned direct ref.
            return Ok(false);
        };
        // The first HEAD referent may itself be a user alias. Gitoxide owns
        // cycle/depth checks and resolution to the final direct ref; matching
        // only head_name() would strand that alias when its target retires.
        referent
            .follow_to_object()
            .map_err(|error| std::io::Error::other(error.to_string()))?;
        Ok(owns_name(referent.name()))
    };
    // A bare repository can still have an attached main HEAD. Never leave it
    // dangling merely because there is no primary checkout directory.
    let mut attached_elsewhere =
        head_owns_ref(&main).map_err(|error| unavailable(error.to_string()))?;
    tracedecay_runtime_core::git_open::visit_linked_worktrees(&repository, |git_dir, base| {
        if command_control.is_cancelled() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "request cancelled",
            ));
        }
        let linked = tracedecay_runtime_core::git_open::open(git_dir)
            .map_err(|error| std::io::Error::other(error.to_string()))?;
        let attached = head_owns_ref(&linked)?;
        let base = base.canonicalize().unwrap_or_else(|_| base.to_path_buf());
        if owned_worktree.as_deref() != Some(base.as_path()) && attached {
            attached_elsewhere = true;
        }
        Ok(())
    })
    .map_err(|error| unavailable(error.to_string()))?;
    if command_control.is_cancelled() {
        return Err(unavailable("request cancelled".to_owned()));
    }
    Ok(!attached_elsewhere)
}

pub fn manual_branch_artifact_ownership(
    repo_root: &Path,
    worktree: &Path,
    tracking_ref: &str,
    label: &str,
    expected_head: &str,
    command_control: &PrCommandControlV1,
) -> std::result::Result<ManualBranchArtifactOwnershipV1, ManualBranchActivationError> {
    let branch_ref = format!("refs/heads/{label}");
    let tracking = exact_ref_ownership(repo_root, tracking_ref, expected_head, command_control)?;
    let branch = exact_ref_ownership(repo_root, &branch_ref, expected_head, command_control)?;
    let worktree = if checked_path_exists(worktree)? {
        if worktree_matches_branch_head(
            repo_root,
            worktree,
            &branch_ref,
            expected_head,
            command_control,
        )? {
            ManualBranchArtifactOwnershipV1::Exact
        } else {
            ManualBranchArtifactOwnershipV1::Foreign
        }
    } else {
        ManualBranchArtifactOwnershipV1::Absent
    };
    if [tracking, branch, worktree]
        .into_iter()
        .any(|ownership| ownership == ManualBranchArtifactOwnershipV1::Foreign)
    {
        Ok(ManualBranchArtifactOwnershipV1::Foreign)
    } else if [tracking, branch, worktree]
        .into_iter()
        .any(|ownership| ownership == ManualBranchArtifactOwnershipV1::Exact)
    {
        Ok(ManualBranchArtifactOwnershipV1::Exact)
    } else {
        Ok(ManualBranchArtifactOwnershipV1::Absent)
    }
}

/// Git's status and non-forced worktree removal both trust index flags that
/// can hide edited tracked files. Cleanup preserves those checkouts instead
/// of changing the user's index or treating its shortcuts as byte evidence.
pub fn require_worktree_index_checks(
    worktree: &Path,
    command_control: &PrCommandControlV1,
) -> std::result::Result<(), ManualBranchActivationError> {
    let unavailable = |detail: String| {
        ManualBranchActivationError::git_unavailable(format!(
            "cannot verify worktree index content checks for '{}': {detail}",
            worktree.display()
        ))
    };
    if command_control.is_cancelled() {
        return Err(unavailable("request cancelled".to_owned()));
    }
    let repository = tracedecay_runtime_core::git_open::open(worktree)
        .map_err(|error| unavailable(error.to_string()))?;
    // A missing index cannot authorize deletion; never substitute an empty one.
    let index = repository
        .index()
        .map_err(|error| unavailable(error.to_string()))?;
    let unchecked = gix::index::entry::Flags::UPTODATE
        | gix::index::entry::Flags::SKIP_WORKTREE
        | gix::index::entry::Flags::ASSUME_VALID
        | gix::index::entry::Flags::FSMONITOR_VALID;
    if index
        .entries()
        .iter()
        .any(|entry| entry.flags.intersects(unchecked))
    {
        return Err(unavailable(
            "index entries can bypass content checks; preserve the checkout".to_owned(),
        ));
    }
    if command_control.is_cancelled() {
        return Err(unavailable("request cancelled".to_owned()));
    }
    Ok(())
}

pub fn cleanup_owned_worktree(
    repo_root: &Path,
    worktree: &Path,
    tracking_ref: &str,
    label: &str,
    expected_head: &str,
    command_control: &PrCommandControlV1,
) -> std::result::Result<bool, ManualBranchActivationError> {
    let branch_ref = format!("refs/heads/{label}");
    match manual_branch_artifact_ownership(
        repo_root,
        worktree,
        tracking_ref,
        label,
        expected_head,
        command_control,
    )? {
        ManualBranchArtifactOwnershipV1::Absent => return Ok(true),
        ManualBranchArtifactOwnershipV1::Foreign => return Ok(false),
        ManualBranchArtifactOwnershipV1::Exact => {}
    }
    if !refs_are_unattached_outside_worktree(
        repo_root,
        &[&branch_ref, tracking_ref],
        Some(worktree),
        command_control,
    )? {
        return Ok(false);
    }
    if checked_path_exists(worktree)? {
        if !worktree_matches_branch_head(
            repo_root,
            worktree,
            &branch_ref,
            expected_head,
            command_control,
        )? {
            return Ok(false);
        }
        remove_owned_manual_worktree(repo_root, worktree, command_control)?;
    }
    if !refs_are_unattached_outside_worktree(
        repo_root,
        &[&branch_ref, tracking_ref],
        None,
        command_control,
    )? {
        return Ok(false);
    }
    match exact_ref_ownership(repo_root, &branch_ref, expected_head, command_control)? {
        ManualBranchArtifactOwnershipV1::Exact => {
            delete_exact_ref(repo_root, &branch_ref, expected_head, command_control)?;
        }
        ManualBranchArtifactOwnershipV1::Foreign => return Ok(false),
        ManualBranchArtifactOwnershipV1::Absent => {}
    }
    if exact_ref_ownership(repo_root, &branch_ref, expected_head, command_control)?
        != ManualBranchArtifactOwnershipV1::Absent
    {
        return Ok(false);
    }
    match exact_ref_ownership(repo_root, tracking_ref, expected_head, command_control)? {
        ManualBranchArtifactOwnershipV1::Exact => {
            delete_exact_ref(repo_root, tracking_ref, expected_head, command_control)?;
        }
        ManualBranchArtifactOwnershipV1::Foreign => return Ok(false),
        ManualBranchArtifactOwnershipV1::Absent => {}
    }
    Ok(manual_branch_artifact_ownership(
        repo_root,
        worktree,
        tracking_ref,
        label,
        expected_head,
        command_control,
    )? == ManualBranchArtifactOwnershipV1::Absent)
}

pub fn manual_branch_artifacts_match(
    repo_root: &Path,
    artifacts: &ManualBranchArtifactsV1,
    expected_head: &str,
    command_control: &PrCommandControlV1,
) -> std::result::Result<bool, ManualBranchActivationError> {
    let branch_ref = format!("refs/heads/{}", artifacts.label);
    Ok(exact_ref_ownership(
        repo_root,
        &artifacts.tracking_ref,
        expected_head,
        command_control,
    )? == ManualBranchArtifactOwnershipV1::Exact
        && exact_ref_ownership(repo_root, &branch_ref, expected_head, command_control)?
            == ManualBranchArtifactOwnershipV1::Exact
        && worktree_matches_branch_head(
            repo_root,
            &artifacts.worktree,
            &branch_ref,
            expected_head,
            command_control,
        )?)
}

fn worktree_matches_branch_head(
    _repo_root: &Path,
    worktree: &Path,
    branch_ref: &str,
    expected_head: &str,
    command_control: &PrCommandControlV1,
) -> std::result::Result<bool, ManualBranchActivationError> {
    if !checked_path_exists(worktree)? {
        return Ok(false);
    }
    Ok(matches!(
        read_worktree_head(worktree, command_control)?,
        ExactRefReadV1::Present(head) if head == expected_head
    ) && read_worktree_branch(worktree, command_control)?.as_deref() == Some(branch_ref))
}

fn delete_exact_ref(
    repo_root: &Path,
    reference: &str,
    expected_head: &str,
    command_control: &PrCommandControlV1,
) -> std::result::Result<(), ManualBranchActivationError> {
    let output = run_git_with_control(
        repo_root,
        &["update-ref", "--no-deref", "-d", reference, expected_head],
        command_control,
    )
    .map_err(|error| {
        ManualBranchActivationError::git_unavailable(format!(
            "cannot delete exact Git ref '{reference}': {error}"
        ))
    })?;
    if output.status.success() {
        return Ok(());
    }
    Err(ManualBranchActivationError::activation_failed(format!(
        "cannot delete exact Git ref '{reference}': Git exited with {}",
        output.status
    )))
}

fn remove_owned_manual_worktree(
    repo_root: &Path,
    worktree: &Path,
    command_control: &PrCommandControlV1,
) -> std::result::Result<(), ManualBranchActivationError> {
    if !checked_path_exists(worktree)? {
        return Ok(());
    }
    require_worktree_index_checks(worktree, command_control)?;
    let worktree_arg = worktree.to_string_lossy();
    // Keep Git's ordinary dirty/lock checks after rejecting hidden-content
    // shortcuts. Never force or recursively remove the checkout.
    let output = run_git_with_control(
        repo_root,
        &["worktree", "remove", &worktree_arg],
        command_control,
    )
    .map_err(|error| {
        ManualBranchActivationError::git_unavailable(format!(
            "cannot remove manual worktree '{}': {error}",
            worktree.display()
        ))
    })?;
    if !output.status.success() {
        return Err(ManualBranchActivationError::activation_failed(format!(
            "cannot remove manual worktree '{}': Git exited with {}",
            worktree.display(),
            output.status
        )));
    }
    if checked_path_exists(worktree)? {
        return Err(ManualBranchActivationError::activation_failed(format!(
            "manual worktree '{}' remained after exact removal",
            worktree.display()
        )));
    }
    Ok(())
}

fn checkout_linked_worktree(
    repo_root: &Path,
    worktree: &Path,
    tracking_ref: &str,
    label: &str,
    command_control: &PrCommandControlV1,
) -> std::result::Result<(), String> {
    if let Some(parent) = worktree.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    remove_worktree(repo_root, worktree, command_control)
        .map_err(|error| format!("worktree replacement cleanup failed: {error}"))?;

    let wt_str = worktree.to_string_lossy();
    successful_git_with_control(
        repo_root,
        &[
            "worktree",
            "add",
            "-B",
            label,
            "--force",
            &wt_str,
            tracking_ref,
        ],
        command_control,
    )
    .map_err(|error| format!("worktree add failed: {error}"))?;
    Ok(())
}

fn remove_worktree(
    repo_root: &Path,
    worktree: &Path,
    command_control: &PrCommandControlV1,
) -> std::result::Result<(), PrGitCommandError> {
    let wt_str = worktree.to_string_lossy();
    match successful_git_with_control(
        repo_root,
        &["worktree", "remove", "--force", &wt_str],
        command_control,
    ) {
        Ok(_) => {}
        Err(_) if !worktree.exists() => {}
        Err(error) => return Err(error),
    }
    successful_git_with_control(repo_root, &["worktree", "prune"], command_control)?;
    if command_control.is_cancelled() {
        return Err(PrGitCommandError::Command(
            tracedecay_runtime_core::git::GitCommandError::Cancelled,
        ));
    }
    if worktree.exists() {
        std::fs::remove_dir_all(worktree).map_err(|source| {
            PrGitCommandError::Command(tracedecay_runtime_core::git::GitCommandError::Wait(source))
        })?;
    }
    Ok(())
}

pub async fn cleanup_owned_worktree_off_runtime(
    repo_root: &Path,
    worktree: &Path,
    tracking_ref: &str,
    label: &str,
    expected_head: &str,
    command_control: PrCommandControlV1,
) -> std::result::Result<bool, ManualBranchActivationError> {
    let repo_root = repo_root.to_path_buf();
    let worktree = worktree.to_path_buf();
    let tracking_ref = tracking_ref.to_owned();
    let label = label.to_owned();
    let expected_head = expected_head.to_owned();
    native_runtime::spawn_blocking(move || {
        cleanup_owned_worktree(
            &repo_root,
            &worktree,
            &tracking_ref,
            &label,
            &expected_head,
            &command_control,
        )
    })
    .await
    .map_err(|error| {
        ManualBranchActivationError::activation_failed(format!(
            "manual branch cleanup task did not complete: {error}"
        ))
    })?
}

pub async fn manual_branch_artifact_ownership_off_runtime(
    repo_root: &Path,
    worktree: &Path,
    tracking_ref: &str,
    label: &str,
    expected_head: &str,
    command_control: PrCommandControlV1,
) -> std::result::Result<ManualBranchArtifactOwnershipV1, ManualBranchActivationError> {
    let repo_root = repo_root.to_path_buf();
    let worktree = worktree.to_path_buf();
    let tracking_ref = tracking_ref.to_owned();
    let label = label.to_owned();
    let expected_head = expected_head.to_owned();
    native_runtime::spawn_blocking(move || {
        manual_branch_artifact_ownership(
            &repo_root,
            &worktree,
            &tracking_ref,
            &label,
            &expected_head,
            &command_control,
        )
    })
    .await
    .map_err(|error| {
        ManualBranchActivationError::activation_failed(format!(
            "manual branch ownership check task did not complete: {error}"
        ))
    })?
}

pub async fn manual_branch_artifacts_match_off_runtime(
    repo_root: &Path,
    artifacts: &ManualBranchArtifactsV1,
    expected_head: &str,
    command_control: PrCommandControlV1,
) -> std::result::Result<bool, ManualBranchActivationError> {
    let repo_root = repo_root.to_path_buf();
    let artifacts = artifacts.clone();
    let expected_head = expected_head.to_owned();
    native_runtime::spawn_blocking(move || {
        manual_branch_artifacts_match(&repo_root, &artifacts, &expected_head, &command_control)
    })
    .await
    .map_err(|error| {
        ManualBranchActivationError::activation_failed(format!(
            "manual branch exactness inspection task did not complete: {error}"
        ))
    })?
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::{
        ExactRefReadV1, ManualBranchActivationError, ManualBranchArtifactsV1, PrCommandControlV1,
        acquire_manual_branch_lifecycle, acquire_manual_branch_lifecycle_until,
        cleanup_owned_worktree, prepare_manual_branch_worktree, read_exact_ref, remove_worktree,
        resolve_branch_head, successful_git_with_control,
    };
    use crate::pr_tracking::default_pr_command_control;
    use std::path::Path;
    use std::time::{Duration, Instant};

    fn ref_points_to(
        root: &Path,
        reference: &str,
        expected: &str,
        control: &PrCommandControlV1,
    ) -> Result<bool, ManualBranchActivationError> {
        Ok(
            matches!(read_exact_ref(root, reference, control)?, ExactRefReadV1::Present(head) if head == expected),
        )
    }

    /// A same-branch caller still queued when the admission deadline passes
    /// fails with the typed, retryable contention error instead of waiting
    /// for the owner.
    #[tokio::test]
    async fn a_queued_lifecycle_caller_is_contended_at_its_admission_deadline() {
        let store = tempfile::tempdir().unwrap();
        let _owner = acquire_manual_branch_lifecycle(store.path(), "feature/held")
            .await
            .unwrap();
        let deadline = Instant::now() + Duration::from_millis(50);

        let queued = tokio::time::timeout(
            Duration::from_secs(10),
            acquire_manual_branch_lifecycle_until(store.path(), "feature/held", deadline),
        )
        .await
        .expect("the admission deadline must end the queued wait");

        assert!(
            Instant::now() >= deadline,
            "the deadline must not fire early"
        );
        let Err(error) = queued else {
            panic!("a caller queued past its deadline must not be admitted");
        };
        assert!(
            matches!(
                error,
                ManualBranchActivationError::LifecycleContended { .. }
            ),
            "{error:?}"
        );
    }

    /// Git for Windows runs `git worktree add`'s checkout with `GIT_DIR` set to
    /// the new worktree's `.git` and dies with "'$GIT_DIR' too big" past
    /// `PATH_MAX - 40` = 220 characters. The data root is the Windows runner's
    /// test profile that hit that limit; separators count one character on
    /// every host, so the budget is checked the same way on Linux.
    #[test]
    fn manual_branch_worktree_git_dir_fits_git_for_windows_path_budget() {
        let data_root = Path::new(
            r"D:\a\_temp\tmp\.tracedecay-test-profile-proj_d64dd56beeefd50c\projects\proj_d64dd56beeefd50c",
        );
        let head = "dceb83b0b7e89a1bbb6aa6ecc6d06518545873e6";
        let artifacts = ManualBranchArtifactsV1::for_head(data_root, "feature-manual", head);
        let git_dir = artifacts.worktree.join(".git");

        assert!(
            git_dir.as_os_str().len() <= 220,
            "{} is {} characters",
            git_dir.display(),
            git_dir.as_os_str().len()
        );
        assert_ne!(
            artifacts.worktree,
            ManualBranchArtifactsV1::for_head(data_root, "feature-manual", &"e".repeat(40))
                .worktree,
            "each head stages its own worktree"
        );
    }

    #[test]
    fn branch_resolution_keeps_unavailable_git_retryable() {
        let repo = tempfile::tempdir().unwrap();
        let branch = "feature/resolve-unavailable";
        init_manual_branch_repo(repo.path(), branch);

        let missing = resolve_branch_head(
            repo.path(),
            "definitely-missing",
            default_pr_command_control(),
        )
        .expect_err("absent branch");
        assert_eq!(missing.reason_code(), "invalid_branch_ref");
        assert!(!missing.retryable());

        let cancellation = tracedecay_runtime_core::cancellation::CancellationToken::new();
        cancellation.cancel();
        for (label, control) in [
            ("deadline", PrCommandControlV1::with_timeout(Duration::ZERO)),
            (
                "cancelled",
                PrCommandControlV1::with_cancellation(cancellation),
            ),
        ] {
            let error = resolve_branch_head(repo.path(), branch, &control)
                .expect_err("unavailable Git cannot resolve a branch head");
            assert!(
                matches!(
                    &error,
                    ManualBranchActivationError::GitAuthorityUnavailable { .. }
                ),
                "{label}: unavailable Git must not be collapsed into a missing branch: {error}"
            );
            assert!(error.retryable(), "{label}: {error}");
        }

        assert!(resolve_branch_head(repo.path(), branch, default_pr_command_control()).is_ok());
    }

    #[test]
    fn manual_artifact_cleanup_accepts_absence_but_refuses_foreign_provenance() {
        let repo = tempfile::tempdir().unwrap();
        let branch = "feature/exact-cleanup";
        init_manual_branch_repo(repo.path(), branch);
        let data = tempfile::tempdir().unwrap();
        let head = resolve_branch_head(repo.path(), branch, default_pr_command_control())
            .expect("feature branch head");
        let artifacts = ManualBranchArtifactsV1::for_head(data.path(), branch, &head);

        prepare_manual_branch_worktree(
            repo.path(),
            &artifacts.worktree,
            &artifacts.tracking_ref,
            &artifacts.label,
            &head,
            default_pr_command_control(),
        )
        .expect("prepare exact worktree");
        assert!(
            cleanup_owned_worktree(
                repo.path(),
                &artifacts.worktree,
                &artifacts.tracking_ref,
                &artifacts.label,
                &head,
                default_pr_command_control(),
            )
            .expect("exact cleanup")
        );
        assert!(
            cleanup_owned_worktree(
                repo.path(),
                &artifacts.worktree,
                &artifacts.tracking_ref,
                &artifacts.label,
                &head,
                default_pr_command_control(),
            )
            .expect("absent artifacts are an idempotent success")
        );

        prepare_manual_branch_worktree(
            repo.path(),
            &artifacts.worktree,
            &artifacts.tracking_ref,
            &artifacts.label,
            &head,
            default_pr_command_control(),
        )
        .expect("prepare replacement exact worktree");
        let foreign = resolve_branch_head(repo.path(), "main", default_pr_command_control())
            .expect("main branch head");
        assert_ne!(foreign, head, "fixture branches must have distinct heads");
        assert!(
            successful_git_with_control(
                repo.path(),
                &["update-ref", &artifacts.tracking_ref, &foreign],
                default_pr_command_control(),
            )
            .is_ok()
        );

        assert!(
            !cleanup_owned_worktree(
                repo.path(),
                &artifacts.worktree,
                &artifacts.tracking_ref,
                &artifacts.label,
                &head,
                default_pr_command_control(),
            )
            .expect("foreign provenance must be a typed false result"),
            "foreign ref replacement must survive an exact-source cleanup"
        );
        assert!(
            ref_points_to(
                repo.path(),
                &artifacts.tracking_ref,
                &foreign,
                default_pr_command_control(),
            )
            .expect("foreign tracking ref remains readable"),
            "the foreign tracking ref must remain untouched"
        );
        assert!(
            artifacts.worktree.exists(),
            "a foreign provenance mismatch must not delete the linked worktree"
        );
    }

    #[test]
    fn manual_artifact_cleanup_preserves_symbolic_ref_substitution() {
        let repo = tempfile::tempdir().unwrap();
        let branch = "feature/user-owned";
        init_manual_branch_repo(repo.path(), branch);
        let data = tempfile::tempdir().unwrap();
        let head = resolve_branch_head(repo.path(), branch, default_pr_command_control())
            .expect("feature branch head");
        let artifacts = ManualBranchArtifactsV1::for_head(data.path(), branch, &head);
        prepare_manual_branch_worktree(
            repo.path(),
            &artifacts.worktree,
            &artifacts.tracking_ref,
            &artifacts.label,
            &head,
            default_pr_command_control(),
        )
        .expect("prepare exact worktree");
        let user_ref = format!("refs/heads/{branch}");
        git(
            repo.path(),
            &["symbolic-ref", &artifacts.tracking_ref, &user_ref],
        );
        let source = artifacts.worktree.join("src/feature.rs");
        let bytes = std::fs::read(&source).unwrap();
        assert!(
            !cleanup_owned_worktree(
                repo.path(),
                &artifacts.worktree,
                &artifacts.tracking_ref,
                &artifacts.label,
                &head,
                default_pr_command_control(),
            )
            .expect("symbolic provenance is foreign")
        );
        assert!(
            ref_points_to(repo.path(), &user_ref, &head, default_pr_command_control()).unwrap()
        );
        assert!(git_succeeds(
            repo.path(),
            &["symbolic-ref", "--quiet", &artifacts.tracking_ref]
        ));
        assert_eq!(std::fs::read(source).unwrap(), bytes);
        assert!(git_ref_exists(
            repo.path(),
            &format!("refs/heads/{}", artifacts.label)
        ));
    }

    #[test]
    fn manual_cleanup_preserves_other_checkouts_and_dirty_or_locked_worktrees() {
        let repo = tempfile::tempdir().unwrap();
        let branch = "feature/attached-elsewhere";
        init_manual_branch_repo(repo.path(), branch);
        let data = tempfile::tempdir().unwrap();
        let head = resolve_branch_head(repo.path(), branch, default_pr_command_control())
            .expect("feature branch head");
        let artifacts = ManualBranchArtifactsV1::for_head(data.path(), branch, &head);
        prepare_manual_branch_worktree(
            repo.path(),
            &artifacts.worktree,
            &artifacts.tracking_ref,
            &artifacts.label,
            &head,
            default_pr_command_control(),
        )
        .expect("prepare exact worktree");
        let other = data.path().join("user-checkout");
        git(
            repo.path(),
            &[
                "worktree",
                "add",
                "-q",
                "--force",
                &other.to_string_lossy(),
                &artifacts.label,
            ],
        );
        let cleanup = || {
            cleanup_owned_worktree(
                repo.path(),
                &artifacts.worktree,
                &artifacts.tracking_ref,
                &artifacts.label,
                &head,
                default_pr_command_control(),
            )
        };
        assert!(!cleanup().expect("another attachment is foreign ownership"));
        assert!(artifacts.worktree.exists() && other.exists());
        git(
            repo.path(),
            &["worktree", "remove", &other.to_string_lossy()],
        );
        let source = artifacts.worktree.join("src/feature.rs");
        std::fs::write(&source, "user edits must survive\n").unwrap();
        assert!(cleanup().is_err(), "dirty worktrees cannot be forced away");
        assert_eq!(
            std::fs::read(&source).unwrap(),
            b"user edits must survive\n"
        );
        git(&artifacts.worktree, &["checkout", "--", "src/feature.rs"]);
        git(
            repo.path(),
            &["worktree", "lock", &artifacts.worktree.to_string_lossy()],
        );
        assert!(cleanup().is_err(), "Git's worktree lock must be respected");
        for reference in [
            artifacts.tracking_ref.clone(),
            format!("refs/heads/{}", artifacts.label),
        ] {
            assert!(
                ref_points_to(repo.path(), &reference, &head, default_pr_command_control())
                    .unwrap()
            );
        }
        git(
            repo.path(),
            &["worktree", "unlock", &artifacts.worktree.to_string_lossy()],
        );
        assert!(cleanup().expect("clean exclusive artifacts can retire"));
        assert!(!artifacts.worktree.exists());
    }

    #[test]
    fn manual_cleanup_preserves_tracked_edits_hidden_by_index_flags() {
        for flag in ["--assume-unchanged", "--skip-worktree"] {
            let repo = tempfile::tempdir().unwrap();
            let branch = "feature/hidden-edits";
            init_manual_branch_repo(repo.path(), branch);
            let data = tempfile::tempdir().unwrap();
            let control = default_pr_command_control();
            let head = resolve_branch_head(repo.path(), branch, control).unwrap();
            let artifacts = ManualBranchArtifactsV1::for_head(data.path(), branch, &head);
            prepare_manual_branch_worktree(
                repo.path(),
                &artifacts.worktree,
                &artifacts.tracking_ref,
                &artifacts.label,
                &head,
                control,
            )
            .unwrap();
            git(
                &artifacts.worktree,
                &["update-index", flag, "--", "src/feature.rs"],
            );
            let source = artifacts.worktree.join("src/feature.rs");
            let edited = b"uncommitted hidden work must survive\n";
            std::fs::write(&source, edited).unwrap();
            let status = successful_git_with_control(
                &artifacts.worktree,
                &[
                    "status",
                    "--porcelain=v1",
                    "--untracked-files=all",
                    "--ignored",
                ],
                control,
            )
            .unwrap();
            assert!(
                status.stdout.is_empty(),
                "{flag} must hide the fixture edit"
            );
            let index_flags = || {
                successful_git_with_control(
                    &artifacts.worktree,
                    &["ls-files", "-v", "--", "src/feature.rs"],
                    control,
                )
                .unwrap()
                .stdout
            };
            let flags_before = index_flags();

            let error = cleanup_owned_worktree(
                repo.path(),
                &artifacts.worktree,
                &artifacts.tracking_ref,
                &artifacts.label,
                &head,
                control,
            )
            .expect_err("an unchecked index cannot authorize checkout removal");

            assert!(matches!(
                error,
                ManualBranchActivationError::GitAuthorityUnavailable { .. }
            ));
            assert!(artifacts.worktree.is_dir(), "{flag}");
            assert_eq!(std::fs::read(&source).unwrap(), edited, "{flag}");
            assert_eq!(index_flags(), flags_before, "{flag} must remain set");
            for reference in [
                artifacts.tracking_ref.clone(),
                format!("refs/heads/{}", artifacts.label),
            ] {
                assert!(
                    ref_points_to(repo.path(), &reference, &head, control).unwrap(),
                    "{flag}: {reference}"
                );
            }
        }
    }

    #[test]
    fn manual_artifact_cleanup_keeps_exact_refs_when_git_authority_is_unavailable() {
        let repo = tempfile::tempdir().unwrap();
        let branch = "feature/retry-after-git-failure";
        init_manual_branch_repo(repo.path(), branch);
        let data = tempfile::tempdir().unwrap();
        let head = resolve_branch_head(repo.path(), branch, default_pr_command_control())
            .expect("feature branch head");
        let artifacts = ManualBranchArtifactsV1::for_head(data.path(), branch, &head);
        let branch_ref = format!("refs/heads/{}", artifacts.label);

        prepare_manual_branch_worktree(
            repo.path(),
            &artifacts.worktree,
            &artifacts.tracking_ref,
            &artifacts.label,
            &head,
            default_pr_command_control(),
        )
        .expect("prepare exact worktree");
        remove_worktree(
            repo.path(),
            &artifacts.worktree,
            default_pr_command_control(),
        )
        .expect("remove exact worktree");
        assert!(
            !artifacts.worktree.try_exists().expect("inspect worktree"),
            "the sealed ref retry begins after the linked worktree is absent"
        );

        let unavailable = PrCommandControlV1::with_timeout(Duration::ZERO);
        let error = cleanup_owned_worktree(
            repo.path(),
            &artifacts.worktree,
            &artifacts.tracking_ref,
            &artifacts.label,
            &head,
            &unavailable,
        )
        .expect_err("unavailable Git must not be collapsed into an absent ref");
        assert!(matches!(
            &error,
            ManualBranchActivationError::GitAuthorityUnavailable { .. }
        ));
        assert!(
            error.retryable(),
            "a bounded exact-ref read timeout must remain retryable"
        );
        assert_eq!(error.reason_code(), "git_authority_unavailable");
        assert!(
            git_ref_exists(repo.path(), &artifacts.tracking_ref)
                && git_ref_exists(repo.path(), &branch_ref),
            "a failed exact read must retain the sealed reference proof for retry"
        );

        assert!(
            cleanup_owned_worktree(
                repo.path(),
                &artifacts.worktree,
                &artifacts.tracking_ref,
                &artifacts.label,
                &head,
                default_pr_command_control(),
            )
            .expect("restored Git authority must complete exact cleanup")
        );
    }

    fn git(repo: &Path, args: &[&str]) {
        let status = std::process::Command::new("git")
            .args(args)
            .current_dir(repo)
            .status()
            .expect("spawn git");
        assert!(status.success(), "git {args:?} failed");
    }

    fn git_succeeds(repo: &Path, args: &[&str]) -> bool {
        std::process::Command::new("git")
            .args(args)
            .current_dir(repo)
            .output()
            .is_ok_and(|output| output.status.success())
    }

    fn init_manual_branch_repo(repo: &Path, branch: &str) {
        // Pin the files ref backend. This suite's exact-ref coverage opens the
        // loose ref file directly, which a reftable repository never materializes.
        // Git versions that predate `--ref-format` reject the option and already
        // create files-backed repositories.
        if !git_succeeds(repo, &["init", "-q", "-b", "main", "--ref-format=files"]) {
            git(repo, &["init", "-q", "-b", "main"]);
        }
        git(repo, &["config", "user.name", "TraceDecay Test"]);
        git(
            repo,
            &["config", "user.email", "tracedecay@example.invalid"],
        );
        std::fs::create_dir_all(repo.join("src")).unwrap();
        std::fs::write(repo.join("src/lib.rs"), "pub fn on_main() {}\n").unwrap();
        git(repo, &["add", "."]);
        git(repo, &["commit", "-qm", "initial"]);
        git(repo, &["checkout", "-q", "-b", branch, "main"]);
        std::fs::write(repo.join("src/feature.rs"), "pub fn on_feature() {}\n").unwrap();
        git(repo, &["add", "."]);
        git(repo, &["commit", "-qm", "feature content"]);
        git(repo, &["checkout", "-q", "main"]);
    }

    fn git_ref_exists(repo: &Path, reference: &str) -> bool {
        std::process::Command::new("git")
            .args(["rev-parse", "--verify", "--end-of-options", reference])
            .current_dir(repo)
            .output()
            .is_ok_and(|output| output.status.success())
    }
}
