//! The host side of a refresh. Blood decides which files are read, numbers and
//! keeps their words, publishes them and lists the view. This lends it the file
//! reader, the lock of the shared vocabulary and the counts of the pins.
use std::collections::HashMap;
use std::hash::BuildHasher;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Instant, SystemTime};

use napi::Result;

use super::checkouts::Checkouts;
use super::rows::{Rows, create, live, release, retain};
use super::vocabulary::Vocabulary;
use super::{Buffer, CheckoutSource, FileRow, Reader, WordView, Words, lent};
use crate::blobs::{Blobs, CleanFiles, GitIndex};
use crate::{blood, native_error};

#[repr(C)]
struct RefreshHost {
    context: u64,
    cancelled: u64,
    expired: u64,
    read: u64,
    merge: u64,
    list: u64,
    create: u64,
    live: u64,
    retain: u64,
    release: u64,
}

/// A file's row as Blood keeps it. The low two flag bits are its kind. Four
/// marks a settled stamp and eight a hosted version.
#[repr(C)]
struct WordRow {
    key: u64,
    size: u64,
    stamp: u64,
    flags: u64,
}

unsafe extern "C" {
    fn td_word_refresh(
        keys: *const u64,
        len: usize,
        available: u64,
        checkout: usize,
        pool: usize,
        host: *const RefreshHost,
    ) -> u32;
    fn td_word_read(
        buffers: u64,
        row: *const WordRow,
        version: *const u8,
        version_len: usize,
        readable: bool,
        path: *const u8,
        path_len: usize,
        text: *const u8,
        text_len: usize,
        is_word: u64,
    ) -> u32;
}

/// What one reader keeps open between files, and how many Git gave it.
#[derive(Default)]
struct Lane<'a> {
    blobs: Option<Blobs<'a>>,
    from_git: usize,
}

struct Host<'a> {
    reader: Reader<'a>,
    /// The key of each listed path.
    keys: &'a [u64],
    until: Option<Instant>,
    lanes: [Mutex<Lane<'a>>; 8],
    /// Only readers look at it here. Blood changes it after they have joined.
    checkouts: &'a Checkouts,
    vocabulary: &'a Arc<Mutex<Vocabulary>>,
    view: OnceLock<WordView>,
    error: OnceLock<napi::Error>,
}

// Blood's reader tasks share the context, which a raw address hides from rustc.
const _: fn() = || {
    fn require_sync<T: Sync>() {}
    require_sync::<Host<'static>>();
};

/// Answers Blood with the status of `work`, or zero once anything has failed.
///
/// # Safety
/// `context` must be the `Host` of the running refresh, which Blood borrows
/// only until `td_word_refresh` returns and all its tasks have joined.
unsafe fn answer(context: u64, work: impl FnOnce(&Host<'_>) -> Result<u32>) -> u32 {
    // SAFETY: guaranteed by the caller. Every mutable part is behind a lock.
    let host = unsafe { &*(context as *const Host<'_>) };
    if host.error.get().is_some() {
        return 0;
    }
    match catch_unwind(AssertUnwindSafe(|| work(host)))
        .unwrap_or_else(|_| Err(native_error("checkout provider panicked")))
    {
        Ok(status) => status,
        Err(error) => {
            host.error.get_or_init(|| error);
            0
        }
    }
}

unsafe extern "C" fn cancelled(context: u64) -> u32 {
    // SAFETY: Blood passes back the context of this refresh.
    unsafe {
        answer(context, |host| {
            Ok(1 + u32::from(host.reader.stop.is_cancelled()?))
        })
    }
}

unsafe extern "C" fn expired(context: u64) -> u32 {
    // SAFETY: Blood passes back the context of this refresh.
    unsafe {
        answer(context, |host| {
            Ok(1 + u32::from(host.until.is_some_and(|until| Instant::now() >= until)))
        })
    }
}

/// Whether a character continues a word as `\w` has it. Blood's library lacks
/// this property, so labels ask for each character beyond ASCII.
extern "C" fn is_word(scalar: u32) -> bool {
    char::from_u32(scalar).is_some_and(regex_syntax::is_word_character)
}

/// Gives Blood a file that the checkout does not know yet.
fn record(buffers: u64, key: u64, path: &str, file: &FileRow, text: Option<&str>) -> Result<()> {
    let row = WordRow {
        key,
        size: file.stamp.size,
        stamp: file.stamp.key,
        flags: file.kind as u64
            | (u64::from(file.settled) << 2)
            | (u64::from(file.version.is_some()) << 3),
    };
    let version = file.version.as_deref().unwrap_or_default();
    let source = text.unwrap_or_default();
    // SAFETY: all inputs live through the call, and Blood lent `buffers` to
    // this reader alone.
    match blood::checked(unsafe {
        td_word_read(
            buffers,
            &row,
            version.as_ptr(),
            version.len(),
            text.is_some(),
            path.as_ptr(),
            path.len(),
            source.as_ptr(),
            source.len(),
            is_word as *const () as u64,
        )
    })? {
        1 => Ok(()),
        2 => Err(native_error("cannot grow word vocabulary")),
        _ => Err(native_error("cannot keep the words of a file")),
    }
}

unsafe extern "C" fn read(context: u64, lane: u64, index: u64, buffers: u64) -> u32 {
    // SAFETY: Blood passes back the context of this refresh. Each lane reads
    // one file at a time.
    unsafe {
        answer(context, |host| {
            let mut lane = host.lanes[lane as usize].lock().map_err(native_error)?;
            let Lane { blobs, from_git } = &mut *lane;
            let reader = &host.reader;
            let path = &reader.paths[index as usize];
            let key = host.keys[index as usize];
            if blobs.is_none() {
                *blobs = reader.clean.map(|files| Blobs::new(files, reader.root));
            }
            let source = reader.source(path, key, host.checkouts, blobs)?;
            *from_git = blobs.as_ref().map_or(0, |blobs| blobs.taken);
            if let Some((row, text)) = source {
                record(buffers, key, path, &row, text.as_deref())?;
            }
            Ok(1)
        })
    }
}

unsafe extern "C" fn merge(context: u64, lane: u64, buffers: u64) -> u32 {
    // SAFETY: Blood merges after every reader has joined.
    unsafe {
        answer(context, |host| {
            // Source buffers and Git processes are done once reading is.
            host.lanes[lane as usize]
                .lock()
                .map_err(native_error)?
                .blobs = None;
            host.vocabulary
                .lock()
                .map_err(native_error)?
                .merge(buffers)?;
            Ok(1)
        })
    }
}

#[allow(clippy::too_many_arguments)]
unsafe extern "C" fn list(
    context: u64,
    sizes: *const u32,
    size_len: usize,
    left_out: *const u32,
    left_out_len: usize,
    data: *const u32,
    data_len: usize,
    links: *const u32,
    link_len: usize,
    pins: *const usize,
    pin_len: usize,
    pending: u64,
    changed: u64,
    bytes: u64,
) -> u32 {
    // SAFETY: Blood lends each listing slice for this one call. The checkout
    // holds a reference for each pin, and nothing changes it meanwhile.
    unsafe {
        answer(context, |host| {
            let mut from_git = 0;
            for lane in &host.lanes {
                from_git += lane.lock().map_err(native_error)?.from_git;
            }
            let vocabulary = host.vocabulary.lock().map_err(native_error)?.bytes();
            host.view.get_or_init(|| WordView {
                vocabulary: Arc::clone(host.vocabulary),
                rows: Rows::retained(lent(pins, pin_len)),
                sizes: lent(sizes, size_len).to_vec(),
                changed: u32::try_from(changed).unwrap_or(u32::MAX),
                from_git: u32::try_from(from_git).unwrap_or(u32::MAX),
                left_out: lent(left_out, left_out_len).to_vec(),
                data: lent(data, data_len).to_vec(),
                links: lent(links, link_len).to_vec(),
                pending: u32::try_from(pending).unwrap_or(u32::MAX),
                bytes: (bytes + vocabulary as u64) as f64,
            });
            Ok(1)
        })
    }
}

impl Words {
    /// Reads the listed files that changed. An interruption keeps what was read.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn refresh(
        &mut self,
        root: &str,
        paths: &[String],
        buffers: &[Buffer],
        git: Option<&GitIndex>,
        hosted: Option<&[CheckoutSource]>,
        stop: &blood::JobCell,
        until: Option<Instant>,
    ) -> Result<WordView> {
        self.checkouts.select(root)?;
        let pool = self.contents.handle()?;
        let keys = paths
            .iter()
            .map(|path| self.keys.hash_one(path))
            .collect::<Vec<_>>();
        let buffers = buffers
            .iter()
            .map(|buffer| (buffer.path.as_str(), buffer.text.as_str()))
            .collect::<HashMap<_, _>>();
        let clean = git.filter(|_| hosted.is_none()).map(CleanFiles::new);
        let hosted = hosted.map(|files| {
            files
                .iter()
                .map(|file| (file.path.as_str(), file))
                .collect()
        });
        let host = Host {
            reader: Reader {
                root: Path::new(root),
                paths,
                keys: &self.keys,
                buffers: &buffers,
                clean: clean.as_ref(),
                hosted: hosted.as_ref(),
                stop,
                now: SystemTime::now(),
            },
            keys: &keys,
            until,
            lanes: Default::default(),
            checkouts: &self.checkouts,
            vocabulary: &self.vocabulary,
            view: OnceLock::new(),
            error: OnceLock::new(),
        };
        let calls = RefreshHost {
            context: std::ptr::from_ref(&host) as u64,
            cancelled: cancelled as *const () as u64,
            expired: expired as *const () as u64,
            read: read as *const () as u64,
            merge: merge as *const () as u64,
            list: list as *const () as u64,
            create: create as *const () as u64,
            live: live as *const () as u64,
            retain: retain as *const () as u64,
            release: release as *const () as u64,
        };
        let available = std::thread::available_parallelism().map_err(native_error)?;
        // SAFETY: the callbacks borrow `host` only until Blood has joined its
        // tasks and returned. The index mutex is held, so nothing else uses
        // the checkout or the pool.
        let status = blood::checked(unsafe {
            td_word_refresh(
                keys.as_ptr(),
                keys.len(),
                available.get() as u64,
                self.checkouts.head(),
                pool,
                &calls,
            )
        })?;
        if let Some(error) = host.error.into_inner() {
            return Err(error);
        }
        match (status, host.view.into_inner()) {
            (1, Some(view)) => Ok(view),
            (2, _) => Err(native_error("cannot allocate word row")),
            (3, _) => Err(native_error("cannot allocate checkout file")),
            _ => Err(native_error("incomplete Blood checkout read")),
        }
    }
}
