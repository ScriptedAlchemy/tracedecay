#[cfg(test)]
use std::cell::Cell;
use std::fs::{File, OpenOptions};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::Instant;

use tracedecay_private_fs::FileLease;

use super::{
    CodeGenerationRetentionErrorV1, GRAPH_REPLAY_POOL_ACQUIRE_BUDGET,
    GRAPH_REPLAY_POOL_ACQUIRE_POLL, SCOPE_RETENTION_LOCK_FILE, STORE_LOCK_FILE,
    StoreLockAdmissionV1, storage,
};
#[cfg(windows)]
use super::{SCOPE_RETENTION_TRANSACTION_FILE, is_code_index_scope_hash, journal, scope_roots};

const CODE_GENERATION_LEASE_LABEL: &str = "code_index_retention.store";

pub struct CodeGenerationStoreLockV1 {
    _file: FileLease,
    store_root: PathBuf,
    generation_store: bool,
    shared: bool,
}

#[cfg(windows)]
enum GenerationScopeFence {
    Unscoped,
    PassBusy,
    Pending,
    Acquired { _file: File },
}

impl CodeGenerationStoreLockV1 {
    pub(super) fn generation_store_root(&self) -> Result<&Path, CodeGenerationRetentionErrorV1> {
        if self.shared {
            return Err(CodeGenerationRetentionErrorV1::UnsafeState(
                "text-artifact attachment requires an exclusive generation-store lock".to_owned(),
            ));
        }
        if self.generation_store {
            Ok(&self.store_root)
        } else {
            Err(CodeGenerationRetentionErrorV1::UnsafeState(
                "text-artifact attachment requires the generation-store lock".to_owned(),
            ))
        }
    }
}

#[cfg(unix)]
fn verify_named_lock_inode(file: &File, path: &Path) -> Result<(), CodeGenerationRetentionErrorV1> {
    let opened = file.metadata().map_err(storage)?;
    let named = std::fs::symlink_metadata(path).map_err(super::deferred_if_absent)?;
    if !opened.is_file()
        || !named.file_type().is_file()
        || (opened.dev(), opened.ino()) != (named.dev(), named.ino())
    {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "generation-store lock pathname no longer names the opened inode".to_owned(),
        ));
    }
    Ok(())
}

pub fn acquire_code_generation_store_lock(
    store_root: &Path,
) -> Result<CodeGenerationStoreLockV1, CodeGenerationRetentionErrorV1> {
    acquire_code_generation_store_lock_checked(
        store_root,
        Instant::now() + GRAPH_REPLAY_POOL_ACQUIRE_BUDGET,
        &|| false,
    )
}

/// Exclusive generation-store lock that stops at `deadline` or cancellation.
///
/// A free lock is taken even when the deadline has already elapsed, so a
/// caller that only needs one uncontended critical section is not refused.
/// A held lock returns [`CodeGenerationRetentionErrorV1::GenerationStoreBusy`]
/// or [`CodeGenerationRetentionErrorV1::Cancelled`] instead of blocking in
/// `File::lock`, which cannot observe either signal. The caller owns the
/// deadline: a probe passes the short acquire budget, while a maintenance pass
/// that may wait out a publisher passes its own bounded wait.
pub fn acquire_code_generation_store_lock_checked(
    store_root: &Path,
    deadline: Instant,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<CodeGenerationStoreLockV1, CodeGenerationRetentionErrorV1> {
    lock_file(store_root, STORE_LOCK_FILE, true, deadline, is_cancelled)
}

/// Try to hold the generation store as a reader for one bounded read of
/// immutable, content-addressed evidence. The caller owns cancellation and
/// deadline-aware retry while an exclusive writer is active.
pub fn try_acquire_code_generation_store_read_lock(
    store_root: &Path,
) -> Result<Option<CodeGenerationStoreLockV1>, CodeGenerationRetentionErrorV1> {
    #[cfg(windows)]
    let _scope_fence = match try_acquire_generation_scope_fence(store_root)? {
        GenerationScopeFence::PassBusy | GenerationScopeFence::Pending => return Ok(None),
        fence => fence,
    };
    let store_root = canonical_store_root(store_root)?;
    let path = store_root.join(STORE_LOCK_FILE);
    let lock = open_lock_file(&path)?;
    #[cfg(unix)]
    verify_named_lock_inode(&lock, &path)?;
    match lock.try_lock_shared().map_err(std::io::Error::from) {
        Ok(()) => {
            // The operation owns this descriptor until its payload handles
            // are dropped. Authenticate the named authority after admission.
            #[cfg(unix)]
            verify_named_lock_inode(&lock, &path)?;
            Ok(Some(CodeGenerationStoreLockV1 {
                _file: FileLease::held(lock, CODE_GENERATION_LEASE_LABEL),
                store_root,
                generation_store: true,
                shared: true,
            }))
        }
        Err(error) if tracedecay_private_fs::is_lock_contended(&error) => Ok(None),
        Err(error) => Err(storage(error)),
    }
}

/// Block the calling thread until no holder, in this or any other process,
/// holds the generation store, then let go at once.
///
/// The kernel wakes this wait on the holders' release itself, so a caller
/// refused by a held lock retries exactly when the lock becomes free. The
/// wait is exclusive because a refused writer must also outlast readers. On
/// Windows it first waits out a retention pass fencing the scope; a scope a
/// pending retention transaction collected stays busy until that transaction
/// resolves, so it is reported as
/// [`CodeGenerationRetentionErrorV1::GenerationStoreBusy`] instead of a
/// release.
pub fn wait_for_code_generation_store_release(
    store_root: &Path,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    #[cfg(windows)]
    wait_for_generation_scope_fence_release(store_root)?;
    let store_root = canonical_store_root(store_root)?;
    let lock = open_lock_file(&store_root.join(STORE_LOCK_FILE))?;
    lock.lock().map_err(storage)?;
    FileLease::held(lock, CODE_GENERATION_LEASE_LABEL)
        .release()
        .map_err(storage)
}

pub fn try_acquire_code_generation_store_lock(
    store_root: &Path,
) -> Result<Option<CodeGenerationStoreLockV1>, CodeGenerationRetentionErrorV1> {
    #[cfg(windows)]
    let _scope_fence = match try_acquire_generation_scope_fence(store_root)? {
        GenerationScopeFence::PassBusy | GenerationScopeFence::Pending => return Ok(None),
        fence => fence,
    };
    try_acquire_code_generation_store_lock_unfenced(store_root)
}

pub(super) fn try_acquire_code_generation_store_lock_during_scope_retention(
    store_root: &Path,
    scope_retention_lock: &CodeGenerationStoreLockV1,
) -> Result<Option<CodeGenerationStoreLockV1>, CodeGenerationRetentionErrorV1> {
    let parent = store_root.parent().ok_or_else(|| {
        CodeGenerationRetentionErrorV1::UnsafeState(
            "code-index scope has no parent for retention lock".to_owned(),
        )
    })?;
    if scope_retention_lock.generation_store
        || scope_retention_lock.shared
        || canonical_store_root(parent)? != scope_retention_lock.store_root
    {
        return Err(CodeGenerationRetentionErrorV1::UnsafeState(
            "scope collection requires its exact exclusive parent lock".to_owned(),
        ));
    }
    try_acquire_code_generation_store_lock_unfenced(store_root)
}

fn try_acquire_code_generation_store_lock_unfenced(
    store_root: &Path,
) -> Result<Option<CodeGenerationStoreLockV1>, CodeGenerationRetentionErrorV1> {
    let store_root = canonical_store_root(store_root)?;
    let lock = open_lock_file(&store_root.join(STORE_LOCK_FILE))?;
    match lock.try_lock().map_err(std::io::Error::from) {
        Ok(()) => Ok(Some(CodeGenerationStoreLockV1 {
            _file: FileLease::held(lock, CODE_GENERATION_LEASE_LABEL),
            store_root,
            generation_store: true,
            shared: false,
        })),
        // Windows LockFileEx reports ERROR_LOCK_VIOLATION (33) instead of
        // WouldBlock. AccessDenied and sharing violations stay Storage.
        Err(error) if tracedecay_private_fs::is_lock_contended(&error) => Ok(None),
        Err(error) => Err(storage(error)),
    }
}

pub(super) fn acquire_scope_retention_lock(
    store_root: &Path,
) -> Result<CodeGenerationStoreLockV1, CodeGenerationRetentionErrorV1> {
    lock_file(
        store_root,
        SCOPE_RETENTION_LOCK_FILE,
        false,
        Instant::now() + GRAPH_REPLAY_POOL_ACQUIRE_BUDGET,
        &|| false,
    )
}

/// Exclusive hold on the project's shared generation segments.
///
/// It is the project's scope-retention lock: every change that can make a
/// manifest stop or start naming segments, retiring generations, sweeping
/// segments, and collecting or restoring whole scopes, runs under it, so a
/// sweep's mark phase observes every manifest that can still be read.
/// Maintenance carries the same wait deadline through both lock levels: a
/// sibling publisher can hold this shared-project lease while the selected
/// scope's generation store is free.
pub(super) fn acquire_generation_segments_lock_checked(
    store_root: &Path,
    admission: StoreLockAdmissionV1,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<CodeGenerationStoreLockV1, CodeGenerationRetentionErrorV1> {
    let deadline = match admission {
        StoreLockAdmissionV1::TryOnce => Instant::now() + GRAPH_REPLAY_POOL_ACQUIRE_BUDGET,
        StoreLockAdmissionV1::WaitUntil(deadline) => deadline,
    };
    lock_file(
        super::generation_segment_project_root(store_root),
        SCOPE_RETENTION_LOCK_FILE,
        false,
        deadline,
        is_cancelled,
    )
}

/// Shared hold a publication keeps from its first segment write until its
/// manifest is durable, so no sweep can collect a segment a manifest is about
/// to name. Publications of different worktrees share it; the exclusive
/// holders are bounded passes, so this waits for them instead of failing the
/// publication, observing `is_cancelled` between probes.
pub fn acquire_generation_segments_publication_lock(
    store_root: &Path,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<CodeGenerationStoreLockV1, CodeGenerationRetentionErrorV1> {
    let project_root = canonical_store_root(super::generation_segment_project_root(store_root))?;
    // Reuse one descriptor while polling. Endpoint authorization applies to
    // each open, even when the payload files are already packed.
    #[cfg(unix)]
    let (lock_path, lock) = {
        if is_cancelled() {
            return Err(CodeGenerationRetentionErrorV1::Cancelled);
        }
        let path = project_root.join(SCOPE_RETENTION_LOCK_FILE);
        let lock = open_lock_file(&path)?;
        verify_named_lock_inode(&lock, &path)?;
        (path, lock)
    };
    loop {
        if is_cancelled() {
            return Err(CodeGenerationRetentionErrorV1::Cancelled);
        }
        #[cfg(not(unix))]
        let lock = open_lock_file(&project_root.join(SCOPE_RETENTION_LOCK_FILE))?;
        match lock.try_lock_shared().map_err(std::io::Error::from) {
            Ok(()) => {
                #[cfg(unix)]
                verify_named_lock_inode(&lock, &lock_path)?;
                return Ok(CodeGenerationStoreLockV1 {
                    _file: FileLease::held(lock, CODE_GENERATION_LEASE_LABEL),
                    store_root: project_root,
                    generation_store: false,
                    shared: true,
                });
            }
            Err(error) if tracedecay_private_fs::is_lock_contended(&error) => {
                if is_cancelled() {
                    return Err(CodeGenerationRetentionErrorV1::Cancelled);
                }
                #[cfg(test)]
                STORE_LOCK_PARKS.with(|parks| parks.set(parks.get() + 1));
                std::thread::park_timeout(GRAPH_REPLAY_POOL_ACQUIRE_POLL);
            }
            Err(error) => return Err(storage(error)),
        }
    }
}

#[tracing::instrument(name = "code_index_retention.lock", level = "trace", skip_all)]
fn lock_file(
    store_root: &Path,
    lock_file: &str,
    generation_store: bool,
    deadline: Instant,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<CodeGenerationStoreLockV1, CodeGenerationRetentionErrorV1> {
    // A Unix wait pins its original lock inode. Revalidate the named inode
    // after admission so a replaced lock or directory never grants authority
    // over a different store. Windows keeps its per-attempt scope fence.
    #[cfg(unix)]
    let (store_root, lock_path, lock) = {
        if is_cancelled() {
            return Err(CodeGenerationRetentionErrorV1::Cancelled);
        }
        let root = canonical_store_root(store_root)?;
        let path = root.join(lock_file);
        let lock = open_lock_file(&path)?;
        verify_named_lock_inode(&lock, &path)?;
        (root, path, lock)
    };
    loop {
        if is_cancelled() {
            return Err(CodeGenerationRetentionErrorV1::Cancelled);
        }
        #[cfg(windows)]
        let scope_fence = if generation_store {
            match try_acquire_generation_scope_fence(store_root)? {
                GenerationScopeFence::Pending => {
                    return Err(CodeGenerationRetentionErrorV1::GenerationStoreBusy);
                }
                GenerationScopeFence::PassBusy => {
                    park_until_retry(deadline, is_cancelled)?;
                    continue;
                }
                fence => fence,
            }
        } else {
            GenerationScopeFence::Unscoped
        };
        #[cfg(not(unix))]
        let store_root = canonical_store_root(store_root)?;
        #[cfg(not(unix))]
        let lock = open_lock_file(&store_root.join(lock_file))?;
        match lock.try_lock().map_err(std::io::Error::from) {
            Ok(()) => {
                #[cfg(unix)]
                verify_named_lock_inode(&lock, &lock_path)?;
                return Ok(CodeGenerationStoreLockV1 {
                    _file: FileLease::held(lock, CODE_GENERATION_LEASE_LABEL),
                    store_root,
                    generation_store,
                    shared: false,
                });
            }
            Err(error) if tracedecay_private_fs::is_lock_contended(&error) => {
                #[cfg(windows)]
                drop(scope_fence);
                park_until_retry(deadline, is_cancelled)?;
            }
            Err(error) => return Err(storage(error)),
        }
    }
}

#[cfg(windows)]
fn try_acquire_generation_scope_fence(
    store_root: &Path,
) -> Result<GenerationScopeFence, CodeGenerationRetentionErrorV1> {
    let Some(scope_hash) = store_root.file_name().and_then(std::ffi::OsStr::to_str) else {
        return Ok(GenerationScopeFence::Unscoped);
    };
    if !is_code_index_scope_hash(scope_hash) {
        return Ok(GenerationScopeFence::Unscoped);
    }
    let parent = store_root.parent().ok_or_else(|| {
        CodeGenerationRetentionErrorV1::UnsafeState(
            "code-index scope has no parent for retention journal".to_owned(),
        )
    })?;
    let parent = canonical_store_root(parent)?;
    let lock = open_lock_file(&parent.join(SCOPE_RETENTION_LOCK_FILE))?;
    match lock.try_lock_shared().map_err(std::io::Error::from) {
        Ok(()) if scope_retention_pending(&parent, scope_hash)? => {
            Ok(GenerationScopeFence::Pending)
        }
        Ok(()) => Ok(GenerationScopeFence::Acquired { _file: lock }),
        Err(error) if tracedecay_private_fs::is_lock_contended(&error) => {
            Ok(GenerationScopeFence::PassBusy)
        }
        Err(error) => Err(storage(error)),
    }
}

#[cfg(windows)]
fn wait_for_generation_scope_fence_release(
    store_root: &Path,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    let Some(scope_hash) = store_root.file_name().and_then(std::ffi::OsStr::to_str) else {
        return Ok(());
    };
    if !is_code_index_scope_hash(scope_hash) {
        return Ok(());
    }
    let parent = store_root.parent().ok_or_else(|| {
        CodeGenerationRetentionErrorV1::UnsafeState(
            "code-index scope has no parent for retention journal".to_owned(),
        )
    })?;
    let parent = canonical_store_root(parent)?;
    open_lock_file(&parent.join(SCOPE_RETENTION_LOCK_FILE))?
        .lock_shared()
        .map_err(storage)?;
    if scope_retention_pending(&parent, scope_hash)? {
        return Err(CodeGenerationRetentionErrorV1::GenerationStoreBusy);
    }
    Ok(())
}

#[cfg(windows)]
fn scope_retention_pending(
    parent: &Path,
    scope_hash: &str,
) -> Result<bool, CodeGenerationRetentionErrorV1> {
    match std::fs::symlink_metadata(parent.join(SCOPE_RETENTION_TRANSACTION_FILE)) {
        Ok(_) => Ok(
            journal::load_journal(parent, &scope_roots::SCOPE_TRANSACTION_JOURNAL)?.is_some_and(
                |transaction| {
                    transaction
                        .receipt
                        .collected_scopes
                        .iter()
                        .any(|scope| scope.scope_hash == scope_hash)
                },
            ),
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(storage(error)),
    }
}

fn park_until_retry(
    deadline: Instant,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<(), CodeGenerationRetentionErrorV1> {
    if is_cancelled() {
        return Err(CodeGenerationRetentionErrorV1::Cancelled);
    }
    if Instant::now() >= deadline {
        return Err(CodeGenerationRetentionErrorV1::GenerationStoreBusy);
    }
    #[cfg(test)]
    STORE_LOCK_PARKS.with(|parks| parks.set(parks.get() + 1));
    let remaining = deadline.saturating_duration_since(Instant::now());
    std::thread::park_timeout(remaining.min(GRAPH_REPLAY_POOL_ACQUIRE_POLL));
    Ok(())
}

// Per-thread for the same reason as the replay-pool acquire observation:
// parallel tests park on their own threads.
#[cfg(test)]
thread_local! {
    static STORE_LOCK_PARKS: Cell<usize> = const { Cell::new(0) };
}

#[cfg(any(all(test, unix), all(feature = "test-helpers", target_os = "linux")))]
thread_local! {
    static STORE_LOCK_OPENS: std::cell::Cell<usize> =
        const { std::cell::Cell::new(0) };
}

/// Number of canonical store-lock pathname opens on this thread.
///
/// inotify can coalesce repeated identical `IN_OPEN` records, so Linux tests
/// use this deterministic counter.
#[cfg(all(any(test, feature = "test-helpers"), target_os = "linux"))]
pub fn store_lock_open_count() -> usize {
    STORE_LOCK_OPENS.with(std::cell::Cell::get)
}

/// Reset the thread-local canonical store-lock open counter.
#[cfg(all(any(test, feature = "test-helpers"), target_os = "linux"))]
pub fn reset_store_lock_open_count() {
    STORE_LOCK_OPENS.with(|opens| opens.set(0));
}

/// Park slices [`park_until_retry`] has taken on this thread.
#[cfg(test)]
pub(super) fn store_lock_park_count() -> usize {
    STORE_LOCK_PARKS.with(Cell::get)
}

fn canonical_store_root(store_root: &Path) -> Result<PathBuf, CodeGenerationRetentionErrorV1> {
    std::fs::canonicalize(store_root).map_err(super::deferred_if_absent)
}

fn open_lock_file(path: &Path) -> Result<File, CodeGenerationRetentionErrorV1> {
    #[cfg(any(all(test, unix), all(feature = "test-helpers", target_os = "linux")))]
    STORE_LOCK_OPENS.with(|opens| opens.set(opens.get() + 1));
    OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(path)
        .map_err(super::deferred_if_absent)
}

#[cfg(all(test, unix))]
mod read_lock_tests {
    use super::{
        STORE_LOCK_FILE, try_acquire_code_generation_store_lock,
        try_acquire_code_generation_store_read_lock,
    };
    use crate::code_index_generations::CodeGenerationRetentionErrorV1;

    #[test]
    fn operation_readers_fence_writers_and_refuse_a_symlink_lock_authority() {
        let store = tempfile::tempdir().expect("isolated generation-store root");
        let first = try_acquire_code_generation_store_read_lock(store.path())
            .unwrap()
            .expect("first shared read pass");
        let second = try_acquire_code_generation_store_read_lock(store.path())
            .unwrap()
            .expect("independent shared read pass");
        assert!(
            try_acquire_code_generation_store_lock(store.path())
                .unwrap()
                .is_none()
        );
        drop(first);
        assert!(
            try_acquire_code_generation_store_lock(store.path())
                .unwrap()
                .is_none()
        );
        drop(second);
        let writer = try_acquire_code_generation_store_lock(store.path())
            .unwrap()
            .expect("all read passes released");
        assert!(
            try_acquire_code_generation_store_read_lock(store.path())
                .unwrap()
                .is_none()
        );
        drop(writer);

        let path = store.path().join(STORE_LOCK_FILE);
        let retired = store.path().join("retired-lock-inode");
        std::fs::rename(&path, &retired).unwrap();
        std::os::unix::fs::symlink(&retired, &path).unwrap();
        assert!(matches!(
            try_acquire_code_generation_store_read_lock(store.path()),
            Err(CodeGenerationRetentionErrorV1::UnsafeState(_))
        ));
        std::fs::remove_file(&path).unwrap();
        std::fs::rename(&retired, &path).unwrap();
        let read = try_acquire_code_generation_store_read_lock(store.path())
            .unwrap()
            .expect("restored named authority");
        assert!(
            try_acquire_code_generation_store_lock(store.path())
                .unwrap()
                .is_none()
        );
        drop(read);
    }
}

#[cfg(all(test, unix))]
mod wait_tests {
    use std::cell::{Cell, RefCell};
    use std::path::Path;
    use std::time::{Duration, Instant};

    use super::{
        CodeGenerationRetentionErrorV1, CodeGenerationStoreLockV1, SCOPE_RETENTION_LOCK_FILE,
        STORE_LOCK_FILE, STORE_LOCK_OPENS, acquire_generation_segments_publication_lock, lock_file,
        open_lock_file, store_lock_park_count,
    };

    const LOCK_KINDS: [(&str, bool); 3] = [
        (STORE_LOCK_FILE, false),
        (SCOPE_RETENTION_LOCK_FILE, false),
        (SCOPE_RETENTION_LOCK_FILE, true),
    ];

    fn acquire(
        root: &Path,
        name: &str,
        shared: bool,
        is_cancelled: &dyn Fn() -> bool,
    ) -> Result<CodeGenerationStoreLockV1, CodeGenerationRetentionErrorV1> {
        if shared {
            acquire_generation_segments_publication_lock(root, is_cancelled)
        } else {
            lock_file(
                root,
                name,
                name == STORE_LOCK_FILE,
                Instant::now() + Duration::from_secs(10),
                is_cancelled,
            )
        }
    }

    #[test]
    fn contended_waits_open_one_lock_file_and_acquire_after_release() {
        for (name, shared) in LOCK_KINDS {
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join(name);
            let holder = RefCell::new(Some(open_lock_file(&path).unwrap()));
            holder.borrow().as_ref().unwrap().lock().unwrap();
            let prior_parks = store_lock_park_count();
            let prior_opens = STORE_LOCK_OPENS.with(Cell::get);
            let acquired = acquire(root.path(), name, shared, &|| {
                if store_lock_park_count() >= prior_parks + 3 {
                    drop(holder.borrow_mut().take());
                }
                false
            })
            .unwrap();
            assert!(store_lock_park_count() >= prior_parks + 3);
            assert_eq!(
                STORE_LOCK_OPENS.with(Cell::get) - prior_opens,
                1,
                "contention must reuse the admitted lock descriptor"
            );
            let contender = open_lock_file(&path).unwrap();
            assert!(matches!(
                contender.try_lock(),
                Err(std::fs::TryLockError::WouldBlock)
            ));
            drop(acquired);
            contender.try_lock().unwrap();
        }
    }

    #[test]
    fn cancelled_waits_release_their_single_descriptor() {
        for (name, shared) in LOCK_KINDS {
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join(name);
            let holder = open_lock_file(&path).unwrap();
            holder.lock().unwrap();
            let prior_parks = store_lock_park_count();
            let prior_opens = STORE_LOCK_OPENS.with(Cell::get);
            let result = acquire(root.path(), name, shared, &|| {
                store_lock_park_count() >= prior_parks + 3
            });
            assert!(matches!(
                result,
                Err(CodeGenerationRetentionErrorV1::Cancelled)
            ));
            assert_eq!(STORE_LOCK_OPENS.with(Cell::get) - prior_opens, 1);
            drop(holder);
            acquire(root.path(), name, shared, &|| false).unwrap();
        }
    }

    #[test]
    fn a_replaced_lock_or_store_cannot_authorize_a_waiter() {
        for (name, shared) in LOCK_KINDS {
            for replace_directory in [false, true] {
                let temp = tempfile::tempdir().unwrap();
                let root = temp.path().join("store");
                std::fs::create_dir(&root).unwrap();
                let path = root.join(name);
                let holder = RefCell::new(Some(open_lock_file(&path).unwrap()));
                holder.borrow().as_ref().unwrap().lock().unwrap();
                let prior_parks = store_lock_park_count();
                let replaced = Cell::new(false);
                let result = acquire(&root, name, shared, &|| {
                    if store_lock_park_count() > prior_parks && !replaced.replace(true) {
                        if replace_directory {
                            std::fs::rename(&root, temp.path().join("retired")).unwrap();
                            std::fs::create_dir(&root).unwrap();
                        } else {
                            std::fs::rename(&path, root.join("retired-lock")).unwrap();
                        }
                        std::fs::write(&path, b"").unwrap();
                        drop(holder.borrow_mut().take());
                    }
                    false
                });
                assert!(replaced.get());
                assert!(matches!(
                    result,
                    Err(CodeGenerationRetentionErrorV1::UnsafeState(_))
                ));
                open_lock_file(&path).unwrap().try_lock().unwrap();
            }
        }
    }
}
